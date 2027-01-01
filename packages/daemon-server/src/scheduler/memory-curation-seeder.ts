/**
 * Purpose: Scheme-A automatic memory curation routine seeder, non-resurrection ledger, and cascade lifecycle cleanup.
 * Context: Provisions one daily script-gated routine per active group and per non-guideOnly partner without LLM idle cost.
 * Exports/Usage: Export MemoryCurationSeeder, routine ID helpers, prefix/cron constants, and ledger types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, ../db/*, and ./routine-scheduler.ts.
 */
import { CURATOR, curationPrompt, migrateMemoryRoutines } from './memory-curation-scope.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ConversationRecord,
  CreateRoutineInput,
  RoutineRecord,
  RoutineScriptConfig,
} from '../contracts.ts';
import { RoutineRuntimeStore } from '../db/routine-runtime-store.ts';
import { RoutineScriptStore } from '../db/routine-script-store.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { dt } from '../i18n/index.ts';
import { computeNextCronDate } from './cron-matcher.ts';
import type { RoutineScheduler } from './routine-scheduler.ts';

export const MEMORY_GROUP_ROUTINE_PREFIX = 'rtn_mem_group_';
export const MEMORY_PARTNER_ROUTINE_PREFIX = 'rtn_mem_partner_';
export const GROUP_CURATION_BASE_MINUTE = 3 * 60;
export const PARTNER_CURATION_BASE_MINUTE = 3 * 60 + 20;
const MINUTES_PER_DAY = 24 * 60;

