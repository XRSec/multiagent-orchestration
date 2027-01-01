/**
 * Purpose: Persist and resolve pending Claude Code empty-fork resume fallbacks until the child transcript exists on disk.
 * Context: A native Claude fork does not materialize `<forkId>.jsonl` until its first turn, so cold-reopening must re-fork from the parent session.
 * Exports/Usage: Export recordPendingClaudeFork, clearPendingClaudeFork, hasClaudeTranscriptFile, resolvePendingClaudeForkLaunchOverride, applyPendingClaudeForkFallback.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, ../db/sqlite-store.ts, and ./session-lease-helper.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessId } from '@multiagent/agent-bridge/contracts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { expandTildePath } from './session-lease-helper.ts';

export interface PendingClaudeForkMeta {
  readonly forkSessionId: string;
  readonly parentSessionId: string;
  readonly partnerId: string;
  readonly cwd: string;
}

export interface ClaudeForkResumeFallbackOverride {
  readonly resumeExternalSessionId: string;
  readonly forkSession: true;
  readonly forkExternalSessionId: string;
}

export type PendingClaudeForkStore = Partial<Pick<DaemonSqliteStore, 'getConversation' | 'updateConversation'>> & {
  updateConversationMeta?: (conversationId: string, metaPatch: Record<string, unknown>) => unknown;
};

export interface ResolvePendingClaudeForkOptions {
  readonly store: PendingClaudeForkStore | undefined;
  readonly conversationId: string;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly resumeExternalSessionId?: string;
  readonly cwd: string;
  readonly forceFresh?: boolean;
  readonly explicitLaunchOverride?: { readonly forkSession?: boolean; readonly forkExternalSessionId?: string };
  readonly claudeConfigDir?: string;
  readonly hasTranscriptFn?: (sessionId: string, cwd: string, claudeConfigDir?: string) => boolean;
}

function patchPendingClaudeForkMeta(store: PendingClaudeForkStore | undefined, conversationId: string, value: PendingClaudeForkMeta | null): void {
  if (!store) return;
  if (typeof store.updateConversation === 'function') {
    if (typeof store.getConversation === 'function' && !store.getConversation(conversationId)) return;
    try { store.updateConversation(conversationId, { meta: { pendingClaudeFork: value } }); } catch { /* minimal mock or deleted conv */ }
    return;
  }
  if (typeof store.updateConversationMeta === 'function') {
    try { store.updateConversationMeta(conversationId, { pendingClaudeFork: value }); } catch { /* minimal mock store */ }
  }
}

export function recordPendingClaudeFork(store: PendingClaudeForkStore | undefined, conversationId: string, entry: PendingClaudeForkMeta): void {
  patchPendingClaudeForkMeta(store, conversationId, entry);
}

export function clearPendingClaudeFork(store: PendingClaudeForkStore | undefined, conversationId: string): void {
  patchPendingClaudeForkMeta(store, conversationId, null);
}

function parsePendingClaudeFork(raw: unknown): PendingClaudeForkMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const forkSessionId = typeof rec.forkSessionId === 'string' ? rec.forkSessionId.trim() : '';
  const parentSessionId = typeof rec.parentSessionId === 'string' ? rec.parentSessionId.trim() : '';
  const partnerId = typeof rec.partnerId === 'string' ? rec.partnerId.trim() : '';
  const cwd = typeof rec.cwd === 'string' ? rec.cwd : '';
  return forkSessionId && parentSessionId && partnerId ? { forkSessionId, parentSessionId, partnerId, cwd } : null;
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function findTranscriptInDirectProjectDirs(projectsDir: string, fileName: string): boolean {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.isDirectory() && isNonEmptyFile(path.join(projectsDir, entry.name, fileName))) return true;
  }
  return false;
}

export function hasClaudeTranscriptFile(sessionId: string, cwd: string, claudeConfigDir?: string): boolean {
  const trimmedId = sessionId.trim();
  if (!trimmedId || trimmedId.includes('/') || trimmedId.includes('\\') || trimmedId.includes('..')) return false;
  const configDir = claudeConfigDir?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
  const projectsDir = path.join(configDir, 'projects');
  const fileName = `${trimmedId}.jsonl`;
  const trimmedCwd = cwd.trim();
  if (trimmedCwd) {
    const encoded = trimmedCwd.replace(/[^a-zA-Z0-9]/g, '-');
    if (isNonEmptyFile(path.join(projectsDir, encoded, fileName))) return true;
    const encodedResolved = path.resolve(expandTildePath(trimmedCwd)).replace(/[^a-zA-Z0-9]/g, '-');
    if (encodedResolved !== encoded && isNonEmptyFile(path.join(projectsDir, encodedResolved, fileName))) return true;
  }
  return findTranscriptInDirectProjectDirs(projectsDir, fileName);
}

export function resolvePendingClaudeForkLaunchOverride(opts: ResolvePendingClaudeForkOptions): ClaudeForkResumeFallbackOverride | undefined {
  const resumeId = opts.resumeExternalSessionId?.trim();
  if (opts.harness !== 'claude-code' || opts.forceFresh || !resumeId || opts.explicitLaunchOverride?.forkSession) return undefined;
  const pending = parsePendingClaudeFork(opts.store?.getConversation?.(opts.conversationId)?.meta?.pendingClaudeFork);
  if (!pending || pending.forkSessionId !== resumeId || pending.partnerId !== opts.partnerId) return undefined;
  const checkTranscript = opts.hasTranscriptFn ?? hasClaudeTranscriptFile;
  if (checkTranscript(pending.forkSessionId, pending.cwd || opts.cwd, opts.claudeConfigDir)) {
    clearPendingClaudeFork(opts.store, opts.conversationId);
    return undefined;
  }
  return { resumeExternalSessionId: pending.parentSessionId, forkSession: true, forkExternalSessionId: pending.forkSessionId };
}

export function applyPendingClaudeForkFallback<TInput extends {
  readonly conversationId: string;
  readonly partnerId: string;
  readonly harness: HarnessId;
  readonly launchOverride?: {
    readonly resumeExternalSessionId?: string;
    readonly forkSession?: boolean;
    readonly forkExternalSessionId?: string;
    readonly forkAtMessageId?: string;
    readonly [key: string]: unknown;
  };
}>(opts: {
  readonly store: PendingClaudeForkStore | undefined;
  readonly input: TInput;
  readonly resumeExternalSessionId: string | undefined;
  readonly cwd: string;
  readonly forceFresh: boolean;
  readonly claudeConfigDir?: string;
  readonly hasTranscriptFn?: (sessionId: string, cwd: string, claudeConfigDir?: string) => boolean;
}): { readonly input: TInput; readonly resumeExternalSessionId: string | undefined } {
  const override = resolvePendingClaudeForkLaunchOverride({
    store: opts.store, conversationId: opts.input.conversationId, partnerId: opts.input.partnerId, harness: opts.input.harness,
    resumeExternalSessionId: opts.resumeExternalSessionId, cwd: opts.cwd, forceFresh: opts.forceFresh,
    explicitLaunchOverride: opts.input.launchOverride, claudeConfigDir: opts.claudeConfigDir, hasTranscriptFn: opts.hasTranscriptFn,
  });
  if (!override) return { input: opts.input, resumeExternalSessionId: opts.resumeExternalSessionId };
  return {
    resumeExternalSessionId: override.resumeExternalSessionId,
    input: { ...opts.input, launchOverride: { ...opts.input.launchOverride, forkSession: true, forkExternalSessionId: override.forkExternalSessionId } },
  };
}
