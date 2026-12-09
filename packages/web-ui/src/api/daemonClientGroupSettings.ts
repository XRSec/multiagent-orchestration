/**
 * Purpose: Group Settings HTTP REST client methods for updating group title/replyMode, member roles/removal, and distill mode.
 * Context: Split from daemonClientPhase7.ts to keep every client module compact while extending ConnectedDaemonClient.
 * Exports/Usage: Export GroupSettingsOptionalClientMethods, GroupSettingsDaemonClientMethods, unwrapConversationPayload, and buildGroupSettingsMethods.
 * Prerequisites: ../types/index.ts.
 */
import type {
  ConversationDistillMode,
  ConversationRecord,
  SetDistillModeResult,
  UpdateGroupMemberPatch,
  UpdateGroupSettingsPatch,
} from '../types/index.ts';

type SendFn = <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<T>;

export interface GroupSettingsOptionalClientMethods {
  updateGroupSettings?(conversationId: string, patch: UpdateGroupSettingsPatch): Promise<ConversationRecord>;
  updateConversationMember?(
    conversationId: string,
    partnerId: string,
    patch: UpdateGroupMemberPatch,
  ): Promise<ConversationRecord>;
  removeConversationMember?(conversationId: string, partnerId: string): Promise<ConversationRecord>;
  setConversationDistillMode?(
    conversationId: string,
    distillMode: ConversationDistillMode,
    manual?: boolean,
  ): Promise<SetDistillModeResult>;
}

export interface GroupSettingsDaemonClientMethods {
  updateGroupSettings(conversationId: string, patch: UpdateGroupSettingsPatch): Promise<ConversationRecord>;
  updateConversationMember(
    conversationId: string,
    partnerId: string,
    patch: UpdateGroupMemberPatch,
  ): Promise<ConversationRecord>;
  removeConversationMember(conversationId: string, partnerId: string): Promise<ConversationRecord>;
  setConversationDistillMode(
    conversationId: string,
    distillMode: ConversationDistillMode,
    manual?: boolean,
  ): Promise<SetDistillModeResult>;
}

export function unwrapConversationPayload(raw: unknown): ConversationRecord {
  if (raw && typeof raw === 'object' && 'conversation' in raw) {
    const nested = (raw as { conversation?: unknown }).conversation;
    if (nested && typeof nested === 'object') return nested as ConversationRecord;
  }
  return raw as ConversationRecord;
}

export function buildGroupSettingsMethods(send: SendFn): GroupSettingsDaemonClientMethods {
  return {
    updateGroupSettings: async (conversationId, patch) =>
      unwrapConversationPayload(
        await send<unknown>('PATCH', `/api/conversations/${encodeURIComponent(conversationId)}/group-settings`, patch),
      ),
    updateConversationMember: async (conversationId, partnerId, patch) =>
      unwrapConversationPayload(
        await send<unknown>(
          'PATCH',
          `/api/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(partnerId)}`,
          patch,
        ),
      ),
    removeConversationMember: async (conversationId, partnerId) =>
      unwrapConversationPayload(
        await send<unknown>(
          'DELETE',
          `/api/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(partnerId)}`,
        ),
      ),
    setConversationDistillMode: (conversationId, distillMode, manual = true) =>
      send<SetDistillModeResult>(
        'PATCH',
        `/api/conversations/${encodeURIComponent(conversationId)}/distill-mode`,
        { distillMode, manual },
      ),
  };
}
