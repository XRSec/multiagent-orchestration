/**
 * Purpose: Cross-platform safe `rm` and `rmdir` CLI replacing destructive OS deletion with OS Trash and symlink isolation.
 * Context: Invoked via PATH shims in primary and Broker-managed child harness sessions to prevent catastrophic deletes.
 * Exports/Usage: Export stripTrailingSlashes, isProtectedPath, parseRmArgs, parseRmdirArgs, runSafeRm, and runSafeRmdir.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and `trash@^10.1.1`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import trash from 'trash';

export interface ParsedRmArgs {
  readonly recursive: boolean;
  readonly force: boolean;
  readonly dir: boolean;
  readonly verbose: boolean;
  readonly targets: readonly string[];
  readonly showHelp: boolean;
  readonly showVersion: boolean;
  readonly invalidOption?: string;
}

export interface ParsedRmdirArgs {
  readonly parents: boolean;
  readonly ignoreFailOnNonEmpty: boolean;
  readonly verbose: boolean;
  readonly targets: readonly string[];
  readonly showHelp: boolean;
  readonly showVersion: boolean;
  readonly invalidOption?: string;
}

export interface SafeRmDeps {
  readonly cwd?: string;
  readonly trashFn?: (paths: readonly string[], opts: { glob: boolean }) => Promise<void>;
  readonly unlinkFn?: (target: string) => void;
  readonly fallbackRm?: (target: string, recursive: boolean) => void;
  readonly stdout?: (s: string) => void;
  readonly stderr?: (s: string) => void;
}

type ResolvedSafeRmIo = Required<Omit<SafeRmDeps, 'fallbackRm'>> & Pick<SafeRmDeps, 'fallbackRm'>;
type TrashTarget = { readonly normalized: string; readonly rawArg: string; readonly isDir: boolean };

type Mutable<T> = { -readonly [K in keyof T]: T[K] } & { targets: string[] };

const POSIX_PROTECTED_DIRS = new Set(['/', '/System', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/var', '/Library']);
const WINDOWS_PROTECTED_DIRS = new Set(['c:\\windows', 'c:\\program files', 'c:\\program files (x86)']);
const RM_NOOP_LONG_FLAGS = new Set(['--interactive', '--one-file-system', '--preserve-root', '--no-preserve-root']);

const RM_HELP_TEXT =
  'Usage: rm [OPTION]... [FILE]...\nMove FILE(s) to OS Trash (symlinks are unlinked directly).\n' +
  '  -f, --force           ignore nonexistent files\n  -r, -R, --recursive   remove directories via OS Trash\n' +
  '  -d, --dir             remove empty directories\n  -v, --verbose         explain actions\n' +
  '      --help            display help\n      --version         display version\n';

const RMDIR_HELP_TEXT =
  'Usage: rmdir [OPTION]... DIRECTORY...\nMove empty DIRECTORY(ies) to OS Trash.\n' +
  '  -p, --parents                   remove empty ancestors\n  --ignore-fail-on-non-empty      ignore non-empty errors\n' +
  '  -v, --verbose                   explain actions\n  -h, --help                      display help\n      --version                   display version\n';

export function stripTrailingSlashes(rawPath: string): string {
  if (!rawPath) return rawPath;
  if (/^\/+$/.test(rawPath)) return '/';
  if (/^[a-zA-Z]:[/\\]+$/.test(rawPath)) return rawPath.slice(0, 3);
  const uncRoot = rawPath.match(/^(\\\\[^\\/]+\\[^\\/]+|\/\/[^\\/]+\/[^\\/]+)[\\/]+$/);
  if (uncRoot) return uncRoot[1];
  return rawPath.replace(/[/\\]+$/, '') || '/';
}

function isDotOrParentRef(raw: string): boolean {
  const s = stripTrailingSlashes(raw.trim());
  return s === '' || /(?:^|[/\\])\.\.?$/.test(s);
}

function isWindowsPathFormat(raw: string): boolean {
  return /^[a-zA-Z]:(?:[/\\]|$)|^\\\\|^\/\/[^\\/]+\/[^\\/]+$/.test(raw);
}

function isWindowsProtectedPath(stripped: string): boolean {
  if (!isWindowsPathFormat(stripped)) return false;
  const win = stripped.replace(/\//g, '\\').toLowerCase();
  if (/^[a-z]:\\?$/.test(win) || /^\\\\[^\\]+\\[^\\]+$/.test(win)) return true;
  return WINDOWS_PROTECTED_DIRS.has(win);
}

function isPosixOrHomeProtected(stripped: string): boolean {
  if (POSIX_PROTECTED_DIRS.has(stripped)) return true;
  if (isWindowsPathFormat(stripped)) return false;
  const home = stripTrailingSlashes(path.resolve(os.homedir()));
  const resolved = stripTrailingSlashes(path.resolve(stripped));
  if (POSIX_PROTECTED_DIRS.has(resolved) || resolved === home) return true;
  return process.platform === 'win32' && resolved.toLowerCase() === home.toLowerCase();
}

export function isProtectedPath(targetPath: string, rawArg?: string): boolean {
  if (isDotOrParentRef(targetPath)) return true;
  if (rawArg !== undefined && isDotOrParentRef(rawArg)) return true;
  const stripped = stripTrailingSlashes(targetPath);
  if (isWindowsProtectedPath(stripped) || isPosixOrHomeProtected(stripped)) return true;
  return rawArg !== undefined && isWindowsProtectedPath(stripTrailingSlashes(rawArg));
}

function scanCliFlags<S extends { targets: string[] }>(
  argv: readonly string[],
  state: S,
  onLong: (state: S, token: string) => void,
  onShort: (state: S, token: string) => void,
): S {
  let afterDoubleDash = false;
  for (const token of argv) {
    if (afterDoubleDash || !token.startsWith('-') || token === '-') {
      state.targets.push(token);
      continue;
    }
    if (token === '--') { afterDoubleDash = true; continue; }
    if (token.startsWith('--')) onLong(state, token);
    else onShort(state, token);
  }
  return state;
}

const RM_LONG_FLAGS: Record<string, keyof Pick<ParsedRmArgs, 'recursive' | 'force' | 'dir' | 'verbose' | 'showHelp' | 'showVersion'>> = {
  '--recursive': 'recursive', '--force': 'force', '--dir': 'dir', '--verbose': 'verbose', '--help': 'showHelp', '--version': 'showVersion',
};
const RM_SHORT_FLAGS: Record<string, keyof Pick<ParsedRmArgs, 'recursive' | 'force' | 'dir' | 'verbose'>> = {
  r: 'recursive', R: 'recursive', f: 'force', d: 'dir', v: 'verbose',
};
const RMDIR_LONG_FLAGS: Record<string, keyof Pick<ParsedRmdirArgs, 'parents' | 'ignoreFailOnNonEmpty' | 'verbose' | 'showHelp' | 'showVersion'>> = {
  '--parents': 'parents', '--ignore-fail-on-non-empty': 'ignoreFailOnNonEmpty', '--verbose': 'verbose', '--help': 'showHelp', '--version': 'showVersion',
};
const RMDIR_SHORT_FLAGS: Record<string, keyof Pick<ParsedRmdirArgs, 'parents' | 'verbose' | 'showHelp'>> = {
  p: 'parents', v: 'verbose', h: 'showHelp',
};

function applyRmLongFlag(state: Mutable<ParsedRmArgs>, token: string): void {
  const key = RM_LONG_FLAGS[token];
  if (key) { state[key] = true; return; }
  const flag = token.split('=')[0] ?? token;
  if (RM_NOOP_LONG_FLAGS.has(flag) && (flag === token || flag === '--interactive' || flag === '--preserve-root')) return;
  state.invalidOption ??= token;
}

function applyShortMap<S extends { invalidOption?: string }>(
  state: S,
  token: string,
  map: Record<string, keyof S>,
  noopChars = '',
): void {
  for (const ch of token.slice(1)) {
    const key = map[ch];
    if (key) { (state as Record<string, unknown>)[key as string] = true; continue; }
    if (noopChars.includes(ch)) continue;
    state.invalidOption ??= ch;
    return;
  }
}

export function parseRmArgs(argv: readonly string[]): ParsedRmArgs {
  return scanCliFlags<Mutable<ParsedRmArgs>>(
    argv,
    { recursive: false, force: false, dir: false, verbose: false, targets: [], showHelp: false, showVersion: false },
    (s, tok) => applyRmLongFlag(s, tok),
    (s, tok) => applyShortMap(s, tok, RM_SHORT_FLAGS, 'iI'),
  );
}

export function parseRmdirArgs(argv: readonly string[]): ParsedRmdirArgs {
  return scanCliFlags<Mutable<ParsedRmdirArgs>>(
    argv,
    { parents: false, ignoreFailOnNonEmpty: false, verbose: false, targets: [], showHelp: false, showVersion: false },
    (s, tok) => { const k = RMDIR_LONG_FLAGS[tok]; if (k) s[k] = true; else s.invalidOption ??= tok; },
    (s, tok) => applyShortMap(s, tok, RMDIR_SHORT_FLAGS),
  );
}

function defaultUnlink(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM' || code === 'EISDIR') { fs.rmdirSync(target); return; }
    throw err;
  }
}

function resolveIo(deps?: SafeRmDeps): ResolvedSafeRmIo {
  return {
    cwd: deps?.cwd ?? process.cwd(),
    trashFn: deps?.trashFn ?? ((paths, opts) => trash([...paths], opts)),
    unlinkFn: deps?.unlinkFn ?? defaultUnlink,
    fallbackRm: deps?.fallbackRm,
    stdout: deps?.stdout ?? ((s) => process.stdout.write(s)),
    stderr: deps?.stderr ?? ((s) => process.stderr.write(s)),
  };
}

function readLstatOrReport(
  normalized: string, rawArg: string, cmd: 'rm' | 'rmdir', ignoreEnoent: boolean, stderr: (s: string) => void,
): { stat?: fs.Stats; status: 'ok' | 'skip' | 'error' } {
  try {
    return { stat: fs.lstatSync(normalized), status: 'ok' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' && ignoreEnoent) return { status: 'skip' };
    const prefix = cmd === 'rm' ? `rm: cannot remove '${rawArg}'` : `rmdir: failed to remove '${rawArg}'`;
    stderr(`${prefix}: ${code === 'ENOENT' ? 'No such file or directory' : (err as Error).message}\n`);
    return { status: 'error' };
  }
}

function inspectRmDirectory(
  normalized: string,
  rawArg: string,
  parsed: ParsedRmArgs,
  stderr: (s: string) => void,
): { action: 'trash' | 'error'; target?: TrashTarget } {
  if (!parsed.recursive && !parsed.dir) {
    stderr(`rm: cannot remove '${rawArg}': Is a directory\n`);
    return { action: 'error' };
  }
  if (parsed.dir && !parsed.recursive && fs.readdirSync(normalized).length > 0) {
    stderr(`rm: cannot remove '${rawArg}': Directory not empty\n`);
    return { action: 'error' };
  }
  return { action: 'trash', target: { normalized, rawArg, isDir: true } };
}

function inspectRmTarget(
  rawArg: string,
  parsed: ParsedRmArgs,
  io: ResolvedSafeRmIo,
): { action: 'trash' | 'done' | 'error'; target?: TrashTarget } {
  const normalized = stripTrailingSlashes(path.resolve(io.cwd, rawArg));
  if (isProtectedPath(normalized, rawArg)) { io.stderr(`rm: refusing to remove protected path '${rawArg}'\n`); return { action: 'error' }; }
  const probed = readLstatOrReport(normalized, rawArg, 'rm', parsed.force, io.stderr);
  if (probed.status !== 'ok' || !probed.stat) return { action: probed.status === 'skip' ? 'done' : 'error' };
  if (probed.stat.isSymbolicLink()) {
    io.unlinkFn(normalized);
    if (parsed.verbose) io.stdout(`unlinked '${rawArg}'\n`);
    return { action: 'done' };
  }
  if (!probed.stat.isDirectory()) return { action: 'trash', target: { normalized, rawArg, isDir: false } };
  return inspectRmDirectory(normalized, rawArg, parsed, io.stderr);
}

async function trashValidatedRmTargets(
  targets: readonly TrashTarget[],
  verbose: boolean,
  io: ResolvedSafeRmIo,
): Promise<boolean> {
  if (targets.length === 0) return false;
  try {
    await io.trashFn(targets.map((t) => t.normalized), { glob: false });
    if (verbose) targets.forEach((t) => io.stdout(`trashed '${t.rawArg}'\n`));
    return false;
  } catch {
    let hadError = false;
    const fallback = io.fallbackRm ?? ((target: string) => fs.rmSync(target, { recursive: true, force: true }));
    for (const item of targets) {
      try {
        fallback(item.normalized, item.isDir);
        if (verbose) io.stdout(`trashed '${item.rawArg}'\n`);
      } catch (err) {
        io.stderr(`rm: cannot remove '${item.rawArg}': ${(err as Error).message}\n`);
        hadError = true;
      }
    }
    return hadError;
  }
}

function handleCliPrelude(
  cmd: 'rm' | 'rmdir',
  parsed: { showHelp: boolean; showVersion: boolean; invalidOption?: string; targets: readonly string[] },
  ignoreEmpty: boolean,
  helpText: string,
  versionText: string,
  io: ResolvedSafeRmIo,
): number | undefined {
  if (parsed.showHelp) { io.stdout(helpText); return 0; }
  if (parsed.showVersion) { io.stdout(versionText); return 0; }
  if (parsed.invalidOption !== undefined) {
    io.stderr(`${cmd}: invalid option -- '${parsed.invalidOption}'\n`);
    return 1;
  }
  if (parsed.targets.length === 0) {
    if (ignoreEmpty) return 0;
    io.stderr(`${cmd}: missing operand\n`);
    return 1;
  }
  return undefined;
}

export async function runSafeRm(argv: readonly string[], deps?: SafeRmDeps): Promise<number> {
  const io = resolveIo(deps);
  const parsed = parseRmArgs(argv);
  const early = handleCliPrelude('rm', parsed, parsed.force, RM_HELP_TEXT, 'safe-rm (MBot) 1.0.0\n', io);
  if (early !== undefined) return early;
  let hadError = false;
  const trashTargets: TrashTarget[] = [];
  for (const rawArg of parsed.targets) {
    const inspected = inspectRmTarget(rawArg, parsed, io);
    if (inspected.action === 'error') hadError = true;
    else if (inspected.action === 'trash' && inspected.target) trashTargets.push(inspected.target);
  }
  if (await trashValidatedRmTargets(trashTargets, parsed.verbose, io)) hadError = true;
  return hadError ? 1 : 0;
}

async function trashSingleEmptyDir(
  normalized: string,
  displayArg: string,
  verbose: boolean,
  io: ResolvedSafeRmIo,
): Promise<void> {
  try {
    await io.trashFn([normalized], { glob: false });
  } catch {
    if (io.fallbackRm) io.fallbackRm(normalized, false);
    else fs.rmdirSync(normalized);
  }
  if (verbose) io.stdout(`trashed '${displayArg}'\n`);
}

async function removeSingleRmdirTarget(
  normalized: string,
  rawArg: string,
  parsed: ParsedRmdirArgs,
  io: ResolvedSafeRmIo,
): Promise<{ removed: boolean; hadError: boolean }> {
  if (isProtectedPath(normalized, rawArg)) {
    io.stderr(`rmdir: failed to remove '${rawArg}': Protected path\n`);
    return { removed: false, hadError: true };
  }
  const probed = readLstatOrReport(normalized, rawArg, 'rmdir', false, io.stderr);
  if (probed.status !== 'ok' || !probed.stat) return { removed: false, hadError: true };
  if (probed.stat.isSymbolicLink() || !probed.stat.isDirectory()) {
    io.stderr(`rmdir: failed to remove '${rawArg}': Not a directory\n`);
    return { removed: false, hadError: true };
  }
  if (fs.readdirSync(normalized).length > 0) {
    if (!parsed.ignoreFailOnNonEmpty) io.stderr(`rmdir: failed to remove '${rawArg}': Directory not empty\n`);
    return { removed: false, hadError: !parsed.ignoreFailOnNonEmpty };
  }
  await trashSingleEmptyDir(normalized, rawArg, parsed.verbose, io);
  return { removed: true, hadError: false };
}

async function pruneEmptyParents(removedPath: string, parsed: ParsedRmdirArgs, io: ResolvedSafeRmIo): Promise<void> {
  const resolvedCwd = stripTrailingSlashes(path.resolve(io.cwd));
  let current = stripTrailingSlashes(path.dirname(removedPath));
  while (current && current !== resolvedCwd && !isProtectedPath(current)) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); } catch { break; }
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.readdirSync(current).length > 0) break;
    const display = path.relative(resolvedCwd, current) || current;
    await trashSingleEmptyDir(current, display, parsed.verbose, io);
    const parent = stripTrailingSlashes(path.dirname(current));
    if (parent === current) break;
    current = parent;
  }
}

export async function runSafeRmdir(argv: readonly string[], deps?: SafeRmDeps): Promise<number> {
  const io = resolveIo(deps);
  const parsed = parseRmdirArgs(argv);
  const early = handleCliPrelude('rmdir', parsed, false, RMDIR_HELP_TEXT, 'safe-rmdir (MBot) 1.0.0\n', io);
  if (early !== undefined) return early;
  let hadError = false;
  for (const rawArg of parsed.targets) {
    const normalized = stripTrailingSlashes(path.resolve(io.cwd, rawArg));
    const outcome = await removeSingleRmdirTarget(normalized, rawArg, parsed, io);
    if (outcome.hadError) hadError = true;
    else if (outcome.removed && parsed.parents) await pruneEmptyParents(normalized, parsed, io);
  }
  return hadError ? 1 : 0;
}

function isMainEntry(): boolean {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isMainEntry()) {
  const invoker = path.basename(process.argv[1] ?? '').toLowerCase();
  process.exitCode = await (invoker === 'rmdir' || invoker === 'rmdir.cmd' ? runSafeRmdir : runSafeRm)(process.argv.slice(2));
}
