/**
 * Purpose: Pure and store-backed helpers for conversation origin metadata, smart companion gating, and human-takeover auto-activation.
 * Context: Keeps conversation-coordinator.ts <= 500 lines while enforcing Track T17 origin/distill_mode invariants.
 * Exports/Usage: Export resolveInitialOriginAndDistill, buildPostMessageCallerMeta, applyHumanTakeoverDistillActivation, executeSetConversationDistillMode.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../blackboard/group-blackboard-store.ts, ../db/sqlite-store.ts.
 */
import type { GroupBlackboardStore } from '../blackboard/group-blackboard-store.ts';
import {
  SetDistillModeInputSchema,
  type ConversationOrigin,
  type ConversationRecord,
  type DistillMode,
  type SetDistillModeInput,
  type SetDistillModeResult,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';

function defaultInitiatorId(origin: ConversationOrigin): string {
  if (origin === 'human') return 'user';
  if (origin === 'api') return 'api-client';
  if (origin === 'mcp') return 'mcp-client';
  return origin;
}

function isAutomatedOrigin(origin: unknown): origin is 'api' | 'mcp' | 'routine' | 'system' {
  return origin === 'api' || origin === 'mcp' || origin === 'routine' || origin === 'system';
}

export function resolveInitialOriginAndDistill(parsed: {
  origin?: ConversationOrigin;
  initiatorId?: string;
  distillMode?: DistillMode;
  meta?: Record<string, unknown>;
}): {
  readonly origin: ConversationOrigin;
  readonly initiatorId: string;
  readonly distillMode: DistillMode;
  readonly meta: Record<string, unknown>;
} {
  const origin: ConversationOrigin = parsed.origin ?? 'human';
  const initiatorId = parsed.initiatorId?.trim() || defaultInitiatorId(origin);
  const distillMode: DistillMode = parsed.distillMode ?? (origin === 'human' ? 'auto' : 'off');
  const meta: Record<string, unknown> = { ...(parsed.meta ?? {}), origin, initiatorId };
  if (origin === 'human' && parsed.distillMode === 'off') {
    meta.distillModeManualOff = true;
  }
  return {
    origin,
    initiatorId,
    distillMode,
    meta,
  };
}

export function buildPostMessageCallerMeta(parsed: {
  attachments?: readonly unknown[];
  callerKind?: ConversationOrigin;
  callerId?: string;
}): Record<string, unknown> | undefined {
  const callerKind: ConversationOrigin = parsed.callerKind ?? 'human';
  const callerId = parsed.callerId?.trim() || defaultInitiatorId(callerKind);
  const meta: Record<string, unknown> = {};
  if (parsed.attachments && parsed.attachments.length > 0) {
    meta.attachments = parsed.attachments;
  }
  if (callerKind !== 'human') {
    meta.callerKind = callerKind;
    meta.callerId = callerId;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export function applyHumanTakeoverDistillActivation(deps: {
  store: DaemonSqliteStore;
  blackboardStore: GroupBlackboardStore;
  conversation: ConversationRecord;
  callerKind?: ConversationOrigin;
  emitConversationUpserted: (conversation: ConversationRecord) => void;
}): ConversationRecord {
  const effectiveKind: ConversationOrigin = deps.callerKind ?? 'human';
  if (effectiveKind !== 'human') return deps.conversation;
  if (!isAutomatedOrigin(deps.conversation.meta?.origin)) return deps.conversation;
  const currentMode = deps.blackboardStore.getConversationDistillMode(deps.conversation.id);
  if (currentMode !== 'off' || deps.conversation.meta?.distillModeManualOff === true) {
    return deps.conversation;
  }
  deps.blackboardStore.setConversationDistillMode(deps.conversation.id, 'auto');
  const updated = deps.store.getConversation(deps.conversation.id) ?? deps.conversation;
  deps.emitConversationUpserted(updated);
  return updated;
}

export function executeSetConversationDistillMode(deps: {
  store: DaemonSqliteStore;
  blackboardStore: GroupBlackboardStore;
  conversationId: string;
  input: SetDistillModeInput;
  emitConversationUpserted: (conversation: ConversationRecord) => void;
}): SetDistillModeResult {
  const parsed = SetDistillModeInputSchema.parse(deps.input);
  const existing = deps.store.getConversation(deps.conversationId);
  if (!existing) throw new Error(`Conversation not found: ${deps.conversationId}`);
  const manual = parsed.manual ?? false;
  deps.blackboardStore.setConversationDistillMode(deps.conversationId, parsed.distillMode);
  const nextManualOff =
    parsed.distillMode === 'auto'
      ? false
      : manual
        ? true
        : existing.meta?.distillModeManualOff === true;
  const updated = deps.store.updateConversation(deps.conversationId, {
    meta: { distillModeManualOff: nextManualOff },
  });
  deps.emitConversationUpserted(updated);
  return {
    conversationId: deps.conversationId,
    distillMode: parsed.distillMode,
    distillModeManualOff: nextManualOff,
  };
}
