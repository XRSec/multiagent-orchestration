/**
 * Purpose: Frozen T34/T35 contracts and defensive normalizers for Group Affairs, Group Workflow, and Rich Blackboard Entries.
 * Context: Mirrors daemon-server HTTP /blackboard, /workflow, /workflow/runs/:runId/control, and SSE workflow_updated payloads.
 * Exports/Usage: Re-exported via src/types/index.ts for daemonClientWorkflow, workflowState, WorkflowProgressStrip, and GroupAffairsSection.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export type WorkflowRunStatus = 'running' | 'paused' | 'completed' | 'aborted';
export type WorkflowStageStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed';
export type WorkflowControlAction = 'pause' | 'resume' | 'skip' | 'abort';
export type BlackboardAffairStatus = 'todo' | 'in_progress' | 'awaiting_verify' | 'done' | 'dropped';
export type AffairVerdict = 'pending' | 'passed' | 'failed';

export interface AffairDeliverableReceipt {
  readonly actorId: string;
  readonly runId?: string | null;
  readonly summary: string;
  readonly files: readonly string[];
  readonly checks: readonly string[];
  readonly unresolvedRisks?: readonly string[];
  readonly recordedAt: string;
}

export interface AffairVerificationEvidence {
  readonly verifierId: string;
  readonly verdict: 'passed' | 'failed';
  readonly summary: string;
  readonly checks: readonly string[];
  readonly failedCriteria?: readonly string[];
  readonly recordedAt: string;
}

export interface BlackboardEntryUserRequest {
  readonly raw: string;
  readonly messageId?: string | null;
}

export interface BlackboardEntryCompanionUnderstanding {
  readonly normalized?: string;
  readonly inferredIntent?: string;
  readonly corrections?: readonly string[];
  readonly anchors?: readonly string[];
}

export interface BlackboardEntryBotReply {
  readonly summary: string;
  readonly deliverables?: readonly string[];
  readonly messageId?: string | null;
}

export interface BlackboardEntryWorkflowRef {
  readonly runId: string;
  readonly stage: string;
  readonly status: WorkflowRunStatus;
}

export interface BlackboardEntryPayload {
  readonly topic?: string;
  readonly userRequest?: BlackboardEntryUserRequest;
  readonly companionUnderstanding?: BlackboardEntryCompanionUnderstanding;
  readonly botReply?: BlackboardEntryBotReply;
  readonly workflow?: BlackboardEntryWorkflowRef;
}

export interface BlackboardAffairRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly affairKey: string;
  readonly status: BlackboardAffairStatus;
  readonly revision: number;
  readonly verdict: AffairVerdict;
  readonly title: string;
  readonly outcome: string | null;
  readonly owner: string | null;
  readonly assignee: string | null;
  readonly workflowRunId: string | null;
  readonly stage: string | null;
  readonly dependsOn: readonly string[];
  readonly fromEntries: readonly string[];
  readonly files: readonly string[];
  readonly deliverables: readonly AffairDeliverableReceipt[];
  readonly evidence: readonly AffairVerificationEvidence[];
  readonly updatedAt: string;
  readonly createdAt: string;
}

export interface GroupAffairsSnapshot {
  readonly done: readonly BlackboardAffairRecord[];
  readonly awaitingVerify: readonly BlackboardAffairRecord[];
  readonly inProgress: readonly BlackboardAffairRecord[];
  readonly todo: readonly BlackboardAffairRecord[];
  readonly dropped?: readonly BlackboardAffairRecord[];
}

export interface GroupWorkflowStageDef {
  readonly id: string;
  readonly label: string;
  readonly ownerPartnerId?: string | null;
  readonly description?: string;
  readonly optional?: boolean;
}

export interface GroupWorkflowDefinition {
  readonly id: string;
  readonly conversationId: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly activationHint?: string;
  readonly stages: readonly GroupWorkflowStageDef[];
  readonly updatedAt: string;
}

export interface WorkflowStageState {
  readonly status: WorkflowStageStatus;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly note?: string;
}

export interface GroupWorkflowRun {
  readonly runId: string;
  readonly conversationId: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly status: WorkflowRunStatus;
  readonly currentStageId: string | null;
  readonly affairId?: string | null;
  readonly stages: readonly GroupWorkflowStageDef[];
  readonly stageStates: Readonly<Record<string, WorkflowStageState>>;
  readonly activatedBy: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export interface GroupWorkflowSnapshot {
  readonly definition: GroupWorkflowDefinition | null;
  readonly activeRun: GroupWorkflowRun | null;
  readonly recentRuns: readonly GroupWorkflowRun[];
}

export interface WorkflowControlResult {
  readonly workflow: GroupWorkflowSnapshot;
  readonly run: GroupWorkflowRun;
}

export interface WorkflowUpdatedStreamPayload {
  readonly type: 'workflow_updated';
  readonly conversationId: string;
  readonly workflow: GroupWorkflowSnapshot;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function pickStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function pickNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function pickStrArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : [];
}

function pickStrOrEmpty(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function pickNullableOrOptionalStr(v: unknown): string | null | undefined {
  return v === null ? null : pickStr(v);
}

function pickOptionalStrArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? pickStrArray(v) : undefined;
}

function compactRecord<T>(entries: ReadonlyArray<[string, unknown]>): T {
  const out: Record<string, unknown> = {};
  for (const [key, val] of entries) {
    if (val !== undefined) out[key] = val;
  }
  return out as T;
}

function normalizeList<T>(raw: unknown, mapFn: (item: unknown) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(mapFn).filter((x): x is T => x !== null);
}

function normalizeRunStatus(v: unknown): WorkflowRunStatus {
  if (v === 'running' || v === 'paused' || v === 'completed' || v === 'aborted') return v;
  return 'running';
}

function normalizeStageStatus(v: unknown): WorkflowStageStatus {
  if (v === 'pending' || v === 'running' || v === 'completed' || v === 'skipped' || v === 'failed') return v;
  return 'pending';
}

function normalizeAffairStatus(v: unknown): BlackboardAffairStatus {
  if (v === 'todo' || v === 'in_progress' || v === 'awaiting_verify' || v === 'done' || v === 'dropped') return v;
  return 'todo';
}

function normalizeAffairVerdict(v: unknown): AffairVerdict {
  if (v === 'pending' || v === 'passed' || v === 'failed') return v;
  return 'pending';
}

function normalizeRevision(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 1;
}

function normalizeDeliverableReceipt(raw: unknown): AffairDeliverableReceipt | null {
  if (!isRecord(raw)) return null;
  const actorId = pickStr(raw.actorId) ?? '';
  const summary = pickStrOrEmpty(raw.summary);
  if (!actorId && !summary) return null;
  return compactRecord<AffairDeliverableReceipt>([
    ['actorId', actorId],
    ['runId', pickNullableOrOptionalStr(raw.runId)],
    ['summary', summary],
    ['files', pickStrArray(raw.files)],
    ['checks', pickStrArray(raw.checks)],
    ['unresolvedRisks', pickOptionalStrArray(raw.unresolvedRisks)],
    ['recordedAt', pickStr(raw.recordedAt) ?? ''],
  ]);
}

function normalizeEvidenceVerdict(v: unknown): 'passed' | 'failed' | null {
  return v === 'passed' || v === 'failed' ? v : null;
}

function normalizeVerificationEvidence(raw: unknown): AffairVerificationEvidence | null {
  if (!isRecord(raw)) return null;
  const verdict = normalizeEvidenceVerdict(raw.verdict);
  const verifierId = pickStr(raw.verifierId) ?? '';
  const summary = pickStrOrEmpty(raw.summary);
  if (!verdict || (!verifierId && !summary)) return null;
  return compactRecord<AffairVerificationEvidence>([
    ['verifierId', verifierId],
    ['verdict', verdict],
    ['summary', summary],
    ['checks', pickStrArray(raw.checks)],
    ['failedCriteria', pickOptionalStrArray(raw.failedCriteria)],
    ['recordedAt', pickStr(raw.recordedAt) ?? ''],
  ]);
}

function normalizeUserRequest(raw: unknown): BlackboardEntryUserRequest | undefined {
  if (!isRecord(raw) || typeof raw.raw !== 'string') return undefined;
  const messageId = pickNullableOrOptionalStr(raw.messageId);
  return messageId !== undefined ? { raw: raw.raw, messageId } : { raw: raw.raw };
}

function hasCompanionContent(
  normalized: string | undefined,
  inferredIntent: string | undefined,
  corrections: readonly string[] | undefined,
  anchors: readonly string[] | undefined,
): boolean {
  if (normalized || inferredIntent) return true;
  return Boolean(corrections?.length) || Boolean(anchors?.length);
}

function normalizeCompanionUnderstanding(raw: unknown): BlackboardEntryCompanionUnderstanding | undefined {
  if (!isRecord(raw)) return undefined;
  const normalized = pickStr(raw.normalized);
  const inferredIntent = pickStr(raw.inferredIntent);
  const corrections = pickOptionalStrArray(raw.corrections);
  const anchors = pickOptionalStrArray(raw.anchors);
  if (!hasCompanionContent(normalized, inferredIntent, corrections, anchors)) return undefined;
  return compactRecord<BlackboardEntryCompanionUnderstanding>([
    ['normalized', normalized],
    ['inferredIntent', inferredIntent],
    ['corrections', corrections],
    ['anchors', anchors],
  ]);
}

function normalizeBotReply(raw: unknown): BlackboardEntryBotReply | undefined {
  if (!isRecord(raw) || typeof raw.summary !== 'string') return undefined;
  return compactRecord<BlackboardEntryBotReply>([
    ['summary', raw.summary],
    ['deliverables', pickOptionalStrArray(raw.deliverables)],
    ['messageId', pickNullableOrOptionalStr(raw.messageId)],
  ]);
}

function normalizeEntryWorkflowRef(raw: unknown): BlackboardEntryWorkflowRef | undefined {
  if (!isRecord(raw)) return undefined;
  const runId = pickStr(raw.runId);
  const stage = pickStr(raw.stage);
  if (!runId || !stage) return undefined;
  return { runId, stage, status: normalizeRunStatus(raw.status) };
}

function readEntryField(nested: Record<string, unknown>, raw: Record<string, unknown>, key: string): unknown {
  return nested[key] ?? raw[key];
}

function extractBlackboardEntryFields(
  nested: Record<string, unknown>,
  raw: Record<string, unknown>,
): Array<[string, unknown]> {
  return [
    ['topic', pickStr(nested.topic) ?? pickStr(raw.topic)],
    ['userRequest', normalizeUserRequest(readEntryField(nested, raw, 'userRequest'))],
    ['companionUnderstanding', normalizeCompanionUnderstanding(readEntryField(nested, raw, 'companionUnderstanding'))],
    ['botReply', normalizeBotReply(readEntryField(nested, raw, 'botReply'))],
    ['workflow', normalizeEntryWorkflowRef(readEntryField(nested, raw, 'workflow'))],
  ];
}

export function normalizeBlackboardEntryPayload(raw: unknown): BlackboardEntryPayload | null {
  if (!isRecord(raw)) return null;
  const nested = isRecord(raw.payload) ? raw.payload : raw;
  const entries = extractBlackboardEntryFields(nested, raw);
  if (!entries.some(([, val]) => val !== undefined)) return null;
  return compactRecord<BlackboardEntryPayload>(entries);
}

function resolveAffairIdentity(raw: Record<string, unknown>): { id: string; title: string } | null {
  const id = pickStr(raw.id) ?? pickStr(raw.affairKey) ?? '';
  const title = pickStrOrEmpty(raw.title);
  if (!id && !title) return null;
  return { id, title };
}

export function normalizeAffairRecord(raw: unknown, fallbackConvId = ''): BlackboardAffairRecord | null {
  if (!isRecord(raw)) return null;
  const identity = resolveAffairIdentity(raw);
  if (!identity) return null;
  return {
    id: identity.id,
    conversationId: pickStr(raw.conversationId) ?? fallbackConvId,
    affairKey: pickStr(raw.affairKey) ?? identity.id,
    status: normalizeAffairStatus(raw.status),
    revision: normalizeRevision(raw.revision),
    verdict: normalizeAffairVerdict(raw.verdict),
    title: identity.title,
    outcome: pickNullableStr(raw.outcome),
    owner: pickNullableStr(raw.owner),
    assignee: pickNullableStr(raw.assignee),
    workflowRunId: pickNullableStr(raw.workflowRunId),
    stage: pickNullableStr(raw.stage),
    dependsOn: pickStrArray(raw.dependsOn),
    fromEntries: pickStrArray(raw.fromEntries),
    files: pickStrArray(raw.files),
    deliverables: normalizeList(raw.deliverables, normalizeDeliverableReceipt),
    evidence: normalizeList(raw.evidence, normalizeVerificationEvidence),
    updatedAt: pickStr(raw.updatedAt) ?? '',
    createdAt: pickStr(raw.createdAt) ?? '',
  };
}

function normalizeAffairList(raw: unknown, fallbackConvId: string): BlackboardAffairRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => normalizeAffairRecord(item, fallbackConvId)).filter((x): x is BlackboardAffairRecord => x !== null);
}

export function createEmptyGroupAffairsSnapshot(): GroupAffairsSnapshot {
  return { done: [], awaitingVerify: [], inProgress: [], todo: [], dropped: [] };
}

export function normalizeGroupAffairsSnapshot(raw: unknown, fallbackConvId = ''): GroupAffairsSnapshot {
  if (!isRecord(raw)) return createEmptyGroupAffairsSnapshot();
  const awaitingVerify = normalizeAffairList(raw.awaitingVerify ?? raw.awaiting_verify, fallbackConvId);
  const inProgress = normalizeAffairList(raw.inProgress ?? raw.in_progress, fallbackConvId);
  const todo = normalizeAffairList(raw.todo, fallbackConvId);
  const done = normalizeAffairList(raw.done, fallbackConvId);
  const dropped = raw.dropped !== undefined ? normalizeAffairList(raw.dropped, fallbackConvId) : undefined;
  return { done, awaitingVerify, inProgress, todo, ...(dropped ? { dropped } : {}) };
}

function normalizeStageDef(raw: unknown): GroupWorkflowStageDef | null {
  if (!isRecord(raw)) return null;
  const id = pickStr(raw.id);
  const label = pickStr(raw.label) ?? id;
  if (!id || !label) return null;
  const ownerPartnerId = raw.ownerPartnerId === null ? null : pickStr(raw.ownerPartnerId);
  const description = pickStr(raw.description);
  return {
    id,
    label,
    ...(ownerPartnerId !== undefined ? { ownerPartnerId } : {}),
    ...(description ? { description } : {}),
    ...(typeof raw.optional === 'boolean' ? { optional: raw.optional } : {}),
  };
}

function normalizeStages(raw: unknown): GroupWorkflowStageDef[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeStageDef).filter((s): s is GroupWorkflowStageDef => s !== null);
}

function normalizeStageStates(raw: unknown): Record<string, WorkflowStageState> {
  if (!isRecord(raw)) return {};
  const result: Record<string, WorkflowStageState> = {};
  for (const [stageId, val] of Object.entries(raw)) {
    if (!isRecord(val)) continue;
    const startedAt = pickStr(val.startedAt);
    const completedAt = pickStr(val.completedAt);
    const note = pickStr(val.note);
    result[stageId] = {
      status: normalizeStageStatus(val.status),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(note ? { note } : {}),
    };
  }
  return result;
}

export function normalizeWorkflowDefinition(raw: unknown, fallbackConvId = ''): GroupWorkflowDefinition | null {
  if (!isRecord(raw)) return null;
  const id = pickStr(raw.id);
  const name = pickStr(raw.name) ?? id;
  if (!id || !name) return null;
  const activationHint = pickStr(raw.activationHint);
  return {
    id,
    conversationId: pickStr(raw.conversationId) ?? fallbackConvId,
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    enabled: raw.enabled !== false,
    ...(activationHint ? { activationHint } : {}),
    stages: normalizeStages(raw.stages),
    updatedAt: pickStr(raw.updatedAt) ?? '',
  };
}

export function normalizeGroupWorkflowRun(raw: unknown, fallbackConvId = ''): GroupWorkflowRun | null {
  if (!isRecord(raw)) return null;
  const runId = pickStr(raw.runId);
  const workflowId = pickStr(raw.workflowId);
  if (!runId || !workflowId) return null;
  const completedAt = pickStr(raw.completedAt);
  return {
    runId,
    conversationId: pickStr(raw.conversationId) ?? fallbackConvId,
    workflowId,
    workflowName: pickStr(raw.workflowName) ?? workflowId,
    status: normalizeRunStatus(raw.status),
    currentStageId: pickNullableStr(raw.currentStageId),
    affairId: pickNullableStr(raw.affairId),
    stages: normalizeStages(raw.stages),
    stageStates: normalizeStageStates(raw.stageStates),
    activatedBy: pickStr(raw.activatedBy) ?? 'system',
    startedAt: pickStr(raw.startedAt) ?? '',
    updatedAt: pickStr(raw.updatedAt) ?? '',
    ...(completedAt ? { completedAt } : {}),
  };
}

export function createEmptyGroupWorkflowSnapshot(): GroupWorkflowSnapshot {
  return { definition: null, activeRun: null, recentRuns: [] };
}

export function normalizeGroupWorkflowSnapshot(raw: unknown, fallbackConvId = ''): GroupWorkflowSnapshot {
  if (!isRecord(raw)) return createEmptyGroupWorkflowSnapshot();
  const definition = normalizeWorkflowDefinition(raw.definition, fallbackConvId);
  const activeRun = normalizeGroupWorkflowRun(raw.activeRun, fallbackConvId);
  const recentRuns = Array.isArray(raw.recentRuns)
    ? raw.recentRuns.map((r) => normalizeGroupWorkflowRun(r, fallbackConvId)).filter((r): r is GroupWorkflowRun => r !== null)
    : [];
  return { definition, activeRun, recentRuns };
}
