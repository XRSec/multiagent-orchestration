/**
 * Purpose: Workspace path confinement and argument path validation helpers for readonly-cli.
 * Context: Prevents host file reads outside workspaceRoot via cwd, symlinks, tilde expansion, find, rg/grep, or fs inspection binaries.
 * Exports/Usage: Export deny, isWithinDirectory, isStrictlyInsideDirectory, tryRealpath, assertSafeCwd, assertPathInsideWorkspace, validateGitSubcommandPaths, and validatePureReadonlyBinaryArgs.
 * Prerequisites: Node >= 22.18.0 (node:fs, node:path, erasableSyntaxOnly TS).
 */
import fs from 'node:fs';
import path from 'node:path';

const SAFE_FIND_PRE_FLAG_RE = /^-[HPEXdsx]+$/;

const SAFE_FIND_EXPRESSION_PRIMARIES = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename',
  '-type', '-maxdepth', '-mindepth', '-not', '-and', '-or', '-a', '-o',
  '-print', '-print0', '-empty', '-size', '-mtime', '-mmin',
  '-atime', '-amin', '-ctime', '-cmin', '-newer', '-regex', '-iregex',
  '-prune', '-ls', '-depth', '-xdev', '-mount', '-perm',
  '-user', '-group', '-nouser', '-nogroup', '-links', '-samefile', '-inum',
  '-readable', '-writable', '-executable', '-true', '-false', '-quit',
  '-daystart', '-ignore_readdir_race', '-noignore_readdir_race', '-noleaf',
  '-regextype', '-warn', '-nowarn',
]);

const STANDARD_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  cat: new Set(),
  wc: new Set(),
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '-s', '--lines', '--bytes', '--sleep-interval', '--max-unchanged-stats', '--pid']),
  stat: new Set(['-f', '-t', '-c', '--format', '--printf']),
  ls: new Set([
    '-T', '-I', '--block-size', '--color', '--format', '--hide', '--ignore',
    '--indicator-style', '--quoting-style', '--sort', '--time', '--time-style', '--width',
  ]),
};

const FORBIDDEN_SEARCH_LONG_FLAGS = new Set([
  '--pre',
  '--pre-glob',
  '--hostname-bin',
  '--in',
  '--in0',
  '--follow',
  '--dereference-recursive',
]);

const SEARCH_PATH_FLAGS = new Set(['-f', '--file', '--ignore-file', '--datafile', '--exclude-from']);

const RG_VALUE_SHORT_FLAGS = new Set(['A', 'B', 'C', 'E', 'M', 'T', 'd', 'g', 'j', 'm', 'r', 't']);
const GREP_VALUE_SHORT_FLAGS = new Set(['A', 'B', 'C', 'D', 'd', 'm']);

const SEARCH_LONG_NON_PATH_VALUE_FLAGS = new Set([
  '--after-context', '--before-context', '--context',
  '--max-count', '--max-depth', '--directories', '--devices',
  '--glob', '--iglob', '--type', '--type-not', '--type-add', '--type-clear',
  '--max-filesize', '--max-columns', '--threads', '--encoding',
  '--color', '--colour', '--colors', '--engine', '--field-context-separator',
  '--field-match-separator', '--path-separator', '--sort', '--sortr', '--replace',
  '--include', '--exclude', '--exclude-dir', '--label', '--binary-files',
]);

const PATH_ACCEPTING_GIT_SUBCOMMANDS = new Set([
  'diff',
  'status',
  'ls-files',
  'log',
  'show',
  'shortlog',
]);

export function deny(reason: string): never {
  throw new Error(`[READONLY_CLI_DENIED] ${reason}`);
}

export function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isStrictlyInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

export function resolveNearestRealpath(targetPath: string): string | null {
  let cursor = targetPath;
  const suffix: string[] = [];
  while (true) {
    const real = tryRealpath(cursor);
    if (real) return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    suffix.push(path.basename(cursor));
    cursor = parent;
  }
}

export function normalizeAllowedRoots(
  workspaceRoot: string,
  allowedRoots?: readonly string[],
): { wsRoot: string; roots: readonly string[] } {
  const wsRoot = path.resolve(workspaceRoot);
  const seen = new Set<string>([wsRoot]);
  for (const raw of allowedRoots ?? []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed) seen.add(path.resolve(trimmed));
  }
  return { wsRoot, roots: [...seen] };
}