export function formatDailyCronFromMinutes(totalMinutes: number): string {
  const normalized = ((Math.trunc(totalMinutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour = Math.floor(normalized / 60) % 24;
  const minute = normalized % 60;
  return `${minute} ${hour} * * *`;
}

export const GROUP_CURATION_CRON = formatDailyCronFromMinutes(GROUP_CURATION_BASE_MINUTE);
export const PARTNER_CURATION_CRON = formatDailyCronFromMinutes(PARTNER_CURATION_BASE_MINUTE);
export const MEMORY_CURATION_LEDGER_FILENAME = 'seeded-memory-routines.json';
const WATERMARK_STATE_FILENAME = 'memory-curation-state.json';
const MAX_ROUTINE_NAME_CHARS = 160;
const SCRIPT_TIMEOUT_MS = 30_000;
const DEFAULT_CHECK_SCRIPT_PATH = fileURLToPath(
  new URL('../../../../scripts/memory-curation-check.mjs', import.meta.url),
);

export interface SeededMemoryRoutineLedgerEntry {
  readonly routineId: string;
  readonly kind: 'group' | 'partner';
  readonly targetId: string;
  readonly seededAt: string;
  readonly deletedByUserAt?: string;
}

export interface SeededMemoryRoutinesLedger {
  readonly version: 1;
  readonly routines: Record<string, SeededMemoryRoutineLedgerEntry>;
}

export interface MemoryCurationSeederOptions {
  readonly store: DaemonSqliteStore;
  readonly scheduler?: RoutineScheduler;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly dbPath?: string;
  readonly scriptPath?: string;
  readonly getPartnerGuideOnly?: (partnerId: string) => boolean | undefined;
}

export interface SeedMemoryCurationResult {
  readonly groupsSeeded: number;
  readonly partnersSeeded: number;
}

export function buildGroupMemoryRoutineId(convId: string): string {
  return `${MEMORY_GROUP_ROUTINE_PREFIX}${convId}`;
}

export function buildPartnerMemoryRoutineId(partnerId: string): string {
  return `${MEMORY_PARTNER_ROUTINE_PREFIX}${partnerId}`;
}

export function isMemoryCurationRoutineId(routineId: string): boolean {
  return routineId.startsWith(MEMORY_GROUP_ROUTINE_PREFIX) || routineId.startsWith(MEMORY_PARTNER_ROUTINE_PREFIX);
}

export function allocateStaggeredCurationCron(
  kind: 'group' | 'partner',
  existingRoutines: readonly Pick<RoutineRecord, 'id' | 'cronExpr'>[],
): string {
  const baseMinutes = kind === 'group' ? GROUP_CURATION_BASE_MINUTE : PARTNER_CURATION_BASE_MINUTE;
  const occupied = new Set<string>();
  for (const routine of existingRoutines) {
    if (!isMemoryCurationRoutineId(routine.id)) continue;
    const expr = routine.cronExpr?.trim();
    if (expr) occupied.add(expr);
  }
  for (let offset = 0; offset < MINUTES_PER_DAY; offset += 1) {
    const candidate = formatDailyCronFromMinutes(baseMinutes + offset);
    if (!occupied.has(candidate)) return candidate;
  }
  return formatDailyCronFromMinutes(baseMinutes);
}

function quoteShellArg(value: string): string {
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

function buildRoutineName(baseTitle: string, suffix: string): string {
  const cleanTitle = baseTitle.trim() || 'Untitled';
  const joined = `${cleanTitle} · ${suffix}`;
  if (joined.length <= MAX_ROUTINE_NAME_CHARS) return joined;
  const maxPrefix = Math.max(1, MAX_ROUTINE_NAME_CHARS - suffix.length - 4);
  return `${cleanTitle.slice(0, maxPrefix)}… · ${suffix}`;
}

function isSafePathSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\') && !value.includes('\0');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readLedger(ledgerPath: string): SeededMemoryRoutinesLedger {
  const raw = readJsonRecord(ledgerPath);
  const rawRoutines = raw.routines;
  const routines: Record<string, SeededMemoryRoutineLedgerEntry> = {};
  if (rawRoutines && typeof rawRoutines === 'object' && !Array.isArray(rawRoutines)) {
    for (const [key, entry] of Object.entries(rawRoutines as Record<string, unknown>)) {
      if (isValidLedgerEntry(entry)) routines[key] = entry;
    }
  }
  return { version: 1, routines };
}

function isValidLedgerEntry(entry: unknown): entry is SeededMemoryRoutineLedgerEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Partial<SeededMemoryRoutineLedgerEntry>;
  return (
    typeof e.routineId === 'string' &&
    (e.kind === 'group' || e.kind === 'partner') &&
    typeof e.targetId === 'string' &&
    typeof e.seededAt === 'string'
  );
}

function resolveDbPath(store: DaemonSqliteStore, stateDir: string, explicitDbPath?: string): string {
  if (explicitDbPath && explicitDbPath.trim() && explicitDbPath !== ':memory:') {
    return path.resolve(explicitDbPath);
  }
  try {
    const rows = store.db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const mainFile = rows.find((row) => row.name === 'main' && typeof row.file === 'string' && row.file.trim().length > 0)?.file;
    if (mainFile) return path.resolve(mainFile);
  } catch {
    // Fall back to default daemon.sqlite path inside stateDir when PRAGMA fails.
  }
  return path.join(stateDir, 'daemon.sqlite');
}

function resolveCheckScriptPath(workspaceRoot: string, explicitScriptPath?: string): string {
  if (explicitScriptPath && explicitScriptPath.trim()) return path.resolve(explicitScriptPath);
  if (fs.existsSync(DEFAULT_CHECK_SCRIPT_PATH)) return DEFAULT_CHECK_SCRIPT_PATH;
  return path.resolve(workspaceRoot, 'scripts', 'memory-curation-check.mjs');
}


function isEligibleGroupConversation(conv: ConversationRecord): boolean {
  if (conv.kind !== 'group') return false;
  if (conv.trashedAt !== null || conv.archivedAt !== null) return false;
  if (conv.meta?.hidden === true || conv.meta?.sourceSession === true || conv.meta?.ephemeral === true) return false;
  return true;
}

export class MemoryCurationSeeder {
  readonly #store: DaemonSqliteStore;
  readonly #scheduler?: RoutineScheduler;
  readonly #runtimeStore: RoutineRuntimeStore;
  readonly #scriptStore: RoutineScriptStore;
  readonly #stateDir: string;
  readonly #dbPath: string;
  readonly #scriptPath: string;
  readonly #ledgerPath: string;
  readonly #getPartnerGuideOnly?: (partnerId: string) => boolean | undefined;
  #suppressUserDeleteMark = false;

  constructor(options: MemoryCurationSeederOptions) {
    this.#store = options.store;
    this.#scheduler = options.scheduler;
    this.#runtimeStore = new RoutineRuntimeStore(options.store.db);
    this.#scriptStore = new RoutineScriptStore(options.store.db);
    this.#stateDir = path.resolve(options.stateDir);
    this.#dbPath = resolveDbPath(options.store, this.#stateDir, options.dbPath);
    this.#scriptPath = resolveCheckScriptPath(options.workspaceRoot, options.scriptPath);
    this.#ledgerPath = path.join(this.#stateDir, MEMORY_CURATION_LEDGER_FILENAME);
    this.#getPartnerGuideOnly = options.getPartnerGuideOnly;
  }

  #buildCommand(mode: 'group' | 'partner', targetId: string): string {
    const base = `node ${quoteShellArg(this.#scriptPath)} --mode ${mode} --id ${quoteShellArg(targetId)} --db ${quoteShellArg(this.#dbPath)} --state-dir ${quoteShellArg(this.#stateDir)}`;
    return base;
  }

  #buildScriptConfig(mode: 'group' | 'partner', targetId: string): RoutineScriptConfig {
    return {
      command: this.#buildCommand(mode, targetId),
      escalateOnNonZero: true,
      timeoutMs: SCRIPT_TIMEOUT_MS,
    };
  }

  #createRoutine(input: CreateRoutineInput): RoutineRecord {
    if (this.#scheduler) return this.#scheduler.createRoutine(input, true);
    const id = input.id;
    if (!id) throw new Error('Memory curation routine requires a deterministic id.');
    const now = new Date();
    const nowIso = now.toISOString();
    const nextRunAt = input.cronExpr ? computeNextCronDate(input.cronExpr, now, { utc: false }).toISOString() : undefined;
    const created = this.#store.createRoutine({
      id, name: input.name, partnerId: CURATOR, harness: this.#store.getPartner(CURATOR)?.defaultHarness ?? 'agy',
      conversationId: '', threadId: null, prompt: input.prompt ?? '', scheduleKind: input.scheduleKind, cronExpr: input.cronExpr,
      enabled: true, persistentSession: false, silentWhenIdle: true, nextRunAt, createdAt: nowIso, updatedAt: nowIso,
    });
    this.#runtimeStore.upsert(id, {
      runMode: 'fresh', cwd: null, modelOverride: null, effortLevel: null, autoConversationId: null, updatedAt: nowIso,
    });
    this.#scriptStore.upsert(id, { executionMode: 'script', scriptConfig: input.scriptConfig, updatedAt: nowIso });
    return created;
  }

  #recordLedgerEntry(entry: SeededMemoryRoutineLedgerEntry): void {
    const ledger = readLedger(this.#ledgerPath);
    ledger.routines[entry.routineId] = entry;
    writeJsonAtomic(this.#ledgerPath, ledger);
  }

  #removeLedgerEntry(routineId: string): void {
    const ledger = readLedger(this.#ledgerPath);
    if (!ledger.routines[routineId]) return;
    delete ledger.routines[routineId];
    writeJsonAtomic(this.#ledgerPath, ledger);
  }

  #removeWatermarkEntry(key: string): void {
    const statePath = path.join(this.#stateDir, WATERMARK_STATE_FILENAME);
    if (!fs.existsSync(statePath)) return;
    const state = readJsonRecord(statePath);
    if (!(key in state)) return;
    delete state[key];
    writeJsonAtomic(statePath, state);
  }

  #deleteRoutineSilently(routineId: string): void {
    if (!this.#store.getRoutine(routineId)) return;
    this.#suppressUserDeleteMark = true;
    try {
      if (this.#scheduler) this.#scheduler.deleteRoutine(routineId);
      else this.#store.deleteRoutine(routineId);
    } finally {
      this.#suppressUserDeleteMark = false;
    }
  }

  ensureGroupRoutine(conv: ConversationRecord): boolean {
    if (!isEligibleGroupConversation(conv)) return false;

    const routineId = buildGroupMemoryRoutineId(conv.id);
    const ledger = readLedger(this.#ledgerPath);
    if (this.#store.getRoutine(routineId)) {
      if (!ledger.routines[routineId]) {
        this.#recordLedgerEntry({ routineId, kind: 'group', targetId: conv.id, seededAt: new Date().toISOString() });
      }
      return false;
    }
    if (ledger.routines[routineId]) return false;

    const cronExpr = allocateStaggeredCurationCron('group', this.#store.listRoutines());
    this.#createRoutine({
      id: routineId,
      name: buildRoutineName(conv.title, dt('scheduler.dailyGroupMemoryCuration')),
      partnerId: CURATOR,
      conversationId: '',
      runMode: 'fresh',
      scheduleKind: 'cron',
      cronExpr,
      enabled: true,
      persistentSession: false,
      silentWhenIdle: true,
      executionMode: 'script',
      scriptConfig: this.#buildScriptConfig('group', conv.id),
      prompt: curationPrompt('group'),
    });
    this.#recordLedgerEntry({ routineId, kind: 'group', targetId: conv.id, seededAt: new Date().toISOString() });
    return true;
  }

  ensurePartnerRoutine(partnerId: string, guideOnly?: boolean): boolean {
    const partner = this.#store.getPartner(partnerId);
    if (!partner || partner.internalOnly || partnerId === CURATOR) return false;
    if (guideOnly === true || partner.guideOnly === true || this.#getPartnerGuideOnly?.(partnerId) === true) {
      return false;
    }
    const routineId = buildPartnerMemoryRoutineId(partnerId);
    const ledger = readLedger(this.#ledgerPath);
    if (this.#store.getRoutine(routineId)) {
      if (!ledger.routines[routineId]) {
        this.#recordLedgerEntry({ routineId, kind: 'partner', targetId: partnerId, seededAt: new Date().toISOString() });
      }
      return false;
    }
    if (ledger.routines[routineId]) return false;

    const cronExpr = allocateStaggeredCurationCron('partner', this.#store.listRoutines());
    this.#createRoutine({
      id: routineId,
      name: buildRoutineName(partner.name, dt('scheduler.dailyPartnerMemoryCuration')),
      partnerId: CURATOR,
      conversationId: '',
      runMode: 'fresh',
      scheduleKind: 'cron',
      cronExpr,
      enabled: true,
      persistentSession: false,
      silentWhenIdle: true,
      executionMode: 'script',
      scriptConfig: this.#buildScriptConfig('partner', partnerId),
      prompt: curationPrompt('partner'),
    });
    this.#recordLedgerEntry({ routineId, kind: 'partner', targetId: partnerId, seededAt: new Date().toISOString() });
    return true;
  }

  seedMissingRoutines(): SeedMemoryCurationResult { return this.seedAll(); }

  seedAll(): SeedMemoryCurationResult {
    migrateMemoryRoutines(this.#store.db);
    let groupsSeeded = 0;
    let partnersSeeded = 0;
    for (const conv of this.#store.listConversations()) {
      if (this.ensureGroupRoutine(conv)) groupsSeeded += 1;
    }
    for (const partner of this.#store.listPartners()) {
      if (this.ensurePartnerRoutine(partner.partnerId, partner.guideOnly)) partnersSeeded += 1;
    }
    return { groupsSeeded, partnersSeeded };
  }

  markRoutineDeletedByUser(routineId: string): void {
    if (this.#suppressUserDeleteMark || !isMemoryCurationRoutineId(routineId)) return;
    const isGroup = routineId.startsWith(MEMORY_GROUP_ROUTINE_PREFIX);
    const kind = isGroup ? 'group' : 'partner';
    const targetId = routineId.slice(isGroup ? MEMORY_GROUP_ROUTINE_PREFIX.length : MEMORY_PARTNER_ROUTINE_PREFIX.length);
    const ledger = readLedger(this.#ledgerPath);
    const existing = ledger.routines[routineId];
    const nowIso = new Date().toISOString();
    ledger.routines[routineId] = {
      routineId,
      kind,
      targetId,
      seededAt: existing?.seededAt ?? nowIso,
      deletedByUserAt: nowIso,
    };
    writeJsonAtomic(this.#ledgerPath, ledger);
  }

  onConversationDeleted(conversationId: string): void {
    const routineId = buildGroupMemoryRoutineId(conversationId);
    this.#deleteRoutineSilently(routineId);
    this.#removeLedgerEntry(routineId);
    this.#removeWatermarkEntry(`group:${conversationId}`);
    if (isSafePathSegment(conversationId)) {
      const groupDir = path.join(this.#stateDir, 'groups', conversationId);
      fs.rmSync(path.join(groupDir, 'MEMORY.md'), { force: true });
      fs.rmSync(path.join(groupDir, 'partners'), { recursive: true, force: true });
      try { if (fs.readdirSync(groupDir).length === 0) fs.rmdirSync(groupDir); } catch { /* Ignore missing or non-empty dir. */ }
    }
    this.#deleteGroupPrivateMemoryRows(conversationId);
  }

  onPartnerDeleted(partnerId: string): void {
    const routineId = buildPartnerMemoryRoutineId(partnerId);
    this.#deleteRoutineSilently(routineId);
    this.#removeLedgerEntry(routineId);
    this.#removeWatermarkEntry(`partner:${partnerId}`);
    if (isSafePathSegment(partnerId)) {
      fs.rmSync(path.join(this.#stateDir, 'partners', partnerId, 'MEMORY.md'), { force: true });
      this.#removePartnerGroupMemoryDirs(partnerId);
    }
    this.#deletePartnerMemoryRows(partnerId);
  }

  #removePartnerGroupMemoryDirs(partnerId: string): void {
    const groupsDir = path.join(this.#stateDir, 'groups');
    if (!fs.existsSync(groupsDir)) return;
    for (const entry of fs.readdirSync(groupsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      fs.rmSync(path.join(groupsDir, entry.name, 'partners', partnerId), { recursive: true, force: true });
    }
  }

  #hasPartnerMemoriesTable(): boolean {
    const row = this.#store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partner_memories'").get();
    return Boolean(row);
  }

  #deleteGroupPrivateMemoryRows(conversationId: string): void {
    if (!this.#hasPartnerMemoriesTable()) return;
    const cols = this.#store.db.prepare('PRAGMA table_info(partner_memories)').all() as Array<{ name?: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('scope_kind') || !colNames.has('scope_id')) return;
    this.#store.db.prepare("DELETE FROM partner_memories WHERE scope_kind = 'group_private' AND scope_id = ?").run(conversationId);
  }

  #deletePartnerMemoryRows(partnerId: string): void {
    if (!this.#hasPartnerMemoriesTable()) return;
    this.#store.db.prepare('DELETE FROM partner_memories WHERE partner_id = ?').run(partnerId);
  }
}
