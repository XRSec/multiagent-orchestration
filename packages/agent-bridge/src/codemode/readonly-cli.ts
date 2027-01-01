/**
 * Purpose: Scoped, shell-free read-only CLI executor and strict allowlist validator for lo-scout codemode.
 * Context: Prevents shell injection and filesystem/git mutations while allowing safe inspection (git, rg/find/wc, tools/ & scripts/ node scripts).
 * Exports/Usage: Export executeReadonlyCli, validateReadonlyCliCommand, ReadonlyCliInput, and ReadonlyCliResult.
 * Prerequisites: Node >= 22.18.0 (node:child_process, node:path, erasableSyntaxOnly TS) and ./readonly-cli-paths.ts.
 */
import { execFile, type ExecFileException } from 'node:child_process';
import path from 'node:path';
import { guardReadonlyCliInput } from './input-guards.ts';
import {
  assertPathInsideWorkspace,
  assertSafeCwd,
  deny,
  isStrictlyInsideDirectory,
  isWithinDirectory,
  normalizeAllowedRoots,
  resolveNearestRealpath,
  tryRealpath,
  validateGitSubcommandPaths,
  validatePureReadonlyBinaryArgs,
} from './readonly-cli-paths.ts';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

const PURE_READONLY_BINARIES = new Set([
  'wc',
  'ls',
  'stat',
  'head',
  'tail',
  'cat',
  'rg',
  'grep',
  'find',
]);

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'shortlog',
  'describe',
  'branch',
  'tag',
]);

const SAFE_GIT_GLOBAL_VALUELESS = new Set([
  '--no-pager',
  '-p',
  '--paginate',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
]);

const FORBIDDEN_FIND_FLAGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fls',
  '-fprintf',
  '-files0-from',
  '-follow',
  '-L',
  '-f',
]);

const FORBIDDEN_NODE_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--input-type',
  '--loader',
  '--experimental-loader',
  '-c',
  '--check',
  '-i',
  '--interactive',
]);

const FORBIDDEN_BRANCH_SHORT_CHARS = new Set(['d', 'D', 'm', 'M', 'c', 'C', 'f', 'u']);
const FORBIDDEN_BRANCH_LONG = new Set([
  '--delete',
  '--move',
  '--copy',
  '--force',
  '--set-upstream-to',
  '--unset-upstream',
  '--edit-description',
  '--create-reflog',
  '--track',
]);
const BRANCH_VALUE_FLAGS = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--format',
  '--sort',
  '--abbrev',
  '--color',
]);

const FORBIDDEN_TAG_SHORT_CHARS = new Set(['a', 's', 'u', 'f', 'd', 'm', 'F']);
const FORBIDDEN_TAG_LONG = new Set([
  '--annotate',
  '--sign',
  '--local-user',
  '--force',
  '--delete',
  '--message',
  '--file',
]);
const TAG_VALUE_FLAGS = new Set([
  '-n',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--format',
  '--sort',
  '--color',
  '--cleanup',
]);

export interface ReadonlyCliInput {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly workspaceRoot?: string;
  readonly allowedRoots?: readonly string[];
  readonly timeoutMs?: number;
}

export interface ReadonlyCliResult {
  readonly ok: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface ValidatedReadonlyCliCommand {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly workspaceRoot: string;
}

const FORBIDDEN_GIT_GLOBAL_PREFIXES = ['-c', '--config-env', '--exec-path', '--upload-pack'] as const;

function matchesFlagPrefix(arg: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => arg === p || arg.startsWith(`${p}=`));
}