function getRealRoots(roots: readonly string[]): string[] {
  return roots.map(tryRealpath).filter((r): r is string => r !== null);
}

export function assertSafeCwd(
  cwd: string,
  workspaceRoot: string,
  allowedRoots?: readonly string[],
): { effCwd: string; wsRoot: string } {
  const { wsRoot, roots } = normalizeAllowedRoots(workspaceRoot, allowedRoots);
  const effCwd = path.resolve(wsRoot, cwd);
  if (!roots.some((root) => isWithinDirectory(root, effCwd))) {
    deny(`Working directory "${effCwd}" escapes workspaceRoot "${wsRoot}".`);
  }
  const realRoots = getRealRoots(roots);
  const realCwd = resolveNearestRealpath(effCwd);
  if (realRoots.length > 0 && realCwd && !realRoots.some((realRoot) => isWithinDirectory(realRoot, realCwd))) {
    deny(`Resolved working directory "${realCwd}" escapes workspaceRoot "${realRoots[0]}".`);
  }
  return { effCwd, wsRoot };
}

export function assertPathInsideWorkspace(
  rawPath: string,
  effCwd: string,
  wsRoot: string,
  label: string,
  allowedRoots?: readonly string[],
): void {
  if (rawPath.startsWith('~')) {
    deny(`${label} path "${rawPath}" escapes workspaceRoot via home tilde.`);
  }
  const { roots } = normalizeAllowedRoots(wsRoot, allowedRoots);
  const resolved = path.resolve(effCwd, rawPath);
  if (!roots.some((root) => isWithinDirectory(root, resolved))) {
    deny(`${label} path "${rawPath}" escapes workspaceRoot.`);
  }
  const realRoots = getRealRoots(roots);
  const realTarget = resolveNearestRealpath(resolved);
  if (realRoots.length > 0 && realTarget && !realRoots.some((realRoot) => isWithinDirectory(realRoot, realTarget))) {
    deny(`${label} realpath "${rawPath}" escapes workspaceRoot.`);
  }
}

interface PathScope {
  readonly effCwd: string;
  readonly wsRoot: string;
  readonly allowedRoots?: readonly string[];
}

function isEscapeLikeValue(val: string | undefined): val is string {
  return val !== undefined && (val.startsWith('/') || val.startsWith('~') || val.startsWith('..'));
}

function consumeStandardFlag(
  cmd: string,
  args: readonly string[],
  index: number,
  valueFlags: ReadonlySet<string>,
  scope: PathScope,
): number {
  const arg = args[index] ?? '';
  if (cmd === 'wc' && arg.split('=')[0] === '--files0-from') {
    deny('wc --files0-from is forbidden in read-only mode.');
  }
  if (!valueFlags.has(arg)) return index + 1;
  const val = args[index + 1];
  if (isEscapeLikeValue(val)) {
    assertPathInsideWorkspace(val, scope.effCwd, scope.wsRoot, `${cmd} ${arg}`, scope.allowedRoots);
  }
  return index + 2;
}

function validateStandardReadonlyPaths(cmd: string, args: readonly string[], scope: PathScope): void {
  const valueFlags = STANDARD_VALUE_FLAGS[cmd] ?? new Set<string>();
  let afterDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; i += 1; continue; }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      i = consumeStandardFlag(cmd, args, i, valueFlags, scope);
      continue;
    }
    assertPathInsideWorkspace(arg, scope.effCwd, scope.wsRoot, cmd, scope.allowedRoots);
    i += 1;
  }
}

function isFindExpressionStart(arg: string): boolean {
  return arg.startsWith('-') || arg === '(' || arg === '!';
}

function shouldStopFindPathScan(arg: string, seenPath: boolean): boolean {
  if (seenPath || arg === '(' || arg === '!') return true;
  if (SAFE_FIND_PRE_FLAG_RE.test(arg)) return false;
  const key = (arg.split('=')[0] ?? arg).toLowerCase();
  if (SAFE_FIND_EXPRESSION_PRIMARIES.has(key)) return true;
  deny(`find pre-flag "${arg}" is forbidden in read-only mode.`);
}

