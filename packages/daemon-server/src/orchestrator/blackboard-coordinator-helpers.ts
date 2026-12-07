/**
 * Purpose: Pure helper routines for BlackboardCoordinator (active S/U digest collection, touched-file extraction, and Beat 1 async backfill).
 * Context: Keeps blackboard-coordinator.ts strictly <= 500 lines and all functions <= 50 lines.
 * Exports/Usage: Export extractTouchedFiles, collectActiveGroupDigestHints, and runBeat1WithAsyncBackfill.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/index.ts, ../blackboard/companion-distiller.ts.
 */
import type { CompanionBriefResult, CompanionDistillerService } from '../blackboard/companion-distiller.ts';
import { recordPostTurnEntry, type GroupBlackboardStore } from '../blackboard/index.ts';
import type { DigestPatch, PartnerGroupCursorRecord } from '../blackboard/types.ts';
import type {
  ConversationRecord,
  CreateBlackboardDigestInput,
  PatchBlackboardDigestInput,
} from '../contracts.ts';
import type { ActiveTurnTracker } from './turn-trajectory.ts';

const MAX_PROMPT_ACTIVE_DIGESTS = 10;
const MAX_DIGEST_HINT_CHARS = 180;

function extractToolCallFilePath(call: unknown): string | null {
  if (!call || typeof call !== 'object') return null;
  const args = (call as { arguments?: Record<string, unknown> }).arguments;
  if (!args) return null;
  for (const key of ['path', 'file', 'file_path', 'TargetFile']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function extractTouchedFiles(settled: ActiveTurnTracker | null): string[] {
  if (!settled) return [];
  const meta = settled.trajectory.buildMeta(new Date().toISOString());
  const toolCalls = Array.isArray(meta.trajectory.toolCalls) ? meta.trajectory.toolCalls : [];
  const files = new Set<string>();
  for (const call of toolCalls) {
    const filePath = extractToolCallFilePath(call);
    if (filePath) files.add(filePath);
  }
  return Array.from(files).slice(0, 16);
}

export function collectActiveGroupDigestHints(
  blackboard: GroupBlackboardStore,
  conversationId: string,
  limit = MAX_PROMPT_ACTIVE_DIGESTS,
): string[] {
  const groupDigests = blackboard
    .listDigests({ scopeType: 'group', conversationId, status: 'active' })
    .filter((d) => /^[SUW]-/.test(d.keyId));
  const workspaceDigests = blackboard.listDigests({ scopeType: 'workspace', conversationId, status: 'active' });
  const combined = [...workspaceDigests, ...groupDigests];
  if (combined.length === 0) return [];
  const latest = combined
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.keyId.localeCompare(a.keyId))
    .slice(0, Math.max(1, limit))
    .sort((a, b) => a.keyId.localeCompare(b.keyId));
  return latest.map((d) => `${d.keyId}: ${d.content.replace(/\s+/g, ' ').trim().slice(0, MAX_DIGEST_HINT_CHARS)}`);
}

export function buildCreateDigestPatch(input: CreateBlackboardDigestInput): DigestPatch {
  return {
    op: 'ADD',
    scopeType: input.scopeType,
    ...(input.prefix ? { prefix: input.prefix } : {}),
    ...(input.keyId ? { keyId: input.keyId } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    content: input.content,
  };
}

export function buildMutateDigestPatch(input: PatchBlackboardDigestInput): DigestPatch {
  if (input.op === 'REVOKE') {
    return {
      op: 'REVOKE',
      targetKeyId: input.keyId,
      ...(input.scopeType ? { scopeType: input.scopeType } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    };
  }
  return {
    op: 'SUPERSEDE',
    targetKeyId: input.keyId,
    content: input.content ?? '',
    ...(input.scopeType ? { scopeType: input.scopeType } : {}),
    ...(input.newKeyId ? { newKeyId: input.newKeyId } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  };
}

export function isEpochHydrationNeeded(
  cursor: PartnerGroupCursorRecord | undefined,
  groupEpoch: number,
  forceFresh?: boolean,
): boolean {
  if (forceFresh || !cursor) return true;
  return cursor.leaseEpoch < groupEpoch || cursor.estimatedTokens === 0;
}

function persistUserBeat1Entry(
  blackboard: GroupBlackboardStore,
  conversation: ConversationRecord,
  userText: string,
  brief: CompanionBriefResult,
  rawMessageId?: string,
): void {
  try {
    recordPostTurnEntry(blackboard, {
      conversationId: conversation.id,
      actorId: 'user',
      cwd: conversation.cwd,
      summary: brief.fact,
      fact: brief.fact,
      inferredIntent: brief.inferredIntent,
      rawMessageId,
      rawBytes: Buffer.byteLength(userText, 'utf8'),
    });
  } catch {
    // Non-fatal if store closed before late Beat 1 completion.
  }
}

export async function runBeat1WithAsyncBackfill(input: {
  readonly distiller: CompanionDistillerService;
  readonly blackboard: GroupBlackboardStore;
  readonly pendingTurnUserTexts: Map<string, string>;
  readonly conversation: ConversationRecord;
  readonly userText: string;
  readonly rawMessageId?: string;
  readonly sessionRole: string;
  readonly distillMode: 'auto' | 'off';
  readonly peerIndexHint?: string;
  readonly knownPartnerIds: readonly string[];
  readonly mentions: readonly string[];
}): Promise<CompanionBriefResult | null> {
  const activeDigests = collectActiveGroupDigestHints(input.blackboard, input.conversation.id);
  const brief = await input.distiller.runBeat1PreTurn({
    conversationId: input.conversation.id,
    userText: input.userText,
    rawMessageId: input.rawMessageId,
    sessionRole: input.sessionRole,
    distillMode: input.distillMode,
    peerIndexHint: input.peerIndexHint,
    activeDigests,
    knownPartnerIds: input.knownPartnerIds,
    mentions: input.mentions,
    onLateResult: (lateBrief) => {
      if (input.pendingTurnUserTexts.get(input.conversation.id) === input.userText) {
        input.pendingTurnUserTexts.delete(input.conversation.id);
      }
      persistUserBeat1Entry(input.blackboard, input.conversation, input.userText, lateBrief, input.rawMessageId);
    },
  });
  if (brief) {
    input.pendingTurnUserTexts.delete(input.conversation.id);
    persistUserBeat1Entry(input.blackboard, input.conversation, input.userText, brief, input.rawMessageId);
  }
  return brief;
}