function consumePathScopedGitFlag(
  args: readonly string[],
  index: number,
  effCwd: string,
  wsRoot: string,
  allowedRoots?: readonly string[],
): number | null {
  const arg = args[index] ?? '';
  if (arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
    const target = args[index + 1];
    if (!target) deny(`git ${arg} requires a path argument.`);
    assertPathInsideWorkspace(target, effCwd, wsRoot, `git ${arg}`, allowedRoots);
    return index + 2;
  }
  if (arg.startsWith('-C') && arg.length > 2) {
    assertPathInsideWorkspace(arg.slice(2), effCwd, wsRoot, 'git -C', allowedRoots);
    return index + 1;
  }
  if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) {
    const eq = arg.indexOf('=');
    assertPathInsideWorkspace(arg.slice(eq + 1), effCwd, wsRoot, `git ${arg.slice(0, eq)}`, allowedRoots);
    return index + 1;
  }
  return null;
}

function consumeGitGlobalArg(
  args: readonly string[],
  index: number,
  effCwd: string,
  wsRoot: string,
  allowedRoots?: readonly string[],
): number {
  const arg = args[index] ?? '';
  if (matchesFlagPrefix(arg, FORBIDDEN_GIT_GLOBAL_PREFIXES) || (arg.startsWith('-c') && arg.length > 2)) {
    deny(`git global flag "${arg}" is forbidden.`);
  }
  const nextIdx = consumePathScopedGitFlag(args, index, effCwd, wsRoot, allowedRoots);
  if (nextIdx !== null) return nextIdx;
  if (SAFE_GIT_GLOBAL_VALUELESS.has(arg)) return index + 1;
  deny(`Unsupported git global flag "${arg}" in read-only mode.`);
}

function assertNoForbiddenShortChars(arg: string, forbidden: ReadonlySet<string>, subcommand: string): void {
  for (const ch of arg.slice(1)) {
    if (forbidden.has(ch)) deny(`git ${subcommand} mutating flag "${arg}" is forbidden.`);
  }
}

interface GitRefScanConfig {
  readonly subcommand: 'branch' | 'tag';
  readonly readFlags: ReadonlySet<string>;
  readonly forbiddenLong: ReadonlySet<string>;
  readonly forbiddenShort: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  readonly shortValueFlag?: string;
}

const GIT_BRANCH_CONFIG: GitRefScanConfig = {
  subcommand: 'branch',
  readFlags: new Set(['-l', '--list']),
  forbiddenLong: FORBIDDEN_BRANCH_LONG,
  forbiddenShort: FORBIDDEN_BRANCH_SHORT_CHARS,
  valueFlags: BRANCH_VALUE_FLAGS,
};

const GIT_TAG_CONFIG: GitRefScanConfig = {
  subcommand: 'tag',
  readFlags: new Set(['-l', '--list', '-v', '--verify']),
  forbiddenLong: FORBIDDEN_TAG_LONG,
  forbiddenShort: FORBIDDEN_TAG_SHORT_CHARS,
  valueFlags: TAG_VALUE_FLAGS,
  shortValueFlag: '-n',
};

function scanGitRefFlag(
  arg: string,
  config: GitRefScanConfig,
  state: { hasReadMode: boolean; skipNext: boolean },
): void {
  if (config.readFlags.has(arg)) { state.hasReadMode = true; return; }
  const longKey = arg.split('=')[0] ?? arg;
  if (config.forbiddenLong.has(longKey)) deny(`git ${config.subcommand} mutating flag "${arg}" is forbidden.`);
  if (!arg.startsWith('--')) {
    assertNoForbiddenShortChars(arg, config.forbiddenShort, config.subcommand);
    if (config.shortValueFlag && arg === config.shortValueFlag) state.skipNext = true;
    return;
  }
  if (config.valueFlags.has(longKey) && !arg.includes('=')) state.skipNext = true;
}

function validateGitRefSubcommand(subArgs: readonly string[], config: GitRefScanConfig): void {
  const state = { hasReadMode: false, skipNext: false };
  let afterDoubleDash = false;
  let positionalCount = 0;
  for (const arg of subArgs) {
    if (state.skipNext) { state.skipNext = false; continue; }
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && arg.startsWith('-')) scanGitRefFlag(arg, config, state);
    else positionalCount += 1;
  }
  if (positionalCount > 0 && !state.hasReadMode) {
    deny(`git ${config.subcommand} positional arguments require --list/-l (${config.subcommand} creation is forbidden).`);
  }
}