function validateFindPaths(args: readonly string[], scope: PathScope): void {
  let afterDoubleDash = false;
  let seenPath = false;
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && isFindExpressionStart(arg)) {
      if (shouldStopFindPathScan(arg, seenPath)) break;
      continue;
    }
    seenPath = true;
    assertPathInsideWorkspace(arg, scope.effCwd, scope.wsRoot, 'find', scope.allowedRoots);
  }
}

function requireNextSearchArg(args: readonly string[], index: number, flag: string, cmd: string): string {
  const val = args[index + 1];
  if (val === undefined) deny(`${cmd} flag "${flag}" requires an argument.`);
  return val;
}

function consumeLongSearchPath(
  cmd: string,
  args: readonly string[],
  index: number,
  key: string,
  inlineVal: string | null,
  scope: PathScope,
  state: { hasExplicitPattern: boolean },
): number {
  if (key === '--file') state.hasExplicitPattern = true;
  const rawPath = inlineVal ?? requireNextSearchArg(args, index, key, cmd);
  assertPathInsideWorkspace(rawPath, scope.effCwd, scope.wsRoot, `${cmd} ${key}`, scope.allowedRoots);
  return inlineVal === null ? index + 2 : index + 1;
}

function consumeLongSearchNonPath(
  args: readonly string[],
  index: number,
  key: string,
  inlineVal: string | null,
  cmd: string,
  state: { hasExplicitPattern: boolean },
): number {
  if (key === '--regexp') {
    state.hasExplicitPattern = true;
    if (inlineVal === null) requireNextSearchArg(args, index, key, cmd);
    return inlineVal === null ? index + 2 : index + 1;
  }
  return inlineVal === null && SEARCH_LONG_NON_PATH_VALUE_FLAGS.has(key) ? index + 2 : index + 1;
}

function handleSearchLongFlag(
  cmd: string,
  args: readonly string[],
  index: number,
  scope: PathScope,
  state: { hasExplicitPattern: boolean },
): number {
  const arg = args[index] ?? '';
  const eqIdx = arg.indexOf('=');
  const key = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const inlineVal = eqIdx === -1 ? null : arg.slice(eqIdx + 1);
  if (FORBIDDEN_SEARCH_LONG_FLAGS.has(key)) deny(`${cmd} flag "${arg}" is forbidden in read-only mode.`);
  if (cmd === 'rg' && key === '--files') { state.hasExplicitPattern = true; return index + 1; }
  if (SEARCH_PATH_FLAGS.has(key)) return consumeLongSearchPath(cmd, args, index, key, inlineVal, scope, state);
  return consumeLongSearchNonPath(args, index, key, inlineVal, cmd, state);
}

function isForbiddenShortSearchChar(cmd: string, ch: string): boolean {
  if (cmd === 'rg') return ch === 'L';
  return ch === 'R' || ch === 'S';
}

function consumeShortFileFlag(
  cmd: string,
  args: readonly string[],
  index: number,
  rest: string,
  scope: PathScope,
  state: { hasExplicitPattern: boolean },
): number {
  state.hasExplicitPattern = true;
  const inline = rest.startsWith('=') ? rest.slice(1) : rest;
  const rawPath = rest.length > 0 ? inline : requireNextSearchArg(args, index, '-f', cmd);
  assertPathInsideWorkspace(rawPath, scope.effCwd, scope.wsRoot, `${cmd} -f`, scope.allowedRoots);
  return rest.length > 0 ? index + 1 : index + 2;
}

function consumeShortSearchChar(
  cmd: string,
  args: readonly string[],
  index: number,
  ch: string,
  rest: string,
  scope: PathScope,
  state: { hasExplicitPattern: boolean },
): number | null {
  if (isForbiddenShortSearchChar(cmd, ch)) deny(`${cmd} flag "-${ch}" is forbidden in read-only mode.`);
  if (ch === 'f') return consumeShortFileFlag(cmd, args, index, rest, scope, state);
  if (ch === 'e') {
    state.hasExplicitPattern = true;
    if (rest.length === 0) requireNextSearchArg(args, index, '-e', cmd);
    return rest.length > 0 ? index + 1 : index + 2;
  }
  const valueSet = cmd === 'rg' ? RG_VALUE_SHORT_FLAGS : GREP_VALUE_SHORT_FLAGS;
  if (valueSet.has(ch)) return rest.length > 0 ? index + 1 : index + 2;
  return null;
}

