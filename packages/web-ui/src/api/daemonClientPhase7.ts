/**
 * Purpose: Phase 7 HTTP REST client methods for Workspace Capabilities CRUD, Local Scan/Import, and Group Blackboard.
 * Context: Split out to keep daemonClient.ts concise while exposing typed Phase 7 endpoints on ConnectedDaemonClient.
 * Exports/Usage: Import Phase7DaemonClientMethods, Phase7OptionalClientMethods, and buildPhase7Methods.
 * Prerequisites: ../types/index.ts.
 */
import {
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
  type HarnessId,
  type ImportLocalCapabilitiesInput,
  type ImportLocalCapabilitiesResult,
  type MemberRole,
  type PatchBlackboardDigestInput,
  type UpsertCapabilityMcpInput,
  type UpsertCapabilitySkillInput,
} from '../types/index.ts';

export { normalizeBlackboardSnapshot };

export interface Phase7OptionalClientMethods {
  getCapabilities?(): Promise<CapabilitiesSnapshot>;
  createCapabilitySkill?(input: UpsertCapabilitySkillInput): Promise<CapabilitySkillRecord>;
  updateCapabilitySkill?(id: string, input: Partial<UpsertCapabilitySkillInput>): Promise<CapabilitySkillRecord>;
  deleteCapabilitySkill?(id: string): Promise<{ deleted: boolean }>;
  createCapabilityMcp?(input: UpsertCapabilityMcpInput): Promise<CapabilityMcpServerRecord>;
  updateCapabilityMcp?(name: string, input: Partial<UpsertCapabilityMcpInput>): Promise<CapabilityMcpServerRecord>;
  deleteCapabilityMcp?(name: string): Promise<{ deleted: boolean }>;
  importLocalCapabilities?(input?: ImportLocalCapabilitiesInput): Promise<ImportLocalCapabilitiesResult>;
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

export interface Phase7DaemonClientMethods {
  getCapabilities(): Promise<CapabilitiesSnapshot>;
  createCapabilitySkill(input: UpsertCapabilitySkillInput): Promise<CapabilitySkillRecord>;
  updateCapabilitySkill(id: string, input: Partial<UpsertCapabilitySkillInput>): Promise<CapabilitySkillRecord>;
  deleteCapabilitySkill(id: string): Promise<{ deleted: boolean }>;
  createCapabilityMcp(input: UpsertCapabilityMcpInput): Promise<CapabilityMcpServerRecord>;
  updateCapabilityMcp(name: string, input: Partial<UpsertCapabilityMcpInput>): Promise<CapabilityMcpServerRecord>;
  deleteCapabilityMcp(name: string): Promise<{ deleted: boolean }>;
  importLocalCapabilities(input?: ImportLocalCapabilitiesInput): Promise<ImportLocalCapabilitiesResult>;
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

function normalizeBlackboardDigestResponse(
  conversationId: string,
  raw: unknown,
  match: { keyId: string; scopeType?: BlackboardScopeType; content?: string },
): BlackboardDigestRecord {
  const pickFromList = (list: readonly BlackboardDigestRecord[]): BlackboardDigestRecord | undefined =>
    list.find((d) => d.keyId === match.keyId && (!match.scopeType || d.scopeType === match.scopeType)) ??
    list.find((d) => d.keyId === match.keyId) ??
    list[0];

  if (Array.isArray(raw)) {
    const picked = pickFromList(raw as BlackboardDigestRecord[]);
    if (picked) return picked;
  } else if (raw && typeof raw === 'object' && 'digests' in raw) {
    const picked = pickFromList(normalizeBlackboardSnapshot(conversationId, raw).digests);
    if (picked) return picked;
  } else if (raw && typeof raw === 'object' && 'keyId' in raw) {
    return raw as BlackboardDigestRecord;
  }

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

function buildCapabilityMethods(get: GetFn, send: SendFn) {
  return {
    getCapabilities: () => get<CapabilitiesSnapshot>('/api/capabilities'),
    createCapabilitySkill: (input: UpsertCapabilitySkillInput) =>
      send<CapabilitySkillRecord>('POST', '/api/capabilities/skills', input),
    updateCapabilitySkill: (id: string, input: Partial<UpsertCapabilitySkillInput>) =>
      send<CapabilitySkillRecord>('PUT', `/api/capabilities/skills/${encodeURIComponent(id)}`, input),
    deleteCapabilitySkill: (id: string) =>
      send<{ deleted: boolean }>('DELETE', `/api/capabilities/skills/${encodeURIComponent(id)}`),
    createCapabilityMcp: (input: UpsertCapabilityMcpInput) =>
      send<CapabilityMcpServerRecord>('POST', '/api/capabilities/mcp', input),
    updateCapabilityMcp: (name: string, input: Partial<UpsertCapabilityMcpInput>) =>
      send<CapabilityMcpServerRecord>('PUT', `/api/capabilities/mcp/${encodeURIComponent(name)}`, input),
    deleteCapabilityMcp: (name: string) =>
      send<{ deleted: boolean }>('DELETE', `/api/capabilities/mcp/${encodeURIComponent(name)}`),
    importLocalCapabilities: (input?: ImportLocalCapabilitiesInput) =>
      send<ImportLocalCapabilitiesResult>('POST', '/api/capabilities/import-local', input ?? {}),
  };
}

function buildBlackboardMethods(get: GetFn, send: SendFn) {
  return {
    getConversationBlackboard: async (conversationId: string) =>
      normalizeBlackboardSnapshot(
        conversationId,
        await get<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/blackboard`),
      ),
    listBlackboardEntries: (conversationId: string, params?: { beforeSeq?: number; limit?: number; includeArchived?: boolean }) =>
      get<BlackboardEntriesPage>(
        `/api/conversations/${encodeURIComponent(conversationId)}/blackboard/entries${buildEntriesQuery(params)}`,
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
    addConversationMember: (conversationId, input) =>
      send<ConversationRecord>('POST', `/api/conversations/${encodeURIComponent(conversationId)}/members`, input),
  };
}
