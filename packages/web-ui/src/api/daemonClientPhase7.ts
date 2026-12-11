/**
 * Purpose: Phase 7 HTTP REST client methods for Workspace Capabilities CRUD, Local Scan/Import, and Group Blackboard.
 * Context: Split out to keep daemonClient.ts concise while exposing typed Phase 7 endpoints on ConnectedDaemonClient.
 * Exports/Usage: Import Phase7DaemonClientMethods, Phase7OptionalClientMethods, and buildPhase7Methods.
 * Prerequisites: ../types/index.ts.
 */
import {
  normalizeBlackboardEntriesPage,
  normalizeBlackboardSnapshot,
  type AddBlackboardDigestInput,
  type BlackboardDigestRecord,
  type BlackboardEntriesPage,
  type BlackboardScopeType,
  type BlackboardSnapshot,
  type CapabilitiesSnapshot,
  type CapabilityMcpServerRecord,
  type CapabilitySkillRecord,
  type CompactBlackboardResult,
  type ConversationRecord,
  type DiscoveredSkillSummary,
  type HarnessId,
  type ImportDiscoveredSkillInput,
  type ImportLocalCapabilitiesInput,
  type ImportLocalCapabilitiesResult,
  type MemberRole,
  type PatchBlackboardDigestInput,
  type SkillPoolKind,
  type SkillSyncUpdateResult,
  type SkillUpdatesSnapshot,
  type UpsertCapabilityMcpInput,
  type UpsertCapabilitySkillInput,
} from '../types/index.ts';

import {
  buildGroupSettingsMethods,
  unwrapConversationPayload,
  type GroupSettingsDaemonClientMethods,
  type GroupSettingsOptionalClientMethods,
} from './daemonClientGroupSettings.ts';

export { normalizeBlackboardSnapshot };

export interface Phase7OptionalClientMethods extends GroupSettingsOptionalClientMethods {
  getCapabilities?(): Promise<CapabilitiesSnapshot>;
  createCapabilitySkill?(input: UpsertCapabilitySkillInput): Promise<CapabilitySkillRecord>;
  updateCapabilitySkill?(id: string, input: Partial<UpsertCapabilitySkillInput>): Promise<CapabilitySkillRecord>;
  deleteCapabilitySkill?(id: string, pool?: SkillPoolKind): Promise<{ deleted: boolean }>;
  createCapabilityMcp?(input: UpsertCapabilityMcpInput): Promise<CapabilityMcpServerRecord>;
  updateCapabilityMcp?(name: string, input: Partial<UpsertCapabilityMcpInput>): Promise<CapabilityMcpServerRecord>;
  deleteCapabilityMcp?(name: string): Promise<{ deleted: boolean }>;
  importLocalCapabilities?(input?: ImportLocalCapabilitiesInput): Promise<ImportLocalCapabilitiesResult>;
  getDiscoveredSkills?(params?: { cwd?: string; partnerId?: string }): Promise<DiscoveredSkillSummary[]>;
  importDiscoveredSkill?(input: ImportDiscoveredSkillInput): Promise<CapabilitySkillRecord>;
  getSkillUpdates?(force?: boolean): Promise<SkillUpdatesSnapshot>;
  syncSkillUpdate?(id: string): Promise<SkillSyncUpdateResult>;
  getConversationBlackboard?(conversationId: string): Promise<BlackboardSnapshot>;
  listBlackboardEntries?(
    conversationId: string,
    params?: { beforeSeq?: number; limit?: number; includeArchived?: boolean },
  ): Promise<BlackboardEntriesPage>;
  addBlackboardDigest?(conversationId: string, input: AddBlackboardDigestInput): Promise<BlackboardDigestRecord>;
  patchBlackboardDigest?(
    conversationId: string,
    keyId: string,
    input: PatchBlackboardDigestInput,
  ): Promise<BlackboardDigestRecord>;
  compactBlackboard?(conversationId: string): Promise<CompactBlackboardResult>;
  addConversationMember?(
    conversationId: string,
    input: { partnerId: string; harness?: HarnessId; role?: MemberRole },
  ): Promise<ConversationRecord>;
}

