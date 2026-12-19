/**
 * Purpose: Decode Claude frame fields and permission decisions.
 * Context: Keep wire parsing separate from mutable session state.
 * Exports: Pure helpers for ClaudeSessionHandle.
 */
import type { PermissionResponseInput } from '../contracts.ts';
import type { ClaudeTransportCloseInfo } from './claude-code-stdio-transport.ts';
import { asRecord, extractStructuredPermissionQuestions, isInteractiveUserQuestionToolName, readString } from './claude-session-helpers.ts';

export function messageBlocks(frame: Record<string, unknown>): unknown[] {
  const raw = asRecord(frame.message)?.content;
  return Array.isArray(raw) ? raw : [];
}

export function validateOption(input: PermissionResponseInput): void {
  if (!input.cancelled && input.optionId && input.optionId !== 'allow' && input.optionId !== 'deny') {
    throw new Error(`Invalid permission optionId "${input.optionId}" for request "${input.requestId}"`);
  }
}

export function permissionChoice(input: PermissionResponseInput) {
  const hasAnswers = Boolean(input.answers && Object.keys(input.answers).length > 0) || Boolean(readString(input.customText));
  const effectiveOptionId = input.optionId ?? (!input.cancelled && hasAnswers ? 'allow' : undefined);
  return { effectiveOptionId, isCancelled: Boolean(input.cancelled) || !effectiveOptionId };
}

export function toolRequestFields(req: Record<string, unknown>) {
  const toolName = readString(req.tool_name) ?? readString(req.toolName) ?? 'unknown_tool';
  const originalInput = asRecord(req.input) ?? {};
  const toolUseID = readString(req.tool_use_id) ?? readString(req.toolUseID);
  const summary = Object.keys(originalInput).length === 0 ? toolName : `${toolName} ${JSON.stringify(originalInput).slice(0, 120)}`;
  const isUserQuestion = isInteractiveUserQuestionToolName(toolName);
  const questions = isUserQuestion ? extractStructuredPermissionQuestions(originalInput) : undefined;
  return { toolName, originalInput, toolUseID, summary, isUserQuestion, ...(questions?.length ? { questions } : {}) };
}

export function transportExitMessage(info: ClaudeTransportCloseInfo): string {
  const suffix = info.stderrTail ? ` | stderr: ${info.stderrTail.trim()}` : '';
  return info.error?.message ?? `Claude Code process exited unexpectedly (code=${info.code}, signal=${info.signal})${suffix}`;
}
