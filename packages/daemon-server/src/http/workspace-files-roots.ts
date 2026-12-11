/**
 * Purpose: Multi-root workspace path resolution (baseCwd + conversation cwd + meta.extraDirs) for workspace file routes.
 * Context: Shared by GET /api/files/read, GET /api/files/raw, and GET /api/files/search in workspace-files-routes.ts.
 * Exports/Usage: Export expandHomePath, resolveCwd, resolveWorkspaceRoots, findOwningRoot, isReadableDirectory, and types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:os, node:path, and ../contracts.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConversationRecord, DaemonServiceFacade } from '../contracts.ts';

export interface ResolvedWorkspaceRoots {
  readonly baseCwd: string;
  readonly validRoots: string[];
  readonly hasExplicitCwd: boolean;
}

export function httpErr(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

export function expandHomePath(raw: string): string {
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

export function resolveCwd(facade: DaemonServiceFacade, rawCwd: string | null): string {
  const defaultRaw = facade.getSettings().defaultCwd || process.cwd();
  const baseDefault = path.resolve(expandHomePath(defaultRaw));
  if (rawCwd === null || rawCwd.trim() === '') return baseDefault;
  if (rawCwd.includes('\0')) throw httpErr(400, 'INVALID_PATH', 'Query parameter "cwd" contains invalid null byte.');
  return path.resolve(baseDefault, expandHomePath(rawCwd));
}

export async function isReadableDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(dirPath);
    if (!stat.isDirectory()) return false;
    await fs.promises.access(dirPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function isPathInsideRoot(root: string, targetPath: string): boolean {
  const rel = path.relative(root, targetPath);
  const escapesBase = rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../');
  return rel.length > 0 && !escapesBase && !path.isAbsolute(rel);
}

export function findOwningRoot(targetPath: string, roots: readonly string[], fallbackRoot: string): string {
  for (const root of roots) {
    if (isPathInsideRoot(root, targetPath)) return root;
  }
  return fallbackRoot;
}

function resolveOptionalPath(baseDir: string, rawPath: unknown): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  return path.resolve(baseDir, expandHomePath(trimmed));
}

function collectCandidateRoots(baseCwd: string, baseDefault: string, conv: ConversationRecord | undefined): string[] {
  const seen = new Set<string>([baseCwd]);
  const candidates = [baseCwd];
  if (!conv) return candidates;

  const resolvedConvCwd = resolveOptionalPath(baseDefault, conv.cwd);
  if (resolvedConvCwd && !seen.has(resolvedConvCwd)) {
    seen.add(resolvedConvCwd);
    candidates.push(resolvedConvCwd);
  }

  const rawExtras = conv.meta?.extraDirs;
  if (Array.isArray(rawExtras)) {
    for (const entry of rawExtras) {
      const resolvedExtra = resolveOptionalPath(baseCwd, entry);
      if (resolvedExtra && !seen.has(resolvedExtra)) {
        seen.add(resolvedExtra);
        candidates.push(resolvedExtra);
      }
    }
  }
  return candidates;
}

export async function resolveWorkspaceRoots(
  facade: DaemonServiceFacade,
  rawCwd: string | null,
  rawConversationId: string | null,
): Promise<ResolvedWorkspaceRoots> {
  const defaultRaw = facade.getSettings().defaultCwd || process.cwd();
  const baseDefault = path.resolve(expandHomePath(defaultRaw));
  const convId = rawConversationId?.trim() ?? '';
  const conv = convId ? facade.getConversation?.(convId) : undefined;
  const hasExplicitCwd = rawCwd !== null && rawCwd.trim() !== '';

  let baseCwd: string;
  if (hasExplicitCwd) {
    baseCwd = resolveCwd(facade, rawCwd);
  } else {
    baseCwd = resolveOptionalPath(baseDefault, conv?.cwd) ?? baseDefault;
  }

  const candidates = collectCandidateRoots(baseCwd, baseDefault, conv);
  const checks = await Promise.all(candidates.map((dir) => isReadableDirectory(dir)));
  const validRoots = candidates.filter((_, idx) => checks[idx]);
  return { baseCwd, validRoots, hasExplicitCwd };
}
