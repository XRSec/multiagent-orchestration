/**
 * Purpose: Materializes cross-platform safe `rm` and `rmdir` PATH shims and merges deduplicated PATH environment variables.
 * Context: Shared by primary sessions (`cli-takeover-shim.ts`) and Broker-managed child harnesses (`managed-harness-helpers.ts`).
 * Exports/Usage: Export MaterializedSafeRmShims, materializeSafeRmShim, prependPathDir, and mergeSafeRmShimEnv.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./safe-rm-cli.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface MaterializedSafeRmShims {
  readonly shimDir: string;
  readonly rmPath: string;
  readonly rmCmdPath: string;
  readonly rmdirPath: string;
  readonly rmdirCmdPath: string;
}

function buildShimScript(fnName: 'runSafeRm' | 'runSafeRmdir'): string {
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'safe-rm-cli.ts');
  const cliFileUrl = pathToFileURL(cliPath).href;
  return [
    '#!/usr/bin/env node',
    `import { ${fnName} } from ${JSON.stringify(cliFileUrl)};`,
    `const code = await ${fnName}(process.argv.slice(2));`,
    'process.exitCode = code;',
    '',
  ].join('\n');
}

function writeFileIfChanged(filePath: string, content: string, executable = false): void {
  let same = false;
  try { same = fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content; } catch { same = false; }
  if (!same) fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: executable ? 0o755 : 0o644 });
  if (executable && process.platform !== 'win32') {
    try { if ((fs.statSync(filePath).mode & 0o777) !== 0o755) fs.chmodSync(filePath, 0o755); }
    catch { fs.chmodSync(filePath, 0o755); }
  }
}

export function materializeSafeRmShim(stateDir: string): MaterializedSafeRmShims {
  const shimDir = path.join(path.resolve(stateDir), 'runtime', 'cli-shims');
  fs.mkdirSync(shimDir, { recursive: true });
  const rmPath = path.join(shimDir, 'rm');
  const rmCmdPath = path.join(shimDir, 'rm.cmd');
  const rmdirPath = path.join(shimDir, 'rmdir');
  const rmdirCmdPath = path.join(shimDir, 'rmdir.cmd');
  writeFileIfChanged(path.join(shimDir, 'package.json'), '{"type":"module"}\n', false);
  writeFileIfChanged(rmPath, buildShimScript('runSafeRm'), true);
  writeFileIfChanged(rmdirPath, buildShimScript('runSafeRmdir'), true);
  writeFileIfChanged(rmCmdPath, '@echo off\r\nnode "%~dp0rm" %*\r\n', false);
  writeFileIfChanged(rmdirCmdPath, '@echo off\r\nnode "%~dp0rmdir" %*\r\n', false);
  return { shimDir, rmPath, rmCmdPath, rmdirPath, rmdirCmdPath };
}

function findPathKey(record: Readonly<Record<string, string | undefined>> | undefined): string | undefined {
  if (!record) return undefined;
  return Object.keys(record).find((k) => /^path$/i.test(k));
}

function normalizePathEntry(entry: string, isWin: boolean): string {
  const trimmed = entry.trim();
  if (!isWin) return path.resolve(trimmed);
  const win = trimmed.replace(/\//g, '\\').toLowerCase();
  if (/^[a-z]:\\?$/.test(win)) return `${win.slice(0, 2)}\\`;
  return win.replace(/\\+$/, '');
}

function resolvePathKeyAndValue(
  env: Record<string, string> | undefined,
  baseEnv: NodeJS.ProcessEnv,
): { targetKey: string; rawExisting: string } {
  const envKey = findPathKey(env);
  const baseKey = findPathKey(baseEnv);
  const targetKey = envKey ?? baseKey ?? 'PATH';
  const fromEnv = envKey ? env?.[envKey] : undefined;
  const fromBase = baseKey ? baseEnv[baseKey] : undefined;
  return { targetKey, rawExisting: fromEnv ?? fromBase ?? '' };
}

function dedupeAndPrependPath(rawExisting: string, dir: string, delimiter: string, isWin: boolean): string {
  const seen = new Set<string>([normalizePathEntry(dir, isWin)]);
  const kept: string[] = [];
  for (const part of rawExisting.split(delimiter)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const norm = normalizePathEntry(trimmed, isWin);
    if (seen.has(norm)) continue;
    seen.add(norm);
    kept.push(trimmed);
  }
  return [dir, ...kept].join(delimiter);
}

export function prependPathDir(
  env: Record<string, string> | undefined,
  dir: string,
  baseEnv?: NodeJS.ProcessEnv,
  options?: { readonly platform?: NodeJS.Platform; readonly delimiter?: string },
): Record<string, string> {
  const platform = options?.platform ?? process.platform;
  const isWin = platform === 'win32';
  const defaultDelim = isWin ? ';' : ':';
  const delimiter = options?.delimiter ?? (options?.platform ? defaultDelim : path.delimiter);
  const { targetKey, rawExisting } = resolvePathKeyAndValue(env, baseEnv ?? process.env);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!/^path$/i.test(k)) out[k] = v;
  }
  out[targetKey] = dedupeAndPrependPath(rawExisting, dir, delimiter, isWin);
  return out;
}

export function mergeSafeRmShimEnv(options: {
  readonly stateDir: string;
  readonly extraEnv?: Record<string, string>;
}): Record<string, string> {
  const { shimDir } = materializeSafeRmShim(options.stateDir);
  return prependPathDir(options.extraEnv, shimDir);
}
