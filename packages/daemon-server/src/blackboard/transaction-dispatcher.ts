/**
 * Purpose: Dedicated BlackboardTransactionDispatcher enforcing Three-Gate checks, pre-trimming, and structured E-<seq> persistence.
 * Context: Provides a unified transaction entry point for user, partner, and system blackboard submissions with optional CompanionDistillerService.
 * Exports/Usage: Export BlackboardTransactionSender, BlackboardTransactionInput, BlackboardTransactionResult, BlackboardTransactionDispatcher.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./companion-distiller.ts, ./epoch-store.ts, ./group-blackboard-store.ts, ./message-trimmer.ts.
 */
import {
  shouldDistillConversation,
  type CompanionDistillerService,
} from './companion-distiller.ts';
import type { EpochStore } from './epoch-store.ts';
import { GroupBlackboardStore, type ConversationDistillMode } from './group-blackboard-store.ts';
import { trimMessageForDistiller } from './message-trimmer.ts';

export interface BlackboardTransactionSender {
  readonly kind: 'user' | 'partner' | 'system';
  readonly id: string;
}

export interface BlackboardTransactionInput {
  readonly threadId?: string | null;
  readonly conversationId: string;
  readonly sender: BlackboardTransactionSender;
  readonly content: string;
  readonly rawMessageId?: string | null;
  readonly cwd?: string | null;
  readonly sessionRole?: string;
  readonly externalSessionId?: string | null;
  readonly harness?: string | null;
  readonly toolFootprint?: string | null;
}

export interface BlackboardTransactionResult {
  readonly accepted: boolean;
  readonly skippedReason?: string;
  readonly entrySeq?: number;
  readonly fact?: string;
  readonly inferredIntent?: string | null;
  readonly trimmed?: boolean;
}

export interface BlackboardTransactionDispatcherOptions {
  readonly store: GroupBlackboardStore;
  readonly companionDistiller?: CompanionDistillerService;
  readonly epochStore?: EpochStore;
}

function formatActorId(sender: BlackboardTransactionSender): string {
  const cleanId = sender.id.trim();
  if (sender.kind === 'user') return 'user';
  if (sender.kind === 'partner') {
    return cleanId.startsWith('partner:') ? cleanId : `partner:${cleanId}`;
  }
  return cleanId.startsWith('system:') ? cleanId : `system:${cleanId}`;
}

function buildDeterministicFact(trimmedText: string, toolFootprint?: string | null): string {
  const compact = trimmedText.replace(/\s+/g, ' ').trim();
  if (toolFootprint && toolFootprint.trim()) {
    return `${compact.slice(0, 200)} (${toolFootprint.trim()})`;
  }
  return compact.slice(0, 240);
}

export class BlackboardTransactionDispatcher {
  private readonly store: GroupBlackboardStore;
  private readonly companionDistiller?: CompanionDistillerService;
  private readonly epochStore?: EpochStore;

  constructor(storeOrOptions: GroupBlackboardStore | BlackboardTransactionDispatcherOptions) {
    if (storeOrOptions instanceof GroupBlackboardStore) {
      this.store = storeOrOptions;
    } else {
      this.store = storeOrOptions.store;
      this.companionDistiller = storeOrOptions.companionDistiller;
      this.epochStore = storeOrOptions.epochStore;
    }
  }

  private resolveDistillMode(conversationId: string): ConversationDistillMode {
    const tableRow = this.store.db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
      .get() as { present?: number } | undefined;
    if (tableRow?.present !== 1) return 'auto';
    return this.store.getConversationDistillMode(conversationId);
  }

  private recordSessionProvenance(input: BlackboardTransactionInput): void {
    if (!this.epochStore || input.sender.kind !== 'partner') return;
    if (!input.externalSessionId && !input.harness) return;
    const active = this.epochStore.ensureActiveEpoch(
      input.conversationId,
      input.sender.id,
      0,
      input.harness ?? null, input.threadId,
    );
    if (needsSessionProvenance(input, active)) {
      this.epochStore.updateEpochTokens(
        active.id,
        active.contextTokens,
        input.externalSessionId ?? null,
        { harness: input.harness ?? null },
      );
    }
  }

  private async distillPayload(
    input: BlackboardTransactionInput,
    actorId: string,
    trimmedText: string,
    distillMode: ConversationDistillMode,
  ): Promise<{ fact: string; inferredIntent: string | null; touchedFiles: readonly string[] }> {
    if (this.companionDistiller) {
      const distilled = await this.companionDistiller.enqueueBeat2PostTurn({
        conversationId: input.conversationId, threadId: input.threadId,
        actorId,
        content: input.content,
        rawMessageId: input.rawMessageId,
        cwd: input.cwd ?? undefined,
        sessionRole: input.sessionRole,
        distillMode,
        toolFootprint: input.toolFootprint ?? undefined,
      });
      if (distilled) {
        return {
          fact: distilled.fact,
          inferredIntent: distilled.inferredIntent.trim() ? distilled.inferredIntent.trim() : null,
          touchedFiles: [...distilled.anchors],
        };
      }
    }
    return {
      fact: buildDeterministicFact(trimmedText, input.toolFootprint),
      inferredIntent: null,
      touchedFiles: [],
    };
  }

  async dispatch(input: BlackboardTransactionInput): Promise<BlackboardTransactionResult> {
    if (!input.conversationId.trim() || !input.sender.id.trim()) {
      return { accepted: false, skippedReason: 'invalid_identity' };
    }
    if (!input.content.trim()) {
      return { accepted: false, skippedReason: 'empty_content' };
    }

    const distillMode = this.resolveDistillMode(input.conversationId);
    if (!shouldDistillConversation(input.sessionRole, distillMode)) {
      return {
        accepted: false,
        skippedReason: distillMode === 'off' ? 'distill_mode_off' : `session_role_blocked:${input.sessionRole}`,
      };
    }

    const trimmed = trimMessageForDistiller(input.content, input.rawMessageId);
    const actorId = formatActorId(input.sender);
    const { fact, inferredIntent, touchedFiles } = await this.distillPayload(
      input,
      actorId,
      trimmed.text,
      distillMode,
    );

    const entry = this.store.appendEntry({
      conversationId: input.conversationId, threadId: input.threadId,
      actorId,
      summary: fact.slice(0, 240),
      cwd: input.cwd ?? null,
      fact,
      inferredIntent,
      rawMessageId: input.rawMessageId ?? null,
      rawBytes: Buffer.byteLength(input.content, 'utf8'),
      touchedFiles,
    });
    this.recordSessionProvenance(input);

    return {
      accepted: true,
      entrySeq: entry.entrySeq,
      fact,
      inferredIntent,
      trimmed: trimmed.truncated,
    };
  }
}

function needsSessionProvenance(input: BlackboardTransactionInput, active: { externalSessionId: string | null; harness: string | null }) {
  return (input.externalSessionId && !active.externalSessionId) || (input.harness && !active.harness);
}
