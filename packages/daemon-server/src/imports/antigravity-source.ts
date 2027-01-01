/**
 * Purpose: Lock-free multi-variant Antigravity session scanner, deduplicator, and bundle parser.
 * Context: Scans ~/.gemini/* variants (Desktop, CLI, IDE, Preview/Insiders, Gemini App, dynamic) and deduplicates by transcript mtimeMs.
 * Exports/Usage: Export scanAllAntigravityCandidates, scanAntigravityRoot, parseAntigravitySession, resolveAntigravityVariantDir.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./sqlite-snapshot.ts, and ./antigravity-transcript.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAntigravityTranscript,
  resolveAntigravityTranscriptPath,
  scanTranscriptModel,
} from './antigravity-transcript.ts';
import { sanitizeImportedSessionTitle } from './antigravity-title-sanitizer.ts';
import { withReadOnlySqliteSnapshot } from './sqlite-snapshot.ts';
import type {
  ImportCandidateSummary,
  ParsedSessionBundle,
  ResolvedImportSourceRoots,
} from './types.ts';

interface SummaryRow {
  conversation_id: string;
  title: string | null;
  step_count: number | null;
  last_modified_time: string | null;
  workspace_uris: string | null;
  agent_name: string | null;
  parent_conversation_id: string | null;
  nesting_depth: number | null;
  app_data_dir: string | null;
}

export interface InternalAntigravityCandidate {
  readonly summary: ImportCandidateSummary;
  readonly rootDir: string;
  readonly transcriptPath: string;
  readonly transcriptMtimeMs: number;
}

const KNOWN_VARIANT_DIRS = [
  'antigravity',
  'antigravity-cli',
  'antigravity-ide',
  'antigravity-preview',
  'antigravity-insiders',
  'gemini',
  'gemini-app',
] as const;

export function resolveAntigravityVariantLabel(_rootDir?: string, _rowAppDataDir?: string | null): undefined {
  return undefined;
}

function hasBrainTranscript(variantDir: string): boolean {
  const brainDir = path.join(variantDir, 'brain');
  if (!fs.existsSync(brainDir)) return false;
  try {
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (resolveAntigravityTranscriptPath(variantDir, entry.name)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function isAntigravityVariantDir(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  if (fs.existsSync(path.join(dirPath, 'conversation_summaries.db'))) return true;
  return hasBrainTranscript(dirPath);
}

export function discoverStateDirAntigravityVariantDirs(
  stateDir: string | undefined,
  addDir: (dir: string) => void,
): void {
  if (!stateDir) return;
  const agyRoot = path.join(stateDir, 'engines', 'antigravity');
  for (const sub of ['api-home', 'home']) {
    const subGemini = path.join(agyRoot, sub, '.gemini');
    addDir(path.join(subGemini, 'antigravity-cli'));
    addDir(path.join(subGemini, 'antigravity'));
  }
  const accountsDir = path.join(agyRoot, 'accounts');
  try {
    for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const accGemini = path.join(accountsDir, entry.name, '.gemini');
      addDir(path.join(accGemini, 'antigravity-cli'));
      addDir(path.join(accGemini, 'antigravity'));
    }
  } catch {
    // Ignore missing or unreadable isolated accounts directory.
  }
}

export function discoverAntigravityVariantDirs(roots: ResolvedImportSourceRoots): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  const addDir = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved) || !isAntigravityVariantDir(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };
  discoverStateDirAntigravityVariantDirs(roots.stateDir, addDir);
  addDir(roots.antigravityDesktopDir);
  addDir(roots.antigravityCliDir);
  if (roots.explicitAntigravityOnly) return dirs;
  for (const name of KNOWN_VARIANT_DIRS) addDir(path.join(roots.geminiRootDir, name));
  if (!fs.existsSync(roots.geminiRootDir)) return dirs;
  try {
    for (const entry of fs.readdirSync(roots.geminiRootDir, { withFileTypes: true })) {
      if (entry.isDirectory()) addDir(path.join(roots.geminiRootDir, entry.name));
    }
  } catch {
    // Ignore unreadable ~/.gemini root.
  }
  return dirs;
}

export function resolveAntigravityVariantDir(
  roots: ResolvedImportSourceRoots,
  appDataDir?: string,
): string {
  const trimmed = appDataDir?.trim();
  if (trimmed) {
    if (path.basename(roots.antigravityDesktopDir) === trimmed) return roots.antigravityDesktopDir;
    if (path.basename(roots.antigravityCliDir) === trimmed) return roots.antigravityCliDir;
    const underGemini = path.join(roots.geminiRootDir, trimmed);
    if (fs.existsSync(underGemini)) return underGemini;
  }
  return roots.antigravityDesktopDir;
}

function normalizeIsoTimestamp(raw: string | null | undefined, fallbackMs: number): string {
  if (raw && raw.trim()) {
    const parsed = Date.parse(raw.replace(' ', 'T'));
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function extractCwdFromWorkspaceUris(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return '';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return '';
    const first = String(parsed[0] ?? '').trim();
    if (!first) return '';
    return first.startsWith('file://') ? fileURLToPath(first) : first;
  } catch {
    return '';
  }
}

function readConvDbFallbackHints(rootDir: string, externalId: string): { cwd: string; model: string | null } {
  const convDbPath = path.join(rootDir, 'conversations', `${externalId}.db`);
  const result = withReadOnlySqliteSnapshot(convDbPath, (db) => {
    try {
      const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get() as { data?: Uint8Array } | undefined;
      if (!row?.data) return { cwd: '', model: null };
      const ascii = Buffer.from(row.data).toString('latin1');
      const uriMatch = /file:\/\/(\/[^\x00-\x1f"']+)/.exec(ascii);
      const modelMatch = /(gemini-[a-z0-9-]+|claude-[a-z0-9.-]+)/i.exec(ascii);
      return { cwd: uriMatch ? decodeURIComponent(uriMatch[1]) : '', model: modelMatch ? modelMatch[1] : null };
    } catch {
      return { cwd: '', model: null };
    }
  });
  return result ?? { cwd: '', model: null };
}

function querySummaryRows(dbPath: string): SummaryRow[] {
  const rows = withReadOnlySqliteSnapshot(dbPath, (db) =>
    db
      .prepare(
        `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris,
                agent_name, parent_conversation_id, nesting_depth, app_data_dir
         FROM conversation_summaries`,
      )
      .all() as unknown as SummaryRow[],
  );
  return rows ?? [];
}

function buildCandidateFromRow(input: {
  row: SummaryRow;
  rootDir: string;
  includeInternal: boolean;
  importedExternalIds?: ReadonlyMap<string, string>;
}): InternalAntigravityCandidate | undefined {
  const { row, rootDir, includeInternal, importedExternalIds } = input;
  const externalId = row.conversation_id?.trim();
  if (!externalId) return undefined;
  const isInternal = Boolean(row.parent_conversation_id?.trim()) || Number(row.nesting_depth ?? 0) > 0;
  if (isInternal && !includeInternal) return undefined;
  const transcriptPath = resolveAntigravityTranscriptPath(rootDir, externalId);
  if (!transcriptPath) return undefined;

  const stat = fs.statSync(transcriptPath);
  const transcriptScan = scanTranscriptModel(transcriptPath);
  let cwd = extractCwdFromWorkspaceUris(row.workspace_uris);
  let model = transcriptScan.launchModel;
  if (!cwd || !model) {
    const hints = readConvDbFallbackHints(rootDir, externalId);
    if (!cwd && hints.cwd) cwd = hints.cwd;
    if (!model && hints.model) model = hints.model;
  }

  const detectedAgent = row.agent_name?.trim() ? row.agent_name.trim() : null;
  const importedConvId = importedExternalIds?.get(externalId.toLowerCase());
  const appDataDir = row.app_data_dir?.trim() || path.basename(rootDir);
  return {
    rootDir,
    transcriptPath,
    transcriptMtimeMs: stat.mtimeMs,
    summary: {
      source: 'antigravity',
      externalId,
      title: sanitizeImportedSessionTitle(row.title, externalId),
      cwd,
      detectedAgent,
      model,
      appDataDir,
      stepCount: Number(row.step_count ?? 0) || transcriptScan.stepCount,
      updatedAt: normalizeIsoTimestamp(row.last_modified_time, stat.mtimeMs),
      alreadyImported: Boolean(importedConvId),
      ...(importedConvId ? { importedConversationId: importedConvId } : {}),
    },
  };
}

function scanTranscriptOnlyFallback(
  rootDir: string,
  seenIds: Set<string>,
  importedExternalIds?: ReadonlyMap<string, string>,
): InternalAntigravityCandidate[] {
  const brainDir = path.join(rootDir, 'brain');
  if (!fs.existsSync(brainDir)) return [];
  const extras: InternalAntigravityCandidate[] = [];
  for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const externalId = entry.name.trim();
    if (!externalId || seenIds.has(externalId.toLowerCase())) continue;
    const transcriptPath = resolveAntigravityTranscriptPath(rootDir, externalId);
    if (!transcriptPath) continue;
    const stat = fs.statSync(transcriptPath);
    const scan = scanTranscriptModel(transcriptPath);
    const hints = readConvDbFallbackHints(rootDir, externalId);
    const importedConvId = importedExternalIds?.get(externalId.toLowerCase());
    extras.push({
      rootDir,
      transcriptPath,
      transcriptMtimeMs: stat.mtimeMs,
      summary: {
        source: 'antigravity',
        externalId,
        title: externalId,
        cwd: hints.cwd,
        detectedAgent: null,
        model: scan.launchModel ?? hints.model,
        appDataDir: path.basename(rootDir),
        stepCount: scan.stepCount,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        alreadyImported: Boolean(importedConvId),
        ...(importedConvId ? { importedConversationId: importedConvId } : {}),
      },
    });
  }
  return extras;
}

function shouldPreferCandidate(
  incoming: InternalAntigravityCandidate,
  existing: InternalAntigravityCandidate,
): boolean {
  if (incoming.transcriptMtimeMs !== existing.transcriptMtimeMs) {
    return incoming.transcriptMtimeMs > existing.transcriptMtimeMs;
  }
  const incomingOwn = incoming.summary.appDataDir === path.basename(incoming.rootDir) ? 1 : 0;
  const existingOwn = existing.summary.appDataDir === path.basename(existing.rootDir) ? 1 : 0;
  if (incomingOwn !== existingOwn) return incomingOwn > existingOwn;
  return incoming.summary.stepCount > existing.summary.stepCount;
}

export function scanAntigravityRoot(input: {
  rootDir: string;
  includeInternal?: boolean;
  importedExternalIds?: ReadonlyMap<string, string>;
}): InternalAntigravityCandidate[] {
  const dbPath = path.join(input.rootDir, 'conversation_summaries.db');
  const rows = querySummaryRows(dbPath);
  const results: InternalAntigravityCandidate[] = [];
  const seenIds = new Set<string>();
  for (const row of rows) {
    if (row.conversation_id) seenIds.add(row.conversation_id.trim().toLowerCase());
    const candidate = buildCandidateFromRow({
      row,
      rootDir: input.rootDir,
      includeInternal: input.includeInternal ?? false,
      importedExternalIds: input.importedExternalIds,
    });
    if (candidate) results.push(candidate);
  }
  results.push(...scanTranscriptOnlyFallback(input.rootDir, seenIds, input.importedExternalIds));
  return results;
}

export function scanAllAntigravityCandidates(
  roots: ResolvedImportSourceRoots,
  options?: { includeInternal?: boolean; importedExternalIds?: ReadonlyMap<string, string> },
): InternalAntigravityCandidate[] {
  const variantDirs = discoverAntigravityVariantDirs(roots);
  const deduped = new Map<string, InternalAntigravityCandidate>();
  for (const rootDir of variantDirs) {
    const items = scanAntigravityRoot({ rootDir, ...options });
    for (const item of items) {
      const key = item.summary.externalId.toLowerCase();
      const prev = deduped.get(key);
      if (!prev || shouldPreferCandidate(item, prev)) deduped.set(key, item);
    }
  }
  return [...deduped.values()];
}

export function parseAntigravitySession(
  candidate: InternalAntigravityCandidate,
  resolvedPartnerId?: string,
): ParsedSessionBundle {
  const { summary, rootDir, transcriptPath } = candidate;
  const useDefaultAgent = !summary.detectedAgent;
  const partnerId = resolvedPartnerId ?? summary.detectedAgent ?? 'default-agy';
  const parsed = parseAntigravityTranscript({
    transcriptPath,
    rootDir,
    source: 'antigravity',
    externalId: summary.externalId,
    partnerId,
    agentName: summary.detectedAgent,
  });
  const { alreadyImported: _a, importedConversationId: _c, ...baseCandidate } = summary;
  return {
    candidate: { ...baseCandidate, model: parsed.launchModel ?? summary.model },
    harness: 'agy',
    useDefaultAgent,
    resolvedPartnerId: partnerId,
    messages: parsed.messages,
    totalToolCallCount: parsed.totalToolCallCount,
    totalThinkingChars: parsed.totalThinkingChars,
  };
}
