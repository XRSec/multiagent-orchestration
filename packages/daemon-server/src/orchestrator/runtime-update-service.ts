/**
 * Purpose: Explicit non-HMR server update service (git status/pull, Web UI build, and broker-preserving daemon reload).
 * Context: Replaces dev hot-reload on standalone/remote servers with an explicit serialized update API and injectable command runner.
 * Exports/Usage: Export RuntimeUpdateService, TriggerRuntimeUpdateInputSchema, error classes, and wire types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), zod, ./runtime-control-service.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { resolveDaemonVersion } from './runtime-control-service.ts';

export type RuntimeUpdateStepName = 'git_status' | 'git_pull' | 'build_ui' | 'restart_daemon';
export type RuntimeUpdateStepStatus = 'ok' | 'skipped' | 'failed';

export interface RuntimeUpdateStepResult {
  readonly step: RuntimeUpdateStepName;
  readonly status: RuntimeUpdateStepStatus;
  readonly durationMs: number;
  readonly summary?: string;
}

export interface RuntimeUpdateRecord {
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: 'succeeded' | 'failed';
  readonly steps: readonly RuntimeUpdateStepResult[];
  readonly previousCommit: string | null;
  readonly nextCommit: string | null;
  readonly error?: string | null;
}

export interface RuntimeUpdateStatusSnapshot {
  readonly version: string;
  readonly hostname: string;
  readonly platform: string;
  readonly nodeVersion: string;
  readonly gitBranch: string | null;
  readonly gitCommit: string | null;
  readonly gitDirty: boolean;
  readonly webUiBuiltAt: string | null;
  readonly updating: boolean;
  readonly lastUpdate: RuntimeUpdateRecord | null;
}

export const TriggerRuntimeUpdateInputSchema = z.object({
  pull: z.boolean().optional(),
  buildUi: z.boolean().optional(),
  restart: z.boolean().optional(),
});

export type TriggerRuntimeUpdateInput = z.input<typeof TriggerRuntimeUpdateInputSchema>;

export interface TriggerRuntimeUpdateResult {
  readonly ok: true;
  readonly status: 'succeeded';
  readonly previousCommit: string | null;
  readonly nextCommit: string | null;
  readonly restarted: boolean;
  readonly brokerPreserved: boolean;
  readonly steps: readonly RuntimeUpdateStepResult[];
  readonly lastUpdate: RuntimeUpdateRecord;
}

export interface RuntimeCommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type RuntimeUpdateCommandRunner = (
  cmd: string,
  args: readonly string[],
  cwd: string,
) => Promise<RuntimeCommandOutput>;

export interface RuntimeUpdateServiceOptions {
  readonly repoRoot?: string;
  readonly webUiDistDir?: string;
  readonly runCommand?: RuntimeUpdateCommandRunner;
  readonly now?: () => number;
}

export class UpdateInProgressError extends Error {
  readonly status = 409;
  readonly code = 'UPDATE_IN_PROGRESS';

  constructor(message = 'A server update is already in progress.') {
    super(message);
    this.name = 'UpdateInProgressError';
  }
}

export class WorktreeDirtyError extends Error {
  readonly status = 409;
  readonly code = 'WORKTREE_DIRTY';

  constructor(message = 'Cannot pull updates while git worktree has uncommitted changes.') {
    super(message);
    this.name = 'WorktreeDirtyError';
  }
}

export class UpdateCommandFailedError extends Error {
  readonly status = 500;
  readonly code = 'UPDATE_FAILED';

  constructor(message: string) {
    super(message);
    this.name = 'UpdateCommandFailedError';
  }
}

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function defaultExecCommand(cmd: string, args: readonly string[], cwd: string): Promise<RuntimeCommandOutput> {
  const resolvedCmd = process.platform === 'win32' && cmd === 'npm' ? 'npm.cmd' : cmd;
  return new Promise((resolve) => {
    execFile(resolvedCmd, [...args], { cwd, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
        return;
      }
      const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
      resolve({ exitCode: code, stdout: stdout ?? '', stderr: stderr || err.message });
    });
  });
}

function readWebUiBuiltAt(webUiDistDir: string): string | null {
  try {
    const stat = fs.statSync(path.join(webUiDistDir, 'index.html'));
    return stat.isFile() ? stat.mtime.toISOString() : null;
  } catch {
    return null;
  }
}

function formatCommandFailure(label: string, out: RuntimeCommandOutput): string {
  const detail = (out.stderr || out.stdout).trim().split('\n')[0] ?? `exit ${out.exitCode}`;
  return `${label} failed (${out.exitCode}): ${detail}`;
}

export class RuntimeUpdateService {
  readonly #repoRoot: string;
  readonly #webUiDistDir: string;
  readonly #runCommand: RuntimeUpdateCommandRunner;
  readonly #now: () => number;
  #updating = false;
  #lastUpdate: RuntimeUpdateRecord | null = null;

  constructor(options?: RuntimeUpdateServiceOptions) {
    this.#repoRoot = path.resolve(options?.repoRoot ?? DEFAULT_REPO_ROOT);
    this.#webUiDistDir = path.resolve(options?.webUiDistDir ?? path.join(this.#repoRoot, 'packages/web-ui/dist'));
    this.#runCommand = options?.runCommand ?? defaultExecCommand;
    this.#now = options?.now ?? (() => Date.now());
  }

  async getStatus(): Promise<RuntimeUpdateStatusSnapshot> {
    const [branchOut, commitOut, dirtyOut] = await Promise.all([
      this.#runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], this.#repoRoot),
      this.#runCommand('git', ['rev-parse', '--short', 'HEAD'], this.#repoRoot),
      this.#runCommand('git', ['status', '--porcelain'], this.#repoRoot),
    ]);
    return {
      version: resolveDaemonVersion(),
      hostname: os.hostname(),
      platform: process.platform,
      nodeVersion: process.version,
      gitBranch: branchOut.exitCode === 0 && branchOut.stdout.trim() ? branchOut.stdout.trim() : null,
      gitCommit: commitOut.exitCode === 0 && commitOut.stdout.trim() ? commitOut.stdout.trim() : null,
      gitDirty: dirtyOut.exitCode === 0 && dirtyOut.stdout.trim().length > 0,
      webUiBuiltAt: readWebUiBuiltAt(this.#webUiDistDir),
      updating: this.#updating,
      lastUpdate: this.#lastUpdate,
    };
  }

  async triggerUpdate(
    input: TriggerRuntimeUpdateInput,
    scheduleRestart?: () => void,
  ): Promise<TriggerRuntimeUpdateResult> {
    if (this.#updating) throw new UpdateInProgressError();
    this.#updating = true;
    const startedAt = new Date(this.#now()).toISOString();
    const steps: RuntimeUpdateStepResult[] = [];
    const previousCommit = await this.readShortCommit();
    try {
      await this.executePullStep(input.pull === true, steps);
      await this.executeBuildUiStep(input.buildUi !== false, steps);
      const nextCommit = (await this.readShortCommit()) ?? previousCommit;
      const shouldRestart = input.restart !== false;
      steps.push(this.buildRestartStep(shouldRestart, Boolean(scheduleRestart)));
      const lastUpdate = this.saveRecord(startedAt, 'succeeded', steps, previousCommit, nextCommit, null);
      if (shouldRestart) scheduleRestart?.();
      return {
        ok: true,
        status: 'succeeded',
        previousCommit,
        nextCommit,
        restarted: shouldRestart,
        brokerPreserved: true,
        steps,
        lastUpdate,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Server update failed.';
      this.saveRecord(startedAt, 'failed', steps, previousCommit, previousCommit, message);
      throw err;
    } finally {
      this.#updating = false;
    }
  }

  private async readShortCommit(): Promise<string | null> {
    const out = await this.#runCommand('git', ['rev-parse', '--short', 'HEAD'], this.#repoRoot);
    return out.exitCode === 0 && out.stdout.trim() ? out.stdout.trim() : null;
  }

  private async runTimed(cmd: string, args: readonly string[]): Promise<{ out: RuntimeCommandOutput; durationMs: number }> {
    const startMs = this.#now();
    const out = await this.#runCommand(cmd, args, this.#repoRoot);
    return { out, durationMs: Math.max(0, this.#now() - startMs) };
  }

  private async executePullStep(pull: boolean, steps: RuntimeUpdateStepResult[]): Promise<void> {
    if (!pull) {
      steps.push({ step: 'git_status', status: 'skipped', durationMs: 0 });
      steps.push({ step: 'git_pull', status: 'skipped', durationMs: 0 });
      return;
    }
    const statusRes = await this.runTimed('git', ['status', '--porcelain']);
    if (statusRes.out.exitCode !== 0) {
      const msg = formatCommandFailure('git status', statusRes.out);
      steps.push({ step: 'git_status', status: 'failed', durationMs: statusRes.durationMs, summary: msg });
      throw new UpdateCommandFailedError(msg);
    }
    if (statusRes.out.stdout.trim().length > 0) {
      const err = new WorktreeDirtyError();
      steps.push({ step: 'git_status', status: 'failed', durationMs: statusRes.durationMs, summary: err.message });
      throw err;
    }
    steps.push({ step: 'git_status', status: 'ok', durationMs: statusRes.durationMs, summary: 'Clean worktree.' });
    const pullRes = await this.runTimed('git', ['pull', '--ff-only']);
    if (pullRes.out.exitCode !== 0) {
      const msg = formatCommandFailure('git pull --ff-only', pullRes.out);
      steps.push({ step: 'git_pull', status: 'failed', durationMs: pullRes.durationMs, summary: msg });
      throw new UpdateCommandFailedError(msg);
    }
    steps.push({
      step: 'git_pull',
      status: 'ok',
      durationMs: pullRes.durationMs,
      summary: pullRes.out.stdout.trim() || 'Updated via fast-forward pull.',
    });
  }

  private async executeBuildUiStep(buildUi: boolean, steps: RuntimeUpdateStepResult[]): Promise<void> {
    if (!buildUi) {
      steps.push({ step: 'build_ui', status: 'skipped', durationMs: 0 });
      return;
    }
    const buildRes = await this.runTimed('npm', ['--prefix', 'packages/web-ui', 'run', 'build']);
    if (buildRes.out.exitCode !== 0) {
      const msg = formatCommandFailure('npm run build (web-ui)', buildRes.out);
      steps.push({ step: 'build_ui', status: 'failed', durationMs: buildRes.durationMs, summary: msg });
      throw new UpdateCommandFailedError(msg);
    }
    steps.push({ step: 'build_ui', status: 'ok', durationMs: buildRes.durationMs, summary: 'Built packages/web-ui/dist.' });
  }

  private buildRestartStep(shouldRestart: boolean, hasScheduler: boolean): RuntimeUpdateStepResult {
    if (!shouldRestart) return { step: 'restart_daemon', status: 'skipped', durationMs: 0 };
    return {
      step: 'restart_daemon',
      status: 'ok',
      durationMs: 0,
      summary: hasScheduler ? 'Scheduled graceful daemon reload (broker preserved).' : 'Restart acknowledged.',
    };
  }

  private saveRecord(
    startedAt: string,
    status: 'succeeded' | 'failed',
    steps: readonly RuntimeUpdateStepResult[],
    previousCommit: string | null,
    nextCommit: string | null,
    error: string | null,
  ): RuntimeUpdateRecord {
    const record: RuntimeUpdateRecord = {
      startedAt,
      completedAt: new Date(this.#now()).toISOString(),
      status,
      steps: [...steps],
      previousCommit,
      nextCommit,
      error,
    };
    this.#lastUpdate = record;
    return record;
  }
}
