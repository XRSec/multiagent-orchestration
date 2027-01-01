/**
 * Purpose: Shared UserQuestionPolicy resolution and hard-gating payload builders for AGY and Claude Code sessions.
 * Context: Prevents group specialists and dispatched workers from parking interactive user questions when blocked/auto-cancelled.
 * Exports/Usage: Export resolveUserQuestionPolicy, buildBlockedElicitationOutcome, buildBlockedAcpPermissionOutcome, buildBlockedClaudeQuestionDecision.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, ./acp-elicitation.ts, ./claude-code-stdio-transport.ts.
 */
import {
  BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
  type PermissionOption,
  type PermissionPolicy,
  type PermissionQuestionItem,
  type UserQuestionPolicy,
} from '../contracts.ts';
import type { AcpElicitationRpcResponse } from './acp-elicitation.ts';
import { buildControlDecisionEnvelope } from './claude-code-stdio-transport.ts';

export const AUTO_CANCEL_USER_QUESTION_MESSAGE =
  'Interactive user questions (ask_question / AskUserQuestion) are disabled under auto_cancel policy. Continue autonomously or include blockers in your handoff.';

export interface PermissionDenialDiagnostic {
  readonly code: 'permission_denied' | 'permission_cancelled' | 'session_closed' | 'no_allow_option';
  readonly reason: string;
  readonly explanation: string;
  readonly toolName: string;
}

export type PermissionTurnEventPayload =
  | { kind: 'permission_requested'; requestId: string; toolName: string; summary: string; options: PermissionOption[]; questions?: PermissionQuestionItem[]; autoResolved?: boolean }
  | { kind: 'permission_resolved'; requestId: string; outcome: 'selected' | 'cancelled'; optionId?: string; reason?: string; explanation?: string; diagnostic?: PermissionDenialDiagnostic };

export type PermissionRpcResponse =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

export type BlockedUserQuestionPolicy = Exclude<UserQuestionPolicy, 'allow'>;

export function resolveUserQuestionPolicy(policy?: UserQuestionPolicy): UserQuestionPolicy {
  return policy ?? 'allow';
}

export function buildUserQuestionDenial(
  policy: BlockedUserQuestionPolicy,
  toolName: string,
): {
  reason: 'user_question_blocked_to_lead' | 'user_question_auto_cancelled';
  explanation: string;
  diagnostic: PermissionDenialDiagnostic;
} {
  if (policy === 'block_to_lead') {
    const reason = 'user_question_blocked_to_lead' as const;
    const explanation = BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE;
    return {
      reason,
      explanation,
      diagnostic: { code: 'permission_denied', reason, explanation, toolName },
    };
  }
  const reason = 'user_question_auto_cancelled' as const;
  const explanation = AUTO_CANCEL_USER_QUESTION_MESSAGE;
  return {
    reason,
    explanation,
    diagnostic: { code: 'permission_cancelled', reason, explanation, toolName },
  };
}

export function buildBlockedElicitationOutcome(
  policy: BlockedUserQuestionPolicy,
  requestId: string,
  toolName: string,
): {
  resolved: Extract<PermissionTurnEventPayload, { kind: 'permission_resolved' }>;
  rpcResponse: AcpElicitationRpcResponse;
} {
  const { reason, explanation, diagnostic } = buildUserQuestionDenial(policy, toolName);
  return {
    resolved: {
      kind: 'permission_resolved',
      requestId,
      outcome: 'cancelled',
      reason,
      explanation,
      diagnostic,
    },
    rpcResponse: policy === 'block_to_lead' ? { action: 'decline' } : { action: 'cancel' },
  };
}

export function buildBlockedAcpPermissionOutcome(
  policy: BlockedUserQuestionPolicy,
  requestId: string,
  toolName: string,
  rejectOption?: PermissionOption,
): {
  resolved: Extract<PermissionTurnEventPayload, { kind: 'permission_resolved' }>;
  rpcResponse: PermissionRpcResponse;
} {
  const { reason, explanation, diagnostic } = buildUserQuestionDenial(policy, toolName);
  if (policy === 'block_to_lead' && rejectOption) {
    return {
      resolved: {
        kind: 'permission_resolved',
        requestId,
        outcome: 'selected',
        optionId: rejectOption.optionId,
        reason,
        explanation,
        diagnostic,
      },
      rpcResponse: { outcome: { outcome: 'selected', optionId: rejectOption.optionId } },
    };
  }
  return {
    resolved: {
      kind: 'permission_resolved',
      requestId,
      outcome: 'cancelled',
      reason,
      explanation,
      diagnostic,
    },
    rpcResponse: { outcome: { outcome: 'cancelled' } },
  };
}

export function buildBlockedClaudeQuestionDecision(
  policy: BlockedUserQuestionPolicy,
  requestId: string,
  toolName: string,
  cliRequestId: string,
  originalInput: Record<string, unknown>,
  toolUseID?: string,
): {
  resolved: Extract<PermissionTurnEventPayload, { kind: 'permission_resolved' }>;
  envelope: Record<string, unknown>;
} {
  const { reason, explanation, diagnostic } = buildUserQuestionDenial(policy, toolName);
  return {
    resolved: {
      kind: 'permission_resolved',
      requestId,
      outcome: 'cancelled',
      reason,
      explanation,
      diagnostic,
    },
    envelope: buildControlDecisionEnvelope(cliRequestId, false, originalInput, toolUseID, explanation),
  };
}

export function buildClaudeAutoControlDecision(input: {
  isClosed: boolean;
  isUserQuestion: boolean;
  permissionPolicy: PermissionPolicy;
  userQuestionPolicy: UserQuestionPolicy;
  requestId: string;
  toolName: string;
  cliRequestId: string;
  originalInput: Record<string, unknown>;
  toolUseID?: string;
}): {
  resolved: Extract<PermissionTurnEventPayload, { kind: 'permission_resolved' }>;
  envelope: Record<string, unknown>;
} | undefined {
  if (!input.isClosed && input.isUserQuestion && input.userQuestionPolicy !== 'allow') {
    return buildBlockedClaudeQuestionDecision(
      input.userQuestionPolicy, input.requestId, input.toolName, input.cliRequestId, input.originalInput, input.toolUseID,
    );
  }
  const shouldAutoAllow = !input.isClosed && input.permissionPolicy === 'auto-allow' && !input.isUserQuestion;
  if (!input.isClosed && !shouldAutoAllow) return undefined;
  return {
    resolved: {
      kind: 'permission_resolved',
      requestId: input.requestId,
      outcome: shouldAutoAllow ? 'selected' : 'cancelled',
      ...(shouldAutoAllow ? { optionId: 'allow' } : {}),
    },
    envelope: buildControlDecisionEnvelope(input.cliRequestId, shouldAutoAllow, input.originalInput, input.toolUseID),
  };
}
