/**
 * Purpose: Group Blackboard read/write/digest/compaction tools and InMemoryBlackboardReader for codemode.
 * Context: Provides session-scoped board_* APIs while keeping minimal BlackboardReader implementations compatible.
 * Exports/Usage: Export BlackboardReader, InMemoryBlackboardReader, CodemodeBoardTools, createCodemodeBoardTools, and board types.
 * Prerequisites: Node >= 22.18.0 (node:crypto, erasableSyntaxOnly TS).
 */
import crypto from 'node:crypto';
import path from 'node:path';
import type { PeerActivityItem } from '../contracts.ts';
import { assertPlainObjectInput, guardBoardDigestPatchInput } from './input-guards.ts';
import {
  BOARD_CROSS_CWD_FORBIDDEN_CODE, applyInMemoryAffairPatches, createBoardReadAndAffairsTools, getInMemoryAffairsSnapshot, mapInMemoryEntry, projectBoardPayload,
  type BoardAffairAction, type BoardAffairActorRole, type BoardAffairDeliverable, type BoardAffairDeliverableInput, type BoardAffairEvidence,
  type BoardAffairEvidenceInput, type BoardAffairPatchInput, type BoardAffairsPatchCallInput, type BoardAffairStatus, type BoardAffairVerdict,
  type BoardProjectionPreset, type BoardReadAccessContext, type BoardReadCapabilities, type BoardReadInput, type CodemodeBoardReadTools,
  type CreateBoardToolsOptions, type InMemoryAffairRecord,
} from './board-tools-read.ts';

export { BOARD_CROSS_CWD_FORBIDDEN_CODE };
export type {
  BoardAffairAction, BoardAffairActorRole, BoardAffairDeliverable, BoardAffairDeliverableInput, BoardAffairEvidence, BoardAffairEvidenceInput,
  BoardAffairPatchInput, BoardAffairsPatchCallInput, BoardAffairStatus, BoardAffairVerdict, BoardProjectionPreset, BoardReadAccessContext,
  BoardReadCapabilities, BoardReadInput, CodemodeBoardReadTools, CreateBoardToolsOptions,
};

export interface BlackboardEntry {
  seq: number;
  authorId: string;
  kind: string;
  summary: string;
  content?: string;
  rawMessageId?: string | null;
  fact?: string | null;
  inferredIntent?: string | null;
  touchedFiles?: readonly string[];
  archived?: boolean;
  createdAt: string;
  topic?: string | null;
  affairId?: string | null;
  subIndex?: number;
  payload?: Record<string, unknown> | null;
}

export type BlackboardDigestScopeType = 'global' | 'workspace' | 'group';
export type BlackboardDigestStatus = 'active' | 'superseded' | 'revoked';
export type BlackboardDigestPrefix = 'G' | 'W' | 'S' | 'U';

export interface BlackboardDigestRecord {
  readonly id: string;
  readonly scopeType: BlackboardDigestScopeType;
  readonly conversationId: string | null;
  readonly workspaceRoot?: string | null;
  readonly keyId: string;
  readonly content: string;
  readonly status: BlackboardDigestStatus;
  readonly supersededBy: string | null;
  readonly updatedAt: string;
}

export type BlackboardDigestPatch =
  | { readonly op: 'ADD'; readonly scopeType: BlackboardDigestScopeType; readonly keyId?: string; readonly prefix?: BlackboardDigestPrefix; readonly workspaceRoot?: string | null; readonly content: string }
  | { readonly op: 'SUPERSEDE'; readonly scopeType?: BlackboardDigestScopeType; readonly targetKeyId: string; readonly newKeyId?: string; readonly workspaceRoot?: string | null; readonly content: string }
  | { readonly op: 'REVOKE'; readonly scopeType?: BlackboardDigestScopeType; readonly targetKeyId: string; readonly workspaceRoot?: string | null };

export interface BlackboardCompactResult {
  readonly compacted: boolean;
  readonly unarchivedCount: number;
  readonly foldedCount: number;
  readonly keptCount: number;
  readonly archivedEntryIds: readonly string[];
  readonly patches: readonly BlackboardDigestPatch[];
  readonly newLeaseEpoch: number;
}

