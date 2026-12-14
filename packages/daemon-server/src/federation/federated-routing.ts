/**
 * Purpose: Qualified @partner@node mention resolution, federated <group_roster> formatting, and wire processSummary sanitization.
 * Context: Enables zero-collision Host<->Peer routing, Byte-0 KV cache safe roster injection, and Zero Trajectory Leak wire summaries.
 * Exports/Usage: Export resolveFederatedMentionTargets, buildFederatedGroupRosterBlock, injectFederatedRosterAfterCacheBoundary, sanitizeFederationProcessSummary.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), @multiagent/agent-bridge, ../orchestrator/mention-parser.ts, ./federation-protocol.ts.
 */
import path from 'node:path';
import { PROMPT_CACHE_BOUNDARY } from '@multiagent/agent-bridge';
import type { ChatMessageRecord, DaemonStreamEnvelope, RegisteredPartnerRecord, SenderKind } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import {
  extractMemberPartnerMentions,
  parseQualifiedMentions,
  type MentionablePartner,
  type QualifiedMentionToken,
} from '../orchestrator/mention-parser.ts';
import type {
  FederationMountedAgentSummary,
  FederationPeerSummary,
  FederationProcessSummary,
  FederationSyncedMessage,
} from './federation-protocol.ts';

const MAX_SUMMARY_ITEMS = 8;
const MAX_SUMMARY_CHARS = 80;
const SENSITIVE_HOME_PATH_RE = new RegExp(
  `(?:${['', 'Users', ''].join('/')}|${['', 'home', ''].join('/')}|[A-Za-z]:\\\\Users\\\\)[^\\s"'\`]+`,
  'gi',
);

export interface FederatedLocalMemberInput {
  readonly partnerId: string;
  readonly name?: string | null;
  readonly role?: string;
  readonly description?: string;
}

export interface ResolveFederatedMentionTargetsInput {
  readonly content: string;
  readonly explicitMentions?: readonly string[];
  readonly localNodeId: string;
  readonly localNodeAlias?: string;
  readonly localMembers: readonly FederatedLocalMemberInput[];
  readonly remoteAgents: readonly FederationMountedAgentSummary[];
  readonly peers: readonly FederationPeerSummary[];
  readonly preferLocalOnBareCollision?: boolean;
}

export interface FederatedRemoteTarget {
  readonly partnerId: string;
  readonly ownerNodeId: string;
  readonly ownerNodeAlias: string;
  readonly partnerName: string;
}

export interface FederatedAmbiguousCandidate {
  readonly ownerNodeId: string;
  readonly ownerNodeAlias: string;
  readonly partnerName: string;
  readonly isLocal: boolean;
}

export interface FederatedMentionAmbiguity {
  readonly partnerId: string;
  readonly candidates: readonly FederatedAmbiguousCandidate[];
}

export interface FederatedMentionResolution {
  readonly localTargets: string[];
  readonly remoteTargets: FederatedRemoteTarget[];
  readonly ambiguous: FederatedMentionAmbiguity[];
}

export interface BuildFederatedRosterInput {
  readonly localNodeId: string;
  readonly localNodeAlias?: string;
  readonly localDisplayName?: string;
  readonly localMembers: readonly FederatedLocalMemberInput[];
  readonly partners?: readonly RegisteredPartnerRecord[];
  readonly remoteAgents: readonly FederationMountedAgentSummary[];
  readonly peers: readonly FederationPeerSummary[];
}

interface IndexedCandidate {
  readonly partnerId: string;
  readonly partnerName: string;
  readonly ownerNodeId: string;
  readonly ownerNodeAlias: string;
  readonly isLocal: boolean;
}

function buildPeerMap(peers: readonly FederationPeerSummary[]): Map<string, FederationPeerSummary> {
  return new Map(peers.map((p) => [p.peerNodeId, p]));
}

function isRemoteAgentActive(agent: FederationMountedAgentSummary, peer: FederationPeerSummary | undefined): boolean {
  if (agent.online === false) return false;
  if (peer?.status === 'kicked' || peer?.online === false) return false;
  return true;
}