const FORBIDDEN_GIT_SUB_FLAGS = new Set([
  '--output',
  '--ext-diff',
  '--exec-path',
  '--upload-pack',
  '--config-env',
  '--no-index',
]);

function assertSafeGitSubFlags(subArgs: readonly string[]): void {
  for (const arg of subArgs) {
    if (FORBIDDEN_GIT_SUB_FLAGS.has(arg.split('=')[0] ?? arg)) {
      deny(`git flag "${arg}" is forbidden in read-only mode.`);
    }
  }
}

function validateGitArgs(args: readonly string[], effCwd: string, wsRoot: string, allowedRoots?: readonly string[]): void {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    i = consumeGitGlobalArg(args, i, effCwd, wsRoot, allowedRoots);
  }
  const subcommand = args[i];
  if (!subcommand || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    deny(`git subcommand "${subcommand ?? ''}" is not allowed in read-only mode.`);
  }
  const subArgs = args.slice(i + 1);
  assertSafeGitSubFlags(subArgs);
  validateGitSubcommandPaths(subcommand, subArgs, effCwd, wsRoot, allowedRoots);
  if (subcommand === 'branch') validateGitRefSubcommand(subArgs, GIT_BRANCH_CONFIG);
  if (subcommand === 'tag') validateGitRefSubcommand(subArgs, GIT_TAG_CONFIG);
}

function validateFindArgs(args: readonly string[]): void {
  for (const arg of args) {
    const key = (arg.split('=')[0] ?? arg).replace(/;$/, '');
    if (FORBIDDEN_FIND_FLAGS.has(key) || FORBIDDEN_FIND_FLAGS.has(key.toLowerCase())) {
      deny(`find action "${arg}" is forbidden in read-only mode.`);
    }
  }
}

function assertAllowedNodeScriptPath(
  scriptArg: string,
  effCwd: string,
  wsRoot: string,
  allowedRoots?: readonly string[],
): void {
  const { roots } = normalizeAllowedRoots(wsRoot, allowedRoots);
  const resolvedScript = path.resolve(effCwd, scriptArg);
  if (!roots.some((root) => isWithinDirectory(root, resolvedScript))) {
    deny(`node script "${scriptArg}" escapes workspaceRoot.`);
  }
  const allowedDirs = [
    ...roots.flatMap((root) => [path.join(root, 'tools'), path.join(root, 'scripts')]),
    path.join(effCwd, 'tools'),
    path.join(effCwd, 'scripts'),
  ];
  if (!allowedDirs.some((dir) => isStrictlyInsideDirectory(dir, resolvedScript))) {
    deny(`node script "${scriptArg}" must reside inside workspace tools/ or scripts/.`);
  }
  const realRoots = roots.map(tryRealpath).filter((d): d is string => d !== null);
  const realScript = resolveNearestRealpath(resolvedScript);
  if (realRoots.length > 0 && realScript) {
    if (!realRoots.some((realRoot) => isWithinDirectory(realRoot, realScript))) {
      deny(`node script realpath "${scriptArg}" escapes workspaceRoot.`);
    }
    const realAllowed = allowedDirs.map(tryRealpath).filter((d): d is string => d !== null);
    if (!realAllowed.some((dir) => isStrictlyInsideDirectory(dir, realScript))) {
      deny(`node script realpath "${scriptArg}" escapes allowed tools/ or scripts/ directory.`);
    }
  }
}

function validateNodeArgs(args: readonly string[], effCwd: string, wsRoot: string, allowedRoots?: readonly string[]): void {
  if (args.length === 0) {
    deny('node requires a read-only script path inside tools/ or scripts/.');
  }
  const first = args[0] ?? '';
  if (first.startsWith('-')) {
    const key = first.split('=')[0] ?? first;
    if (FORBIDDEN_NODE_FLAGS.has(key) || key.startsWith('--inspect')) {
      deny(`node flag "${first}" is forbidden in read-only mode.`);
    }
    deny(`node CLI flags before script path ("${first}") are forbidden.`);
  }
  assertAllowedNodeScriptPath(first, effCwd, wsRoot, allowedRoots);
}

