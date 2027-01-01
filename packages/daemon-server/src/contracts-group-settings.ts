/**
 * Purpose: Frozen Track T36 wire, input, error, and facade contracts for group settings and membership mutations.
 * Context: Re-exported by ./contracts.ts for @multiagent/daemon-server HTTP routes, orchestrator, and Web UI clients.
 * Exports/Usage: Export GroupSettingsError, GroupSettings input schemas/types, and DaemonGroupSettingsFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import {
  HarnessIdSchema,
  NullableAvatarHueSchema,
  NullableAvatarValueSchema,
  PartnerIdSchema,
  type AvatarHue,
} from '@multiagent/agent-bridge/contracts';
import type { ConversationRecord } from './contracts.ts';
import {
  ConversationNotificationConfigSchema,
  type ConversationNotificationConfig,
} from './contracts-callbacks.ts';

export type GroupSettingsErrorCode =
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'VALIDATION_ERROR'
  | 'LAST_MEMBER_FORBIDDEN'
  | 'NOT_IMPLEMENTED'
  | 'PARTNER_GUIDE_ONLY';

export class GroupSettingsError extends Error {
  readonly status: number;
  readonly code: GroupSettingsErrorCode;

  constructor(status: number, code: GroupSettingsErrorCode, message: string) {
    super(message);
    this.name = 'GroupSettingsError';
    this.status = status;
    this.code = code;
  }
}

export const MAX_GROUP_EXTRA_DIRS = 16;
export const MAX_GROUP_ESCALATION_RED_LINES = 16;
export const MAX_GROUP_ESCALATION_RED_LINE_CHARS = 200;

export const GROUP_AUTONOMY_POLICIES = ['autonomous_tactical', 'ask_user'] as const;
export const GroupAutonomyPolicySchema = z.enum(GROUP_AUTONOMY_POLICIES);
export type GroupAutonomyPolicy = z.infer<typeof GroupAutonomyPolicySchema>;

export const GroupEscalationRedLinesSchema = z
  .array(z.string().trim().min(1).max(MAX_GROUP_ESCALATION_RED_LINE_CHARS))
  .max(MAX_GROUP_ESCALATION_RED_LINES);

export const GroupExtraDirsSchema = z
  .array(z.string().trim().min(1).max(500))
  .max(MAX_GROUP_EXTRA_DIRS);

export interface ConversationMeta extends Record<string, unknown> {
  readonly extraDirs?: readonly string[];
  readonly avatar?: string;
  readonly avatarColor?: AvatarHue;
  readonly notifications?: ConversationNotificationConfig;
  readonly autonomyPolicy?: GroupAutonomyPolicy;
  readonly escalationRedLines?: readonly string[];
  readonly ephemeral?: boolean;
}

export function normalizeEscalationRedLines(raw: readonly string[] | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = typeof entry === 'string' ? entry.trim().slice(0, MAX_GROUP_ESCALATION_RED_LINE_CHARS) : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_GROUP_ESCALATION_RED_LINES) break;
  }
  return out;
}

export function normalizeExtraDirs(raw: readonly string[] | undefined, primaryCwd?: string): string[] {
  if (!raw) return [];
  const trimmedPrimary = primaryCwd?.trim();
  const seen = new Set<string>(trimmedPrimary ? [trimmedPrimary] : []);
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = typeof entry === 'string' ? entry.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_GROUP_EXTRA_DIRS) break;
  }
  return out;
}

export const GroupSettingsSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  replyMode: z.enum(['lead', 'mentioned', 'all']).optional(),
  cwd: z.string().trim().min(1).max(500).optional(),
  extraDirs: GroupExtraDirsSchema.optional(),
  avatar: NullableAvatarValueSchema.optional(),
  avatarColor: NullableAvatarHueSchema.optional(),
  notifications: ConversationNotificationConfigSchema.optional(),
  autonomyPolicy: GroupAutonomyPolicySchema.optional(),
  escalationRedLines: GroupEscalationRedLinesSchema.optional(),
});

export type GroupSettings = z.infer<typeof GroupSettingsSchema>;

export const UpdateGroupSettingsInputSchema = GroupSettingsSchema.refine(
  (d) =>
    d.title !== undefined ||
    d.replyMode !== undefined ||
    d.cwd !== undefined ||
    d.extraDirs !== undefined ||
    d.avatar !== undefined ||
    d.avatarColor !== undefined ||
    d.notifications !== undefined ||
    d.autonomyPolicy !== undefined ||
    d.escalationRedLines !== undefined,
  {
    message:
      'At least one of title, replyMode, cwd, extraDirs, avatar, avatarColor, notifications, autonomyPolicy, or escalationRedLines must be provided.',
  },
);

export type UpdateGroupSettingsInput = z.input<typeof UpdateGroupSettingsInputSchema>;

export const AddGroupMemberInputSchema = z.object({
  partnerId: PartnerIdSchema,
  harness: HarnessIdSchema.optional(),
  role: z.enum(['lead', 'specialist']).optional(),
});

export type AddGroupMemberInput = z.input<typeof AddGroupMemberInputSchema>;

export const UpdateGroupMemberInputSchema = z
  .object({
    role: z.enum(['lead', 'specialist']).optional(),
    harness: HarnessIdSchema.optional(),
  })
  .refine((d) => d.role !== undefined || d.harness !== undefined, {
    message: 'At least one of role or harness must be provided.',
  });

export type UpdateGroupMemberInput = z.input<typeof UpdateGroupMemberInputSchema>;

export interface DaemonGroupSettingsFacade {
  updateGroupSettings(conversationId: string, input: UpdateGroupSettingsInput): Promise<ConversationRecord>;
  addGroupMember(conversationId: string, input: AddGroupMemberInput): Promise<ConversationRecord>;
  updateGroupMember(
    conversationId: string,
    partnerId: string,
    input: UpdateGroupMemberInput,
  ): Promise<ConversationRecord>;
  removeGroupMember(conversationId: string, partnerId: string): Promise<ConversationRecord>;
}
