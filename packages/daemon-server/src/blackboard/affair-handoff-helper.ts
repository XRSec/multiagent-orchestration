/**
 * Purpose: Formats L1.5 active affairs/workflow handoff sections and compact <group_affairs> / <group_affairs_delta> blocks.
 * Context: Shared by handoff-packet.ts (Pillar 3) and perception-distiller.ts (Pillar 4) without bloating callers.
 * Exports/Usage: Export buildL15HandoffLines, buildAffairsPromptBlock, buildL15AffairsHandoff, formatL15HandoffSection, formatGroupAffairsDeltaBlock.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./workflow-types.ts.
 */
import type {
  BlackboardAffairRecord,
  GroupAffairsSnapshot,
  GroupWorkflowRun,
  GroupWorkflowSnapshot,
} from './workflow-types.ts';

export interface L15AffairsHandoffData {
  readonly l15ActiveAffairs: string[];
  readonly l15ActiveWorkflow: string | null;
}

export interface BuildAffairsPromptBlockParams {
  readonly mode: 'snapshot' | 'delta';
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly workflow?: GroupWorkflowSnapshot | null;
  readonly afterMs?: number | null;
}

function cleanInlineText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function parseIsoMs(iso: string | undefined | null): number {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

function collectActiveAffairs(affairs: GroupAffairsSnapshot | null | undefined): BlackboardAffairRecord[] {
  if (!affairs) return [];
  return [...(affairs.inProgress ?? []), ...(affairs.awaitingVerify ?? []), ...(affairs.todo ?? [])];
}

function collectAllAffairs(affairs: GroupAffairsSnapshot | null | undefined): BlackboardAffairRecord[] {
  if (!affairs) return [];
  return [...collectActiveAffairs(affairs), ...(affairs.done ?? []), ...(affairs.dropped ?? [])];
}

function affairSummaryMeta(affair: BlackboardAffairRecord): string {
  const verdict = affair.verdict ?? 'pending';
  const rev = affair.revision ?? 1;
  const stage = affair.stage ?? 'none';
  const assignee = affair.assignee ?? 'unassigned';
  const deliverables = affair.deliverables?.length ?? 0;
  return `${affair.status}|${verdict}|rev=${rev} stage=${stage} assignee=${assignee} deliverables=${deliverables}`;
}

function formatL15AffairLine(affair: BlackboardAffairRecord): string {
  return `[${affair.affairKey}] (${affairSummaryMeta(affair)}) ${cleanInlineText(affair.title)}`;
}

function formatL15WorkflowLine(run: GroupWorkflowRun): string {
  return `run=${run.runId} workflow=${cleanInlineText(run.workflowName)} status=${run.status} stage=${run.currentStageId ?? 'none'} affair=${run.affairId ?? 'none'}`;
}

export function buildL15HandoffLines(
  affairs: GroupAffairsSnapshot | null | undefined,
  workflow?: GroupWorkflowSnapshot | null,
): { l15ActiveAffairs: string[]; l15ActiveWorkflow: string | null } {
  const l15ActiveAffairs = collectActiveAffairs(affairs).map(formatL15AffairLine);
  const l15ActiveWorkflow = workflow?.activeRun ? formatL15WorkflowLine(workflow.activeRun) : null;
  return { l15ActiveAffairs, l15ActiveWorkflow };
}

export const buildL15AffairsHandoff = buildL15HandoffLines;

export function formatL15HandoffSection(
  l15ActiveAffairs?: readonly string[],
  l15ActiveWorkflow?: string | null,
): string {
  const affairsList = l15ActiveAffairs ?? [];
  if (affairsList.length === 0 && !l15ActiveWorkflow) return '';
  const lines: string[] = ['## L1.5 Active Affairs & Workflow Run'];
  if (l15ActiveWorkflow) lines.push(`- workflow: ${l15ActiveWorkflow}`);
  for (const item of affairsList) lines.push(`- ${item}`);
  return lines.join('\n');
}

function formatPromptAffairLine(affair: BlackboardAffairRecord): string {
  return `- ${affair.affairKey} [${affairSummaryMeta(affair)}] "${cleanInlineText(affair.title)}"`;
}

function formatPromptWorkflowLine(run: GroupWorkflowRun): string {
  return `- workflow run=${run.runId} name=${cleanInlineText(run.workflowName)} status=${run.status} stage=${run.currentStageId ?? 'none'} affair=${run.affairId ?? 'none'}`;
}

function buildSnapshotAffairsBlock(
  affairs: GroupAffairsSnapshot | null | undefined,
  activeRun: GroupWorkflowRun | null,
): string {
  const active = collectActiveAffairs(affairs);
  if (active.length === 0 && !activeRun) return '';
  const lines = ['<group_affairs>', ...active.map(formatPromptAffairLine)];
  if (activeRun) lines.push(formatPromptWorkflowLine(activeRun));
  lines.push('</group_affairs>');
  return lines.join('\n');
}

function buildDeltaAffairsBlock(
  affairs: GroupAffairsSnapshot | null | undefined,
  activeRun: GroupWorkflowRun | null,
  afterMs: number,
): string {
  const changed = collectAllAffairs(affairs).filter((affair) => parseIsoMs(affair.updatedAt) > afterMs);
  const workflowChanged = Boolean(activeRun && parseIsoMs(activeRun.updatedAt) > afterMs);
  if (changed.length === 0 && !workflowChanged) return '';
  const lines = ['<group_affairs_delta>', ...changed.map(formatPromptAffairLine)];
  if (activeRun) lines.push(formatPromptWorkflowLine(activeRun));
  lines.push('</group_affairs_delta>');
  return lines.join('\n');
}

export function buildAffairsPromptBlock(params: BuildAffairsPromptBlockParams): string {
  const activeRun = params.workflow?.activeRun ?? null;
  if (params.mode === 'snapshot') {
    return buildSnapshotAffairsBlock(params.affairs, activeRun);
  }
  const afterMs = typeof params.afterMs === 'number' && Number.isFinite(params.afterMs) ? params.afterMs : 0;
  return buildDeltaAffairsBlock(params.affairs, activeRun, afterMs);
}

export function formatGroupAffairsDeltaBlock(input: {
  readonly mode: 'delta' | 'snapshot';
  readonly affairs?: GroupAffairsSnapshot | null;
  readonly workflow?: GroupWorkflowSnapshot | null;
  readonly sinceMs?: number;
}): string {
  return buildAffairsPromptBlock({
    mode: input.mode,
    affairs: input.affairs,
    workflow: input.workflow,
    afterMs: input.sinceMs ?? null,
  });
}