function collectRoomCandidates(input: ResolveFederatedMentionTargetsInput): IndexedCandidate[] {
  const peerMap = buildPeerMap(input.peers);
  const localAlias = input.localNodeAlias?.trim() || input.localNodeId;
  const out: IndexedCandidate[] = input.localMembers.map((m) => ({
    partnerId: m.partnerId,
    partnerName: m.name?.trim() || m.partnerId,
    ownerNodeId: input.localNodeId,
    ownerNodeAlias: localAlias,
    isLocal: true,
  }));
  for (const agent of input.remoteAgents) {
    if (agent.ownerNodeId === input.localNodeId) continue;
    const peer = peerMap.get(agent.ownerNodeId);
    if (!isRemoteAgentActive(agent, peer)) continue;
    out.push({
      partnerId: agent.partnerId,
      partnerName: agent.partnerName || agent.partnerId,
      ownerNodeId: agent.ownerNodeId,
      ownerNodeAlias: peer?.nodeAlias || agent.ownerNodeId,
      isLocal: false,
    });
  }
  return out;
}

function parseExplicitMentionToken(rawValue: string): QualifiedMentionToken | null {
  const cleaned = rawValue.trim().replace(/^@+/, '');
  if (!cleaned) return null;
  const atIdx = cleaned.indexOf('@');
  if (atIdx === -1) return { raw: `@${cleaned}`, partnerId: cleaned.toLowerCase(), index: 0 };
  const partnerId = cleaned.slice(0, atIdx).trim().toLowerCase();
  const nodeQualifier = cleaned.slice(atIdx + 1).trim().toLowerCase();
  if (!partnerId || nodeQualifier.includes('.')) return null;
  return { raw: `@${cleaned}`, partnerId, ...(nodeQualifier ? { nodeQualifier } : {}), index: 0 };
}

function collectEffectiveTokens(
  content: string,
  explicitMentions: readonly string[] | undefined,
  candidates: readonly IndexedCandidate[],
): QualifiedMentionToken[] {
  const contentTokens = parseQualifiedMentions(content);
  const qualifiedPartnersInContent = new Set(
    contentTokens.filter((t) => Boolean(t.nodeQualifier)).map((t) => t.partnerId),
  );
  if (explicitMentions && explicitMentions.length > 0) {
    const tokens: QualifiedMentionToken[] = [...contentTokens.filter((t) => Boolean(t.nodeQualifier))];
    for (const raw of explicitMentions) {
      const parsed = parseExplicitMentionToken(raw);
      if (!parsed) continue;
      if (!parsed.nodeQualifier && qualifiedPartnersInContent.has(parsed.partnerId)) continue;
      tokens.push(parsed);
    }
    return tokens;
  }
  const seenBare = new Set(contentTokens.map((t) => t.partnerId));
  const mentionables: MentionablePartner[] = candidates.map((c) => ({ partnerId: c.partnerId, name: c.partnerName }));
  const extraIds = extractMemberPartnerMentions(content, mentionables);
  const extras = extraIds
    .filter((id) => !seenBare.has(id.toLowerCase()))
    .map((id) => ({ raw: `@${id}`, partnerId: id.toLowerCase(), index: Number.MAX_SAFE_INTEGER }));
  return [...contentTokens, ...extras];
}

function matchesQualifier(candidate: IndexedCandidate, qualifier: string): boolean {
  const q = qualifier.toLowerCase();
  return candidate.ownerNodeAlias.toLowerCase() === q || candidate.ownerNodeId.toLowerCase() === q;
}

function recordResolvedCandidate(
  candidate: IndexedCandidate,
  localSet: Set<string>,
  remoteMap: Map<string, FederatedRemoteTarget>,
): void {
  if (candidate.isLocal) {
    localSet.add(candidate.partnerId);
    return;
  }
  const key = `${candidate.ownerNodeId}::${candidate.partnerId}`;
  if (!remoteMap.has(key)) {
    remoteMap.set(key, {
      partnerId: candidate.partnerId,
      ownerNodeId: candidate.ownerNodeId,
      ownerNodeAlias: candidate.ownerNodeAlias,
      partnerName: candidate.partnerName,
    });
  }
}

