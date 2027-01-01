/** Purpose: Fork a single Claude Code session only at the latest visible message.
 * Context: Claude has no message-level ACP anchor. Earlier points use the history handoff.
 * Usage: Pass the same immutable fork input used by the AGY branch. */
import { randomUUID } from 'node:crypto';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import { buildScopeKey } from '../db/sqlite-store.ts';
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { NativeAgyForkResult, tryNativeAgyForkForConversation } from './agy-native-fork.ts';
import { recordPendingClaudeFork } from './claude-fork-resume-fallback.ts';

type ForkInput = Parameters<typeof tryNativeAgyForkForConversation>[0];
type ForkHarnessInput = Pick<ForkInput, 'source' | 'threadId' | 'store' | 'sessionPool'>;
const fallback = { usedNativeFork: false, forkStrategy: 'epoch-handoff' } as const;

export function resolveSingleMemberEffectiveForkHarness(input: ForkHarnessInput): HarnessId | undefined {
  if (input.source.members.length !== 1) return undefined;
  const [member] = input.source.members;
  const live = input.sessionPool.listConversationSessions(input.source.id)
    .find(s => s.threadId === input.threadId && s.partnerId === member.partnerId);
  if (live?.harness) return live.harness;
  const persisted = input.store.getPartnerScopeSession(input.source.id, input.threadId, member.partnerId);
  if (persisted?.harness) return persisted.harness;
  const scoped = resolveScopedRuntimeConfig(input.store, input.source.id, input.threadId);
  return scoped?.harness ?? member.harness;
}

function sourceSession(input: ForkInput, partnerId: string) {
  const live = input.sessionPool.listConversationSessions(input.source.id)
    .find(s => s.threadId === input.threadId && s.partnerId === partnerId);
  if (live && live.harness !== 'claude-code') return undefined;
  const external = live?.handle.externalSessionId?.trim();
  if (external) return external;
  const persisted = input.store.getPartnerScopeSession(input.source.id, input.threadId, partnerId);
  return persisted?.harness === 'claude-code' ? persisted.externalSessionId?.trim() : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function extractClaudeTranscriptTitle(jsonlContent: string): string | undefined {
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let summaryTitle: string | undefined;
  for (const rawLine of jsonlContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.isSidechain === true) continue;
    if (entry.type === 'custom-title') customTitle = readTrimmedString(entry.customTitle ?? entry.title) ?? customTitle;
    else if (entry.type === 'ai-title') aiTitle = readTrimmedString(entry.aiTitle ?? entry.title) ?? aiTitle;
    else if (entry.type === 'summary') summaryTitle = readTrimmedString(entry.summary ?? entry.title) ?? summaryTitle;
  }
  return customTitle ?? aiTitle ?? summaryTitle;
}

function isSkippableEmptyWakeTurn(msg: ForkInput['scopeMessages'][number]): boolean {
  if (msg.senderKind === 'system') return true;
  if (msg.meta?.suppressedNoReply === true || msg.meta?.providerWake === true) return true;
  const trimmed = msg.content.trim();
  const hasAttachments = Array.isArray(msg.meta?.attachments) && msg.meta.attachments.length > 0;
  return !hasAttachments && (trimmed.length === 0 || trimmed === 'NO_REPLY');
}

function latestVisibleMessage(scopeMessages: ForkInput['scopeMessages']) {
  for (let i = scopeMessages.length - 1; i >= 0; i -= 1) {
    if (!isSkippableEmptyWakeTurn(scopeMessages[i])) return scopeMessages[i];
  }
  return undefined;
}

function isClaudeForkCandidate(input: ForkInput) {
  return resolveSingleMemberEffectiveForkHarness(input) === 'claude-code'
    && latestVisibleMessage(input.scopeMessages)?.id === input.targetMessage.id;
}

export async function tryNativeClaudeFork(input: ForkInput): Promise<NativeAgyForkResult> {
  if (!isClaudeForkCandidate(input)) return fallback;
  const [member] = input.source.members;
  const { partnerId } = member;
  const sourceId = sourceSession(input, partnerId);
  if (!sourceId) return fallback;
  try {
    const forked = await input.sessionPool.ensureScopeSession({
      conversationId: input.newConversationId, threadId: null, partnerId, harness: 'claude-code', cwd: input.source.cwd,
      launchOverride: { resumeExternalSessionId: sourceId, forkSession: true, forkExternalSessionId: randomUUID() },
    });
    const state = forked.handle.getState?.()?.state;
    const healthy = state !== 'closed' && state !== 'errored';
    const externalSessionId = forked.handle.externalSessionId?.trim();
    if (healthy && externalSessionId && externalSessionId !== sourceId && forked.harness === 'claude-code') {
      recordPendingClaudeFork(input.store, input.newConversationId, {
        forkSessionId: externalSessionId,
        parentSessionId: sourceId,
        partnerId,
        cwd: input.source.cwd,
      });
      return { usedNativeFork: true, forkStrategy: 'native-latest', externalSessionId, agyAccountId: null };
    }
  } catch {
    // The new conversation already has its history copy. Discard only its failed binding.
  }
  const key = buildScopeKey(input.newConversationId, null, partnerId);
  await input.sessionPool.closeScopeSession(key).catch(() => undefined);
  input.sessionPool.clearScopeExternalSessionBinding(input.newConversationId, partnerId, 'claude-code', null);
  return fallback;
}