export interface Phase7DaemonClientMethods extends GroupSettingsDaemonClientMethods {
  getCapabilities(): Promise<CapabilitiesSnapshot>;
  createCapabilitySkill(input: UpsertCapabilitySkillInput): Promise<CapabilitySkillRecord>;
  updateCapabilitySkill(id: string, input: Partial<UpsertCapabilitySkillInput>): Promise<CapabilitySkillRecord>;
  deleteCapabilitySkill(id: string, pool?: SkillPoolKind): Promise<{ deleted: boolean }>;
  createCapabilityMcp(input: UpsertCapabilityMcpInput): Promise<CapabilityMcpServerRecord>;
  updateCapabilityMcp(name: string, input: Partial<UpsertCapabilityMcpInput>): Promise<CapabilityMcpServerRecord>;
  deleteCapabilityMcp(name: string): Promise<{ deleted: boolean }>;
  importLocalCapabilities(input?: ImportLocalCapabilitiesInput): Promise<ImportLocalCapabilitiesResult>;
  getDiscoveredSkills(params?: { cwd?: string; partnerId?: string }): Promise<DiscoveredSkillSummary[]>;
  importDiscoveredSkill(input: ImportDiscoveredSkillInput): Promise<CapabilitySkillRecord>;
  getSkillUpdates(force?: boolean): Promise<SkillUpdatesSnapshot>;
  syncSkillUpdate(id: string): Promise<SkillSyncUpdateResult>;
  getConversationBlackboard(conversationId: string): Promise<BlackboardSnapshot>;
  listBlackboardEntries(
    conversationId: string,
    params?: { beforeSeq?: number; limit?: number; includeArchived?: boolean },
  ): Promise<BlackboardEntriesPage>;
  addBlackboardDigest(conversationId: string, input: AddBlackboardDigestInput): Promise<BlackboardDigestRecord>;
  patchBlackboardDigest(
    conversationId: string,
    keyId: string,
    input: PatchBlackboardDigestInput,
  ): Promise<BlackboardDigestRecord>;
  compactBlackboard(conversationId: string): Promise<CompactBlackboardResult>;
  addConversationMember(
    conversationId: string,
    input: { partnerId: string; harness?: HarnessId; role?: MemberRole },
  ): Promise<ConversationRecord>;
}

type GetFn = <T>(path: string) => Promise<T>;
type SendFn = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

