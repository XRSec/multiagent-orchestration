/**
 * Purpose: Phase 7 Capability Pool, Group Blackboard, and Partner Grants wire contracts for @multiagent/daemon-server.
 * Context: Split out from ./contracts.ts to stay within per-file size budgets while serving Phase 7 HTTP & facade APIs.
 * Exports/Usage: Import schemas and types via '@multiagent/daemon-server/contracts' or './contracts-phase7.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  McpServerSpecSchema,
  type McpServerSpec,
  type SkillGrantPolicy,
} from '@multiagent/agent-bridge/contracts';
import type {
  BlackboardDigestRecord,
  BlackboardEntryRecord,
  BlackboardPageResult,
  DigestPrefix,
  DigestScopeType,
  PartnerGroupCursorRecord,
} from './blackboard/types.ts';
import type { CompactAndLearnResult } from './blackboard/index.ts';
import type {
  CapabilityProbePaths,
  CapabilitySourceId,
  ImportCapabilitiesInput,
  ImportCapabilitiesResult,
  LocalCapabilityCandidate,
  SelfOwnedMcpServerEntry,
  SelfOwnedSkillDetail,
  SelfOwnedSkillSummary,
} from './capabilities/types.ts';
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
});

export type UpsertPartnerWithGrantsInput = UpsertPartnerInput & {
  readonly skillGrants?: Readonly<Record<string, SkillGrantPolicy>>;
  readonly delegatesTo?: readonly string[];
};

export interface PartnerDetailWithGrantsRecord extends PartnerDetailRecord {
  readonly manifest: PartnerDetailRecord['manifest'] & {
    readonly skillGrants?: Readonly<Record<string, SkillGrantPolicy>>;
    readonly delegatesTo?: readonly string[];
  };
}

// ---------------------------------------------------------------------------
// Capability Pool Wire Contracts (/api/capabilities/*)
// ---------------------------------------------------------------------------

export interface CapabilitiesSnapshot {
  readonly skills: readonly SelfOwnedSkillSummary[];
  readonly mcpServers: readonly SelfOwnedMcpServerEntry[];
}

export const UpsertCapabilitySkillBodySchema = z.object({
  id: z.string().trim().min(1).optional(),
  content: z.string(),
});

export interface UpsertCapabilitySkillInput {
  readonly id: string;
  readonly content: string;
}

export const CAPABILITY_SOURCE_IDS = ['self', 'claude', 'agents', 'alma', 'cc-switch'] as const;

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

export type {
  CapabilityProbePaths,
  ImportCapabilitiesInput,
  ImportCapabilitiesResult,
  LocalCapabilityCandidate,
  SelfOwnedMcpServerEntry,
  SelfOwnedSkillDetail,
  SelfOwnedSkillSummary,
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
  getCapabilitySkill(id: string): SelfOwnedSkillDetail | undefined;
  upsertCapabilitySkill(input: UpsertCapabilitySkillInput): SelfOwnedSkillSummary;
  deleteCapabilitySkill(id: string): boolean;
  upsertCapabilityMcp(input: UpsertCapabilityMcpInput): SelfOwnedMcpServerEntry;
  deleteCapabilityMcp(id: string): boolean;
  scanLocalCapabilities(): LocalCapabilityCandidate[];
  importLocalCapabilities(input?: ImportCapabilitiesInput): ImportCapabilitiesResult;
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
