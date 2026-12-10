/**
 * Purpose: Dedicated per-group workspace directory isolation and creation-time project directory resolution.
 * Context: Ensures group conversations use <stateDir>/workspaces/groups/<id>/ as primary cwd while mapping bound projects to extraDirs.
 * Exports/Usage: Export sanitizeGroupDirId, resolveGroupDedicatedWorkspaceDir, ensureGroupDedicatedWorkspaceDir, expandTildeDir, isHomeDirPath, isGroupDedicatedWorkspacePath, and resolveGroupCreationDirectories.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:fs, node:os, node:path, and ../contracts.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_GROUP_EXTRA_DIRS } from '../contracts.ts';

export interface ResolveGroupCreationDirectoriesInput {
  readonly stateDir: string;
  readonly conversationId: string;
  readonly requestedCwd?: string;
  readonly requestedExtraDirs?: readonly string[];
}

export interface ResolveGroupCreationDirectoriesResult {
  readonly cwd: string;
  readonly extraDirs: string[];
}

export function sanitizeGroupDirId(conversationId: string): string {
  const replaced = conversationId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  const stripped = replaced.replace(/^\.+/, '');
  return stripped.length > 0 ? stripped : 'group';
}

export function resolveGroupDedicatedWorkspaceDir(stateDir: string, conversationId: string): string {
  return path.resolve(stateDir, 'workspaces', 'groups', sanitizeGroupDirId(conversationId));
}

export function ensureGroupDedicatedWorkspaceDir(stateDir: string, conversationId: string): string {
  const dir = resolveGroupDedicatedWorkspaceDir(stateDir, conversationId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function expandTildeDir(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function isHomeDirPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '~') return true;
  return path.resolve(expandTildeDir(trimmed)) === path.resolve(os.homedir());
}

export function isGroupDedicatedWorkspacePath(raw: string, stateDir?: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const resolved = path.resolve(expandTildeDir(trimmed));
  if (stateDir) {
    const base = path.resolve(stateDir, 'workspaces', 'groups');
    if (resolved === base || resolved.startsWith(`${base}${path.sep}`)) return true;
  }
  const normalized = resolved.split(path.sep).join('/');
  return /\/\.mbot\/workspaces\/groups(?:\/|$)/.test(normalized);
}

export function resolveGroupCreationDirectories(
  input: ResolveGroupCreationDirectoriesInput,
): ResolveGroupCreationDirectoriesResult {
  const cwd = ensureGroupDedicatedWorkspaceDir(input.stateDir, input.conversationId);
  const candidates: string[] = [];
  if (input.requestedCwd && input.requestedCwd.trim().length > 0) {
    candidates.push(input.requestedCwd);
  }
  if (input.requestedExtraDirs) {
    candidates.push(...input.requestedExtraDirs);
  }
  const seen = new Set<string>([cwd]);
  const extraDirs: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed || isHomeDirPath(trimmed)) continue;
    const resolved = path.resolve(expandTildeDir(trimmed));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    extraDirs.push(resolved);
    if (extraDirs.length >= MAX_GROUP_EXTRA_DIRS) break;
  }
  return { cwd, extraDirs };
}

export function applyGroupCreationDirectories(input: {
  readonly kind: 'dm' | 'group';
  readonly dedicatedPartnerId?: string | null;
  readonly stateDir: string;
  readonly conversationId: string;
  readonly requestedCwd: string;
  readonly requestedExtraDirs?: readonly string[];
  readonly baseMeta: Record<string, unknown>;
}): { readonly cwd: string; readonly meta: Record<string, unknown> } {
  if (input.kind !== 'group' || input.dedicatedPartnerId) {
    return { cwd: input.requestedCwd, meta: input.baseMeta };
  }
  const groupDirs = resolveGroupCreationDirectories({
    stateDir: input.stateDir,
    conversationId: input.conversationId,
    requestedCwd: input.requestedCwd,
    requestedExtraDirs: input.requestedExtraDirs,
  });
  const meta = groupDirs.extraDirs.length > 0 ? { ...input.baseMeta, extraDirs: groupDirs.extraDirs } : input.baseMeta;
  return { cwd: groupDirs.cwd, meta };
}