export interface PeerActivityQueryParams {
  cwd?: string;
  partnerId?: string;
  excludeConversationId?: string;
  limit?: number;
}

export interface BlackboardReader extends BoardReadCapabilities {
  page(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): Promise<{ entries: BlackboardEntry[]; nextBeforeSeq?: number }>;
  search(input: { conversationId: string; query: string; limit?: number; includeArchived?: boolean }): Promise<{ entries: BlackboardEntry[] }>;
  raw(input: { conversationId: string; entrySeq?: number; rawMessageId?: string }): Promise<BlackboardEntry | null>;
  listDigests?(input: { conversationId: string; workspaceRoot?: string; scopeType?: BlackboardDigestScopeType; status?: BlackboardDigestStatus | 'all'; includeGlobal?: boolean; includeWorkspace?: boolean }): Promise<{ digests: BlackboardDigestRecord[] }>;
  applyDigestPatches?(input: { conversationId: string; patches: readonly BlackboardDigestPatch[] }): Promise<{ digests: BlackboardDigestRecord[] }>;
  compactAndLearn?(input: { conversationId: string; force?: boolean }): Promise<BlackboardCompactResult>;
  peerActivity?(params: PeerActivityQueryParams): Promise<readonly PeerActivityItem[]> | readonly PeerActivityItem[];
}

export interface CodemodeBoardTools extends CodemodeBoardReadTools {
  board_page(input?: { beforeSeq?: number; limit?: number; includeArchived?: boolean }): Promise<{ entries: BlackboardEntry[]; nextBeforeSeq?: number }>;
  board_search(input: { query: string; limit?: number; includeArchived?: boolean }): Promise<{ entries: BlackboardEntry[] }>;
  board_raw(input: { entrySeq?: number; rawMessageId?: string }): Promise<BlackboardEntry | null>;
  board_digests(input?: { workspaceRoot?: string; scopeType?: BlackboardDigestScopeType; status?: BlackboardDigestStatus | 'all'; includeGlobal?: boolean; includeWorkspace?: boolean }): Promise<{ digests: BlackboardDigestRecord[] }>;
  board_digest_upsert(input: { scopeType?: BlackboardDigestScopeType; keyId?: string; prefix?: BlackboardDigestPrefix; workspaceRoot?: string; content: string }): Promise<{ digest: BlackboardDigestRecord; digests: BlackboardDigestRecord[] }>;
  board_digest_patch(input: { patches: readonly BlackboardDigestPatch[] }): Promise<{ digests: BlackboardDigestRecord[] }>;
  board_compact(input?: { force?: boolean }): Promise<BlackboardCompactResult>;
  peer_activity(input?: PeerActivityQueryParams): Promise<{ items: PeerActivityItem[] }>;
}

const COMPACT_HIGH_WATERMARK = 36;
const COMPACT_FOLD_COUNT = 20;
const VALID_DIGEST_PREFIXES = new Set<BlackboardDigestPrefix>(['G', 'W', 'S', 'U']);
const VALID_SCOPE_TYPES = new Set<BlackboardDigestScopeType>(['global', 'workspace', 'group']);

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`Expected non-empty string for "${field}".`);
  return value.trim();
}

function validatePrefix(prefix: unknown): BlackboardDigestPrefix {
  if (typeof prefix !== 'string' || !VALID_DIGEST_PREFIXES.has(prefix as BlackboardDigestPrefix)) {
    throw new Error(`Invalid digest prefix "${String(prefix)}"; expected G, W, S, or U.`);
  }
  return prefix as BlackboardDigestPrefix;
}

function validateScopeType(scopeType: unknown): BlackboardDigestScopeType {
  if (typeof scopeType !== 'string' || !VALID_SCOPE_TYPES.has(scopeType as BlackboardDigestScopeType)) {
    throw new Error(`Invalid digest scopeType "${String(scopeType)}"; expected "global", "workspace", or "group".`);
  }
  return scopeType as BlackboardDigestScopeType;
}

