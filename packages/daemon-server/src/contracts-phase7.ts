/**
 * Purpose: Phase 7 Capability Pool, Group Blackboard, and Partner Grants wire contracts for @multiagent/daemon-server.
 * Context: Split out from ./contracts.ts to stay within per-file size budgets while serving Phase 7 HTTP & facade APIs.
 * Exports/Usage: Import schemas and types via '@multiagent/daemon-server/contracts' or './contracts-phase7.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  AvatarHueSchema,
  McpServerSpecSchema,
  NullableAvatarHueSchema,
  NullableAvatarValueSchema,
  type AvatarHue,
  type McpServerSpec,
  type SkillGrantPolicy,
} from '@multiagent/agent-bridge/contracts';
import type {
  BlackboardDigestRecord,
  BlackboardEntryRecord,
  BlackboardPageResult,
  DigestPrefix,
  DigestScopeType,
  GroupAffairsSnapshot,
  GroupWorkflowSnapshot,
  PartnerGroupCursorRecord,
} from './blackboard/types.ts';
import type { CompactAndLearnResult } from './blackboard/index.ts';
import type {
  CapabilityProbePaths,
  CapabilitySourceId,
  DiscoveredPluginMcpServer,
  DiscoveredPluginSkill,
  DiscoveredPluginSource,
  DiscoveredPluginSummary,
  DiscoveredPluginsSnapshot,
  DiscoveredSkillSource,
  DiscoveredSkillSummary,
  ImportCapabilitiesInput,
  ImportCapabilitiesResult,
  ImportPluginInput,
  ImportPluginResult,
  LocalCapabilityCandidate,
  PluginDiscoveryRoots,
  PluginImportStatus,
  SelfOwnedMcpServerEntry,
  SelfOwnedSkillDetail,
  SelfOwnedSkillSummary,
  SkillOriginMetadata,
  SkillPoolKind,
  SkillSyncUpdateResult,
  SkillUpdateEntry,
  SkillUpdateStatus,
  SkillUpdatesSnapshot,
} from './capabilities/index.ts';
import {
  UpsertPartnerInputSchema,
  type PartnerDetailRecord,
  type UpsertPartnerInput,
} from './contracts-settings.ts';

// ---------------------------------------------------------------------------
// Partner Grants Extensions (skillGrants & delegatesTo)
// ---------------------------------------------------------------------------

export const LocalSkillGrantPolicySchema = z.object({
  enabled: z.boolean(),
  pinned: z.boolean().optional(),
});

export const UpsertPartnerWithGrantsInputSchema = UpsertPartnerInputSchema.extend({
  skillGrants: z.record(z.string().min(1), LocalSkillGrantPolicySchema).optional(),
  delegatesTo: z.array(z.string().trim().min(1)).optional(),
  avatar: NullableAvatarValueSchema.optional(),
  avatarColor: NullableAvatarHueSchema.optional(),
});

export type UpsertPartnerWithGrantsInput = UpsertPartnerInput & {
  readonly skillGrants?: Readonly<Record<string, SkillGrantPolicy>>;
  readonly delegatesTo?: readonly string[];
  readonly avatar?: string | null;
  readonly avatarColor?: AvatarHue | null;
};

export interface PartnerDetailWithGrantsRecord extends PartnerDetailRecord {
  readonly manifest: PartnerDetailRecord['manifest'] & {
    readonly skillGrants?: Readonly<Record<string, SkillGrantPolicy>>;
    readonly delegatesTo?: readonly string[];
    readonly avatar?: string | null;
    readonly avatarColor?: AvatarHue | null;
  };
}

// ---------------------------------------------------------------------------
// Capability Pool Wire Contracts (/api/capabilities/*)
// ---------------------------------------------------------------------------

export const SKILL_POOL_KINDS = ['global', 'bot'] as const;

export interface CapabilitiesSnapshot {
  readonly skills: readonly SelfOwnedSkillSummary[];
  readonly botSkills?: readonly SelfOwnedSkillSummary[];
  readonly mcpServers: readonly SelfOwnedMcpServerEntry[];
}

export const UpsertCapabilitySkillBodySchema = z.object({
  id: z.string().trim().min(1).optional(),
  content: z.string(),
  pool: z.enum(SKILL_POOL_KINDS).optional(),
  partnerId: z.string().trim().min(1).optional(),
});

export interface UpsertCapabilitySkillInput {
  readonly id: string;
  readonly content: string;
  readonly pool?: SkillPoolKind;
  readonly partnerId?: string;
}

export const CAPABILITY_SOURCE_IDS = ['self', 'antigravity', 'claude', 'agents', 'alma', 'cc-switch'] as const;

export const UpsertCapabilityMcpBodySchema = z.object({
  id: z.string().trim().min(1).optional(),
  spec: McpServerSpecSchema,
  enabled: z.boolean().optional(),
  description: z.string().optional(),
  source: z.enum(CAPABILITY_SOURCE_IDS).optional(),
});

export interface UpsertCapabilityMcpInput {
  readonly id: string;
  readonly spec: McpServerSpec;
  readonly enabled?: boolean;
  readonly description?: string;
  readonly source?: CapabilitySourceId;
}

export const ImportLocalCapabilitiesBodySchema = z.object({
  mode: z.enum(['scan', 'import']).optional(),
  skillIds: z.array(z.string().trim().min(1)).optional(),
  mcpIds: z.array(z.string().trim().min(1)).optional(),
  overwrite: z.boolean().optional(),
  pool: z.enum(SKILL_POOL_KINDS).optional(),
  partnerId: z.string().trim().min(1).optional(),
  candidates: z
    .array(
      z.object({
        kind: z.enum(['skill', 'mcp']),
        id: z.string().trim().min(1),
        source: z.enum(['claude', 'agents', 'alma', 'cc-switch']).optional(),
      }),
    )
    .optional(),
});

export type ImportLocalCapabilitiesRequest = z.input<typeof ImportLocalCapabilitiesBodySchema>;

export const ImportDiscoveredSkillBodySchema = z.object({
  id: z.string().trim().min(1),
  sourceDir: z.string().trim().min(1),
  cwd: z.string().trim().min(1).optional(),
  partnerId: z.string().trim().min(1).optional(),
  pool: z.enum(SKILL_POOL_KINDS).optional(),
});

export type ImportDiscoveredSkillInput = z.infer<typeof ImportDiscoveredSkillBodySchema>;

export const DISCOVERED_PLUGIN_SOURCES = ['antigravity', 'claude-code', 'agents'] as const;

export const ImportPluginBodySchema = z.object({
  pluginId: z.string().trim().min(1),
  source: z.enum(DISCOVERED_PLUGIN_SOURCES),
  includeSkills: z.boolean().optional(),
  includeMcp: z.boolean().optional(),
  skillIds: z.array(z.string().trim().min(1)).optional(),
  mcpServerNames: z.array(z.string().trim().min(1)).optional(),
  overwrite: z.boolean().optional(),
  grantToPartnerIds: z.array(z.string().trim().min(1)).optional(),
});

export type ImportPluginRequest = z.input<typeof ImportPluginBodySchema>;

export type {
  CapabilityProbePaths,
  DiscoveredPluginMcpServer,
  DiscoveredPluginSkill,
  DiscoveredPluginSource,
  DiscoveredPluginSummary,
  DiscoveredPluginsSnapshot,
  DiscoveredSkillSource,
  DiscoveredSkillSummary,
  ImportCapabilitiesInput,
  ImportCapabilitiesResult,
  ImportPluginInput,
  ImportPluginResult,
  LocalCapabilityCandidate,
  PluginDiscoveryRoots,
  PluginImportStatus,
  SelfOwnedMcpServerEntry,
  SelfOwnedSkillDetail,
  SelfOwnedSkillSummary,
  SkillOriginMetadata,
  SkillPoolKind,
  SkillSyncUpdateResult,
  SkillUpdateEntry,
  SkillUpdateStatus,
  SkillUpdatesSnapshot,
};

// ---------------------------------------------------------------------------
// Group Blackboard Wire Contracts (/api/conversations/:id/blackboard*)
// ---------------------------------------------------------------------------

export interface ConversationBlackboardSnapshot {
  readonly conversationId: string;
  readonly leaseEpoch: number;
  readonly unarchivedCount: number;
  readonly digests: {
    readonly global: readonly BlackboardDigestRecord[];
    readonly workspace?: readonly BlackboardDigestRecord[];
    readonly group: readonly BlackboardDigestRecord[];
  };
  readonly entries: readonly BlackboardEntryRecord[];
  readonly cursors: readonly PartnerGroupCursorRecord[];
  readonly affairs?: GroupAffairsSnapshot;
  readonly workflow?: GroupWorkflowSnapshot;
}

export const CreateBlackboardDigestBodySchema = z.object({
  scopeType: z.enum(['global', 'workspace', 'group']).default('group'),
  prefix: z.enum(['G', 'W', 'S', 'U']).optional(),
  keyId: z.string().trim().min(1).optional(),
  workspaceRoot: z.string().trim().min(1).optional(),
  content: z.string().trim().min(1),
});

export interface CreateBlackboardDigestInput {
  readonly conversationId: string;
  readonly scopeType: DigestScopeType;
  readonly prefix?: DigestPrefix;
  readonly keyId?: string;
  readonly workspaceRoot?: string;
  readonly content: string;
}

export const PatchBlackboardDigestBodySchema = z
  .object({
    op: z.enum(['SUPERSEDE', 'REVOKE']),
    scopeType: z.enum(['global', 'workspace', 'group']).optional(),
    newKeyId: z.string().trim().min(1).optional(),
    workspaceRoot: z.string().trim().min(1).optional(),
    content: z.string().trim().min(1).optional(),
  })
  .refine((d) => d.op !== 'SUPERSEDE' || (typeof d.content === 'string' && d.content.length > 0), {
    message: 'SUPERSEDE requires non-empty content.',
  });

export interface PatchBlackboardDigestInput {
  readonly conversationId: string;
  readonly keyId: string;
  readonly op: 'SUPERSEDE' | 'REVOKE';
  readonly scopeType?: DigestScopeType;
  readonly newKeyId?: string;
  readonly workspaceRoot?: string;
  readonly content?: string;
}

export const CompactBlackboardBodySchema = z.object({
  force: z.boolean().optional(),
});

export type {
  BlackboardDigestRecord,
  BlackboardEntryRecord,
  BlackboardPageResult,
  CompactAndLearnResult,
  PartnerGroupCursorRecord,
};

export interface DaemonPhase7Facade {
  listCapabilities(): CapabilitiesSnapshot;
  listDiscoveredSkills(query?: { cwd?: string; partnerId?: string }): Promise<DiscoveredSkillSummary[]>;
  importDiscoveredSkill(input: {
    id: string;
    sourceDir: string;
    cwd?: string;
    partnerId?: string;
    pool?: SkillPoolKind;
  }): Promise<SelfOwnedSkillSummary>;
  checkSkillUpdates(options?: { force?: boolean }): SkillUpdatesSnapshot;
  syncSkillUpdate(skillId: string): SkillSyncUpdateResult;
  getCapabilitySkill(id: string, options?: { pool?: SkillPoolKind }): SelfOwnedSkillDetail | undefined;
  upsertCapabilitySkill(input: UpsertCapabilitySkillInput): SelfOwnedSkillSummary;
  deleteCapabilitySkill(id: string, options?: { pool?: SkillPoolKind }): boolean;
  upsertCapabilityMcp(input: UpsertCapabilityMcpInput): SelfOwnedMcpServerEntry;
  deleteCapabilityMcp(id: string): boolean;
  scanLocalCapabilities(): LocalCapabilityCandidate[];
  importLocalCapabilities(input?: ImportCapabilitiesInput): ImportCapabilitiesResult;
  listDiscoveredPlugins(): DiscoveredPluginsSnapshot;
  importDiscoveredPlugin(input: ImportPluginInput): Promise<ImportPluginResult>;
  getConversationBlackboard(conversationId: string): ConversationBlackboardSnapshot;
  pageBlackboardEntries(input: {
    conversationId: string;
    beforeSeq?: number;
    limit?: number;
    includeArchived?: boolean;
  }): BlackboardPageResult;
  createBlackboardDigest(input: CreateBlackboardDigestInput): BlackboardDigestRecord[];
  patchBlackboardDigest(input: PatchBlackboardDigestInput): BlackboardDigestRecord[];
  compactConversationBlackboard(conversationId: string, options?: { force?: boolean }): Promise<CompactAndLearnResult>;
}
