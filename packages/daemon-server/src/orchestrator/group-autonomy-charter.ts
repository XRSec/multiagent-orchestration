/**
 * Purpose: Universal role-based group autonomy policy resolution, <group_role_charter> prompt builders, and UserQuestionPolicy gating helpers.
 * Context: Enforces A-206 Layer B.2 universal Lead tactical proxy behavior and hard-blocks specialist/worker direct user questions.
 * Exports/Usage: Export resolveGroupAutonomyPolicy, resolveSessionUserQuestionPolicy, buildGroupRoleCharterBlock, buildWaveSettledLeadGuidance, buildWorkerQuestionLeadGuidance, formatWorkerQuestionWakePrompt, appendGroupRoleCharterPrompt, shouldBlockInteractiveUserQuestionForScope.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../contracts*.ts, ./ask-answer-meta.ts.
 */
import type { UserQuestionPolicy } from '@multiagent/agent-bridge/contracts';
import {
  GroupAutonomyPolicySchema,
  normalizeEscalationRedLines,
  type ConversationKind,
  type ConversationRecord,
  type GroupAutonomyPolicy,
  type MemberRole,
} from '../contracts.ts';
import type { WorkerQuestionRecord } from '../contracts-dispatch.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { isAskQuestionTicket } from './ask-answer-meta.ts';

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function resolveGroupAutonomyPolicy(
  conversation?: Pick<ConversationRecord, 'kind' | 'members' | 'meta'> | null,
): GroupAutonomyPolicy {
  const parsed = GroupAutonomyPolicySchema.safeParse(conversation?.meta?.autonomyPolicy);
  if (parsed.success) return parsed.data;
  const hasGroupLead =
    conversation?.kind === 'group' && conversation.members.some((member) => member.role === 'lead');
  return hasGroupLead ? 'autonomous_tactical' : 'ask_user';
}

export function resolveEscalationRedLines(
  conversation?: Pick<ConversationRecord, 'meta'> | null,
): string[] {
  const raw = conversation?.meta?.escalationRedLines;
  if (!Array.isArray(raw)) return [];
  return normalizeEscalationRedLines(raw.filter((item): item is string => typeof item === 'string'));
}

export interface ResolveSessionUserQuestionPolicyInput {
  readonly conversationKind?: ConversationKind;
  readonly memberRole?: MemberRole;
  readonly hasGroupLead?: boolean;
  readonly isManagedWorker?: boolean;
}

export function resolveSessionUserQuestionPolicy(
  input: ResolveSessionUserQuestionPolicyInput,
): UserQuestionPolicy {
  if (input.isManagedWorker === true) return 'block_to_lead';
  if (input.conversationKind === 'group' && input.hasGroupLead === true && input.memberRole !== 'lead') {
    return 'block_to_lead';
  }
  return 'allow';
}

function formatRedLinesSection(escalationRedLines?: readonly string[]): string[] {
  const lines = normalizeEscalationRedLines(escalationRedLines);
  if (lines.length === 0) return [];
  return ['Owner Escalation Red Lines (always escalate to the user before crossing):', ...lines.map((item) => `- ${item}`)];
}

function buildLeadCharterLines(autonomyPolicy: GroupAutonomyPolicy, redLines: readonly string[]): string[] {
  const header = `<group_role_charter role="lead" autonomy="${escapeAttr(autonomyPolicy)}">`;
  const body =
    autonomyPolicy === 'autonomous_tactical'
      ? [
          'You are the Group Lead acting as the user tactical proxy.',
          '- Decide and dispatch in-scope engineering, bugfix, verification, retry, and next-stage transitions immediately without pausing to ask the user.',
          '- Resolve worker <worker_question> escalations directly via tools.answer_worker.',
          '- Never call ask_question / AskUserQuestion when an option is already marked (Recommended) and crosses zero Owner Red Lines.',
          '- Escalate to the user strictly on Owner Red Lines (irreversible external actions, destructive git history rewrites, unbudgeted external spend/publishing, explicit group escalationRedLines, or genuine unresolvable preference ambiguity).',
          '- Emit a concise 1-line post-decision transparency note whenever you make a tactical choice on the user behalf.',
        ]
      : [
          'You are the Group Lead operating under ask_user autonomy.',
          '- Coordinate specialists and answer clearly scoped technical/path <worker_question> escalations via tools.answer_worker.',
          '- Consult the user via ask_question / AskUserQuestion before committing ambiguous architectural choices, user-preference trade-offs, or Owner Red Lines.',
        ];
  return [header, ...body, ...formatRedLinesSection(redLines), '</group_role_charter>'];
}