function defaultPrefixForScope(scopeType: BlackboardDigestScopeType): BlackboardDigestPrefix {
  return scopeType === 'global' ? 'G' : scopeType === 'workspace' ? 'W' : 'S';
}

function inferPatchScope(keyId: string, explicit?: BlackboardDigestScopeType): BlackboardDigestScopeType {
  if (explicit !== undefined) return validateScopeType(explicit);
  return keyId.startsWith('G-') ? 'global' : keyId.startsWith('W-') ? 'workspace' : 'group';
}

function optTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function validateAddPatch(patch: Extract<BlackboardDigestPatch, { op: 'ADD' }>, ws?: string): BlackboardDigestPatch {
  const scopeType = validateScopeType(patch.scopeType);
  const content = requireNonEmptyString(patch.content, 'content');
  const prefix = patch.prefix !== undefined ? validatePrefix(patch.prefix) : undefined;
  const keyId = patch.keyId !== undefined ? requireNonEmptyString(patch.keyId, 'keyId') : undefined;
  return { op: 'ADD', scopeType, ...(keyId ? { keyId } : {}), ...(prefix ? { prefix } : {}), ...(ws ? { workspaceRoot: ws } : {}), content };
}

function validateSupersedePatch(patch: Extract<BlackboardDigestPatch, { op: 'SUPERSEDE' }>, ws?: string): BlackboardDigestPatch {
  const scopeType = patch.scopeType !== undefined ? validateScopeType(patch.scopeType) : undefined;
  const targetKeyId = requireNonEmptyString(patch.targetKeyId, 'targetKeyId');
  const newKeyId = patch.newKeyId !== undefined ? requireNonEmptyString(patch.newKeyId, 'newKeyId') : undefined;
  const content = requireNonEmptyString(patch.content, 'content');
  return { op: 'SUPERSEDE', ...(scopeType ? { scopeType } : {}), targetKeyId, ...(newKeyId ? { newKeyId } : {}), ...(ws ? { workspaceRoot: ws } : {}), content };
}

function validateRevokePatch(patch: Extract<BlackboardDigestPatch, { op: 'REVOKE' }>, ws?: string): BlackboardDigestPatch {
  const scopeType = patch.scopeType !== undefined ? validateScopeType(patch.scopeType) : undefined;
  const targetKeyId = requireNonEmptyString(patch.targetKeyId, 'targetKeyId');
  return { op: 'REVOKE', ...(scopeType ? { scopeType } : {}), targetKeyId, ...(ws ? { workspaceRoot: ws } : {}) };
}

function validatePatch(patch: BlackboardDigestPatch): BlackboardDigestPatch {
  if (!patch || typeof patch !== 'object') throw new Error('Digest patch must be an object.');
  const ws = optTrimmed(patch.workspaceRoot);
  if (patch.op === 'ADD') return validateAddPatch(patch, ws);
  if (patch.op === 'SUPERSEDE') return validateSupersedePatch(patch, ws);
  if (patch.op === 'REVOKE') return validateRevokePatch(patch, ws);
  throw new Error(`Unsupported digest patch op "${String((patch as { op?: unknown }).op)}".`);
}

function inferUpsertPrefix(
  prefix: BlackboardDigestPrefix | undefined,
  keyId: string | undefined,
): BlackboardDigestPrefix | undefined {
  const hasTypedKey = Boolean(keyId && /^[GWSU]-/.test(keyId));
  if (prefix && hasTypedKey && !keyId!.startsWith(`${prefix}-`)) {
    throw new Error(`Digest keyId "${keyId}" conflicts with prefix "${prefix}".`);
  }
  return prefix ?? (hasTypedKey ? (keyId![0] as BlackboardDigestPrefix) : undefined);
}

function resolveUpsertScope(
  explicitScope: unknown,
  inferredPrefix?: BlackboardDigestPrefix,
): BlackboardDigestScopeType {
  if (explicitScope !== undefined) return validateScopeType(explicitScope);
  if (inferredPrefix === 'G') return 'global';
  if (inferredPrefix === 'W') return 'workspace';
  return 'group';
}

