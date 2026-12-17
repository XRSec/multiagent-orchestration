/**
 * Purpose: Frozen Web UI domain contracts for ephemeral Right-Sidebar Side Question (`/btw`).
 * Context: Mirrors POST /api/conversations/:id/btw and /btw/stream request and response schemas without runtime dependencies.
 * Exports/Usage: Export SideQuestionHistoryItem, SideQuestionInput, SideQuestionResult, SideQuestionStreamMeta, SideQuestionToolStep, and SideQuestionAttachmentMeta from './btw.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */
import type { ImageAttachment } from './index.ts';

export interface SideQuestionHistoryItem {
  readonly question: string;
  readonly answer: string;
}

export interface SideQuestionToolStep {
  readonly toolName: string;
  readonly summary?: string;
  readonly status: string;
}

export interface SideQuestionAttachmentMeta {
  readonly id: string;
  readonly name?: string;
  readonly mimeType: string;
  readonly dataBase64?: string;
}

export interface SideQuestionInput {
  readonly question: string;
  readonly history?: readonly SideQuestionHistoryItem[];
  readonly model?: string;
  readonly attachments?: readonly ImageAttachment[];
  readonly enableReadOnlyTools?: boolean;
}

export interface SideQuestionResult {
  readonly id: string;
  readonly conversationId: string;
  readonly question: string;
  readonly answer: string;
  readonly model: string | null;
  readonly durationMs: number;
  readonly createdAt: string;
  readonly attachments?: readonly SideQuestionAttachmentMeta[];
  readonly readOnlyToolsEnabled?: boolean;
  readonly toolSteps?: readonly SideQuestionToolStep[];
}

export interface SideQuestionStreamMeta {
  readonly model: string | null;
  readonly harness: string;
  readonly readOnlyToolsEnabled?: boolean;
  readonly contextSummary: {
    readonly digestCount: number;
    readonly messageCount: number;
    readonly affairCount: number;
  };
}
