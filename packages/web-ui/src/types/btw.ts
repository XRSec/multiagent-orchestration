/**
 * Purpose: Frozen Web UI domain contracts for ephemeral Right-Sidebar Side Question (`/btw`).
 * Context: Mirrors POST /api/conversations/:id/btw and /btw/stream request and response schemas without runtime dependencies.
 * Exports/Usage: Export SideQuestionHistoryItem, SideQuestionInput, SideQuestionResult, and SideQuestionStreamMeta from './btw.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

export interface SideQuestionHistoryItem {
  readonly question: string;
  readonly answer: string;
}

export interface SideQuestionInput {
  readonly question: string;
  readonly history?: readonly SideQuestionHistoryItem[];
  readonly model?: string;
}

export interface SideQuestionResult {
  readonly id: string;
  readonly conversationId: string;
  readonly question: string;
  readonly answer: string;
  readonly model: string | null;
  readonly durationMs: number;
  readonly createdAt: string;
}

export interface SideQuestionStreamMeta {
  readonly model: string | null;
  readonly harness: string;
  readonly contextSummary: {
    readonly digestCount: number;
    readonly messageCount: number;
    readonly affairCount: number;
  };
}