function resolveUpsertPatch(input: { scopeType?: BlackboardDigestScopeType; keyId?: string; prefix?: BlackboardDigestPrefix; workspaceRoot?: string; content: string }): BlackboardDigestPatch {
  const content = requireNonEmptyString(input?.content, 'content');
  const keyId = input.keyId !== undefined ? requireNonEmptyString(input.keyId, 'keyId') : undefined;
  const prefix = input.prefix !== undefined ? validatePrefix(input.prefix) : undefined;
  const inferredPrefix = inferUpsertPrefix(prefix, keyId);
  const scopeType = resolveUpsertScope(input.scopeType, inferredPrefix);
  const ws = optTrimmed(input.workspaceRoot);
  return { op: 'ADD', scopeType, ...(keyId !== undefined ? { keyId } : {}), prefix: inferredPrefix ?? defaultPrefixForScope(scopeType), ...(ws ? { workspaceRoot: ws } : {}), content };
}

function normalizeWs(ws?: string | null): string | null {
  return ws && ws.trim() ? path.resolve(ws.trim()) : null;
}

function matchesExplicitScope(
  d: BlackboardDigestRecord,
  scopeType: BlackboardDigestScopeType,
  conversationId: string,
  ws: string | null,
): boolean {
  if (scopeType === 'global') return d.scopeType === 'global';
  if (scopeType === 'workspace') return Boolean(ws) && d.scopeType === 'workspace' && d.workspaceRoot === ws;
  return d.scopeType === 'group' && d.conversationId === conversationId;
}

function matchesCombinedScope(
  d: BlackboardDigestRecord,
  input: { conversationId: string; includeGlobal?: boolean; includeWorkspace?: boolean },
  ws: string | null,
): boolean {
  if (d.scopeType === 'global') return input.includeGlobal !== false;
  if (d.scopeType === 'workspace') return input.includeWorkspace !== false && Boolean(ws) && d.workspaceRoot === ws;
  return d.conversationId === input.conversationId;
}

export class InMemoryBlackboardReader implements BlackboardReader {
  readonly #entriesByConversation = new Map<string, BlackboardEntry[]>();
  readonly #digestsByKey = new Map<string, BlackboardDigestRecord>();
  readonly #leaseEpochs = new Map<string, number>();
  readonly #workspaceByConv = new Map<string, string>();
  readonly #affairsByConv = new Map<string, Map<string, InMemoryAffairRecord>>();

  setConversationWorkspace(conversationId: string, cwd: string): void {
    const norm = normalizeWs(cwd);
    if (norm) this.#workspaceByConv.set(conversationId, norm);
  }

