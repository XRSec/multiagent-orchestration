/**
 * Purpose: Pure formatting and status-mapping helpers for Right Sidebar Expert Mode launch command inspection.
 * Context: Collapses verbose --system-prompt payloads by default while preserving exact displayCommand for one-click copying.
 * Exports/Usage: Export formatLaunchCommandPreview, collapseDisplayCommandPrompt, and status/duration formatters.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../../types/index.ts.
 */
import type { BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import type {
  ExpertSessionState,
  HarnessId,
  HarnessLaunchCommand,
  ManagedHarnessRunStatus,
} from '../../types/index.ts';

export const SYSTEM_PROMPT_COLLAPSE_THRESHOLD = 80;

const PROMPT_FLAG_PATTERN =
  /(--(?:append-)?system-prompt)(=|\s+)(\$'[^'\\]*(?:\\.[^'\\]*)*'|'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*"|\S+)/g;

export interface FormattedLaunchCommand {
  readonly renderedCommand: string;
  readonly fullCommand: string;
  readonly hasCollapsiblePrompt: boolean;
  readonly promptCharCount: number;
}

export interface ExpertStatusMeta {
  readonly label: string;
  readonly tone: BadgeTone;
}

function unquoteTokenLength(token: string): number {
  if (token.startsWith("$'") && token.endsWith("'") && token.length >= 3) {
    return token.length - 3;
  }
  if (
    ((token.startsWith("'") && token.endsWith("'")) || (token.startsWith('"') && token.endsWith('"'))) &&
    token.length >= 2
  ) {
    return token.length - 2;
  }
  return token.length;
}

function quoteShellToken(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function formatCollapsedArgsCommand(
  command: string,
  args: readonly string[],
): { rendered: string; hasCollapsiblePrompt: boolean; promptCharCount: number } {
  const out: string[] = [quoteShellToken(command)];
  let hasCollapsiblePrompt = false;
  let promptCharCount = 0;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if ((arg === '--system-prompt' || arg === '--append-system-prompt') && i + 1 < args.length) {
      const val = args[i + 1] ?? '';
      out.push(arg);
      if (val.length > SYSTEM_PROMPT_COLLAPSE_THRESHOLD) {
        hasCollapsiblePrompt = true;
        promptCharCount += val.length;
        out.push(`'...<${i18n.t('workspace:expert.collapsedPromptToken', { count: val.length })}>'`);
      } else {
        out.push(quoteShellToken(val));
      }
      i += 1;
      continue;
    }
    const inlineMatch = /^(--(?:append-)?system-prompt)=(.*)$/s.exec(arg);
    if (inlineMatch && (inlineMatch[2]?.length ?? 0) > SYSTEM_PROMPT_COLLAPSE_THRESHOLD) {
      const len = inlineMatch[2]?.length ?? 0;
      hasCollapsiblePrompt = true;
      promptCharCount += len;
      out.push(`${inlineMatch[1]}='...<${i18n.t('workspace:expert.collapsedPromptToken', { count: len })}>'`);
      continue;
    }
    out.push(quoteShellToken(arg));
  }

  return { rendered: out.join(' '), hasCollapsiblePrompt, promptCharCount };
}

export function collapseDisplayCommandPrompt(
  displayCommand: string,
  promptExpanded = false,
): FormattedLaunchCommand {
  let hasCollapsiblePrompt = false;
  let promptCharCount = 0;

  const collapsed = displayCommand.replace(
    PROMPT_FLAG_PATTERN,
    (full, flag: string, sep: string, rawToken: string) => {
      const len = unquoteTokenLength(rawToken);
      if (len <= SYSTEM_PROMPT_COLLAPSE_THRESHOLD) return full;
      hasCollapsiblePrompt = true;
      promptCharCount += len;
      return `${flag}${sep}'...<${i18n.t('workspace:expert.collapsedPromptToken', { count: len })}>'`;
    },
  );

  return {
    renderedCommand: promptExpanded ? displayCommand : collapsed,
    fullCommand: displayCommand,
    hasCollapsiblePrompt,
    promptCharCount,
  };
}

export function formatLaunchCommandPreview(
  launch: HarnessLaunchCommand,
  promptExpanded = false,
): FormattedLaunchCommand {
  if (launch.args.length > 0 && launch.command.trim().length > 0) {
    const argSummary = formatCollapsedArgsCommand(launch.command, launch.args);
    if (argSummary.hasCollapsiblePrompt) {
      return {
        renderedCommand: promptExpanded ? launch.displayCommand : argSummary.rendered,
        fullCommand: launch.displayCommand,
        hasCollapsiblePrompt: true,
        promptCharCount: argSummary.promptCharCount,
      };
    }
  }
  return collapseDisplayCommandPrompt(launch.displayCommand, promptExpanded);
}

export function formatExpertHarnessLabel(harness: HarnessId | null | undefined): string {
  if (harness === 'claude-code') return 'Claude Code';
  if (harness === 'agy') return 'Antigravity';
  return i18n.t('workspace:expert.unknownHarness');
}

export function formatExpertDurationMs(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return '-';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const secs = durationMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

export function resolveExpertSessionStateMeta(state: ExpertSessionState): ExpertStatusMeta {
  if (state === 'running') return { label: i18n.t('workspace:expert.stateRunning'), tone: 'thinking' };
  if (state === 'idle') return { label: i18n.t('workspace:expert.stateIdle'), tone: 'ok' };
  if (state === 'detached') return { label: i18n.t('workspace:expert.stateDetached'), tone: 'warn' };
  return { label: i18n.t('workspace:expert.stateNotStarted'), tone: 'neutral' };
}

export function resolveManagedRunStatusMeta(status: ManagedHarnessRunStatus): ExpertStatusMeta {
  if (status === 'running') return { label: i18n.t('workspace:expert.stateRunning'), tone: 'thinking' };
  if (status === 'completed') return { label: i18n.t('workspace:expert.runCompleted'), tone: 'ok' };
  if (status === 'failed') return { label: i18n.t('workspace:expert.runFailed'), tone: 'danger' };
  return { label: i18n.t('workspace:expert.runAborted'), tone: 'warn' };
}
