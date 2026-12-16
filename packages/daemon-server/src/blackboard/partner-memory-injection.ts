/**
 * Purpose: Byte-0 prompt-cache-safe scoped partner memory tail injection for DM and Group turns.
 * Context: Appends Tier 1 (dm) or Tier 2 (group_private) memories to the end of outbound user prompts without mutating static system prefixes.
 * Exports/Usage: Export AppendScopedPartnerMemoryTailInput, ConversationScopeLookup, and appendScopedPartnerMemoryTail.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ./partner-memory-store.ts.
 */
import type { ConversationRecord } from '../contracts.ts';
import {
  appendPartnerMemoryToUserPrompt,
  type PartnerMemoryStore,
} from './partner-memory-store.ts';

export interface ConversationScopeLookup {
  getConversation(conversationId: string): Pick<ConversationRecord, 'id' | 'kind' | 'cwd'> | undefined;
}

export interface AppendScopedPartnerMemoryTailInput {
  readonly prompt: string;
  readonly store: ConversationScopeLookup;
  readonly memoryStore?: PartnerMemoryStore | null;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly maxChars?: number;
}

export function appendScopedPartnerMemoryTail(input: AppendScopedPartnerMemoryTailInput): string {
  if (!input.memoryStore) return input.prompt;
  const conversationId = input.conversationId.trim();
  const partnerId = input.partnerId.trim();
  if (!conversationId || !partnerId) return input.prompt;

  const conversation = input.store.getConversation(conversationId);
  if (!conversation) return input.prompt;

  if (conversation.kind === 'dm') {
    const memories = input.memoryStore.listActiveMemories({
      partnerId,
      scopeKind: 'dm',
      workspaceRoot: conversation.cwd,
    });
    return appendPartnerMemoryToUserPrompt(input.prompt, memories, input.maxChars, 'partner_companion_memory');
  }

  if (conversation.kind === 'group') {
    const memories = input.memoryStore.listActiveMemories({
      partnerId,
      scopeKind: 'group_private',
      scopeId: conversationId,
    });
    return appendPartnerMemoryToUserPrompt(input.prompt, memories, input.maxChars, 'partner_group_private_memory');
  }

  return input.prompt;
}