  getConversationCwd(conversationId: string): string | null { return this.#workspaceByConv.get(conversationId) ?? null; }

  append(conversationId: string, entry: BlackboardEntry): void {
    const list = this.#entriesByConversation.get(conversationId) ?? [];
    list.push(entry);
    list.sort((a, b) => a.seq - b.seq);
    this.#entriesByConversation.set(conversationId, list);
  }

  async page(input: { conversationId: string; beforeSeq?: number; limit?: number; includeArchived?: boolean }): Promise<{ entries: BlackboardEntry[]; nextBeforeSeq?: number }> {
    const all = this.#entriesByConversation.get(input.conversationId) ?? [];
    const filtered = all.filter((e) => (input.includeArchived || !e.archived) && (input.beforeSeq === undefined || e.seq < input.beforeSeq));
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const sliced = filtered.slice(-limit);
    const nextBeforeSeq = filtered.length > sliced.length && sliced[0] ? sliced[0].seq : undefined;
    return { entries: sliced, ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}) };
  }

  async search(input: { conversationId: string; query: string; limit?: number; includeArchived?: boolean }): Promise<{ entries: BlackboardEntry[] }> {
    const q = input.query.trim().toLowerCase();
    const all = this.#entriesByConversation.get(input.conversationId) ?? [];
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const includeArchived = input.includeArchived ?? true;
    const matches = all.filter((e) => (includeArchived || !e.archived) && `${e.summary}\n${e.fact ?? ''}\n${e.content ?? ''}\n${e.authorId}\n${e.topic ?? ''}\n${e.affairId ?? ''}`.toLowerCase().includes(q));
    return { entries: matches.slice(-limit) };
  }

  async raw(input: { conversationId: string; entrySeq?: number; rawMessageId?: string }): Promise<BlackboardEntry | null> {
    const all = this.#entriesByConversation.get(input.conversationId) ?? [];
    if (typeof input.entrySeq === 'number') return all.find((e) => e.seq === input.entrySeq) ?? null;
    if (input.rawMessageId) return all.find((e) => e.rawMessageId === input.rawMessageId) ?? null;
    return null;
  }

  async listDigests(input: {
    conversationId: string;
    workspaceRoot?: string;
    scopeType?: BlackboardDigestScopeType;
    status?: BlackboardDigestStatus | 'all';
    includeGlobal?: boolean;
    includeWorkspace?: boolean;
  }): Promise<{ digests: BlackboardDigestRecord[] }> {
    const expectedStatus = input.status ?? 'active';
    const ws = normalizeWs(input.workspaceRoot) ?? this.#workspaceByConv.get(input.conversationId) ?? null;
    const digests = [...this.#digestsByKey.values()].filter((d) => {
      if (expectedStatus !== 'all' && d.status !== expectedStatus) return false;
      return input.scopeType
        ? matchesExplicitScope(d, input.scopeType, input.conversationId, ws)
        : matchesCombinedScope(d, input, ws);
    });
    digests.sort((a, b) => a.scopeType.localeCompare(b.scopeType) || a.keyId.localeCompare(b.keyId));
    return { digests };
  }

  async applyDigestPatches(input: {
    conversationId: string;
    patches: readonly BlackboardDigestPatch[];
  }): Promise<{ digests: BlackboardDigestRecord[] }> {
    const now = new Date().toISOString();
    const touched: BlackboardDigestRecord[] = [];
    for (const patch of input.patches) {
      const record = this.#applySinglePatch(input.conversationId, patch, now);
      if (record) touched.push(record);
    }
    return { digests: touched };
  }

  async compactAndLearn(input: { conversationId: string; force?: boolean }): Promise<BlackboardCompactResult> {
    const all = this.#entriesByConversation.get(input.conversationId) ?? [];
    const unarchived = all.filter((entry) => !entry.archived);
    const currentEpoch = this.#leaseEpochs.get(input.conversationId) ?? 0;
    if ((!input.force && unarchived.length < COMPACT_HIGH_WATERMARK) || unarchived.length === 0) {
      return { compacted: false, unarchivedCount: unarchived.length, foldedCount: 0, keptCount: unarchived.length, archivedEntryIds: [], patches: [], newLeaseEpoch: currentEpoch };
    }
    const entriesToFold = unarchived.slice(0, Math.min(COMPACT_FOLD_COUNT, unarchived.length));
    const patches = await this.#buildCompactPatches(input.conversationId, entriesToFold);
    if (patches.length > 0) await this.applyDigestPatches({ conversationId: input.conversationId, patches });
    for (const entry of entriesToFold) entry.archived = true;
    const newLeaseEpoch = currentEpoch + 1;
    this.#leaseEpochs.set(input.conversationId, newLeaseEpoch);
    return {
      compacted: true, unarchivedCount: unarchived.length, foldedCount: entriesToFold.length,
      keptCount: unarchived.length - entriesToFold.length, archivedEntryIds: entriesToFold.map((e) => `E-${e.seq}`), patches, newLeaseEpoch,
    };
  }

  async readFiltered(input: BoardReadInput & { defaultConversationId: string }): Promise<Record<string, unknown>> {
    const targetConvId = this.#resolveFilteredConvId(input);
    const limit = input.entryLimit && input.entryLimit > 0 ? Math.min(input.entryLimit, 100) : 20;
    const { entries } = await this.page({ conversationId: targetConvId, limit });
    const { digests } = await this.listDigests({ conversationId: targetConvId, ...(input.cwd ? { workspaceRoot: input.cwd } : {}) });
    const convCwd = this.#workspaceByConv.get(targetConvId);
    const boardRevision = [...(this.#affairsByConv.get(targetConvId)?.values() ?? [])].reduce((sum, a) => sum + a.revision, 0);
    const payload: Record<string, unknown> = {
      conversationId: targetConvId, ...(convCwd ? { cwd: convCwd } : {}),
      leaseEpoch: this.#leaseEpochs.get(targetConvId) ?? 0, boardRevision, updatedAt: new Date().toISOString(),
      digests: {
        global: digests.filter((d) => d.scopeType === 'global'),
        workspace: digests.filter((d) => d.scopeType === 'workspace'),
        group: digests.filter((d) => d.scopeType === 'group'),
      },
      entries: entries.map((e) => mapInMemoryEntry(e as unknown as Record<string, unknown>)),
      affairs: getInMemoryAffairsSnapshot(this.#affairsByConv, targetConvId),
    };
    return projectBoardPayload(payload, input);
  }

  async patchAffairs(conversationId: string, patches: readonly BoardAffairPatchInput[]) {
    return applyInMemoryAffairPatches(this.#affairsByConv, conversationId, patches);
  }

  #resolveFilteredConvId(input: BoardReadInput & { defaultConversationId: string }): string {
    if (input.conversationId?.trim()) {
      const needle = input.conversationId.trim();
      const known = new Set([...this.#entriesByConversation.keys(), ...this.#workspaceByConv.keys(), ...this.#affairsByConv.keys(), ...this.#leaseEpochs.keys()]);
      if (known.has(needle)) return needle;
      const matches = [...known].filter((id) => id.startsWith(needle));
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) throw new Error(`Ambiguous conversationId prefix "${needle}".`);
      return needle;
    }
    if (input.cwd?.trim()) {
      const norm = normalizeWs(input.cwd);
      for (const [cid, ws] of this.#workspaceByConv.entries()) if (ws === norm) return cid;
      throw new Error(`No conversation found for cwd: ${input.cwd}`);
    }
    return input.defaultConversationId;
  }

  async #buildCompactPatches(conversationId: string, entriesToFold: readonly BlackboardEntry[]): Promise<BlackboardDigestPatch[]> {
    const firstSeq = entriesToFold[0]?.seq ?? 0;
    const lastSeq = entriesToFold[entriesToFold.length - 1]?.seq ?? 0;
    const actors = Array.from(new Set(entriesToFold.map((entry) => entry.authorId))).join(',');
    const content = `Folded E-${firstSeq}..E-${lastSeq} (${entriesToFold.length} turns by ${actors})`;
    const { digests } = await this.listDigests({ conversationId, scopeType: 'group', status: 'active', includeGlobal: false });
    const existingState = digests.find((digest) => digest.keyId.startsWith('S-'));
    return existingState
      ? [{ op: 'SUPERSEDE', scopeType: 'group', targetKeyId: existingState.keyId, content }]
      : [{ op: 'ADD', scopeType: 'group', prefix: 'S', content }];
  }

  #digestMapKey(scopeType: BlackboardDigestScopeType, targetKey: string | null, keyId: string): string {
    return `${scopeType}:${scopeType === 'global' ? '' : (targetKey ?? '')}:${keyId}`;
  }

  #nextDigestKeyId(scopeType: BlackboardDigestScopeType, convId: string | null, wsRoot: string | null, prefix: BlackboardDigestPrefix): string {
    let maxNum = 0;
    for (const d of this.#digestsByKey.values()) {
      if (d.scopeType !== scopeType) continue;
      if (scopeType === 'group' && d.conversationId !== convId) continue;
      if (scopeType === 'workspace' && d.workspaceRoot !== wsRoot) continue;
      if (!d.keyId.startsWith(`${prefix}-`)) continue;
      const match = d.keyId.match(/^[GWSU]-(\d+)$/);
      if (match) maxNum = Math.max(maxNum, Number(match[1]));
    }
    return `${prefix}-${maxNum + 1}`;
  }

  #upsertDigest(scopeType: BlackboardDigestScopeType, convId: string | null, wsRoot: string | null, keyId: string, content: string, now: string): BlackboardDigestRecord {
    const scopedConvId = scopeType === 'group' ? convId : null;
    const scopedWsRoot = scopeType === 'workspace' ? wsRoot : null;
    const mapKey = this.#digestMapKey(scopeType, scopedWsRoot ?? scopedConvId, keyId);
    const existing = this.#digestsByKey.get(mapKey);
    const record: BlackboardDigestRecord = {
      id: existing?.id ?? `bb_d_${crypto.randomUUID()}`,
      scopeType, conversationId: scopedConvId, workspaceRoot: scopedWsRoot, keyId, content, status: 'active', supersededBy: null, updatedAt: now,
    };
    this.#digestsByKey.set(mapKey, record);
    return record;
  }

  #resolveScopeTarget(conversationId: string, requestedScope: BlackboardDigestScopeType, explicitWs?: string | null): { scopeType: BlackboardDigestScopeType; convId: string | null; wsRoot: string | null } {
    if (requestedScope === 'global') return { scopeType: 'global', convId: null, wsRoot: null };
    if (requestedScope === 'workspace') {
      const ws = normalizeWs(explicitWs) ?? this.#workspaceByConv.get(conversationId) ?? null;
      return ws ? { scopeType: 'workspace', convId: null, wsRoot: ws } : { scopeType: 'group', convId: conversationId, wsRoot: null };
    }
    return { scopeType: 'group', convId: conversationId, wsRoot: null };
  }

  #applyAddPatch(conversationId: string, patch: Extract<BlackboardDigestPatch, { op: 'ADD' }>, now: string): BlackboardDigestRecord {
    const requestedScope: BlackboardDigestScopeType = patch.keyId?.startsWith('W-') ? 'workspace' : patch.scopeType;
    const target = this.#resolveScopeTarget(conversationId, requestedScope, patch.workspaceRoot);
    const prefix = patch.prefix ?? defaultPrefixForScope(target.scopeType);
    const keyId = patch.keyId ?? this.#nextDigestKeyId(target.scopeType, target.convId, target.wsRoot, prefix);
    return this.#upsertDigest(target.scopeType, target.convId, target.wsRoot, keyId, patch.content, now);
  }

  #applySinglePatch(conversationId: string, patch: BlackboardDigestPatch, now: string): BlackboardDigestRecord | undefined {
    if (patch.op === 'ADD') return this.#applyAddPatch(conversationId, patch, now);
    const target = this.#resolveScopeTarget(conversationId, inferPatchScope(patch.targetKeyId, patch.scopeType), patch.workspaceRoot);
    const targetMapKey = this.#digestMapKey(target.scopeType, target.wsRoot ?? target.convId, patch.targetKeyId);
    const existing = this.#digestsByKey.get(targetMapKey);
    if (patch.op === 'REVOKE') {
      if (!existing) return undefined;
      const revoked: BlackboardDigestRecord = { ...existing, status: 'revoked', updatedAt: now };
      this.#digestsByKey.set(targetMapKey, revoked);
      return revoked;
    }
    const prefixMatch = patch.targetKeyId.match(/^([GWSU])-/);
    const prefix = (prefixMatch?.[1] as BlackboardDigestPrefix | undefined) ?? defaultPrefixForScope(target.scopeType);
    const newKeyId = patch.newKeyId ?? this.#nextDigestKeyId(target.scopeType, target.convId, target.wsRoot, prefix);
    if (existing) this.#digestsByKey.set(targetMapKey, { ...existing, status: 'superseded', supersededBy: newKeyId, updatedAt: now });
    return this.#upsertDigest(target.scopeType, target.convId, target.wsRoot, newKeyId, patch.content, now);
  }
}