export function resolveFederatedMentionTargets(
  input: ResolveFederatedMentionTargetsInput,
): FederatedMentionResolution {
  const candidates = collectRoomCandidates(input);
  const tokens = collectEffectiveTokens(input.content, input.explicitMentions, candidates);
  const localSet = new Set<string>();
  const remoteMap = new Map<string, FederatedRemoteTarget>();
  const ambiguousMap = new Map<string, FederatedMentionAmbiguity>();

  for (const token of tokens) {
    const byPartner = candidates.filter((c) => c.partnerId.toLowerCase() === token.partnerId);
    if (byPartner.length === 0) continue;
    if (token.nodeQualifier) {
      const matched = byPartner.find((c) => matchesQualifier(c, token.nodeQualifier!));
      if (matched) recordResolvedCandidate(matched, localSet, remoteMap);
      continue;
    }
    if (byPartner.length === 1) {
      recordResolvedCandidate(byPartner[0], localSet, remoteMap);
      continue;
    }
    const localHit = input.preferLocalOnBareCollision ? byPartner.find((c) => c.isLocal) : undefined;
    if (localHit) {
      recordResolvedCandidate(localHit, localSet, remoteMap);
      continue;
    }
    if (!ambiguousMap.has(token.partnerId)) {
      ambiguousMap.set(token.partnerId, {
        partnerId: token.partnerId,
        candidates: byPartner.map((c) => ({
          ownerNodeId: c.ownerNodeId,
          ownerNodeAlias: c.ownerNodeAlias,
          partnerName: c.partnerName,
          isLocal: c.isLocal,
        })),
      });
    }
  }

  return {
    localTargets: [...localSet],
    remoteTargets: [...remoteMap.values()],
    ambiguous: [...ambiguousMap.values()],
  };
}

function sanitizeXmlAttr(raw: string | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim();
}

export function buildFederatedGroupRosterBlock(input: BuildFederatedRosterInput): string {
  const peerMap = buildPeerMap(input.peers);
  const partnerMap = new Map((input.partners ?? []).map((p) => [p.partnerId, p]));
  const localAlias = sanitizeXmlAttr(input.localNodeAlias || input.localNodeId);
  const localName = sanitizeXmlAttr(input.localDisplayName || localAlias);
  const lines: string[] = [];

  for (const m of input.localMembers) {
    const reg = partnerMap.get(m.partnerId);
    const name = sanitizeXmlAttr(m.name ?? reg?.name ?? m.partnerId);
    const role = sanitizeXmlAttr(m.role ?? 'specialist');
    lines.push(`- @${m.partnerId} (${role}) name="${name}" ownerNode="${localAlias}" [local: ${localName}]`);
  }

  for (const agent of input.remoteAgents) {
    if (agent.ownerNodeId === input.localNodeId) continue;
    const peer = peerMap.get(agent.ownerNodeId);
    const peerAlias = sanitizeXmlAttr(peer?.nodeAlias || agent.ownerNodeId);
    const peerName = sanitizeXmlAttr(peer?.displayName || agent.ownerNodeId);
    const agentName = sanitizeXmlAttr(agent.partnerName || agent.partnerId);
    const status = isRemoteAgentActive(agent, peer) ? 'online' : 'offline';
    lines.push(
      `- @${agent.partnerId}@${peerAlias} (remote_specialist) name="${agentName}" ownerNode="${peerAlias}" [remote: ${peerName}@${peerAlias}] status=${status}`,
    );
  }

  if (lines.length === 0) return '';
  return ['<group_roster>', ...lines, '</group_roster>'].join('\n');
}

export function injectFederatedRosterAfterCacheBoundary(
  prompt: string,
  rosterBlock: string | undefined,
): string {
  const trimmedRoster = rosterBlock?.trim();
  if (!trimmedRoster) return prompt;
  const boundaryIdx = prompt.indexOf(PROMPT_CACHE_BOUNDARY);
  if (boundaryIdx === -1) {
    return prompt.trim().length > 0 ? `${prompt.trimEnd()}\n\n${trimmedRoster}\n` : `${trimmedRoster}\n`;
  }
  const prefixThroughBoundary = prompt.slice(0, boundaryIdx + PROMPT_CACHE_BOUNDARY.length);
  const volatileAfter = prompt.slice(boundaryIdx + PROMPT_CACHE_BOUNDARY.length);
  if (volatileAfter.trim().length === 0) return `${prefixThroughBoundary}\n\n${trimmedRoster}\n`;
  return `${prefixThroughBoundary}${volatileAfter.trimEnd()}\n\n${trimmedRoster}\n`;
}

