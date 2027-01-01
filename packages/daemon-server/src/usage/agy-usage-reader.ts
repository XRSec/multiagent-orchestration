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
import type { TurnUsageMetrics } from '@multiagent/agent-bridge/contracts';
import { dt } from '../i18n/index.ts';
import {
  AGY_MODEL_IDS,
  decodeTrajectoryTimestamp,
  extractAgyMetadata,
  isAgyCheckpointStepType,
  isConcreteAgyModel,
  normalizeAgyStepType,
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
  if (roots?.stateDir) {
    const apiConv = path.join(roots.stateDir, 'engines', 'antigravity', 'api-home', '.gemini', 'antigravity-cli', 'conversations');
    collectDbFilesInConversationsDir(apiConv, 'mbot', 'agy-api-home', 'Antigravity API (MBot)', seenCanonical, files);
    const legacyConv = path.join(roots.stateDir, 'engines', 'antigravity', 'home', '.gemini', 'antigravity-cli', 'conversations');
    collectDbFilesInConversationsDir(legacyConv, 'mbot', 'agy-home', 'Antigravity (MBot)', seenCanonical, files);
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

function detectStepTypeColumn(db: DatabaseSync): string | undefined {
  const cols = db.prepare('PRAGMA table_info(steps)').all() as Array<Record<string, unknown>>;
  const names = new Set(cols.map((c) => String(c['name'] ?? '')));
  if (names.has('step_type')) return 'step_type';
  return names.has('type') ? 'type' : undefined;
}

function readTableMetadata(db: DatabaseSync, query: string, isStep: boolean): IndexedMetadata[] {
  const rows = db.prepare(query).all() as Array<Record<string, unknown>>;
  const entries: IndexedMetadata[] = [];
  for (const row of rows) {
    const rawData = row['data'];
    const idx = row['idx'];
    if (typeof idx !== 'number' || !(rawData instanceof Uint8Array)) continue;
    try {
      entries.push({ idx, entry: extractAgyMetadata(rawData, isStep, { stepType: row['stepType'] }) });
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
    const stepTypeCol = tables.has('steps') ? detectStepTypeColumn(db) : undefined;
    const stepsQuery = stepTypeCol
      ? `SELECT idx, ${stepTypeCol} AS stepType, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY rowid`
      : 'SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY rowid';
    const steps = tables.has('steps') ? readTableMetadata(db, stepsQuery, true) : [];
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

function stepUsageToMetrics(usage: ProtoFields): TurnUsageMetrics | undefined {
  const inputTokens = protoNumberAt(usage, 2);
  const cacheReadInputTokens = protoNumberAt(usage, 5);
  const cacheCreationInputTokens = protoNumberAt(usage, 4);
  const outputTokens = Math.max(protoNumberAt(usage, 3), protoNumberAt(usage, 9) + protoNumberAt(usage, 10));
  const totalContextTokens = inputTokens + cacheReadInputTokens + cacheCreationInputTokens;
  if (totalContextTokens + outputTokens === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
    totalContextTokens,
  };
}

function pickBestStepUsage(usages: readonly ProtoFields[]): TurnUsageMetrics | undefined {
  let best: TurnUsageMetrics | undefined;
  let bestScore = -1;
  for (const usage of usages) {
    const parsed = stepUsageToMetrics(usage);
    if (!parsed) continue;
    const score = (parsed.totalContextTokens ?? 0) + (parsed.outputTokens ?? 0);
    if (score >= bestScore) {
      best = parsed;
      bestScore = score;
    }
  }
  return best;
}

export interface AgyLatestStepSnapshot {
  readonly usage?: TurnUsageMetrics;
  readonly model?: string;
  readonly checkpointDetected: boolean;
  readonly checkpointIdx?: number;
  readonly latestStepIdx?: number;
  readonly latestStepType?: number;
}

function scanStepRowsForSnapshot(rows: Array<Record<string, unknown>>): AgyLatestStepSnapshot | undefined {
  const latestStepIdx = typeof rows[0]?.['idx'] === 'number' ? (rows[0]['idx'] as number) : undefined;
  const latestStepType = normalizeAgyStepType(rows[0]?.['stepType']);
  for (const row of rows) {
    const idx = typeof row['idx'] === 'number' ? row['idx'] : undefined;
    const stepType = normalizeAgyStepType(row['stepType']);
    const isCheckpoint = isAgyCheckpointStepType(row['stepType']);
    if (row['data'] instanceof Uint8Array) {
      try {
        const decoded = extractAgyMetadata(row['data'], true, { stepType });
        const usage = pickBestStepUsage(decoded.usages);
        if (usage) {
          return {
            usage, ...(decoded.model ? { model: decoded.model } : {}),
            checkpointDetected: isCheckpoint, ...(isCheckpoint && idx !== undefined ? { checkpointIdx: idx } : {}),
            ...(latestStepIdx !== undefined ? { latestStepIdx } : {}), ...(latestStepType !== undefined ? { latestStepType } : {}),
          };
        }
      } catch {
        // Skip malformed step metadata row.
      }
    }
    if (isCheckpoint) {
      return {
        checkpointDetected: true, ...(idx !== undefined ? { checkpointIdx: idx } : {}),
        ...(latestStepIdx !== undefined ? { latestStepIdx } : {}), ...(latestStepType !== undefined ? { latestStepType } : {}),
      };
    }
  }
  return undefined;
}

export function readAgyLatestStepSnapshotFromDb(dbPath: string, maxRows = 16): AgyLatestStepSnapshot | undefined {
  if (!dbPath || !fs.existsSync(dbPath)) return undefined;
  const boundedRows = Math.min(Math.max(1, Math.floor(maxRows)), 64);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA busy_timeout = 250');
    const hasSteps = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get();
    if (!hasSteps) return undefined;
    const stepTypeCol = detectStepTypeColumn(db);
    const query = stepTypeCol
      ? `SELECT idx, ${stepTypeCol} AS stepType, metadata AS data FROM steps ORDER BY idx DESC, rowid DESC LIMIT ?`
      : 'SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY idx DESC, rowid DESC LIMIT ?';
    return scanStepRowsForSnapshot(db.prepare(query).all(boundedRows) as Array<Record<string, unknown>>);
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* Ignore close errors. */ }
  }
}

export function readAgyLatestStepUsageFromDb(dbPath: string, maxRows = 16): TurnUsageMetrics | undefined {
  return readAgyLatestStepSnapshotFromDb(dbPath, maxRows)?.usage;
}