function buildEntriesQuery(params?: {
  beforeSeq?: number;
  limit?: number;
  includeArchived?: boolean;
}): string {
  if (!params) return '';
  const search = new URLSearchParams();
  if (typeof params.beforeSeq === 'number') search.set('beforeSeq', String(params.beforeSeq));
  if (typeof params.limit === 'number') search.set('limit', String(params.limit));
  if (typeof params.includeArchived === 'boolean') search.set('includeArchived', String(params.includeArchived));
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

function pickDigestFromList(
  list: readonly BlackboardDigestRecord[],
  keyId: string,
  scopeType?: BlackboardScopeType,
): BlackboardDigestRecord | undefined {
  return (
    list.find((d) => d.keyId === keyId && (!scopeType || d.scopeType === scopeType)) ??
    list.find((d) => d.keyId === keyId) ??
    list[0]
  );
}

function resolveDigestCandidate(
  conversationId: string,
  raw: unknown,
  match: { keyId: string; scopeType?: BlackboardScopeType },
): BlackboardDigestRecord | undefined {
  if (Array.isArray(raw)) {
    return pickDigestFromList(raw as BlackboardDigestRecord[], match.keyId, match.scopeType);
  }
  if (!raw || typeof raw !== 'object') return undefined;
  if ('digests' in raw) {
    return pickDigestFromList(normalizeBlackboardSnapshot(conversationId, raw).digests, match.keyId, match.scopeType);
  }
  return 'keyId' in raw ? (raw as BlackboardDigestRecord) : undefined;
}

function normalizeBlackboardDigestResponse(
  conversationId: string,
  raw: unknown,
  match: { keyId: string; scopeType?: BlackboardScopeType; content?: string },
): BlackboardDigestRecord {
  const resolved = resolveDigestCandidate(conversationId, raw, match);
  if (resolved) return resolved;
  return {
    keyId: match.keyId,
    scopeType: match.scopeType ?? 'group',
    content: match.content ?? '',
    status: 'active',
    updatedAt: new Date().toISOString(),
  };
}

function normalizeCompactBlackboardResponse(
  conversationId: string,
  raw: Record<string, unknown>,
): CompactBlackboardResult {
  const archivedCount =
    typeof raw.archivedCount === 'number'
      ? raw.archivedCount
      : typeof raw.foldedCount === 'number'
        ? raw.foldedCount
        : Array.isArray(raw.archivedEntryIds)
          ? raw.archivedEntryIds.length
          : 0;
  const leaseEpoch =
    typeof raw.leaseEpoch === 'number' ? raw.leaseEpoch : typeof raw.newLeaseEpoch === 'number' ? raw.newLeaseEpoch : 0;
  const snapshotSource = raw.snapshot ?? ('digests' in raw ? raw : undefined);
  const snapshot = snapshotSource ? normalizeBlackboardSnapshot(conversationId, snapshotSource) : undefined;
  return { archivedCount, leaseEpoch, ...(snapshot ? { snapshot } : {}) };
}

function buildDiscoveredSkillsQuery(params?: { cwd?: string; partnerId?: string }): string {
  if (!params) return '';
  const search = new URLSearchParams();
  if (params.cwd?.trim()) search.set('cwd', params.cwd.trim());
  if (params.partnerId?.trim()) search.set('partnerId', params.partnerId.trim());
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

function normalizeSkillRecord(raw: CapabilitySkillRecord, fallbackPool: SkillPoolKind): CapabilitySkillRecord {
  const pool: SkillPoolKind = raw.pool === 'bot' || raw.pool === 'global' ? raw.pool : fallbackPool;
  return { ...raw, pool };
}

export function normalizeCapabilitiesSnapshot(raw: unknown): CapabilitiesSnapshot {
  if (!raw || typeof raw !== 'object') return { skills: [], botSkills: [], mcpServers: [] };
  const obj = raw as Record<string, unknown>;
  const rawSkills = Array.isArray(obj.skills) ? (obj.skills as CapabilitySkillRecord[]) : [];
  const rawBotSkills = Array.isArray(obj.botSkills) ? (obj.botSkills as CapabilitySkillRecord[]) : [];
  const globalSkills: CapabilitySkillRecord[] = [];
  const botMap = new Map<string, CapabilitySkillRecord>();
  for (const item of rawSkills) {
    if (!item || typeof item !== 'object') continue;
    if (item.pool === 'bot') botMap.set(item.id, normalizeSkillRecord(item, 'bot'));
    else globalSkills.push(normalizeSkillRecord(item, 'global'));
  }
  for (const item of rawBotSkills) {
    if (item && typeof item === 'object') botMap.set(item.id, normalizeSkillRecord(item, 'bot'));
  }
  const mcpServers = Array.isArray(obj.mcpServers) ? (obj.mcpServers as CapabilityMcpServerRecord[]) : [];
  return { skills: globalSkills, botSkills: Array.from(botMap.values()), mcpServers };
}

function normalizeDiscoveredSkillItem(item: DiscoveredSkillSummary): DiscoveredSkillSummary {
  if (item.pool === 'bot' || item.pool === 'global') return item;
  if (item.source === 'bot-pool') return { ...item, pool: 'bot' };
  if (item.source === 'mbot') return { ...item, pool: 'global' };
  return item;
}

function unwrapDiscoveredSkills(raw: unknown): DiscoveredSkillSummary[] {
  const list = Array.isArray(raw)
    ? (raw as DiscoveredSkillSummary[])
    : raw && typeof raw === 'object' && 'items' in raw && Array.isArray((raw as { items?: unknown }).items)
      ? (raw as { items: DiscoveredSkillSummary[] }).items
      : [];
  return list.map(normalizeDiscoveredSkillItem);
}

function unwrapImportedSkill(raw: unknown): CapabilitySkillRecord {
  if (raw && typeof raw === 'object' && 'skill' in raw) {
    return (raw as { skill: CapabilitySkillRecord }).skill;
  }
  return raw as CapabilitySkillRecord;
}

function buildCapabilityMethods(get: GetFn, send: SendFn) {
  return {
    getCapabilities: async () => normalizeCapabilitiesSnapshot(await get<unknown>('/api/capabilities')),
    createCapabilitySkill: (input: UpsertCapabilitySkillInput) =>
      send<CapabilitySkillRecord>('POST', '/api/capabilities/skills', input),
    updateCapabilitySkill: (id: string, input: Partial<UpsertCapabilitySkillInput>) =>
      send<CapabilitySkillRecord>('PUT', `/api/capabilities/skills/${encodeURIComponent(id)}`, input),
    deleteCapabilitySkill: (id: string, pool?: SkillPoolKind) =>
      send<{ deleted: boolean }>(
        'DELETE',
        `/api/capabilities/skills/${encodeURIComponent(id)}${pool ? `?pool=${encodeURIComponent(pool)}` : ''}`,
      ),
    createCapabilityMcp: (input: UpsertCapabilityMcpInput) =>
      send<CapabilityMcpServerRecord>('POST', '/api/capabilities/mcp', input),
    updateCapabilityMcp: (name: string, input: Partial<UpsertCapabilityMcpInput>) =>
      send<CapabilityMcpServerRecord>('PUT', `/api/capabilities/mcp/${encodeURIComponent(name)}`, input),
    deleteCapabilityMcp: (name: string) =>
      send<{ deleted: boolean }>('DELETE', `/api/capabilities/mcp/${encodeURIComponent(name)}`),
    importLocalCapabilities: (input?: ImportLocalCapabilitiesInput) =>
      send<ImportLocalCapabilitiesResult>('POST', '/api/capabilities/import-local', input ?? {}),
    getDiscoveredSkills: async (params?: { cwd?: string; partnerId?: string }) =>
      unwrapDiscoveredSkills(await get<unknown>(`/api/capabilities/skills${buildDiscoveredSkillsQuery(params)}`)),
    importDiscoveredSkill: async (input: ImportDiscoveredSkillInput) =>
      unwrapImportedSkill(await send<unknown>('POST', '/api/capabilities/skills/import', input)),
    getSkillUpdates: (force = false) =>
      get<SkillUpdatesSnapshot>(`/api/capabilities/skills/updates${force ? '?force=1' : ''}`),
    syncSkillUpdate: (id: string) =>
      send<SkillSyncUpdateResult>('POST', `/api/capabilities/skills/${encodeURIComponent(id)}/sync-update`, {}),
  };
}

function buildBlackboardMethods(get: GetFn, send: SendFn) {
  return {
    getConversationBlackboard: async (conversationId: string) =>
      normalizeBlackboardSnapshot(
        conversationId,
        await get<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/blackboard`),
      ),
    listBlackboardEntries: async (conversationId: string, params?: { beforeSeq?: number; limit?: number; includeArchived?: boolean }) =>
      normalizeBlackboardEntriesPage(
        await get<unknown>(
          `/api/conversations/${encodeURIComponent(conversationId)}/blackboard/entries${buildEntriesQuery(params)}`,
        ),
      ),
    addBlackboardDigest: async (conversationId: string, input: AddBlackboardDigestInput) => {
      const raw = await send<unknown>('POST', `/api/conversations/${encodeURIComponent(conversationId)}/blackboard/digests`, input);
      return normalizeBlackboardDigestResponse(conversationId, raw, { keyId: input.keyId, scopeType: input.scopeType, content: input.content });
    },
    patchBlackboardDigest: async (conversationId: string, keyId: string, input: PatchBlackboardDigestInput) => {
      const raw = await send<unknown>(
        'PATCH',
        `/api/conversations/${encodeURIComponent(conversationId)}/blackboard/digests/${encodeURIComponent(keyId)}`,
        input,
      );
      return normalizeBlackboardDigestResponse(conversationId, raw, { keyId, scopeType: input.scopeType, content: input.content });
    },
    compactBlackboard: async (conversationId: string) =>
      normalizeCompactBlackboardResponse(
        conversationId,
        await send<Record<string, unknown>>('POST', `/api/conversations/${encodeURIComponent(conversationId)}/blackboard/compact`, {}),
      ),
  };
}

export function buildPhase7Methods(get: GetFn, send: SendFn): Phase7DaemonClientMethods {
  return {
    ...buildCapabilityMethods(get, send),
    ...buildBlackboardMethods(get, send),
    ...buildGroupSettingsMethods(send),
    addConversationMember: async (conversationId, input) =>
      unwrapConversationPayload(
        await send<unknown>('POST', `/api/conversations/${encodeURIComponent(conversationId)}/members`, input),
      ),
  };
}
