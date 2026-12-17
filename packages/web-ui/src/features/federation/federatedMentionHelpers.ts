/**
 * Purpose: Pure helpers for federated @partner@node mention merging, message attribution pills, and cross-node permission trigger extraction.
 * Context: Keeps MessageBubble.tsx and useComposerState.ts compact and well below 500-line hotspot budgets.
 * Exports/Usage: Export mergeFederatedMentionCandidates, extractFederatedMentionsFromText, extractFederatedMessageBadge, extractCrossNodePermissionTrigger.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../api/federationClient.ts, ../../types/index.ts, ../composer/composerModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  FederationMountedAgentSummary,
  FederationPeerSummary,
  FederationRoomState,
} from '../../api/federationClient.ts';
import type { ChatMessageRecord, PermissionTicketRecord } from '../../types/index.ts';
import type { MentionCandidate } from '../composer/composerModel.ts';

export interface FederatedMentionCandidate extends MentionCandidate {
  readonly partnerId: string;
  readonly rawPartnerId?: string;
  readonly nodeId?: string;
  readonly nodeAlias?: string;
  readonly isRemote?: boolean;
}

export interface FederatedMessageBadge {
  readonly kind: 'remote_human' | 'remote_agent';
  readonly label: string;
  readonly nodeLabel?: string;
  readonly processSummaryLabel?: string;
}

export interface CrossNodePermissionTrigger {
  readonly callerDisplayName: string;
  readonly callerNodeId?: string;
  readonly callerNodeAlias?: string;
  readonly cleanedSummary: string;
}

const FEDERATED_MENTION_RE =
  /(?:^|[^a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,62}(?:@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31})?)(?![a-zA-Z0-9_.-])/g;
const CROSS_NODE_SUMMARY_RE = /^\[跨机触发\s*[·:]\s*来自\s*([^\]]+)\]\s*([\s\S]*)$/; // i18n-ignore

function readNonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const val of values) {
    const str = readNonEmptyStr(val);
    if (str) return str;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function buildNodeAliasLookup(roomState: FederationRoomState, localNodeId?: string, localNodeAlias?: string): Map<string, string> {
  const map = new Map<string, string>();
  if (roomState.room) {
    const hostAlias = firstNonEmpty(roomState.room.hostNodeAlias, roomState.room.hostDisplayName);
    if (hostAlias) map.set(roomState.room.hostNodeId, hostAlias);
  }
  for (const peer of roomState.peers) {
    const alias = firstNonEmpty(peer.nodeAlias, peer.displayName);
    if (alias) map.set(peer.peerNodeId, alias);
  }
  if (localNodeId && readNonEmptyStr(localNodeAlias)) map.set(localNodeId, localNodeAlias!.trim());
  return map;
}

function isRemoteAgentOnline(
  agent: FederationMountedAgentSummary,
  peersById: Map<string, FederationPeerSummary>,
  effectiveLocalNodeId?: string,
): boolean {
  if (effectiveLocalNodeId && agent.ownerNodeId === effectiveLocalNodeId) return false;
  if (agent.online === false) return false;
  const peer = peersById.get(agent.ownerNodeId);
  return !peer || (peer.status !== 'kicked' && peer.online !== false);
}

function collectOnlineRemoteAgents(
  roomState: FederationRoomState,
  effectiveLocalId?: string,
): FederationMountedAgentSummary[] {
  const peersById = new Map(roomState.peers.map((p) => [p.peerNodeId, p]));
  const seen = new Set<string>();
  const online: FederationMountedAgentSummary[] = [];
  for (const agent of roomState.mountedAgents) {
    const key = `${agent.ownerNodeId}:${agent.partnerId}`;
    if (!seen.has(key) && isRemoteAgentOnline(agent, peersById, effectiveLocalId)) {
      seen.add(key);
      online.push(agent);
    }
  }
  return online;
}

function countPartnerIds(
  localCandidates: readonly MentionCandidate[],
  remoteAgents: readonly FederationMountedAgentSummary[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of localCandidates) counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
  for (const a of remoteAgents) counts.set(a.partnerId, (counts.get(a.partnerId) ?? 0) + 1);
  return counts;
}

function buildLocalFederatedCandidate(
  c: MentionCandidate,
  colliding: boolean,
  localAlias: string,
  localNodeId?: string,
): FederatedMentionCandidate {
  const qualified = colliding ? `${c.id}@${localAlias}` : c.id;
  const baseSubtitle = c.subtitle ?? i18n.t('partners:federation.localBadge');
  return {
    ...c,
    id: qualified,
    partnerId: qualified,
    rawPartnerId: c.id,
    ...(localNodeId ? { nodeId: localNodeId } : {}),
    nodeAlias: localAlias,
    isRemote: false,
    subtitle: colliding ? `${localAlias} · ${baseSubtitle}` : baseSubtitle,
  };
}

function buildRemoteFederatedCandidate(
  agent: FederationMountedAgentSummary,
  colliding: boolean,
  nodeAlias: string,
): FederatedMentionCandidate {
  const qualified = colliding ? `${agent.partnerId}@${nodeAlias}` : agent.partnerId;
  return {
    id: qualified,
    partnerId: qualified,
    rawPartnerId: agent.partnerId,
    label: readNonEmptyStr(agent.partnerName) ?? agent.partnerId,
    subtitle: `${nodeAlias} · ${i18n.t('partners:federation.remoteBadge')}`,
    nodeId: agent.ownerNodeId,
    nodeAlias,
    isRemote: true,
  };
}

/** Merges online remote mounted agents with local candidates, auto-disambiguating colliding partnerIds via @partner@node. */
export function mergeFederatedMentionCandidates(
  localCandidates: readonly MentionCandidate[],
  roomState: FederationRoomState | null | undefined,
  localNodeId?: string,
  localNodeAlias?: string,
): FederatedMentionCandidate[] {
  if (!roomState?.federated) {
    return localCandidates.map((c) => ({ ...c, partnerId: c.id, rawPartnerId: c.id, isRemote: false }));
  }
  const effectiveLocalId = firstNonEmpty(localNodeId, roomState.room?.role === 'host' ? roomState.room.hostNodeId : undefined);
  const effectiveLocalAlias = firstNonEmpty(localNodeAlias, roomState.room?.role === 'host' ? roomState.room.hostNodeAlias : undefined) ?? 'local';
  const aliasLookup = buildNodeAliasLookup(roomState, effectiveLocalId, effectiveLocalAlias);
  const onlineRemote = collectOnlineRemoteAgents(roomState, effectiveLocalId);
  const counts = countPartnerIds(localCandidates, onlineRemote);
  const mergedLocal = localCandidates.map((c) =>
    buildLocalFederatedCandidate(c, (counts.get(c.id) ?? 0) > 1, effectiveLocalAlias, effectiveLocalId),
  );
  const mergedRemote = onlineRemote.map((agent) => {
    const alias = firstNonEmpty(agent.ownerNodeAlias, aliasLookup.get(agent.ownerNodeId), agent.ownerDisplayName) ?? agent.ownerNodeId;
    return buildRemoteFederatedCandidate(agent, (counts.get(agent.partnerId) ?? 0) > 1, alias);
  });
  return [...mergedLocal, ...mergedRemote];
}

function stripInlineAndFencedCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ').replace(/`[^`\n]+`/g, ' ');
}

function addUniqueMention(target: string[], seen: Set<string>, token: string): void {
  if (seen.has(token)) return;
  seen.add(token);
  target.push(token);
}

/** Extracts both bare @partner and qualified @partner@nodeAlias mentions outside code spans. */
export function extractFederatedMentionsFromText(text: string, memberIds: readonly string[]): string[] {
  if (!text || memberIds.length === 0) return [];
  const cleaned = stripInlineAndFencedCode(text);
  const allowed = new Set(memberIds);
  const seen = new Set<string>();
  const result: string[] = [];
  FEDERATED_MENTION_RE.lastIndex = 0;
  for (const match of cleaned.matchAll(FEDERATED_MENTION_RE)) {
    const token = match[1];
    if (!token) continue;
    if (token === 'all' && !allowed.has('all')) {
      for (const id of memberIds) addUniqueMention(result, seen, id);
    } else if (allowed.has(token)) {
      addUniqueMention(result, seen, token);
    }
  }
  return result;
}

function extractProcessSummaryLabel(fed: Record<string, unknown> | undefined): string | undefined {
  const summary = asRecord(fed?.processSummary);
  if (!summary) return undefined;
  const direct = readNonEmptyStr(summary.label);
  if (direct) return direct;
  const files = Array.isArray(summary.filesRead) ? summary.filesRead.length : 0;
  const cmds = Array.isArray(summary.commandsRun) ? summary.commandsRun.length : 0;
  if (files === 0 && cmds === 0) return undefined;
  return [
    files > 0 ? i18n.t('partners:federation.filesReadCount', { count: files }) : '',
    cmds > 0 ? i18n.t('partners:federation.commandsRunCount', { count: cmds }) : '',
  ].filter(Boolean).join(' · ');
}