function requireReader(blackboard?: BlackboardReader): BlackboardReader {
  if (!blackboard) throw new Error('Group Blackboard reader is not configured for this session.');
  return blackboard;
}

function requireMethod<K extends 'listDigests' | 'applyDigestPatches' | 'compactAndLearn'>(blackboard: BlackboardReader | undefined, methodName: K): NonNullable<BlackboardReader[K]> {
  const reader = requireReader(blackboard);
  const fn = reader[methodName];
  if (typeof fn !== 'function') throw new Error(`Group Blackboard reader does not support "${methodName}" in this session.`);
  return fn.bind(reader) as NonNullable<BlackboardReader[K]>;
}

export function createCodemodeBoardTools(conversationId: string, blackboard?: BlackboardReader, options?: CreateBoardToolsOptions): CodemodeBoardTools & Required<CodemodeBoardReadTools> {
  return {
    ...createBoardReadAndAffairsTools(conversationId, blackboard, options),
    async board_page(input = {}) { assertPlainObjectInput('board_page', input, { allowUndefined: true }); return requireReader(blackboard).page({ conversationId, beforeSeq: input.beforeSeq, limit: input.limit, includeArchived: input.includeArchived }); },
    async board_search(input) { assertPlainObjectInput('board_search', input); return requireReader(blackboard).search({ conversationId, query: input.query, limit: input.limit, includeArchived: input.includeArchived }); },
    async board_raw(input) {
      assertPlainObjectInput('board_raw', input);
      const hasSeq = typeof input?.entrySeq === 'number' && Number.isFinite(input.entrySeq);
      const rawMessageId = typeof input?.rawMessageId === 'string' && input.rawMessageId.trim().length > 0 ? input.rawMessageId.trim() : undefined;
      if (!hasSeq && !rawMessageId) throw new Error('board_raw requires "entrySeq" or "rawMessageId".');
      return requireReader(blackboard).raw({ conversationId, ...(hasSeq ? { entrySeq: input.entrySeq } : {}), ...(rawMessageId ? { rawMessageId } : {}) });
    },
    async board_digests(input = {}) {
      assertPlainObjectInput('board_digests', input, { allowUndefined: true });
      return requireMethod(blackboard, 'listDigests')({ conversationId, workspaceRoot: input.workspaceRoot, scopeType: input.scopeType, status: input.status, includeGlobal: input.includeGlobal, includeWorkspace: input.includeWorkspace });
    },
    async board_digest_upsert(input) {
      assertPlainObjectInput('board_digest_upsert', input);
      const { digests } = await requireMethod(blackboard, 'applyDigestPatches')({ conversationId, patches: [resolveUpsertPatch(input)] });
      if (!digests[0]) throw new Error('Blackboard digest upsert did not produce a digest record.');
      return { digest: digests[0], digests };
    },
    async board_digest_patch(input) {
      const applyDigestPatches = requireMethod(blackboard, 'applyDigestPatches');
      guardBoardDigestPatchInput(input);
      if (!Array.isArray(input.patches) || input.patches.length === 0) throw new Error('board_digest_patch requires a non-empty "patches" array.');
      return applyDigestPatches({ conversationId, patches: input.patches.map(validatePatch) });
    },
    async board_compact(input = {}) { assertPlainObjectInput('board_compact', input, { allowUndefined: true }); return requireMethod(blackboard, 'compactAndLearn')({ conversationId, force: input.force }); },
    async peer_activity(input = {}) {
      assertPlainObjectInput('peer_activity', input, { allowUndefined: true });
      if (!blackboard || typeof blackboard.peerActivity !== 'function') return { items: [] };
      const q = input ?? {};
      const items = await blackboard.peerActivity({ ...(q.cwd !== undefined ? { cwd: q.cwd } : {}), ...(q.partnerId !== undefined ? { partnerId: q.partnerId } : {}), excludeConversationId: q.excludeConversationId ?? conversationId, ...(q.limit !== undefined ? { limit: q.limit } : {}) });
      return { items: [...items] };
    },
  };
}
