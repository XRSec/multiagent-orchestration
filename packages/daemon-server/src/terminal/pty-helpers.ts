/**
 * Purpose: Pure helpers for node-pty spawn-helper permission repair, cwd validation, and OSC title parsing.
 * Context: Keeps pty-manager.ts focused on session lifecycle, concurrency caps, and coalesced streaming.
 * Exports/Usage: Export createPtyError, createDefaultPtySpawn, resolveValidatedTerminalCwd, extractLastOscTitle.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:fs, node:module, node:path.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DaemonServiceFacade } from '../contracts.ts';
import type { PtyInstance, PtySpawnOptions } from './pty-manager.ts';

export type PtySpawnFn = (file: string, args: string[], options: PtySpawnOptions) => PtyInstance;

const OSC_TITLE_PATTERN = /\x1b\](?:0|2);([^\x07\x1b]*?)(?:\x07|\x1b\\)/g;
let spawnHelperRepaired = false;

export function createPtyError(status: number, code: string, message: string): Error & { status: number; code: string } {
  const err = new Error(message) as Error & { status: number; code: string };
  err.status = status;
  err.code = code;
  return err;
}

export function repairNodePtySpawnHelper(platform: NodeJS.Platform): void {
  if (spawnHelperRepaired || platform === 'win32') return;
  spawnHelperRepaired = true;
  try {
    const req = createRequire(import.meta.url);
    const pkgDir = path.dirname(req.resolve('node-pty/package.json'));
    const candidates = [
      path.join(pkgDir, 'build', 'Release', 'spawn-helper'),
      path.join(pkgDir, 'build', 'Debug', 'spawn-helper'),
      path.join(pkgDir, 'prebuilds', `${platform}-${process.arch}`, 'spawn-helper'),
    ];
    for (const helperPath of candidates) {
      if (!fs.existsSync(helperPath)) continue;
      if ((fs.statSync(helperPath).mode & 0o111) === 0) fs.chmodSync(helperPath, 0o755);
    }
  } catch {
    // Best-effort permission repair before spawning node-pty.
  }
}

export function createDefaultPtySpawn(): PtySpawnFn {
  const req = createRequire(import.meta.url);
  return (file, args, options) => {
    repairNodePtySpawnHelper(process.platform);
    const nodePty = req('node-pty') as { spawn: PtySpawnFn };
    return nodePty.spawn(file, args, options);
  };
}

function isPathWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveRealDirectory(candidate: string): Promise<string> {
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = await fs.promises.realpath(candidate);
    stat = await fs.promises.stat(realPath);
  } catch {
    throw createPtyError(400, 'INVALID_CWD', `Working directory does not exist: ${candidate}`);
  }
  if (!stat.isDirectory()) {
    throw createPtyError(400, 'INVALID_CWD', `Working directory is not a directory: ${candidate}`);
  }
  return realPath;
}

async function resolveAllowedRoots(candidates: readonly string[]): Promise<string[]> {
  const roots: string[] = [];
  for (const dir of candidates) {
    try { roots.push(await fs.promises.realpath(dir)); } catch { /* Skip missing root. */ }
  }
  return roots;
}

export async function resolveValidatedTerminalCwd(
  conversationId: string,
  requestedCwd: string | undefined,
  facade?: DaemonServiceFacade,
): Promise<string> {
  if (requestedCwd?.includes('\0')) {
    throw createPtyError(400, 'INVALID_CWD', 'Working directory must not contain null bytes.');
  }
  if (!facade) return resolveRealDirectory(requestedCwd?.trim() || process.cwd());
  const conv = facade.getConversation(conversationId);
  if (!conv) throw createPtyError(404, 'NOT_FOUND', `Conversation not found: ${conversationId}`);
  const extraDirs = Array.isArray(conv.meta?.extraDirs)
    ? conv.meta.extraDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    : [];
  const candidate = requestedCwd?.trim() || extraDirs[0] || conv.cwd;
  const realCwd = await resolveRealDirectory(candidate);
  const allowedRoots = await resolveAllowedRoots([conv.cwd, ...extraDirs]);
  if (!allowedRoots.some((root) => isPathWithinRoot(realCwd, root))) {
    throw createPtyError(403, 'FORBIDDEN_CWD', 'Requested cwd is outside conversation workspace roots.');
  }
  return realCwd;
}

export function extractLastOscTitle(chunk: string): string | null {
  let latest: string | null = null;
  OSC_TITLE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = OSC_TITLE_PATTERN.exec(chunk);
  while (match !== null) {
    const trimmed = match[1].trim();
    if (trimmed.length > 0) latest = trimmed.slice(0, 80);
    match = OSC_TITLE_PATTERN.exec(chunk);
  }
  return latest;
}
