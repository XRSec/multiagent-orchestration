/**
 * Purpose: Wire contracts for bundled group template discovery, first-run seeding, and one-click restore endpoints.
 * Context: Split from ./contracts.ts to stay within the <= 500 line file limit while keeping DaemonServiceFacade typed.
 * Exports/Usage: Re-exported via './contracts.ts'; defines BundledGroupTemplateSchema, RestoreBundledGroupsInputSchema, and DaemonBundledGroupsFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import { HarnessIdSchema, PartnerIdSchema } from '@multiagent/agent-bridge/contracts';
import type { ConversationRecord, GroupReplyMode, MemberRole } from './contracts.ts';
import { ScheduleKindSchema } from './contracts-routine.ts';

export const BundledGroupMemberSpecSchema = z.object({
  partnerId: PartnerIdSchema,
  role: z.enum(['lead', 'specialist']) satisfies z.ZodType<MemberRole>,
});

export type BundledGroupMemberSpec = z.infer<typeof BundledGroupMemberSpecSchema>;

export const BundledGroupDefaultWorkflowStageSchema = z
  .object({
    id: z.string().trim().min(1),
    label: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).optional(),
    ownerPartnerId: z.string().trim().min(1).nullable().optional(),
    description: z.string().optional(),
    optional: z.boolean().optional(),
    mode: z.enum(['serial', 'parallel']).optional(),
    gateVerdict: z.boolean().optional(),
  })
  .refine((s) => Boolean(s.label || s.name), {
    message: 'Workflow stage requires non-empty label or name.',
  });

export type BundledGroupDefaultWorkflowStage = z.infer<typeof BundledGroupDefaultWorkflowStageSchema>;

export const BundledGroupDefaultWorkflowSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  activationHint: z.string().optional(),
  enabled: z.boolean().optional(),
  stages: z.array(BundledGroupDefaultWorkflowStageSchema).min(1),
});

export type BundledGroupDefaultWorkflow = z.infer<typeof BundledGroupDefaultWorkflowSchema>;

export const BundledGroupDefaultRoutineSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(160),
    prompt: z.string().trim().min(1),
    enabled: z.boolean().default(false),
    scheduleKind: ScheduleKindSchema,
    intervalMs: z.number().int().positive().optional(),
    cronExpr: z.string().trim().min(1).optional(),
    partnerId: PartnerIdSchema,
    harness: HarnessIdSchema.optional(),
    persistentSession: z.boolean().default(false),
    silentWhenIdle: z.boolean().default(true),
    legacyConversationIds: z.array(z.string().trim().min(1)).optional(),
  })
  .refine(
    (d) =>
      d.scheduleKind === 'interval'
        ? typeof d.intervalMs === 'number' && d.intervalMs > 0
        : typeof d.cronExpr === 'string' && d.cronExpr.length > 0,
    { message: 'Bundled routine requires intervalMs for interval or cronExpr for cron.' },
  );

export type BundledGroupDefaultRoutine = z.infer<typeof BundledGroupDefaultRoutineSchema>;

export const BundledGroupTemplateSchema = z.object({
  id: PartnerIdSchema,
  title: z.string().trim().min(1),
  description: z.string().default(''),
  replyMode: (z.enum(['lead', 'mentioned', 'all']) satisfies z.ZodType<GroupReplyMode>).default('lead'),
  cwdTemplate: z.string().trim().min(1).default('~'),
  extraDirTemplates: z.array(z.string().trim().min(1)).optional(),
  members: z.array(BundledGroupMemberSpecSchema).min(2),
  defaultWorkflow: BundledGroupDefaultWorkflowSchema.optional(),
  legacyConversationIds: z.array(z.string().trim().min(1)).optional(),
  defaultRoutines: z.array(BundledGroupDefaultRoutineSchema).optional(),
});

export type BundledGroupTemplate = z.infer<typeof BundledGroupTemplateSchema>;

export interface BundledGroupTemplateSummary {
  id: string;
  title: string;
  description: string;
  replyMode: GroupReplyMode;
  cwdTemplate: string;
  memberPartnerIds: string[];
  installed: boolean;
  conversationId: string | null;
}

export interface ListBundledGroupsResult {
  groups: BundledGroupTemplateSummary[];
}

export const RestoreBundledGroupsInputSchema = z.object({
  groupIds: z.array(PartnerIdSchema).optional(),
  overwriteExisting: z.boolean().optional(),
  restoreMissingPartners: z.boolean().optional(),
});

export type RestoreBundledGroupsInput = z.input<typeof RestoreBundledGroupsInputSchema>;

export interface RestoreBundledGroupsResult {
  restoredIds: string[];
  skippedIds: string[];
  bundledIds: string[];
  restoredPartnerIds: string[];
  conversations: ConversationRecord[];
}

export interface DaemonBundledGroupsFacade {
  listBundledGroups(): Promise<ListBundledGroupsResult> | ListBundledGroupsResult;
  restoreBundledGroups(input?: RestoreBundledGroupsInput): Promise<RestoreBundledGroupsResult>;
}
