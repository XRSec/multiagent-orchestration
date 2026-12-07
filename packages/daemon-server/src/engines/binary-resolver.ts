/**
 * Purpose: Auto-detection and version probing for `agy` and `claude` CLI binaries.
 * Context: Resolves custom path overrides or standard PATH / user-local locations (~/.local/bin/agy, ~/Library/pnpm/bin/claude).
 * Exports/Usage: Export resolveEngineBinary, probeEngineVersion, and ResolvedBinaryInfo from './binary-resolver.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ResolvedBinaryInfo {
  readonly binaryPath: string | null;
  readonly customPath: string | null;
  readonly isCustomPath: boolean;
  readonly installed: boolean;
}

export interface BinaryResolverOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getCandidateDirs(engine: 'agy' | 'claude-code', homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const pathDirs = (env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  const standardDirs =
    engine === 'agy'
      ? [
          path.join(homeDir, '.local', 'bin'),
          path.join(homeDir, '.antigravity', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
        ]
      : [
          path.join(homeDir, 'Library', 'pnpm', 'bin'),
          path.join(homeDir, '.local', 'bin'),
          path.join(homeDir, '.npm-global', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
        ];
  return [...new Set([...pathDirs, ...standardDirs])];
}

export function isBinaryInPath(
  engine: 'agy' | 'claude-code',
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const binName = engine === 'agy' ? 'agy' : 'claude';
  const pathDirs = (env.PATH ?? '').split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  return pathDirs.some((dir) => isExecutableFile(path.join(dir, binName)));
}

export function resolveEngineBinary(
  engine: 'agy' | 'claude-code',
  customPath: string | null,
  options?: BinaryResolverOptions,
): ResolvedBinaryInfo {
  const trimmedCustom = customPath?.trim() || null;
  if (trimmedCustom) {
    const resolved = path.resolve(trimmedCustom);
    return {
      binaryPath: resolved,
      customPath: trimmedCustom,
      isCustomPath: true,
      installed: isExecutableFile(resolved),
    };
  }
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const binName = engine === 'agy' ? 'agy' : 'claude';
  for (const dir of getCandidateDirs(engine, homeDir, env)) {
    const candidate = path.join(dir, binName);
    if (isExecutableFile(candidate)) {
      return { binaryPath: candidate, customPath: null, isCustomPath: false, installed: true };
    }
  }
  return { binaryPath: null, customPath: null, isCustomPath: false, installed: false };
}

export async function probeEngineVersion(
  binaryPath: string | null,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (!binaryPath || !isExecutableFile(binaryPath)) return null;
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 4_000,
      env: env ?? process.env,
    });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine ?? null;
  } catch {
    return null;
  }
}
