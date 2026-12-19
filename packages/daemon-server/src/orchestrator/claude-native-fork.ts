/** Purpose: Fork a single Claude Code session only at the latest visible message.
 * Context: Claude has no message-level ACP anchor. Earlier points use the history handoff.
 * Usage: Pass the same immutable fork input used by the AGY branch. */
import { randomUUID } from 'node:crypto';
import { buildScopeKey } from '../db/sqlite-store.ts';
import type { NativeAgyForkResult, tryNativeAgyForkForConversation } from './agy-native-fork.ts';

type ForkInput = Parameters<typeof tryNativeAgyForkForConversation>[0];
const fallback = { usedNativeFork: false, forkStrategy: 'epoch-handoff' } as const;

function sourceSession(input: ForkInput, partnerId: string) {
  const live = input.sessionPool.listConversationSessions(input.source.id)
    .find(s => s.threadId === input.threadId && s.partnerId === partnerId);
  if (live && live.harness !== 'claude-code') return undefined;
  const external = live?.handle.externalSessionId?.trim();
  if (external) return external;
  const persisted = input.store.getPartnerScopeSession(input.source.id, input.threadId, partnerId);
  return persisted?.harness === 'claude-code' ? persisted.externalSessionId?.trim() : undefined;
}

function isClaudeForkCandidate({ source, scopeMessages, targetMessage }: ForkInput) {
  return source.members.length === 1 && source.members[0].harness === 'claude-code' && scopeMessages.at(-1)?.id === targetMessage.id;
}

export async function tryNativeClaudeFork(input: ForkInput): Promise<NativeAgyForkResult> {
  const [member] = input.source.members;
  if (!isClaudeForkCandidate(input)) return fallback;
  const { partnerId } = member;
  const sourceId = sourceSession(input, partnerId);
  if (!sourceId) return fallback;
  try {
    const forked = await input.sessionPool.ensureScopeSession({
      conversationId: input.newConversationId, threadId: null, partnerId, harness: 'claude-code', cwd: input.source.cwd,
      launchOverride: { resumeExternalSessionId: sourceId, forkSession: true, forkExternalSessionId: randomUUID() },
    });
    const externalSessionId = forked.handle.externalSessionId?.trim();
    if (externalSessionId && externalSessionId !== sourceId && forked.harness === 'claude-code') {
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
