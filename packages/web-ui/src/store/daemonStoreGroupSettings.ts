/**
 * Purpose: Store actions for Group Settings updates, member role promotion, member removal, and distill mode toggling.
 * Context: Split from daemonStorePhase7.ts to keep store modules concise; reconciles ConversationRecord and meta into state.conversations.
 * Exports/Usage: Export GroupSettingsStoreActions, replaceConversationInState, and buildGroupSettingsActions.
 * Prerequisites: ../types/index.ts, ./daemonSse.ts.
 */
import type {
  ConversationDistillMode,
  ConversationRecord,
  MemberRole,
  SetDistillModeResult,
  UpdateGroupSettingsPatch,
} from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';

export interface GroupSettingsStoreActions {
  updateGroupSettings(conversationId: string, patch: UpdateGroupSettingsPatch): Promise<ConversationRecord | null>;
  setConversationMemberRole(
    conversationId: string,
    partnerId: string,
    role: MemberRole,
  ): Promise<ConversationRecord | null>;
  removeConversationMember(conversationId: string, partnerId: string): Promise<ConversationRecord | null>;
  setConversationDistillMode(
    conversationId: string,
    distillMode: ConversationDistillMode,
  ): Promise<SetDistillModeResult | null>;
}

export function replaceConversationInState(
  rt: StoreRuntime,
  conversationId: string,
  nextConv: ConversationRecord,
): void {
  rt.setState((prev) => ({
    ...prev,
    conversations: prev.conversations.map((c) => (c.id === conversationId ? nextConv : c)),
  }));
}

function findConversation(rt: StoreRuntime, conversationId: string): ConversationRecord | null {
  return rt.getState().conversations.find((c) => c.id === conversationId) ?? null;
}

async function updateGroupSettingsAction(
  rt: StoreRuntime,
  conversationId: string,
  patch: UpdateGroupSettingsPatch,
): Promise<ConversationRecord | null> {
  const conv = findConversation(rt, conversationId);
  if (!conv) return null;
  const client = rt.getClient();
  if (client.updateGroupSettings) {
    const updated = await client.updateGroupSettings(conversationId, patch);
    replaceConversationInState(rt, conversationId, updated);
    return updated;
  }
  const nextConv: ConversationRecord = {
    ...conv,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.replyMode !== undefined ? { replyMode: patch.replyMode } : {}),
  };
  replaceConversationInState(rt, conversationId, nextConv);
  return nextConv;
}

async function setConversationMemberRoleAction(
  rt: StoreRuntime,
  conversationId: string,
  partnerId: string,
  role: MemberRole,
): Promise<ConversationRecord | null> {
  const conv = findConversation(rt, conversationId);
  if (!conv) return null;
  const client = rt.getClient();
  if (client.updateConversationMember) {
    const updated = await client.updateConversationMember(conversationId, partnerId, { role });
    replaceConversationInState(rt, conversationId, updated);
    return updated;
  }
  const nextMembers = conv.members.map((m) => {
    if (m.partnerId === partnerId) return { ...m, role };
    return role === 'lead' && m.role === 'lead' ? { ...m, role: 'specialist' as const } : m;
  });
  const nextConv: ConversationRecord = { ...conv, members: nextMembers };
  replaceConversationInState(rt, conversationId, nextConv);
  return nextConv;
}

async function removeConversationMemberAction(
  rt: StoreRuntime,
  conversationId: string,
  partnerId: string,
): Promise<ConversationRecord | null> {
  const conv = findConversation(rt, conversationId);
  if (!conv) return null;
  const client = rt.getClient();
  if (client.removeConversationMember) {
    const updated = await client.removeConversationMember(conversationId, partnerId);
    replaceConversationInState(rt, conversationId, updated);
    return updated;
  }
  if (conv.members.length <= 1) {
    throw new Error('至少保留 1 名成员');
  }
  const nextConv: ConversationRecord = {
    ...conv,
    members: conv.members.filter((m) => m.partnerId !== partnerId),
  };
  replaceConversationInState(rt, conversationId, nextConv);
  return nextConv;
}

async function setConversationDistillModeAction(
  rt: StoreRuntime,
  conversationId: string,
  distillMode: ConversationDistillMode,
): Promise<SetDistillModeResult | null> {
  const conv = findConversation(rt, conversationId);
  if (!conv) return null;
  const client = rt.getClient();
  const result: SetDistillModeResult = client.setConversationDistillMode
    ? await client.setConversationDistillMode(conversationId, distillMode, true)
    : { conversationId, distillMode, distillModeManualOff: distillMode === 'off' };
  const nextConv: ConversationRecord = {
    ...conv,
    meta: {
      ...(conv.meta ?? {}),
      distillMode: result.distillMode,
      distillModeManualOff: result.distillModeManualOff,
    },
  };
  replaceConversationInState(rt, conversationId, nextConv);
  return result;
}

export function buildGroupSettingsActions(rt: StoreRuntime): GroupSettingsStoreActions {
  return {
    updateGroupSettings: (conversationId, patch) => updateGroupSettingsAction(rt, conversationId, patch),
    setConversationMemberRole: (conversationId, partnerId, role) =>
      setConversationMemberRoleAction(rt, conversationId, partnerId, role),
    removeConversationMember: (conversationId, partnerId) =>
      removeConversationMemberAction(rt, conversationId, partnerId),
    setConversationDistillMode: (conversationId, distillMode) =>
      setConversationDistillModeAction(rt, conversationId, distillMode),
  };
}