function sanitizeFileBasename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/\\/g, '/');
  if (!normalized) return null;
  const base = path.posix.basename(normalized).replace(/\s+/g, ' ').trim();
  if (!base || base === '.' || base === '..') return null;
  return base.slice(0, MAX_SUMMARY_CHARS);
}

const INLINE_SECRET_ASSIGN_RE = /\b[A-Za-z0-9_]*(?:token|secret|key|pass|password|auth|cookie|credential)[A-Za-z0-9_]*=\S+/gi;
const BEARER_OR_KEY_RE = /\b(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,})/gi;

function sanitizeShortCommand(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = raw
    .replace(SENSITIVE_HOME_PATH_RE, '<path>')
    .replace(INLINE_SECRET_ASSIGN_RE, '<redacted>')
    .replace(BEARER_OR_KEY_RE, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return null;
  return collapsed.slice(0, MAX_SUMMARY_CHARS);
}

function dedupeCapped(items: unknown, transform: (val: unknown) => string | null): string[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const seen = new Set<string>();
  for (const item of items) {
    const clean = transform(item);
    if (clean) seen.add(clean);
    if (seen.size >= MAX_SUMMARY_ITEMS) break;
  }
  return seen.size > 0 ? [...seen] : undefined;
}

export function sanitizeFederationProcessSummary(raw: unknown): FederationProcessSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const filesRead = dedupeCapped(obj.filesRead, sanitizeFileBasename);
  const commandsRun = dedupeCapped(obj.commandsRun, sanitizeShortCommand);
  const label = sanitizeShortCommand(obj.label);
  if (!filesRead && !commandsRun && !label) return undefined;
  return {
    ...(filesRead ? { filesRead } : {}),
    ...(commandsRun ? { commandsRun } : {}),
    ...(label ? { label } : {}),
  };
}

