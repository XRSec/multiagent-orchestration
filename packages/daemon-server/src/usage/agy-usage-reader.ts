/**
 * Purpose: Read-only SQLite scanner and protobuf usage extractor for Antigravity conversations/*.db stores.
 * Context: Discovers MBot-managed AGY accounts and optional host global AGY conversations, decoding gen_metadata & steps blobs.
 * Exports/Usage: Export discoverAgyUsageFiles and readAgyDatabaseUsage from './agy-usage-reader.ts'.
 * Prerequisites: Node >= 22.18.0 (node:sqlite DatabaseSync, erasableSyntaxOnly: true), ./agy-protobuf.ts, ./types.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dt } from '../i18n/index.ts';
import {
  AGY_MODEL_IDS,
  decodeTrajectoryTimestamp,
  extractAgyMetadata,
  isConcreteAgyModel,
  protoNumberAt,
  protoTextAt,
  resolveAgyRateModel,
  type DecodedAgyMetadata,
  type ProtoFields,
} from './agy-protobuf.ts';
import type { RawUsageRecord, UsageRecordScope, UsageSourceFile, UsageSourceRoots } from './types.ts';

interface IndexedMetadata {
  readonly idx: number;
  readonly entry: DecodedAgyMetadata;
}

interface AgyCandidate {
  record: RawUsageRecord;
  readonly modelId: number;
  modelQuality: number;
  readonly keys: readonly string[];
  timestampQuality: number;
}

function readFriendlyAccountLabel(accountDir: string, fallbackId: string): string {
  const accountsFile = path.join(accountDir, '.gemini', 'google_accounts.json');
  try {
    const raw = fs.readFileSync(accountsFile, 'utf8');
    const parsed = JSON.parse(raw) as { active?: unknown };
    if (typeof parsed.active === 'string' && parsed.active.trim().length > 0) {
      return parsed.active.trim();
    }
  } catch {
    // Fallback to directory accountId.
  }
  return fallbackId;
}

function collectDbFilesInConversationsDir(
  conversationsDir: string,
  scope: UsageRecordScope,
  accountId: string,
  accountLabel: string,
  seenCanonical: Set<string>,
  out: UsageSourceFile[],
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(conversationsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const fullPath = path.join(conversationsDir, entry.name);
    let canonical = fullPath;
    try {
      canonical = fs.realpathSync(fullPath);
    } catch {
      continue;
    }
    if (seenCanonical.has(canonical)) continue;
    seenCanonical.add(canonical);
    out.push({ provider: 'agy', scope, accountId, accountLabel, filePath: canonical });
  }
}

export function discoverAgyUsageFiles(roots?: UsageSourceRoots): UsageSourceFile[] {
  const files: UsageSourceFile[] = [];
  const seenCanonical = new Set<string>();
  const managedAccountsDir =
    roots?.agyManagedAccountsDir ??
    (roots?.stateDir ? path.join(roots.stateDir, 'engines', 'antigravity', 'accounts') : undefined);

  if (managedAccountsDir) {
    try {
      for (const entry of fs.readdirSync(managedAccountsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const accountDir = path.join(managedAccountsDir, entry.name);
        const convDir = path.join(accountDir, '.gemini', 'antigravity-cli', 'conversations');
        const label = readFriendlyAccountLabel(accountDir, entry.name);
        collectDbFilesInConversationsDir(convDir, 'mbot', entry.name, label, seenCanonical, files);
      }
    } catch {
      // Managed accounts dir may not exist yet.
    }
  }

  const globalDirs = roots?.agyGlobalDirs ?? [
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'),
  ];
  for (const dir of globalDirs) {
    collectDbFilesInConversationsDir(dir, 'global', 'local-default', dt('usage.agyLocalDefaultLabel'), seenCanonical, files);
  }
  return files;
}

function readTableMetadata(db: DatabaseSync, query: string, isStep: boolean): IndexedMetadata[] {
  const rows = db.prepare(query).all() as Array<Record<string, unknown>>;
  const entries: IndexedMetadata[] = [];
  for (const row of rows) {
    const rawData = row['data'];
    const idx = row['idx'];
    if (typeof idx !== 'number') continue;
    if (!(rawData instanceof Uint8Array)) continue;
    try {
      entries.push({ idx, entry: extractAgyMetadata(rawData, isStep) });
    } catch {
      // Skip malformed row without failing entire conversation DB.
    }
  }
  entries.sort((a, b) => a.idx - b.idx);
  return entries;
}

function readTrajectoryTimestamp(db: DatabaseSync): number | null {
  try {
    const rows = db.prepare('SELECT data FROM trajectory_metadata_blob').all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (!(row['data'] instanceof Uint8Array)) continue;
      const ts = decodeTrajectoryTimestamp(row['data']);
      if (ts !== null) return ts;
    }
  } catch {
    return null;
  }
  return null;
}

function rememberModel(models: Map<number, string | null>, id: number, model: string): void {
  const prev = models.get(id);
  if (prev === undefined) {
    models.set(id, model);
  } else if (prev !== model && (prev === null || resolveAgyRateModel(prev) !== resolveAgyRateModel(model))) {
    models.set(id, null);
  }
}

function resolveCandidateModel(
  modelId: number,
  entry: DecodedAgyMetadata,
  matchingGen: DecodedAgyMetadata | undefined,
): string {
  if ((modelId === 0 || entry.modelId === modelId) && entry.model) return entry.model;
  if (matchingGen && (modelId === 0 || matchingGen.modelId === modelId)) return matchingGen.model;
  return '';
}

function extractUsageIdentityKeys(usage: ProtoFields): string[] {
  const keys: string[] = [];
  for (const fieldNum of [11, 12, 7] as const) {
    const id = protoTextAt(usage, fieldNum);
    if (id) keys.push(`antigravity:${fieldNum}:${id}`);
  }
  return keys;
}

function buildUsageCandidate(
  source: UsageSourceFile,
  sessionId: string,
  sourceKind: 'step' | 'generation',
  entryIndex: number,
  usageIndex: number,
  entry: DecodedAgyMetadata,
  usage: ProtoFields,
  matchingGen: DecodedAgyMetadata | undefined,
  trajectoryTs: number | null,
  fallbackTs: number,
): AgyCandidate | null {
  const inputTokens = protoNumberAt(usage, 2);
  const cacheReadTokens = protoNumberAt(usage, 5);
  const cacheCreationTokens = protoNumberAt(usage, 4);
  const outputTokens = Math.max(protoNumberAt(usage, 3), protoNumberAt(usage, 9) + protoNumberAt(usage, 10));
  if (inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens === 0) return null;

  const modelId = protoNumberAt(usage, 1) || entry.modelId;
  const model = resolveCandidateModel(modelId, entry, matchingGen);
  const keys = extractUsageIdentityKeys(usage);
  const timestampQuality = entry.timestampMs !== null ? 2 : trajectoryTs !== null ? 1 : 0;

  return {
    record: {
      provider: 'agy',
      scope: source.scope,
      accountId: source.accountId,
      accountLabel: source.accountLabel,
      sessionId,
      timestampMs: entry.timestampMs ?? trajectoryTs ?? fallbackTs,
      model,
      inputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens: Math.min(outputTokens, protoNumberAt(usage, 9)),
      reportedCostUsd: null,
      dedupeKey: keys[0] ?? `antigravity:${sessionId}:${sourceKind}:${entryIndex}:${usageIndex}`,
    },
    modelId,
    modelQuality: isConcreteAgyModel(model) ? 4 : model ? 1 : 0,
    keys,
    timestampQuality,
  };
}

function mergeCandidates(target: AgyCandidate, incoming: AgyCandidate): AgyCandidate {
  const bestModel = incoming.modelQuality > target.modelQuality ? incoming : target;
  const bestTime =
    incoming.timestampQuality > target.timestampQuality ||
    (incoming.timestampQuality === target.timestampQuality &&
      incoming.record.timestampMs < target.record.timestampMs)
      ? incoming
      : target;
  const a = target.record;
  const b = incoming.record;
  return {
    ...target,
    modelQuality: bestModel.modelQuality,
    timestampQuality: bestTime.timestampQuality,
    record: {
      ...a,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      inputTokens: Math.max(a.inputTokens, b.inputTokens),
      cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
  };
}

function resolveFinalCandidateModel(
  raw: AgyCandidate,
  learnedModels: ReadonlyMap<number, string | null>,
): { readonly model: string; readonly modelQuality: number } {
  if (raw.modelQuality === 4 && raw.record.model) {
    return { model: raw.record.model, modelQuality: 4 };
  }
  const learned = learnedModels.get(raw.modelId);
  if (learned) return { model: learned, modelQuality: 3 };
  const fallback = learned === null ? undefined : AGY_MODEL_IDS[raw.modelId];
  if (fallback) return { model: fallback, modelQuality: 2 };
  if (raw.record.model) return { model: raw.record.model, modelQuality: raw.modelQuality };
  const unknown = raw.modelId > 0 ? `antigravity-model-${raw.modelId}` : 'antigravity-unknown';
  return { model: unknown, modelQuality: 0 };
}

function deduplicateAgyCandidates(
  candidates: readonly AgyCandidate[],
  learnedModels: ReadonlyMap<number, string | null>,
): RawUsageRecord[] {
  const groups: AgyCandidate[] = [];
  const keyToGroup = new Map<string, number>();

  for (const raw of candidates) {
    const resolved = resolveFinalCandidateModel(raw, learnedModels);
    const candidate: AgyCandidate = {
      ...raw,
      modelQuality: resolved.modelQuality,
      record: { ...raw.record, model: resolved.model },
    };

    const existingIdx = candidate.keys.map((k) => keyToGroup.get(k)).find((idx) => idx !== undefined);
    if (existingIdx !== undefined) {
      groups[existingIdx] = mergeCandidates(groups[existingIdx]!, candidate);
      for (const key of candidate.keys) keyToGroup.set(key, existingIdx);
    } else {
      const idx = groups.length;
      groups.push(candidate);
      for (const key of candidate.keys) keyToGroup.set(key, idx);
    }
  }

  return groups.map(({ record }) => {
    const rateModel = resolveAgyRateModel(record.model);
    return rateModel === record.model ? record : { ...record, rateModel };
  });
}

function collectCandidatesFromTables(
  source: UsageSourceFile,
  sessionId: string,
  generations: readonly IndexedMetadata[],
  steps: readonly IndexedMetadata[],
  trajectoryTs: number | null,
  fallbackTs: number,
): { candidates: AgyCandidate[]; learnedModels: Map<number, string | null> } {
  const learnedModels = new Map<number, string | null>();
  for (const { entry } of [...generations, ...steps]) {
    if (entry.modelId > 0 && isConcreteAgyModel(entry.model)) {
      rememberModel(learnedModels, entry.modelId, entry.model);
    }
  }
  const genByIdx = new Map(generations.map((g) => [g.idx, g.entry]));
  const candidates: AgyCandidate[] = [];
  const sources: ReadonlyArray<readonly ['step' | 'generation', readonly IndexedMetadata[]]> = [
    ['step', steps],
    ['generation', generations],
  ];
  for (const [kind, list] of sources) {
    for (const [entryIndex, { idx, entry }] of list.entries()) {
      const matchingGen = kind === 'step' ? genByIdx.get(idx) : undefined;
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const candidate = buildUsageCandidate(
          source,
          sessionId,
          kind,
          entryIndex,
          usageIndex,
          entry,
          usage,
          matchingGen,
          trajectoryTs,
          fallbackTs,
        );
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return { candidates, learnedModels };
}

export function readAgyDatabaseUsage(source: UsageSourceFile, fallbackTimestampMs: number): RawUsageRecord[] | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(source.filePath, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA busy_timeout = 5000');
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<Record<string, unknown>>).map(
        (r) => String(r['name'] ?? ''),
      ),
    );
    if (!tables.has('gen_metadata') && !tables.has('steps')) return null;

    const generations = tables.has('gen_metadata')
      ? readTableMetadata(db, 'SELECT idx, data FROM gen_metadata ORDER BY rowid', false)
      : [];
    const steps = tables.has('steps')
      ? readTableMetadata(db, 'SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY rowid', true)
      : [];
    const trajectoryTs = tables.has('trajectory_metadata_blob') ? readTrajectoryTimestamp(db) : null;
    const sessionId = path.basename(source.filePath, '.db');
    const { candidates, learnedModels } = collectCandidatesFromTables(
      source,
      sessionId,
      generations,
      steps,
      trajectoryTs,
      fallbackTimestampMs,
    );
    return deduplicateAgyCandidates(candidates, learnedModels);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}
