/**
 * Purpose: Frozen Phase 7 contracts for Workspace Capabilities (.mbot/skills, mcp.json), Partner Grants, and Group Blackboard.
 * Context: Mirrors Wave 1/2 daemon-server HTTP endpoints and supports unified Group + solo-Group rendering.
 * Exports/Usage: Re-exported via src/types/index.ts for daemonClientPhase7, daemonStorePhase7, Hub, and Blackboard UI.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export interface PartnerSkillGrant {
  readonly enabled: boolean;
  readonly pinned?: boolean;
}

export interface CapabilitySkillRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly contentSha256: string;
  readonly resourceFiles: readonly string[];
  readonly content?: string;
}

export interface CapabilityMcpServerRecord {
  readonly name: string;
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly warmup?: boolean;
}

export interface CapabilitiesSnapshot {
  readonly skills: readonly CapabilitySkillRecord[];
  readonly mcpServers: readonly CapabilityMcpServerRecord[];
}

export interface UpsertCapabilitySkillInput {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content?: string;
  readonly resourceFiles?: readonly string[];
}

export interface UpsertCapabilityMcpInput {
  readonly name: string;
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly cwd?: string;
  readonly warmup?: boolean;
}

export interface ImportLocalCapabilitiesInput {
  readonly dryRun?: boolean;
  readonly skillIds?: readonly string[];
  readonly mcpNames?: readonly string[];
}

export interface ImportLocalCapabilitiesResult {
  readonly scanned: CapabilitiesSnapshot;
  readonly imported: {
    readonly skills: readonly string[];
    readonly mcpServers: readonly string[];
  };
}

export type BlackboardScopeType = 'global' | 'workspace' | 'group';

export interface BlackboardDigestRecord {
  readonly keyId: string;
  readonly scopeType: BlackboardScopeType;
  readonly workspaceRoot?: string | null;
  readonly content: string;
  readonly status?: 'active' | 'superseded' | 'revoked';
  readonly supersededBy?: string | null;
  readonly updatedAt: string;
  readonly createdAt?: string;
  readonly authorPartnerId?: string | null;
}

export interface BlackboardEntryRecord {
  readonly seq: number;
  readonly id?: string;
  readonly kind?: string;
  readonly partnerId?: string | null;
  readonly summary: string;
  readonly files?: readonly string[];
  readonly raw?: unknown;
  readonly archived?: boolean;
  readonly createdAt: string;
}

export interface BlackboardWatermark {
  readonly activeEntries: number;
  readonly highWatermark: number;
  readonly leaseEpoch: number;
}

export interface BlackboardSnapshot {
  readonly conversationId: string;
  readonly digests: readonly BlackboardDigestRecord[];
  readonly entries: readonly BlackboardEntryRecord[];
  readonly watermark: BlackboardWatermark;
}

export interface BlackboardEntriesPage {
  readonly entries: readonly BlackboardEntryRecord[];
  readonly hasMore: boolean;
}

export interface AddBlackboardDigestInput {
  readonly scopeType: BlackboardScopeType;
  readonly keyId: string;
  readonly content: string;
  readonly workspaceRoot?: string;
  readonly op?: 'ADD' | 'SUPERSEDE';
}

export interface PatchBlackboardDigestInput {
  readonly op: 'SUPERSEDE' | 'REVOKE';
  readonly content?: string;
  readonly scopeType?: BlackboardScopeType;
  readonly workspaceRoot?: string;
  readonly supersededBy?: string;
}

export interface CompactBlackboardResult {
  readonly archivedCount: number;
  readonly leaseEpoch: number;
  readonly snapshot?: BlackboardSnapshot;
}

export function createEmptyCapabilitiesSnapshot(): CapabilitiesSnapshot {
  return { skills: [], mcpServers: [] };
}

export function createEmptyBlackboardSnapshot(conversationId: string): BlackboardSnapshot {
  return {
    conversationId,
    digests: [],
    entries: [],
    watermark: { activeEntries: 0, highWatermark: 20, leaseEpoch: 0 },
  };
}

function normalizeBlackboardDigests(rawDigests: unknown): BlackboardDigestRecord[] {
  if (Array.isArray(rawDigests)) return rawDigests as BlackboardDigestRecord[];
  if (!rawDigests || typeof rawDigests !== 'object') return [];
  const grouped = rawDigests as Record<string, unknown>;
  const mapGroup = (items: unknown, scopeType: BlackboardScopeType): BlackboardDigestRecord[] =>
    Array.isArray(items) ? (items as BlackboardDigestRecord[]).map((d) => ({ ...d, scopeType: d.scopeType ?? scopeType })) : [];
  return [...mapGroup(grouped.group, 'group'), ...mapGroup(grouped.workspace, 'workspace'), ...mapGroup(grouped.global, 'global')];
}

export function normalizeBlackboardSnapshot(conversationId: string, raw: unknown): BlackboardSnapshot {
  if (!raw || typeof raw !== 'object') return createEmptyBlackboardSnapshot(conversationId);
  const obj = raw as Record<string, unknown>;
  const resolvedConversationId =
    typeof obj.conversationId === 'string' && obj.conversationId.length > 0 ? obj.conversationId : conversationId;
  const digests = normalizeBlackboardDigests(obj.digests);
  const entries: BlackboardEntryRecord[] = Array.isArray(obj.entries) ? (obj.entries as BlackboardEntryRecord[]) : [];
  const wm = obj.watermark && typeof obj.watermark === 'object' ? (obj.watermark as Record<string, unknown>) : undefined;
  const pickNum = (val: unknown, fallback: number) => (typeof val === 'number' ? val : fallback);
  const activeEntries = pickNum(wm?.activeEntries, pickNum(obj.unarchivedCount, entries.filter((e) => !e.archived).length));
  const highWatermark = pickNum(wm?.highWatermark, pickNum(obj.highWatermark, 20));
  const leaseEpoch = pickNum(wm?.leaseEpoch, pickNum(obj.leaseEpoch, 0));

  return {
    conversationId: resolvedConversationId,
    digests,
    entries,
    watermark: { activeEntries, highWatermark, leaseEpoch },
  };
}

export function isSoloGroupConversation(
  conv: { readonly kind: string; readonly members: readonly { readonly partnerId: string }[] },
  partnerId?: string,
): boolean {
  const isSolo = conv.kind === 'dm' || (conv.kind === 'group' && conv.members.length <= 1);
  if (!isSolo) return false;
  return partnerId ? conv.members.some((m) => m.partnerId === partnerId) : true;
}

export function countActiveBlackboardDigests(snapshot: BlackboardSnapshot | undefined): {
  activeSuCount: number;
  activeTotalCount: number;
  activeEntries: number;
  highWatermark: number;
} {
  if (!snapshot) {
    return { activeSuCount: 0, activeTotalCount: 0, activeEntries: 0, highWatermark: 20 };
  }
  const digests = Array.isArray(snapshot.digests) ? snapshot.digests : [];
  const activeDigests = digests.filter((d) => d.status !== 'revoked' && d.status !== 'superseded');
  const activeSuCount = activeDigests.filter(
    (d) => d.keyId.startsWith('S-') || d.keyId.startsWith('U-') || d.scopeType === 'group',
  ).length;
  return {
    activeSuCount,
    activeTotalCount: activeDigests.length,
    activeEntries: snapshot.watermark?.activeEntries ?? 0,
    highWatermark: snapshot.watermark?.highWatermark ?? 20,
  };
}
