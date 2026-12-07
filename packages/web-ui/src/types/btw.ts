/**
 * Purpose: Frozen Web UI domain contracts for Track T16 ephemeral Right-Sidebar Side Question (`/btw`).
 * Context: Mirrors POST /api/conversations/:id/btw request and response schemas without runtime dependencies.
 * Exports/Usage: Export SideQuestionHistoryItem, SideQuestionInput, and SideQuestionResult from './btw.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

export interface SideQuestionHistoryItem {
  readonly question: string;
  readonly answer: string;
}

export interface SideQuestionInput {
  readonly question: string;
  readonly history?: readonly SideQuestionHistoryItem[];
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