export function trackBoundedId(set: Set<string>, value: string, maxEntries = 5_000): void {
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export function mapChatRecordToSyncedMessage(msg: ChatMessageRecord): FederationSyncedMessage {
  return {
    id: msg.id, streamSeq: msg.streamSeq, conversationId: msg.conversationId, threadId: msg.threadId,
    senderKind: msg.senderKind, senderId: msg.senderId, content: msg.content, mentions: [...msg.mentions],
    ...(msg.clientMsgId ? { clientMsgId: msg.clientMsgId } : {}), createdAt: msg.createdAt,
    ...(msg.meta ? { meta: msg.meta } : {}),
  };
}

export function buildFederatedActorMeta(opts: {
  readonly actorId: string;
  readonly actorKind: 'human' | 'agent';
  readonly nodeId: string;
  readonly displayName: string;
  readonly nodeAlias?: string;
  readonly isLocalHost: boolean;
}): Record<string, unknown> {
  return {
    actorId: opts.actorId, actorKind: opts.actorKind, nodeId: opts.nodeId, displayName: opts.displayName,
    ...(opts.nodeAlias ? { nodeAlias: opts.nodeAlias } : {}), isLocalHost: opts.isLocalHost,
  };
}

export function computePeerLocalActorMeta(
  meta: Record<string, unknown> | undefined,
  localNodeId: string,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const rawActor = meta.actor;
  if (!rawActor || typeof rawActor !== 'object' || Array.isArray(rawActor)) return meta;
  const actorObj = rawActor as Record<string, unknown>;
  const isLocalHost = actorObj.nodeId === localNodeId && actorObj.actorKind === 'human';
  return { ...meta, actor: { ...actorObj, isLocalHost } };
}

export function emitSanitizedRemoteProgressEvents(
  emit: ((input: { conversationId?: string; threadId?: string | null; timestamp?: string; payload: Record<string, unknown> }) => unknown) | undefined,
  envelope: { readonly conversationId: string; readonly dispatchId: string; readonly partnerId: string; readonly status: 'running' | 'streaming' | 'completed' | 'error'; readonly textDelta?: string; readonly processSummary?: unknown },
): void {
  if (!emit) return;
  const sanitized = sanitizeFederationProcessSummary(envelope.processSummary);
  const timestamp = new Date().toISOString();
  const base = { seq: 0, sessionId: `fed:${envelope.dispatchId}`, turnId: envelope.dispatchId, partnerId: envelope.partnerId, timestamp };
  if (envelope.textDelta) {
    emit({ conversationId: envelope.conversationId, threadId: null, timestamp, payload: { type: 'turn_event', daemonSessionId: base.sessionId, event: { ...base, kind: 'text_delta', delta: envelope.textDelta } } });
  }
  if (sanitized) {
    emit({
      conversationId: envelope.conversationId, threadId: null, timestamp,
      payload: {
        type: 'turn_event', daemonSessionId: base.sessionId,
        event: {
          ...base, kind: 'tool_call_update',
          call: {
            toolCallId: `fed_prog_${envelope.dispatchId}`, canonicalName: 'federation_progress', kind: 'native',
            toolName: sanitized.label ?? 'remote_step', arguments: sanitized as Record<string, unknown>,
            status: envelope.status === 'error' ? 'failed' : envelope.status === 'completed' ? 'completed' : 'running',
          },
        },
      },
    });
  }
}

export interface MirrorStoreBridge {
  readonly store?: DaemonSqliteStore;
  readonly coordinator?: {
    readonly appendChatMessage?: (input: { conversationId: string; threadId?: string | null; senderKind: SenderKind; senderId: string; content: string; mentions?: string[]; clientMsgId?: string; turnId?: string; meta?: Record<string, unknown> }) => { message: ChatMessageRecord; deduplicated: boolean };
    readonly broadcastMessageCreated?: (message: ChatMessageRecord) => DaemonStreamEnvelope;
  };
}

export function persistHostMessageViaBridge(
  bridge: MirrorStoreBridge,
  input: { readonly conversationId: string; readonly threadId: string | null; readonly senderKind: SenderKind; readonly senderId: string; readonly content: string; readonly mentions?: string[]; readonly clientMsgId?: string; readonly meta?: Record<string, unknown> },
): { readonly message: ChatMessageRecord; readonly deduplicated: boolean } {
  if (bridge.coordinator?.appendChatMessage) return bridge.coordinator.appendChatMessage(input);
  if (bridge.store?.appendMessage) {
    const appended = bridge.store.appendMessage({ ...input, streamSeq: bridge.store.getLatestStreamSeq() + 1 });
    if (!appended.deduplicated) bridge.coordinator?.broadcastMessageCreated?.(appended.message);
    return appended;
  }
  throw new Error('No message persistence store available on Host facade.');
}

export function mirrorFederatedMessagesToPeerStore(
  bridge: MirrorStoreBridge,
  room: { readonly roomId: string; readonly conversationId: string; readonly hostNodeId: string; readonly roomTitle: string },
  messages: readonly FederationSyncedMessage[],
  localNodeId: string,
  locallyHandledDispatchIds: ReadonlySet<string>,
): void {
  const store = bridge.store;
  if (!store?.appendMessage) return;
  if (!store.getConversation?.(room.conversationId)) {
    const now = new Date().toISOString();
    store.createConversation?.({
      id: room.conversationId, kind: 'group', title: room.roomTitle || 'Federated Group', replyMode: 'mentioned', cwd: process.cwd(),
      keepAlive: true, members: [], meta: { federation: { role: 'peer', roomId: room.roomId, hostNodeId: room.hostNodeId } },
      archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
    });
  }
  for (const msg of messages) {
    const fedDispatchId = typeof (msg.meta?.federation as Record<string, unknown> | undefined)?.dispatchId === 'string'
      ? ((msg.meta?.federation as Record<string, unknown>).dispatchId as string) : undefined;
    if (fedDispatchId && locallyHandledDispatchIds.has(fedDispatchId)) continue;
    if (store.getMessageById(msg.id) || (msg.clientMsgId && store.getMessageByClientMsgId(msg.conversationId, msg.clientMsgId))) continue;
    const { message, deduplicated } = store.appendMessage({
      id: msg.id, streamSeq: msg.streamSeq, conversationId: msg.conversationId, threadId: msg.threadId, senderKind: msg.senderKind,
      senderId: msg.senderId, content: msg.content, mentions: [...msg.mentions], clientMsgId: msg.clientMsgId, createdAt: msg.createdAt,
      meta: computePeerLocalActorMeta(msg.meta, localNodeId),
    });
    if (!deduplicated) bridge.coordinator?.broadcastMessageCreated?.(message);
  }
}
