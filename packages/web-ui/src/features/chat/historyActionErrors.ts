/**
 * Purpose: Pure error classification and message extraction helpers for history rewind/edit actions.
 * Context: Shared across RewindConfirmDialog & messageEditStore without React coupling.
 * Exports/Usage: Export isSessionRunningError and extractHistoryActionErrorMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../api/daemonClient.ts.
 */
import { DaemonApiError } from '../../api/daemonClient.ts';

export function isSessionRunningError(error: unknown): boolean {
  if (error instanceof DaemonApiError) {
    return error.status === 409 || error.code === 'SESSION_RUNNING';
  }
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; code?: unknown };
  return record.status === 409 || record.code === 'SESSION_RUNNING';
}

export function extractHistoryActionErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}