function handleSearchShortBundle(
  cmd: string,
  args: readonly string[],
  index: number,
  scope: PathScope,
  state: { hasExplicitPattern: boolean },
): number {
  const chars = (args[index] ?? '').slice(1);
  for (let k = 0; k < chars.length; k += 1) {
    const nextIdx = consumeShortSearchChar(cmd, args, index, chars[k] ?? '', chars.slice(k + 1), scope, state);
    if (nextIdx !== null) return nextIdx;
  }
  return index + 1;
}

function handleSearchOption(
  cmd: string,
  args: readonly string[],
  index: number,
  scope: PathScope,
  state: { hasExplicitPattern: boolean },
): number {
  const arg = args[index] ?? '';
  if (arg.startsWith('--')) return handleSearchLongFlag(cmd, args, index, scope, state);
  return handleSearchShortBundle(cmd, args, index, scope, state);
}

function validateSearchPaths(cmd: string, args: readonly string[], scope: PathScope): void {
  const state = { hasExplicitPattern: false };
  const positionals: string[] = [];
  let afterDoubleDash = false;
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? '';
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; i += 1; continue; }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      i = handleSearchOption(cmd, args, i, scope, state);
      continue;
    }
    positionals.push(arg);
    i += 1;
  }
  const pathsToCheck = state.hasExplicitPattern ? positionals : positionals.slice(1);
  for (const p of pathsToCheck) {
    assertPathInsideWorkspace(p, scope.effCwd, scope.wsRoot, cmd, scope.allowedRoots);
  }
}

function assertGitPathspecInsideWorkspace(rawArg: string, scope: PathScope, subcommand: string): void {
  if (rawArg.startsWith(':')) {
    deny(`git ${subcommand} pathspec magic "${rawArg}" is forbidden in read-only mode.`);
  }
  assertPathInsideWorkspace(rawArg, scope.effCwd, scope.wsRoot, `git ${subcommand}`, scope.allowedRoots);
}

function validateGitDiffArgBeforeDoubleDash(arg: string, scope: PathScope): void {
  if (arg.startsWith('--relative=')) {
    assertPathInsideWorkspace(arg.slice('--relative='.length), scope.effCwd, scope.wsRoot, 'git diff --relative', scope.allowedRoots);
    return;
  }
  if (arg.startsWith('-O') && arg.length > 2) {
    assertPathInsideWorkspace(arg.slice(2), scope.effCwd, scope.wsRoot, 'git diff -O', scope.allowedRoots);
    return;
  }
  if (!arg.startsWith('-')) {
    assertPathInsideWorkspace(arg, scope.effCwd, scope.wsRoot, 'git diff', scope.allowedRoots);
  }
}

export function validateGitSubcommandPaths(
  subcommand: string,
  subArgs: readonly string[],
  effCwd: string,
  wsRoot: string,
  allowedRoots?: readonly string[],
): void {
  if (!PATH_ACCEPTING_GIT_SUBCOMMANDS.has(subcommand)) return;
  const scope: PathScope = { effCwd, wsRoot, allowedRoots };
  let afterDoubleDash = false;
  for (const arg of subArgs) {
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue; }
    if (afterDoubleDash) {
      assertGitPathspecInsideWorkspace(arg, scope, subcommand);
      continue;
    }
    if (subcommand === 'diff') validateGitDiffArgBeforeDoubleDash(arg, scope);
  }
}

export function validatePureReadonlyBinaryArgs(
  cmd: string,
  args: readonly string[],
  effCwd: string,
  wsRoot: string,
  allowedRoots?: readonly string[],
): void {
  const scope: PathScope = { effCwd, wsRoot, allowedRoots };
  if (cmd === 'find') { validateFindPaths(args, scope); return; }
  if (cmd === 'rg' || cmd === 'grep') { validateSearchPaths(cmd, args, scope); return; }
  validateStandardReadonlyPaths(cmd, args, scope);
}
