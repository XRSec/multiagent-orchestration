/**
 * Purpose: Prompt builders and budget-aware wave aggregation helpers for ManagedHarness completion wakes.
 * Context: Extracted from harness-completion-wake.ts to keep files <= 500L and functions <= 50L / CC <= 10.
 * Exports/Usage: Export DEFAULT_WAKE_MAX_OUTPUT_CHARS, isTerminalStatus, buildManagedHarnessWakePrompt, buildManagedHarnessWaveWakePrompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts.
 */
import type { ManagedHarnessRunRecord } from '../contracts.ts';

export const DEFAULT_WAKE_MAX_OUTPUT_CHARS = 6_000;
const MAX_TOUCHED_FILES = 12;

export function isTerminalStatus(status: ManagedHarnessRunRecord['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncateText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 3) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 3)}...`;
}

function formatTouchedFilesLine(touchedFiles: readonly string[]): string | null {
  const uniqueFiles = [...new Set(touchedFiles)].slice(0, MAX_TOUCHED_FILES);
  if (uniqueFiles.length === 0) return null;
  const suffix = touchedFiles.length > uniqueFiles.length ? '+' : '';
  return `Touched files (${uniqueFiles.length}${suffix}): ${uniqueFiles.join(', ')}`;
}

function extractRunDetail(run: ManagedHarnessRunRecord): { label: string; text: string } {
  const label = run.status === 'completed' ? 'Output' : 'Error';
  const text = run.status === 'completed'
    ? (run.finalOutput ?? run.textBuffer)
    : (run.errorMessage ?? run.finalOutput ?? '');
  return { label, text: text.trim() };
}

export function buildManagedHarnessWakePrompt(
  run: ManagedHarnessRunRecord,
  touchedFiles: readonly string[],
  maxOutputChars: number = DEFAULT_WAKE_MAX_OUTPUT_CHARS,
): string {
  const durationMs = run.durationMs ?? 0;
  const header = `<managed_harness_completed runId="${escapeXmlAttr(run.runId)}" role="${escapeXmlAttr(run.role)}" status="${escapeXmlAttr(run.status)}" durationMs="${durationMs}">`;
  const lines: string[] = [
    header,
    `Title: ${run.title}`,
    `Status: ${run.status} (${run.harness} / ${run.resolvedModel})`,
  ];
  const touchedLine = formatTouchedFilesLine(touchedFiles);
  if (touchedLine) lines.push(touchedLine);
  const detail = extractRunDetail(run);
  if (detail.text.length > 0) {
    lines.push(`${detail.label}:\n${truncateText(detail.text, maxOutputChars)}`);
  }
  lines.push(`Drill-down: tools.read_harness({ runId: "${run.runId}" })`);
  lines.push('</managed_harness_completed>');
  return lines.join('\n');
}

function buildWaveSectionLines(
  run: ManagedHarnessRunRecord,
  touchedFiles: readonly string[],
): string[] {
  const lines: string[] = [
    `--- Run ${run.runId} ---`,
    `Title: ${run.title}`,
    `Role: ${run.role}`,
    `Status: ${run.status}`,
    `Model: ${run.harness} / ${run.resolvedModel}`,
    `Duration: ${run.durationMs ?? 0}ms`,
  ];
  const touchedLine = formatTouchedFilesLine(touchedFiles);
  if (touchedLine) lines.push(touchedLine);
  lines.push(`Drill-down: tools.read_harness({ runId: "${run.runId}" })`);
  return lines;
}

function formatWaveSection(
  run: ManagedHarnessRunRecord,
  touchedFiles: readonly string[],
  outputBudget: number,
): string {
  const lines = buildWaveSectionLines(run, touchedFiles);
  const detail = extractRunDetail(run);
  if (detail.text.length > 0 && outputBudget > 0) {
    const drillDown = lines.pop()!;
    lines.push(`${detail.label}:\n${truncateText(detail.text, outputBudget)}`);
    lines.push(drillDown);
  }
  return lines.join('\n');
}

function computeWaveOutputBudget(
  runs: readonly ManagedHarnessRunRecord[],
  touchedFilesByRunId: ReadonlyMap<string, readonly string[]>,
  headerLength: number,
  maxTotalChars: number,
): number {
  let metaChars = headerLength + '</managed_harness_wave_completed>'.length + 2;
  let detailCount = 0;
  for (const run of runs) {
    const touched = touchedFilesByRunId.get(run.runId) ?? [];
    metaChars += buildWaveSectionLines(run, touched).join('\n').length + 1;
    if (extractRunDetail(run).text.length > 0) detailCount += 1;
  }
  if (detailCount === 0) return 0;
  const remaining = maxTotalChars - metaChars - detailCount * 9;
  if (remaining <= 0) return 0;
  return Math.floor(remaining / detailCount);
}

export function buildManagedHarnessWaveWakePrompt(
  waveId: string,
  runs: readonly ManagedHarnessRunRecord[],
  touchedFilesByRunId: ReadonlyMap<string, readonly string[]>,
  maxTotalChars: number = DEFAULT_WAKE_MAX_OUTPUT_CHARS,
  totalCount: number = runs.length,
): string {
  const settledCount = runs.filter((r) => isTerminalStatus(r.status)).length;
  const failedCount = runs.filter((r) => r.status === 'failed' || r.status === 'aborted').length;
  const resolvedTotal = Math.max(totalCount, runs.length);
  const header = `<managed_harness_wave_completed waveId="${escapeXmlAttr(waveId)}" settledCount="${settledCount}" totalCount="${resolvedTotal}" failedCount="${failedCount}">`;
  const outputBudget = computeWaveOutputBudget(runs, touchedFilesByRunId, header.length, maxTotalChars);
  const sections = runs.map((run) => formatWaveSection(run, touchedFilesByRunId.get(run.runId) ?? [], outputBudget));
  return [header, ...sections, '</managed_harness_wave_completed>'].join('\n');
}
