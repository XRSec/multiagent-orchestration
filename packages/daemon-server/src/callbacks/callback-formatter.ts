/**
 * Purpose: Compact final-completion callback summary formatter with 70/30 projection and anti-loop header.
 * Context: Formats conversation and managed-harness completion payloads for Castor, webhooks, and callback-only MCP channels.
 * Exports/Usage: Export FormattedCallbackPayload, FormatCallbackDeps, formatManagedHarnessCallbackPayload, formatConversationCallbackPayload.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax), ../contracts.ts, ../http/mbot-mcp-projection.ts.
 */
import type { GroupAffairsSnapshot } from '../blackboard/workflow-types.ts';
import type {
  ChatMessageRecord,
  ManagedHarnessRunRecord,
  TaskCallbackRecord,
} from '../contracts.ts';
import { DEFAULT_CALLBACK_MAX_CHARS } from '../contracts-callbacks.ts';
import { extractCompactTouchedFiles, truncateMcpText } from '../http/mbot-mcp-projection.ts';
import { extractTouchedFilesFromMessages } from '../orchestrator/workspace-snapshot-service.ts';

export interface FormattedCallbackPayload {
  readonly source: 'mbot';
  readonly callbackId: string;
  readonly label: string | null;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly summary: string;
  readonly conversationId: string | null;
  readonly runId: string | null;
  readonly hop: 1;
  readonly timestamp: string;
  readonly eventKind?: 'completed' | 'failed' | 'aborted' | 'turn_error' | 'permission_request';
  readonly conversationTitle?: string | null;
  readonly partnerName?: string | null;
  readonly touchedFilesCount?: number;
  readonly bodyText?: string;
}

export interface FormatCallbackDeps {
  readonly listMessages: (conversationId: string, threadId: string | null) => ChatMessageRecord[];
  readonly listManagedHarnesses: (conversationId?: string) => ManagedHarnessRunRecord[];
  readonly getConversationCwd: (conversationId: string) => string | undefined;
  readonly getConversationTitle?: (conversationId: string) => string | undefined;
  readonly getPartnerName?: (partnerId: string) => string | undefined;
  readonly getConversationAffairs?: (conversationId: string) => GroupAffairsSnapshot;
}

function formatAffairsSummary(affairs?: GroupAffairsSnapshot): string | null {
  if (!affairs) return null;
  const open = [...affairs.inProgress, ...affairs.awaitingVerify, ...affairs.todo];
  const all = [...open, ...affairs.done];
  if (all.length === 0) return null;
  const titles = all
    .slice(0, 4)
    .map((a) => `${a.affairKey}(${a.status})`)
    .join(', ');
  const suffix = all.length > 4 ? ` +${all.length - 4}` : '';
  return `Affairs: ${all.length} total (${open.length} open, ${affairs.done.length} done) [${titles}${suffix}]`;
}

function buildHeaderLines(input: {
  callbackId: string;
  label: string | null;
  status: string;
  targetLine: string;
}): string[] {
  const lines = [
    `[MBot Callback] id=${input.callbackId} hop=1 status=${input.status}`,
    input.targetLine,
  ];
  if (input.label) lines.push(`Label: ${input.label}`);
  return lines;
}

function resolveMaxChars(cb: TaskCallbackRecord): number {
  const requested = cb.options.maxChars;
  if (typeof requested === 'number' && Number.isFinite(requested)) {
    return Math.max(100, Math.min(8000, Math.trunc(requested)));
  }
  return DEFAULT_CALLBACK_MAX_CHARS;
}

function safeReadAffairs(
  deps: FormatCallbackDeps,
  conversationId: string | null,
): GroupAffairsSnapshot | undefined {
  if (!conversationId || conversationId === 'standalone' || !deps.getConversationAffairs) return undefined;
  try {
    return deps.getConversationAffairs(conversationId);
  } catch {
    return undefined;
  }
}

function resolveManagedHarnessBody(
  status: FormattedCallbackPayload['status'],
  run: ManagedHarnessRunRecord,
): string {
  if (status === 'completed') return (run.finalOutput ?? run.textBuffer ?? '').trim() || '(no output)';
  return (run.errorMessage ?? run.finalOutput ?? run.textBuffer ?? 'Managed harness did not produce output.').trim();
}

export function formatManagedHarnessCallbackPayload(
  cb: TaskCallbackRecord,
  run: ManagedHarnessRunRecord,
  deps: FormatCallbackDeps,
): FormattedCallbackPayload {
  const maxChars = resolveMaxChars(cb);
  const status: FormattedCallbackPayload['status'] =
    run.status === 'aborted' ? 'aborted' : run.status === 'failed' ? 'failed' : 'completed';
  const projected = truncateMcpText(resolveManagedHarnessBody(status, run), maxChars);
  const touched = extractCompactTouchedFiles(run);
  const affairsLine = formatAffairsSummary(safeReadAffairs(deps, run.parentConversationId));
  const lines = buildHeaderLines({
    callbackId: cb.id,
    label: cb.label,
    status,
    targetLine: `Target: managed_harness ${run.runId} (${run.role} / ${run.harness})`,
  });
  lines.push(`Touched files: ${touched.length}`);
  if (affairsLine) lines.push(affairsLine);
  lines.push('', projected.text);
  const convId = cb.conversationId;
  const conversationTitle = convId ? (deps.getConversationTitle?.(convId) ?? null) : null;
  const partnerName = run.parentPartnerId
    ? (deps.getPartnerName?.(run.parentPartnerId) ?? run.parentPartnerId)
    : run.role;
  return {
    source: 'mbot',
    callbackId: cb.id,
    label: cb.label,
    status,
    summary: lines.join('\n'),
    conversationId: cb.conversationId,
    runId: run.runId,
    hop: 1,
    timestamp: new Date().toISOString(),
    eventKind: status,
    conversationTitle,
    partnerName,
    touchedFilesCount: touched.length,
    bodyText: projected.text,
  };
}

