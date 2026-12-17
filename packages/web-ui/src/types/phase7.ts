/**
 * Purpose: Frozen Phase 7 contracts for Workspace Capabilities (.mbot/skills, mcp.json), Partner Grants, and Group Blackboard.
 * Context: Mirrors Wave 1/2 daemon-server HTTP endpoints and supports unified Group + solo-Group rendering.
 * Exports/Usage: Re-exported via src/types/index.ts for daemonClientPhase7, daemonStorePhase7, Hub, and Blackboard UI.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

import type { GroupReplyMode, HarnessId, MemberRole } from './index.ts';
import type { ConversationNotificationConfig } from './callbacks.ts';
import type { AvatarHue } from './media.ts';
import type { AgyAuthErrorDiagnostics, AgyModelFallbackNotice, AgyReauthKind } from './engines.ts';
import {
  normalizeBlackboardEntryPayload,
  normalizeGroupAffairsSnapshot,
  normalizeGroupWorkflowSnapshot,
  type BlackboardEntryPayload,
  type GroupAffairsSnapshot,
  type GroupWorkflowSnapshot,
} from './workflow.ts';

export interface PartnerSkillGrant {
  readonly enabled: boolean;
  readonly pinned?: boolean;
}

export type SkillPoolKind = 'global' | 'bot';

export interface CapabilitySkillRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly contentSha256: string;
  readonly resourceFiles: readonly string[];
  readonly content?: string;
  readonly pool?: SkillPoolKind;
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
  readonly botSkills?: readonly CapabilitySkillRecord[];
  readonly mcpServers: readonly CapabilityMcpServerRecord[];
}

export interface UpsertCapabilitySkillInput {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content?: string;
  readonly resourceFiles?: readonly string[];
  readonly pool?: SkillPoolKind;
  readonly partnerId?: string;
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
  readonly pool?: SkillPoolKind;
  readonly partnerId?: string;
}

export type DiscoveredSkillSource = 'partner' | 'workspace' | 'mbot' | 'bot-pool' | 'gemini-native';

export interface DiscoveredSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: DiscoveredSkillSource;
  readonly sourceDir: string;
  readonly skillMdPath: string;
  readonly disableModelInvocation: boolean;
  readonly imported: boolean;
  readonly pool?: SkillPoolKind;
}

export interface DiscoveredSkillsResponse {
  readonly items: readonly DiscoveredSkillSummary[];
}

export interface ImportDiscoveredSkillInput {
  readonly id: string;
  readonly sourceDir: string;
  readonly cwd?: string;
  readonly partnerId?: string;
  readonly pool?: SkillPoolKind;
}

export type SkillUpdateStatus =
  | 'up-to-date'
  | 'update-available'
  | 'source-missing'
  | 'local-modified'
  | 'no-origin';

export interface SkillUpdateEntry {
  readonly skillId: string;
  readonly status: SkillUpdateStatus;
  readonly sourceDir?: string;
  readonly source?: string;
  readonly importedAt?: string;
  readonly checkedAt?: string;
}

export interface SkillUpdatesSnapshot {
  readonly lastCheckedAt: string | null;
  readonly cooldownMs: number;
  readonly fromCache: boolean;
  readonly items: Readonly<Record<string, SkillUpdateEntry>>;
}

export interface SkillSyncUpdateResult {
  readonly skill: CapabilitySkillRecord;
  readonly entry: SkillUpdateEntry;
  readonly snapshot: SkillUpdatesSnapshot;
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
  readonly topic?: string | null;
  readonly affairId?: string | null;
  readonly subIndex?: number;
  readonly payload?: BlackboardEntryPayload | null;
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
  readonly affairs?: GroupAffairsSnapshot;
  readonly workflow?: GroupWorkflowSnapshot;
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

function normalizeOptionalStringField(value: unknown, fallback?: string | null): string | null | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (fallback != null) return fallback;
  return value === null ? null : undefined;
}

function pickEntryOptionals(
  obj: Record<string, unknown>,
  payload: BlackboardEntryPayload | null | undefined,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const topic = normalizeOptionalStringField(obj.topic, payload?.topic);
  const affairId = normalizeOptionalStringField(obj.affairId);
  if (topic !== undefined) patch.topic = topic;
  if (affairId !== undefined) patch.affairId = affairId;
  if (typeof obj.subIndex === 'number') patch.subIndex = obj.subIndex;
  if (payload) patch.payload = payload;
  else if (obj.payload === null) patch.payload = null;
  return patch;
}

function normalizeBlackboardEntry(raw: unknown): BlackboardEntryRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const payload = normalizeBlackboardEntryPayload(obj);
  return { ...(raw as BlackboardEntryRecord), ...pickEntryOptionals(obj, payload) };
}

function normalizeBlackboardEntriesList(rawEntries: unknown): BlackboardEntryRecord[] {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries.map(normalizeBlackboardEntry).filter((e): e is BlackboardEntryRecord => e !== null);
}

export function normalizeBlackboardEntriesPage(raw: unknown): BlackboardEntriesPage {
  if (!raw || typeof raw !== 'object') return { entries: [], hasMore: false };
  const obj = raw as Record<string, unknown>;
  return { entries: normalizeBlackboardEntriesList(obj.entries), hasMore: Boolean(obj.hasMore) };
}

function pickNum(val: unknown, fallback: number): number {
  return typeof val === 'number' ? val : fallback;
}

function normalizeBlackboardWatermark(
  obj: Record<string, unknown>,
  entries: readonly BlackboardEntryRecord[],
): BlackboardWatermark {
  const wm = obj.watermark && typeof obj.watermark === 'object' ? (obj.watermark as Record<string, unknown>) : undefined;
  const unarchivedCount = entries.filter((e) => !e.archived).length;
  return {
    activeEntries: pickNum(wm?.activeEntries, pickNum(obj.unarchivedCount, unarchivedCount)),
    highWatermark: pickNum(wm?.highWatermark, pickNum(obj.highWatermark, 20)),
    leaseEpoch: pickNum(wm?.leaseEpoch, pickNum(obj.leaseEpoch, 0)),
  };
}

function normalizeIfObject<T>(
  raw: unknown,
  normalizer: (input: unknown, conversationId: string) => T,
  conversationId: string,
): T | undefined {
  return raw && typeof raw === 'object' ? normalizer(raw, conversationId) : undefined;
}

export function normalizeBlackboardSnapshot(conversationId: string, raw: unknown): BlackboardSnapshot {
  if (!raw || typeof raw !== 'object') return createEmptyBlackboardSnapshot(conversationId);
  const obj = raw as Record<string, unknown>;
  const resolvedId =
    typeof obj.conversationId === 'string' && obj.conversationId.length > 0 ? obj.conversationId : conversationId;
  const entries = normalizeBlackboardEntriesList(obj.entries);
  const affairs = normalizeIfObject(obj.affairs, normalizeGroupAffairsSnapshot, resolvedId);
  const workflow = normalizeIfObject(obj.workflow, normalizeGroupWorkflowSnapshot, resolvedId);
  return {
    conversationId: resolvedId,
    digests: normalizeBlackboardDigests(obj.digests),
    entries,
    watermark: normalizeBlackboardWatermark(obj, entries),
    ...(affairs ? { affairs } : {}),
    ...(workflow ? { workflow } : {}),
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

export type ConversationDistillMode = 'auto' | 'off';

export interface SetDistillModeResult {
  readonly conversationId: string;
  readonly distillMode: ConversationDistillMode;
  readonly distillModeManualOff: boolean;
}

export interface ConversationMeta {
  readonly extraDirs?: readonly string[];
  readonly hiddenInSidebar?: boolean;
  readonly sourceGroupId?: string;
  readonly sourceGroupTitle?: string;
  readonly sourcePartnerId?: string;
  readonly sourceSessionExternalId?: string;
  readonly sourceSessionHarness?: HarnessId;
  readonly kind?: string;
  readonly code?: string;
  readonly errorCode?: string;
  readonly reauthRequired?: boolean;
  readonly reauthKind?: AgyReauthKind;
  readonly authDiagnostics?: AgyAuthErrorDiagnostics;
  readonly acpMessageId?: string;
  readonly modelFallbackNotice?: AgyModelFallbackNotice;
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
  readonly notifications?: ConversationNotificationConfig;
  readonly ephemeral?: boolean;
  readonly routineId?: string;
  readonly origin?: 'human' | 'api' | 'mcp' | 'routine' | 'system' | string;
  readonly [key: string]: unknown;
}

export interface UpdateGroupSettingsPatch {
  readonly title?: string;
  readonly replyMode?: GroupReplyMode;
  readonly cwd?: string;
  readonly extraDirs?: readonly string[];
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
}

export type UpdateGroupSettingsInput = UpdateGroupSettingsPatch;

export interface UpdateGroupMemberPatch {
  readonly role?: MemberRole;
  readonly harness?: HarnessId;
}