function buildSpecialistCharterLines(redLines: readonly string[]): string[] {
  return [
    '<group_role_charter role="specialist" user_question_policy="block_to_lead">',
    'You are a Group Specialist in a Lead-coordinated group. Interactive user questions (ask_question / AskUserQuestion) are hard-disabled at runtime.',
    '- Escalate decisions, scope/write-lease requests, and blockers to your Group Lead via tools.ask_lead({ jobId, question, context, options }) or include them in your structured handoff / tools.reply_lead.',
    '- Never attempt to ask the user directly.',
    ...formatRedLinesSection(redLines),
    '</group_role_charter>',
  ];
}

export function buildGroupRoleCharterBlock(input: {
  readonly role: MemberRole;
  readonly autonomyPolicy: GroupAutonomyPolicy;
  readonly escalationRedLines?: readonly string[];
}): string {
  const redLines = normalizeEscalationRedLines(input.escalationRedLines);
  const lines =
    input.role === 'lead'
      ? buildLeadCharterLines(input.autonomyPolicy, redLines)
      : buildSpecialistCharterLines(redLines);
  return lines.join('\n');
}

export function buildWaveSettledLeadGuidance(autonomyPolicy: GroupAutonomyPolicy): string {
  if (autonomyPolicy === 'autonomous_tactical') {
    return 'Autonomous tactical proxy: review <worker_handoff> summaries, decide and dispatch in-scope next-stage transitions, bugfixes, retries, or verification passes immediately, emit a 1-line transparency note on tactical decisions, and escalate to the user ONLY on Owner Red Lines or genuine unresolvable preference ambiguity.';
  }
  return 'Review <worker_handoff> summaries, dispatch clearly scoped fixes/verification, and consult the user via ask_question / AskUserQuestion for ambiguous preference trade-offs or Owner Red Lines.';
}

export function buildWorkerQuestionLeadGuidance(autonomyPolicy: GroupAutonomyPolicy): string {
  if (autonomyPolicy === 'autonomous_tactical') {
    return 'Autonomous tactical proxy: decide and resolve this worker question directly via tools.answer_worker (never defer in-scope tactical choices or (Recommended) options to ask_question); escalate to the user ONLY on Owner Red Lines or genuine unresolvable preference ambiguity.';
  }
  return 'Answer clearly scoped technical/path questions directly via tools.answer_worker; escalate to the user via ask_question only if this hits user preference ambiguity or Owner Red Lines.';
}

export function formatWorkerQuestionWakePrompt(
  question: WorkerQuestionRecord,
  autonomyPolicy: GroupAutonomyPolicy = 'autonomous_tactical',
): string {
  const lines = [
    `<worker_question questionId="${escapeAttr(question.id)}" jobId="${escapeAttr(question.jobId ?? '')}" from="${escapeAttr(question.fromPartnerId)}">`,
    `Question: ${question.question}`,
  ];
  if (question.context) lines.push(`Context: ${question.context}`);
  if (question.options.length > 0) lines.push(`Options: ${question.options.join(' | ')}`);
  lines.push(`Guidance: ${buildWorkerQuestionLeadGuidance(autonomyPolicy)}`);
  lines.push(`Respond via: tools.answer_worker({ questionId: "${question.id}", answer: "..." })`);
  lines.push('</worker_question>');
  return lines.join('\n');
}

export function appendGroupRoleCharterPrompt(input: {
  readonly store: Pick<DaemonSqliteStore, 'getConversation'>;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly prompt: string;
}): string {
  const conv = input.store.getConversation(input.conversationId);
  if (!conv || conv.kind !== 'group') return input.prompt;
  const hasGroupLead = conv.members.some((member) => member.role === 'lead');
  if (!hasGroupLead) return input.prompt;
  const member = conv.members.find((item) => item.partnerId === input.partnerId);
  if (!member) return input.prompt;
  const charter = buildGroupRoleCharterBlock({
    role: member.role,
    autonomyPolicy: resolveGroupAutonomyPolicy(conv),
    escalationRedLines: resolveEscalationRedLines(conv),
  });
  return input.prompt ? `${input.prompt}\n\n${charter}` : charter;
}

export function shouldBlockInteractiveUserQuestionForScope(input: {
  readonly store: Pick<DaemonSqliteStore, 'getConversation'>;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly event: { readonly toolName: string; readonly questions?: readonly unknown[] };
}): boolean {
  if (!isAskQuestionTicket({ toolName: input.event.toolName, questions: input.event.questions as never })) {
    return false;
  }
  const conv = input.store.getConversation?.(input.conversationId);
  if (!conv) return false;
  const hasGroupLead = conv.members.some((member) => member.role === 'lead');
  const memberRole = conv.members.find((member) => member.partnerId === input.partnerId)?.role;
  return (
    resolveSessionUserQuestionPolicy({
      conversationKind: conv.kind,
      memberRole,
      hasGroupLead,
      isManagedWorker: false,
    }) === 'block_to_lead'
  );
}