function buildRemoteHumanBadge(
  message: ChatMessageRecord,
  actor: Record<string, unknown> | undefined,
  fed: Record<string, unknown> | undefined,
  processSummaryLabel?: string,
): FederatedMessageBadge {
  const displayName = firstNonEmpty(actor?.displayName, fed?.ownerDisplayName, actor?.nodeAlias, actor?.actorId) ?? message.senderId;
  const nodeLabel = firstNonEmpty(actor?.nodeAlias, fed?.ownerNodeAlias, actor?.nodeId);
  return {
    kind: 'remote_human',
    label: i18n.t('partners:federation.collaboratorLabel', { name: displayName }),
    ...(nodeLabel ? { nodeLabel } : {}),
    ...(processSummaryLabel ? { processSummaryLabel } : {}),
  };
}

function buildRemoteAgentBadge(
  message: ChatMessageRecord,
  actor: Record<string, unknown> | undefined,
  fed: Record<string, unknown> | undefined,
  processSummaryLabel?: string,
): FederatedMessageBadge | null {
  const ownerAlias = firstNonEmpty(fed?.ownerNodeAlias, actor?.nodeAlias, fed?.ownerDisplayName, fed?.ownerNodeId, actor?.nodeId);
  if (actor?.isLocalHost !== false && !ownerAlias) return null;
  const partnerName = firstNonEmpty(fed?.partnerName, actor?.displayName, fed?.partnerId) ?? message.senderId;
  const resolvedAlias = ownerAlias ?? i18n.t('partners:federation.remoteNodeFallback');
  return {
    kind: 'remote_agent',
    label: `${partnerName} · ${resolvedAlias}`,
    nodeLabel: resolvedAlias,
    ...(processSummaryLabel ? { processSummaryLabel } : {}),
  };
}

/** Extracts remote human or remote agent attribution pill metadata for MessageBubble. */
export function extractFederatedMessageBadge(message: ChatMessageRecord): FederatedMessageBadge | null {
  const actor = asRecord(message.meta?.actor);
  const fed = asRecord(message.meta?.federation);
  if ((!actor && !fed) || actor?.isLocalHost === true) return null;
  const processSummaryLabel = extractProcessSummaryLabel(fed);
  const actorKind = readNonEmptyStr(actor?.actorKind);
  const isRemoteHuman = actor?.isLocalHost === false && (actorKind === 'human' || (!actorKind && message.senderKind === 'user'));
  if (isRemoteHuman) return buildRemoteHumanBadge(message, actor, fed, processSummaryLabel);
  if (actorKind === 'agent' || message.senderKind === 'partner') {
    return buildRemoteAgentBadge(message, actor, fed, processSummaryLabel);
  }
  return null;
}

/** Extracts cross-node trigger metadata from ticket.meta.crossNodeTrigger or summary prefix. */
export function extractCrossNodePermissionTrigger(ticket: PermissionTicketRecord): CrossNodePermissionTrigger | null {
  const rawSummary = ticket.summary ?? '';
  const summaryMatch = CROSS_NODE_SUMMARY_RE.exec(rawSummary);
  const cleanedSummary = summaryMatch ? summaryMatch[2].trim() : rawSummary;
  const metaTrigger = asRecord(asRecord((ticket as { meta?: unknown }).meta)?.crossNodeTrigger);
  if (metaTrigger) {
    const callerNodeId = readNonEmptyStr(metaTrigger.callerNodeId);
    const callerNodeAlias = readNonEmptyStr(metaTrigger.callerNodeAlias);
    const callerDisplayName = firstNonEmpty(metaTrigger.callerDisplayName, callerNodeAlias, callerNodeId, summaryMatch?.[1]);
    if (callerDisplayName) {
      return { callerDisplayName, ...(callerNodeId ? { callerNodeId } : {}), ...(callerNodeAlias ? { callerNodeAlias } : {}), cleanedSummary };
    }
  }
  if (summaryMatch) return { callerDisplayName: summaryMatch[1].trim() || i18n.t('partners:federation.remoteNodeFallback'), cleanedSummary };
  return null;
}
