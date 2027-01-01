/**
 * Purpose: MBot-managed runtime home isolation helpers for Claude Code and non-OAuth Antigravity (AGY) launches.
 * Context: Unconditionally confines MBot CC and AGY API sessions inside <stateDir>/engines/* so host ~/.claude and ~/.gemini are never polluted.
 * Exports/Usage: Export resolveMbotClaudeHomeDir, resolveMbotClaudeProjectsDir, resolveMbotAgyApiHomeDir, resolveIsolatedClaudeHomeEnv, and resolveIsolatedAgyApiHome.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly, verbatimModuleSyntax).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface IsolatedClaudeHomeOptions {
  readonly hostClaudeDir?: string;
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
}

export interface IsolatedAgyApiHome {
  readonly geminiDir: string;
  readonly appDataDir: string;
  readonly extraEnv: Record<string, string>;
}

export function resolveMbotClaudeHomeDir(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'engines', 'claude', 'home');
}

export function resolveMbotClaudeProjectsDir(stateDir: string): string {
  return path.join(resolveMbotClaudeHomeDir(stateDir), 'projects');
}

export function resolveMbotAgyApiHomeDir(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'engines', 'antigravity', 'api-home', '.gemini');
}

function ensureDir0700Safe(dirPath: string): void {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch {
    // Non-fatal: downstream CLI may still run if parent dir is read-only.
  }
}

function ensureMinimalClaudeSettings(isolatedDir: string): void {
  const settingsPath = path.join(isolatedDir, 'settings.json');
  try {
    if (!fs.existsSync(settingsPath)) {
      fs.writeFileSync(settingsPath, '{}\n', { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    // Non-fatal: isolated CLAUDE_CONFIG_DIR still prevents host settings/plugin inheritance.
  }
}

export function resolveIsolatedClaudeHomeEnv(
  stateDir: string,
  currentEnv?: Readonly<Record<string, string>>,
  opts?: IsolatedClaudeHomeOptions,
): Record<string, string> | undefined {
  if (!stateDir.trim()) return undefined;
  const procEnv = opts?.processEnv ?? process.env;
  if (procEnv.MBOT_DISABLE_CLAUDE_HOME_ISOLATION === '1') return undefined;
  if (currentEnv?.CLAUDE_CONFIG_DIR?.trim()) return undefined;

  const hostClaudeDir = opts?.hostClaudeDir?.trim() || path.join(os.homedir(), '.claude');
  const procClaudeDir = procEnv.CLAUDE_CONFIG_DIR?.trim();
  if (procClaudeDir && path.resolve(procClaudeDir) !== path.resolve(hostClaudeDir)) {
    return undefined;
  }

  const isolatedDir = resolveMbotClaudeHomeDir(stateDir);
  ensureDir0700Safe(isolatedDir);
  ensureMinimalClaudeSettings(isolatedDir);
  return { CLAUDE_CONFIG_DIR: isolatedDir };
}

export function resolveIsolatedAgyApiHome(stateDir: string): IsolatedAgyApiHome {
  const geminiDir = resolveMbotAgyApiHomeDir(stateDir);
  ensureDir0700Safe(geminiDir);
  return {
    geminiDir,
    appDataDir: 'antigravity-cli',
    extraEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
  };
}
