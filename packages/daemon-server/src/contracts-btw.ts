/**
 * Purpose: Frozen Track T16 wire contracts for conversation metadata updates and zero-tool /btw side questions.
 * Context: Re-exported by ./contracts.ts for @multiagent/daemon-server HTTP routes and Web UI clients.
 * Exports/Usage: Import SideQuestionInputSchema, SideQuestionInput, SideQuestionResult, DaemonSideQuestionFacade, and UpdateConversationMetaInput*.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and zod.
 */
import { z } from 'zod';
import { ImageAttachmentSchema } from '@multiagent/agent-bridge/contracts';

export type ConversationMetaRecord = Record<string, unknown>;

export const ConversationMetaPatchSchema = z.record(z.string().min(1), z.unknown());

export interface UpdateConversationMetaInput {
  readonly title?: string;
  readonly replyMode?: 'lead' | 'mentioned' | 'all';
  readonly archived?: boolean;
  readonly trashed?: boolean;
  readonly cwd?: string;
  readonly meta?: ConversationMetaRecord;
}

export const UpdateConversationMetaInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  replyMode: z.enum(['lead', 'mentioned', 'all']).optional(),
  archived: z.boolean().optional(),
  trashed: z.boolean().optional(),
  cwd: z.string().trim().min(1).optional(),
  meta: ConversationMetaPatchSchema.optional(),
});

export const SideQuestionHistoryItemSchema = z.object({
  question: z.string().min(1).max(8_000),
  answer: z.string().min(1).max(24_000),
});

export type SideQuestionHistoryItem = z.input<typeof SideQuestionHistoryItemSchema>;

export const SideQuestionInputSchema = z.object({
  question: z.string().trim().min(1).max(8_000),
  history: z.array(SideQuestionHistoryItemSchema).max(12).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  attachments: z.array(ImageAttachmentSchema).max(6).optional(),
  enableReadOnlyTools: z.boolean().optional(),
});

export type SideQuestionInput = z.input<typeof SideQuestionInputSchema>;

export interface SideQuestionResult {
  readonly id: string;
  readonly conversationId: string;
  readonly question: string;
  readonly answer: string;
  readonly model: string | null;
  readonly durationMs: number;
  readonly createdAt: string;
}

export interface SideQuestionToolStep {
  readonly toolName: string;
  readonly summary?: string;
  readonly status: string;
}

export interface SideQuestionStreamMeta {
  readonly model: string | null;
  readonly harness: string;
  readonly contextSummary: {
    readonly digestCount: number;
    readonly messageCount: number;
    readonly affairCount: number;
  };
  readonly readOnlyToolsEnabled?: boolean;
}

export interface SideQuestionStreamCallbacks {
  readonly onMeta?: (meta: SideQuestionStreamMeta) => void;
  readonly onToolStep?: (step: SideQuestionToolStep) => void;
  readonly onDelta?: (delta: string) => void;
  readonly signal?: AbortSignal;
}

export interface DaemonSideQuestionFacade {
  askSideQuestion(conversationId: string, input: SideQuestionInput): Promise<SideQuestionResult>;
  askSideQuestionStream?(
    conversationId: string,
    input: SideQuestionInput,
    callbacks?: SideQuestionStreamCallbacks,
  ): Promise<SideQuestionResult>;
}
