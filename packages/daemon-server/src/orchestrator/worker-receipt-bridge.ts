/**
 * Purpose: Writes structured worker deliverables or verifier evidence onto Group Blackboard affairs when child harnesses settle.
 * Context: Bridges ManagedHarnessManager settlement callbacks to GroupAffairsStore for Track T35 Pillar 5.
 * Exports/Usage: Export recordWorkerReceiptFromRun, recordManagedHarnessReceipt, isVerifierHarnessRun, and WorkerReceiptBridgeInput.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/group-affairs-store.ts, ../contracts-managed-harness.ts.
 */
import type { GroupAffairsStore } from '../blackboard/group-affairs-store.ts';
import type {
  AffairDeliverableReceipt,
  AffairVerificationEvidence,
  BlackboardAffairRecord,
} from '../blackboard/workflow-types.ts';
import type { ManagedHarnessRunRecord } from '../contracts-managed-harness.ts';

export interface WorkerReceiptBridgeInput {
  readonly run: ManagedHarnessRunRecord;
  readonly affairsStore: GroupAffairsStore;
  readonly resultSummary?: string;
  readonly touchedFiles?: readonly string[];
  readonly error?: string;
}

export type RecordManagedHarnessReceiptInput = WorkerReceiptBridgeInput;

const VERIFIER_ROLES = new Set(['verifier', 'lo-verifier', 'research-auditor']);
const MAX_SUMMARY_CHARS = 600;

export function isVerifierHarnessRun(role: string | undefined | null): boolean {
  const normalized = (role ?? '').trim().toLowerCase();
  return normalized.length > 0 && (VERIFIER_ROLES.has(normalized) || normalized.includes('verif'));
}

function cleanRoleActor(run: ManagedHarnessRunRecord): string {
  const role = run.role ? run.role.trim() : '';
  return role || run.runId;
}

function buildReceiptSummary(
  run: ManagedHarnessRunRecord,
  resultSummary?: string,
  error?: string,
): string {
  const fallback = run.status === 'completed'
    ? (run.finalOutput ?? run.textBuffer)
    : (error ?? run.errorMessage ?? run.finalOutput ?? run.textBuffer);
  const cleaned = (resultSummary ?? fallback ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length > 0) return cleaned.slice(0, MAX_SUMMARY_CHARS);
  return `${cleanRoleActor(run)} ${run.status}`;
}

function buildVerifierEvidence(
  input: WorkerReceiptBridgeInput,
  summary: string,
  recordedAt: string,
): AffairVerificationEvidence {
  const { run } = input;
  const verdict = run.status === 'completed' ? 'passed' : 'failed';
  const failureText = (input.error ?? run.errorMessage ?? '').trim();
  return {
    verifierId: cleanRoleActor(run),
    verdict,
    summary,
    checks: [`status:${run.status}`, `harness:${run.harness}`],
    ...(verdict === 'failed' && failureText ? { failedCriteria: [failureText] } : {}),
    recordedAt,
  };
}

function buildDeliverableReceipt(
  input: WorkerReceiptBridgeInput,
  summary: string,
  recordedAt: string,
): AffairDeliverableReceipt {
  const { run, touchedFiles } = input;
  const failureText = (input.error ?? run.errorMessage ?? '').trim();
  return {
    actorId: cleanRoleActor(run),
    runId: run.runId,
    summary,
    files: touchedFiles ? [...touchedFiles] : [],
    checks: [run.status],
    ...(failureText ? { unresolvedRisks: [failureText] } : {}),
    recordedAt,
  };
}

export function recordWorkerReceiptFromRun(
  input: WorkerReceiptBridgeInput,
): BlackboardAffairRecord | null {
  const { run, affairsStore } = input;
  const affairKey = run.affairKey ? run.affairKey.trim() : '';
  if (!affairKey || !run.parentConversationId || run.parentConversationId === 'standalone') return null;
  if (run.status !== 'completed' && run.status !== 'failed') return null;

  const recordedAt = run.completedAt ?? run.updatedAt ?? new Date().toISOString();
  const summary = buildReceiptSummary(run, input.resultSummary, input.error);
  if (isVerifierHarnessRun(run.role)) {
    return affairsStore.appendVerificationEvidence(
      run.parentConversationId, affairKey, buildVerifierEvidence(input, summary, recordedAt),
    );
  }
  return affairsStore.appendDeliverableReceipt(
    run.parentConversationId,
    affairKey,
    buildDeliverableReceipt(input, summary, recordedAt),
    { advanceToAwaitingVerify: run.status === 'completed' },
  );
}

export const recordManagedHarnessReceipt = recordWorkerReceiptFromRun;
