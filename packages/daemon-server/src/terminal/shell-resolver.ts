/**
 * Purpose: Cross-platform interactive shell resolver and terminal environment sanitizer for MBot PTY sessions.
 * Context: Probes POSIX and Windows shells, injects fish query-term suppression, and strips parent IDE/multiplexer variables.
 * Exports/Usage: Export ENV_KEYS_TO_STRIP, TERMINAL_ENV_BLOCKLIST, resolveAvailableShells, resolveTargetShell, buildSanitizedTerminalEnv.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:fs, node:path, ../contracts-terminal.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { TerminalShellInfo, TerminalShellsResponse } from '../contracts-terminal.ts';

export const ENV_KEYS_TO_STRIP: readonly string[] = [
  'TERMINFO', 'TERMINFO_DIRS', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
  'ITERM_SESSION_ID', 'ITERM_PROFILE', 'GIT_ASKPASS',
];

export const TERMINAL_ENV_BLOCKLIST: readonly string[] = [
  'TMUX', 'TMUX_PANE', 'STY', 'ZELLIJ', 'ZELLIJ_SESSION_NAME', 'PORT',
];

const BLOCKED_ENV_SET = new Set<string>([...ENV_KEYS_TO_STRIP, ...TERMINAL_ENV_BLOCKLIST]);
const BLOCKED_ENV_PREFIXES: readonly string[] = ['VSCODE_', 'ELECTRON_'];
const FISH_ARGS: readonly string[] = ['-C', 'set -g fish_features no-query-term'];
const GIT_BASH_ARGS: readonly string[] = ['--login', '-i'];

export interface ShellProbeDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly existsSync?: (candidatePath: string) => boolean;
}

export interface SanitizeEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

interface ShellCandidate {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

function isBlockedEnvKey(key: string): boolean {
  if (BLOCKED_ENV_SET.has(key)) return true;
  return BLOCKED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function isPosixUnsetOrBasicLocale(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim().toUpperCase();
  return trimmed.length === 0 || trimmed === 'C' || trimmed === 'POSIX';
}

function isUtf8Locale(value: string | undefined): boolean {
  return Boolean(value && /UTF-?8/i.test(value));
}

function applyPosixUtf8Locale(env: Record<string, string>, platform: NodeJS.Platform): void {
  if (env.LC_ALL !== undefined && isPosixUnsetOrBasicLocale(env.LC_ALL)) {
    delete env.LC_ALL;
  }
  if (!isUtf8Locale(env.LANG)) {
    env.LANG = 'en_US.UTF-8';
  }
  if (platform === 'darwin') {
    if (!isUtf8Locale(env.LC_CTYPE)) {
      env.LC_CTYPE = 'UTF-8';
    }
  } else if (env.LC_CTYPE !== undefined && !isUtf8Locale(env.LC_CTYPE)) {
    env.LC_CTYPE = env.LANG;
  }
}

export function buildSanitizedTerminalEnv(options?: SanitizeEnvOptions): Record<string, string> {
  const source = options?.baseEnv ?? process.env;
  const platform = options?.platform ?? process.platform;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || isBlockedEnvKey(key)) continue;
    out[key] = value;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  if (platform !== 'win32') {
    applyPosixUtf8Locale(out, platform);
  }
  if (!out.PYTHONIOENCODING) {
    out.PYTHONIOENCODING = 'utf-8';
  }
  if (options?.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      out[key] = value;
    }
  }
  return out;
}

function findExecutableOnPath(
  executable: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  existsSync: (p: string) => boolean,
): string | null {
  const rawPath = env.PATH ?? env.Path ?? '';
  if (!rawPath) return null;
  const delim = platform === 'win32' ? ';' : ':';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  for (const dir of rawPath.split(delim)) {
    const trimmed = dir.trim().replace(/^"+|"+$/g, '');
    if (!trimmed) continue;
    const candidate = pathApi.join(trimmed, executable);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const SHELL_DESCRIPTORS: Readonly<Record<string, { id: string; name: string; args: readonly string[] }>> = {
  fish: { id: 'fish', name: 'fish', args: FISH_ARGS },
  zsh: { id: 'zsh', name: 'zsh', args: [] },
  bash: { id: 'bash', name: 'bash', args: [] },
  sh: { id: 'sh', name: 'sh', args: [] },
  'pwsh.exe': { id: 'pwsh', name: 'PowerShell 7 (pwsh)', args: [] },
  pwsh: { id: 'pwsh', name: 'PowerShell 7 (pwsh)', args: [] },
  'powershell.exe': { id: 'powershell', name: 'Windows PowerShell', args: [] },
  powershell: { id: 'powershell', name: 'Windows PowerShell', args: [] },
  'bash.exe': { id: 'git-bash', name: 'Git Bash', args: GIT_BASH_ARGS },
  'cmd.exe': { id: 'cmd', name: 'Command Prompt', args: [] },
  cmd: { id: 'cmd', name: 'Command Prompt', args: [] },
};

function describeShellCommand(commandPath: string, platform: NodeJS.Platform): ShellCandidate {
  const base = (platform === 'win32' ? path.win32 : path.posix).basename(commandPath).toLowerCase();
  const known = SHELL_DESCRIPTORS[base];
  if (known) {
    return { id: known.id, name: known.name, command: commandPath, args: [...known.args] };
  }
  const safeId = base.replace(/[^a-z0-9_-]+/g, '') || 'shell';
  return { id: safeId, name: base, command: commandPath, args: [] };
}

function collectPosixCandidates(
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean,
): ShellCandidate[] {
  const paths: string[] = [];
  if (env.SHELL && env.SHELL.trim().length > 0) paths.push(env.SHELL.trim());
  paths.push(
    '/bin/zsh', '/opt/homebrew/bin/zsh', '/usr/local/bin/zsh',
    '/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash',
    '/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/usr/bin/fish', '/bin/sh',
  );
  for (const name of ['zsh', 'bash', 'fish', 'sh']) {
    const resolved = findExecutableOnPath(name, env, 'linux', existsSync);
    if (resolved) paths.push(resolved);
  }
  const available = paths.filter((p) => existsSync(p)).map((p) => describeShellCommand(p, 'linux'));
  if (available.length > 0) return available;
  return [{ id: 'sh', name: 'sh', command: '/bin/sh', args: [] }];
}

function collectWindowsCandidates(
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean,
): ShellCandidate[] {
  const candidates: ShellCandidate[] = [];
  const probeExes = (exes: readonly string[], fixedPaths: readonly string[]): void => {
    const hit = exes.map((exe) => findExecutableOnPath(exe, env, 'win32', existsSync)).find(Boolean)
      ?? fixedPaths.find((p) => existsSync(p));
    if (hit) candidates.push(describeShellCommand(hit, 'win32'));
  };
  const pf = env.ProgramFiles?.trim() || 'C:\\Program Files';
  const pwshFixed = [
    path.win32.join(pf, 'PowerShell', '7', 'pwsh.exe'),
    path.win32.join(pf, 'PowerShell', '7-preview', 'pwsh.exe'),
    ...(env.LOCALAPPDATA?.trim() ? [path.win32.join(env.LOCALAPPDATA.trim(), 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
  ];
  probeExes(['pwsh.exe', 'pwsh'], pwshFixed);
  probeExes(['powershell.exe', 'powershell'], ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
  if (env.COMSPEC && existsSync(env.COMSPEC)) {
    candidates.push(describeShellCommand(env.COMSPEC, 'win32'));
  } else {
    probeExes(['cmd.exe', 'cmd'], ['C:\\Windows\\System32\\cmd.exe']);
  }
  probeExes(['bash.exe'], [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ]);
  if (candidates.length > 0) return candidates;
  return [{ id: 'cmd', name: 'Command Prompt', command: env.COMSPEC || 'cmd.exe', args: [] }];
}

function deduplicateCandidates(candidates: readonly ShellCandidate[]): TerminalShellInfo[] {
  const seenIds = new Set<string>();
  const seenCommands = new Set<string>();
  const shells: TerminalShellInfo[] = [];
  for (const candidate of candidates) {
    const cmdKey = candidate.command.toLowerCase();
    if (seenIds.has(candidate.id) || seenCommands.has(cmdKey)) continue;
    seenIds.add(candidate.id);
    seenCommands.add(cmdKey);
    shells.push({
      id: candidate.id,
      name: candidate.name,
      command: candidate.command,
      args: [...candidate.args],
      isDefault: shells.length === 0,
    });
  }
  return shells;
}

export function resolveAvailableShells(deps?: ShellProbeDeps): TerminalShellsResponse {
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;
  const existsSync = deps?.existsSync ?? fs.existsSync;
  const candidates =
    platform === 'win32'
      ? collectWindowsCandidates(env, existsSync)
      : collectPosixCandidates(env, existsSync);
  const shells = deduplicateCandidates(candidates);
  return {
    defaultShellId: shells[0].id,
    shells,
  };
}

export function resolveTargetShell(shellId: string | undefined, deps?: ShellProbeDeps): TerminalShellInfo {
  const resolved = resolveAvailableShells(deps);
  if (!shellId) {
    return resolved.shells[0];
  }
  const match = resolved.shells.find((s) => s.id === shellId);
  if (!match) {
    const err = new Error(`Unsupported or unavailable shell: ${shellId}`) as Error & { status: number; code: string };
    err.status = 400;
    err.code = 'INVALID_SHELL';
    throw err;
  }
  return match;
}