function assertSafeCommandShape(command: string, args: readonly string[]): string {
  if (typeof command !== 'string' || command.trim().length === 0) {
    deny('command must be a non-empty string.');
  }
  const cmd = command.trim();
  if (/\s/.test(cmd)) {
    deny(`command "${cmd}" must not contain whitespace; pass bare binary in "command" and split flags/paths into "args": [...].`);
  }
  if (cmd.includes('/') || cmd.includes('\\')) {
    deny(`Path-qualified command "${cmd}" is forbidden; use bare allowlisted command name.`);
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    deny('args must be an array of safe strings without null bytes.');
  }
  return cmd;
}

function dispatchCommandValidation(
  cmd: string,
  args: readonly string[],
  effCwd: string,
  wsRoot: string,
  allowedRoots?: readonly string[],
): void {
  if (cmd === 'git') { validateGitArgs(args, effCwd, wsRoot, allowedRoots); return; }
  if (cmd === 'node') { validateNodeArgs(args, effCwd, wsRoot, allowedRoots); return; }
  if (!PURE_READONLY_BINARIES.has(cmd)) {
    deny(`Command "${cmd}" is not in the read-only CLI allowlist.`);
  }
  if (cmd === 'find') validateFindArgs(args);
  validatePureReadonlyBinaryArgs(cmd, args, effCwd, wsRoot, allowedRoots);
}

export function validateReadonlyCliCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  workspaceRoot: string,
  allowedRoots?: readonly string[],
): ValidatedReadonlyCliCommand {
  const cmd = assertSafeCommandShape(command, args);
  const { effCwd, wsRoot } = assertSafeCwd(cwd, workspaceRoot, allowedRoots);
  dispatchCommandValidation(cmd, args, effCwd, wsRoot, allowedRoots);
  return { command: cmd, args: [...args], cwd: effCwd, workspaceRoot: wsRoot };
}

function buildExecFileResult(
  validated: ValidatedReadonlyCliCommand,
  err: ExecFileException | null,
  stdout: string,
  stderr: string,
): ReadonlyCliResult {
  if (!err) {
    return {
      ok: true,
      command: validated.command,
      args: validated.args,
      cwd: validated.cwd,
      exitCode: 0,
      stdout,
      stderr,
      timedOut: false,
    };
  }
  const killed = Boolean(err.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL'));
  const timedOut = killed || err.code === 'ETIMEDOUT';
  const exitCode = typeof err.code === 'number' ? err.code : null;
  return {
    ok: false,
    command: validated.command,
    args: validated.args,
    cwd: validated.cwd,
    exitCode,
    stdout,
    stderr: stderr || err.message,
    timedOut,
  };
}

export async function executeReadonlyCli(input: ReadonlyCliInput): Promise<ReadonlyCliResult> {
  guardReadonlyCliInput(input);
  const args = input.args ?? [];
  const rawCwd = input.cwd?.trim() || input.workspaceRoot?.trim() || process.cwd();
  const rawWs = input.workspaceRoot?.trim() || rawCwd;
  const validated = validateReadonlyCliCommand(input.command, args, rawCwd, rawWs, input.allowedRoots);
  const requestedTimeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = Math.max(100, Math.min(Number.isFinite(requestedTimeout) ? requestedTimeout : DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));

  return new Promise<ReadonlyCliResult>((resolve) => {
    execFile(
      validated.command,
      validated.args,
      { cwd: validated.cwd, shell: false, timeout, maxBuffer: MAX_OUTPUT_BYTES },
      (err, stdout, stderr) => {
        resolve(buildExecFileResult(validated, err, String(stdout ?? ''), String(stderr ?? '')));
      },
    );
  });
}
