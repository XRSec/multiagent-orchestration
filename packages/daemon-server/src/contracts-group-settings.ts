/**
 * Purpose: Frozen Track T36 wire, input, error, and facade contracts for group settings and membership mutations.
 * Context: Re-exported by ./contracts.ts for @multiagent/daemon-server HTTP routes, orchestrator, and Web UI clients.
 * Exports/Usage: Export GroupSettingsError, GroupSettings input schemas/types, and DaemonGroupSettingsFacade.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), zod, and @multiagent/agent-bridge/contracts.
 */
import { z } from 'zod';
import { HarnessIdSchema, PartnerIdSchema } from '@multiagent/agent-bridge/contracts';
import type { ConversationRecord } from './contracts.ts';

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

export const UpdateGroupSettingsInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    replyMode: z.enum(['lead', 'mentioned', 'all']).optional(),
  })
  .refine((d) => d.title !== undefined || d.replyMode !== undefined, {
    message: 'At least one of title or replyMode must be provided.',
  });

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
