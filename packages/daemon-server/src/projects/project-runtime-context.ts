/**
 * Purpose: Dynamic runtime inheritance of project extraDirs and post-PROMPT_CACHE_BOUNDARY instructions without mutating conversation DB rows.
 * Context: Bridges ProjectStore (workspace_projects) with scope-session-lifecycle and post-message-pipeline at turn/session build time (T151 / A-103).
 * Exports/Usage: Export resolveProjectForConversationRuntime, mergeRuntimeExtraDirs, resolveRuntimeExtraDirsForConversation, injectProjectInstructionsAfterCacheBoundary, and applyProjectRuntimeToSessionBuild.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, @multiagent/agent-bridge, ./project-store.ts, and ./worktree-path-folding.ts.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { finalizePromptForWire, PROMPT_CACHE_BOUNDARY } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact } from '@multiagent/agent-bridge/contracts';
import type { ProjectRecord } from './project-store.ts';
import { resolveProjectRootForConversation, toCanonicalLocalPath } from './worktree-path-folding.ts';

export type RuntimeProjectDbInput = DatabaseSync | { readonly db?: DatabaseSync } | null | undefined;

export interface RuntimeConversationLike {
  readonly cwd: string;
  readonly meta?: Record<string, unknown>;
}

export interface ApplyProjectRuntimeInput {
  readonly store: RuntimeProjectDbInput;
  readonly conv: RuntimeConversationLike | undefined | null;
  readonly artifact: CompiledPartnerArtifact;
  readonly stateDir?: string;
}

export interface ApplyProjectRuntimeResult {
  readonly artifact: CompiledPartnerArtifact;
  readonly conversationMeta: Record<string, unknown> | undefined;
}

type SqlRow = Record<string, SQLOutputValue>;

function extractOpenDb(input: RuntimeProjectDbInput): DatabaseSync | null {
  if (!input) return null;
  const candidate = 'prepare' in input && typeof input.prepare === 'function'
    ? input
    : ('db' in input ? input.db : undefined);
  return candidate && candidate.isOpen ? candidate : null;
}

function parseExtraDirsJson(raw: SQLOutputValue): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function mapProjectRowReadOnly(row: SqlRow): ProjectRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    rootPath: String(row.root_path),
    extraDirs: parseExtraDirsJson(row.extra_dirs_json),
    icon: typeof row.icon === 'string' ? row.icon : null,
    instructions: typeof row.instructions === 'string' ? row.instructions : '',
    worktreeEnabled: Number(row.worktree_enabled ?? 0) === 1,
    defaultBaseBranch: typeof row.default_base_branch === 'string' ? row.default_base_branch : null,
    pinned: Number(row.pinned ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function readProjectByRootPathSafely(db: DatabaseSync, rootPath: string): ProjectRecord | null {
  try {
    if (!db.isOpen) return null;
    const tableRow = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_projects'")
      .get();
    if (!tableRow) return null;
    const row = db
      .prepare('SELECT * FROM workspace_projects WHERE root_path = ?')
      .get(rootPath) as SqlRow | undefined;
    return row ? mapProjectRowReadOnly(row) : null;
  } catch {
    return null;
  }
}

export function resolveProjectForConversationRuntime(
  dbInput: RuntimeProjectDbInput,
  conv: RuntimeConversationLike | undefined | null,
  stateDir?: string,
): ProjectRecord | null {
  if (!conv || conv.meta?.workspaceKind === 'dialogue') return null;
  const { projectRootPath } = resolveProjectRootForConversation(conv, stateDir);
  if (!projectRootPath) return null;
  const db = extractOpenDb(dbInput);
  if (!db) return null;
  return readProjectByRootPathSafely(db, projectRootPath);
}

export function mergeRuntimeExtraDirs(
  convMeta: Record<string, unknown> | undefined | null,
  project: Pick<ProjectRecord, 'extraDirs'> | undefined | null,
): string[] {
  const candidates: string[] = [];
  if (project?.extraDirs) {
    for (const dir of project.extraDirs) {
      if (typeof dir === 'string' && dir.trim()) candidates.push(dir.trim());
    }
  }
  const convExtras = convMeta?.extraDirs;
  if (Array.isArray(convExtras)) {
    for (const dir of convExtras) {
      if (typeof dir === 'string' && dir.trim()) candidates.push(dir.trim());
    }
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of candidates) {
    const canonical = toCanonicalLocalPath(dir);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    merged.push(dir);
  }
  return merged;
}

export function resolveRuntimeExtraDirsForConversation(
  dbInput: RuntimeProjectDbInput,
  conv: RuntimeConversationLike | undefined | null,
  stateDir?: string,
): string[] {
  if (!conv) return [];
  const project = resolveProjectForConversationRuntime(dbInput, conv, stateDir);
  return mergeRuntimeExtraDirs(conv.meta, project);
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatProjectInstructionsBlock(
  project: Pick<ProjectRecord, 'name' | 'instructions'>,
): string {
  const trimmed = project.instructions.trim();
  const escapedName = escapeXmlAttr(project.name);
  return `<project_instructions project="${escapedName}">\n${trimmed}\n</project_instructions>`;
}

export function injectProjectInstructionsAfterCacheBoundary(
  systemPrompt: string,
  project: Pick<ProjectRecord, 'name' | 'instructions'> | undefined | null,
): string {
  if (!project || !project.instructions.trim()) return systemPrompt;
  const block = formatProjectInstructionsBlock(project);
  const boundaryIdx = systemPrompt.indexOf(PROMPT_CACHE_BOUNDARY);
  if (boundaryIdx === -1) {
    return systemPrompt.trim().length > 0 ? `${systemPrompt.trimEnd()}\n\n${block}\n` : `${block}\n`;
  }
  const prefixThroughBoundary = systemPrompt.slice(0, boundaryIdx + PROMPT_CACHE_BOUNDARY.length);
  const volatileAfter = systemPrompt.slice(boundaryIdx + PROMPT_CACHE_BOUNDARY.length);
  if (volatileAfter.trim().length === 0) {
    return `${prefixThroughBoundary}\n\n${block}\n`;
  }
  return `${prefixThroughBoundary}${volatileAfter.trimEnd()}\n\n${block}\n`;
}

function withUpdatedSystemPrompt(
  artifact: CompiledPartnerArtifact,
  nextPrompt: string,
): CompiledPartnerArtifact {
  if (nextPrompt === artifact.subagentSpec.systemPrompt) return artifact;
  return {
    ...artifact,
    subagentSpec: {
      ...artifact.subagentSpec,
      systemPrompt: nextPrompt,
    },
  };
}

export function applyProjectRuntimeToSessionBuild(
  input: ApplyProjectRuntimeInput,
): ApplyProjectRuntimeResult {
  const { store, conv, artifact, stateDir } = input;
  if (!conv) {
    const wirePrompt = finalizePromptForWire(artifact.subagentSpec.systemPrompt);
    return { artifact: withUpdatedSystemPrompt(artifact, wirePrompt), conversationMeta: undefined };
  }
  const project = resolveProjectForConversationRuntime(store, conv, stateDir);
  const mergedExtraDirs = mergeRuntimeExtraDirs(conv.meta, project);
  const conversationMeta = conv.meta || mergedExtraDirs.length > 0
    ? { ...(conv.meta ?? {}), ...(mergedExtraDirs.length > 0 ? { extraDirs: mergedExtraDirs } : {}) }
    : undefined;
  const withInstructions = injectProjectInstructionsAfterCacheBoundary(artifact.subagentSpec.systemPrompt, project);
  const wirePrompt = finalizePromptForWire(withInstructions);
  return {
    artifact: withUpdatedSystemPrompt(artifact, wirePrompt),
    conversationMeta,
  };
}