function pickLastPartnerMessage(
  messages: readonly ChatMessageRecord[],
  triggerMessageId: string | null,
): ChatMessageRecord | undefined {
  const triggerIdx = triggerMessageId ? messages.findIndex((m) => m.id === triggerMessageId) : -1;
  const scope = triggerIdx >= 0 ? messages.slice(triggerIdx + 1) : messages;
  for (let i = scope.length - 1; i >= 0; i -= 1) {
    if (scope[i].senderKind === 'partner') return scope[i];
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].senderKind === 'partner') return messages[i];
  }
  return undefined;
}

function collectConversationTouchedCount(
  conversationId: string,
  messages: readonly ChatMessageRecord[],
  triggerMessageId: string | null,
  deps: FormatCallbackDeps,
): number {
  const files = new Set<string>();
  const cwd = deps.getConversationCwd(conversationId);
  if (cwd) {
    const triggerIdx = triggerMessageId ? messages.findIndex((m) => m.id === triggerMessageId) : -1;
    const recentMsgs = triggerIdx >= 0 ? messages.slice(triggerIdx + 1) : messages.slice(-10);
    for (const f of extractTouchedFilesFromMessages(recentMsgs, cwd)) files.add(f);
  }
  for (const run of deps.listManagedHarnesses(conversationId)) {
    for (const f of extractCompactTouchedFiles(run)) files.add(f);
  }
  return files.size;
}

function resolveConversationPresentationMeta(
  conversationId: string,
  lastPartner: ChatMessageRecord | undefined,
  deps: FormatCallbackDeps,
): { conversationTitle: string | null; partnerName: string | null } {
  const conversationTitle = conversationId ? (deps.getConversationTitle?.(conversationId) ?? null) : null;
  const partnerName = lastPartner ? (deps.getPartnerName?.(lastPartner.senderId) ?? lastPartner.senderId) : null;
  return { conversationTitle, partnerName };
}

export function formatConversationCallbackPayload(
  cb: TaskCallbackRecord,
  deps: FormatCallbackDeps,
): FormattedCallbackPayload {
  const conversationId = cb.conversationId ?? '';
  const messages = conversationId ? deps.listMessages(conversationId, cb.threadId) : [];
  const lastPartner = pickLastPartnerMessage(messages, cb.triggerMessageId);
  const status: FormattedCallbackPayload['status'] =
    lastPartner?.meta?.kind === 'turn_error' ? 'failed' : 'completed';
  const projected = truncateMcpText(lastPartner?.content?.trim() || '(no assistant reply)', resolveMaxChars(cb));
  const touchedCount = conversationId
    ? collectConversationTouchedCount(conversationId, messages, cb.triggerMessageId, deps)
    : 0;
  const affairsLine = formatAffairsSummary(safeReadAffairs(deps, conversationId));
  const threadSuffix = cb.threadId ? ` (thread ${cb.threadId})` : '';
  const lines = buildHeaderLines({
    callbackId: cb.id,
    label: cb.label,
    status,
    targetLine: `Target: conversation ${conversationId}${threadSuffix}`,
  });
  lines.push(`Touched files: ${touchedCount}`);
  if (affairsLine) lines.push(affairsLine);
  lines.push('', projected.text);
  const { conversationTitle, partnerName } = resolveConversationPresentationMeta(conversationId, lastPartner, deps);
  return {
    source: 'mbot',
    callbackId: cb.id,
    label: cb.label,
    status,
    summary: lines.join('\n'),
    conversationId: cb.conversationId,
    runId: cb.runId,
    hop: 1,
    timestamp: new Date().toISOString(),
    eventKind: status === 'failed' ? 'turn_error' : 'completed',
    conversationTitle,
    partnerName,
    touchedFilesCount: touchedCount,
    bodyText: projected.text,
  };
}

export function formatTestCallbackPayload(input: {
  callbackId?: string;
  label?: string | null;
  message?: string;
}): FormattedCallbackPayload {
  const id = input.callbackId ?? `test_${Date.now().toString(36)}`;
  const body = input.message?.trim() || 'Test callback from MBot daemon.';
  const lines = [
    `[MBot Callback] id=${id} hop=1 status=completed`,
    'Target: test',
    ...(input.label ? [`Label: ${input.label}`] : []),
    '',
    body,
  ];
  return {
    source: 'mbot',
    callbackId: id,
    label: input.label ?? 'Test Callback',
    status: 'completed',
    summary: lines.join('\n'),
    conversationId: null,
    runId: null,
    hop: 1,
    timestamp: new Date().toISOString(),
    eventKind: 'completed',
    conversationTitle: null,
    partnerName: null,
    touchedFilesCount: 0,
    bodyText: body,
  };
}
