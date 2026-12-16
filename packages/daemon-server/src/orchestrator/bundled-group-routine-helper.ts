/**
 * Purpose: Bundled group default routine seeding, deterministic ID resolution, and non-resurrection ledger helper.
 * Context: Keeps BundledGroupSeeder concise while seeding dormant routines across bundled and legacy conversations.
 * Exports/Usage: Export SEEDED_ROUTINES_LEDGER_FILE, seedBundledGroupRoutines, and ledger read/write helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../contracts.ts, and ../db/sqlite-store.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_GROUP_EXTRA_DIRS,
  type BundledGroupDefaultRoutine,
  type BundledGroupTemplate,
  type ConversationRecord,
  type CreateRoutineInput,
  type RoutineRecord,
  type UpdateRoutineInput,
} from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';
import { CORE_DEV_GROUP_ID } from './bundled-group-workflow-helper.ts';
import { expandTildeDir, isHomeDirPath } from './group-workspace-dir.ts';

export const SEEDED_ROUTINES_LEDGER_FILE = 'seeded-bundled-routines.json';

export interface SeededGroupLedgerEntry {
  seededAt: string;
}

export interface SeededBundledGroupsLedger {
  version: 1;
  seeded: Record<string, SeededGroupLedgerEntry>;
}

export interface SeededRoutineLedgerEntry {
  templateId: string;
  conversationId: string;
  templateRoutineId: string;
  routineId: string;
  seededAt: string;
}

export interface SeededBundledRoutinesLedger {
  version: 1;
  seeded: Record<string, SeededRoutineLedgerEntry>;
}

export interface BundledRoutineSchedulerHook {
  readonly createRoutine?: (input: CreateRoutineInput) => RoutineRecord;
  readonly updateRoutine?: (routineId: string, patch: UpdateRoutineInput) => RoutineRecord;
  readonly syncRoutine?: (routine: RoutineRecord) => void;
  readonly upsertRoutine?: (routine: RoutineRecord) => void;
  readonly reload?: () => void;
}

export interface SeedBundledGroupRoutinesOptions {
  readonly store: DaemonSqliteStore;
  readonly stateDir: string;
  readonly template: BundledGroupTemplate;
  readonly primaryConversation?: ConversationRecord;
  readonly overwriteExisting: boolean;
  readonly recreateMissingForConvIds?: ReadonlySet<string>;
  readonly scheduler?: BundledRoutineSchedulerHook;
}

export function readSeededGroupsLedger(ledgerPath: string): SeededBundledGroupsLedger {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Partial<SeededBundledGroupsLedger>;
    const seeded: Record<string, SeededGroupLedgerEntry> = {};
    if (raw && typeof raw.seeded === 'object' && raw.seeded !== null) {
      for (const [id, entry] of Object.entries(raw.seeded)) {
        if (entry && typeof entry.seededAt === 'string') seeded[id] = { seededAt: entry.seededAt };
      }
    }
    return { version: 1, seeded };
  } catch {
    return { version: 1, seeded: {} };
  }
}

export function writeSeededGroupsLedger(ledgerPath: string, ledger: SeededBundledGroupsLedger): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
}

export function readSeededRoutinesLedger(ledgerPath: string): SeededBundledRoutinesLedger {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Partial<SeededBundledRoutinesLedger>;
    const seeded: Record<string, SeededRoutineLedgerEntry> = {};
    if (raw && typeof raw.seeded === 'object' && raw.seeded !== null) {
      for (const [key, entry] of Object.entries(raw.seeded)) {
        if (isValidRoutineLedgerEntry(entry)) seeded[key] = entry;
      }
    }
    return { version: 1, seeded };
  } catch {
    return { version: 1, seeded: {} };
  }
}

export function writeSeededRoutinesLedger(ledgerPath: string, ledger: SeededBundledRoutinesLedger): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
}

function isValidRoutineLedgerEntry(entry: unknown): entry is SeededRoutineLedgerEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Partial<SeededRoutineLedgerEntry>;
  return (
    typeof e.templateId === 'string' &&
    typeof e.conversationId === 'string' &&
    typeof e.templateRoutineId === 'string' &&
    typeof e.routineId === 'string' &&
    typeof e.seededAt === 'string'
  );
}

function buildLedgerKey(conversationId: string, templateRoutineId: string): string {
  return `${conversationId}::${templateRoutineId}`;
}

function collectLegacyIds(tpl: BundledGroupTemplate, routine: BundledGroupDefaultRoutine): string[] {
  const ids = new Set<string>();
  if (tpl.id === 'mbot-core') ids.add(CORE_DEV_GROUP_ID);
  for (const id of tpl.legacyConversationIds ?? []) ids.add(id);
  for (const id of routine.legacyConversationIds ?? []) ids.add(id);
  return [...ids];
}

function collectTargetConversations(
  store: DaemonSqliteStore,
  tpl: BundledGroupTemplate,
  routine: BundledGroupDefaultRoutine,
  primaryConv: ConversationRecord | undefined,
): Array<{ conversation: ConversationRecord; isPrimary: boolean }> {
  const targets: Array<{ conversation: ConversationRecord; isPrimary: boolean }> = [];
  const seen = new Set<string>();
  if (primaryConv && !primaryConv.trashedAt) {
    targets.push({ conversation: primaryConv, isPrimary: true });
    seen.add(primaryConv.id);
  }
  for (const legacyId of collectLegacyIds(tpl, routine)) {
    if (seen.has(legacyId)) continue;
    const conv = store.getConversation(legacyId);
    if (!conv || conv.trashedAt) continue;
    targets.push({ conversation: conv, isPrimary: targets.length === 0 });
    seen.add(conv.id);
  }
  return targets;
}

function resolveRoutineId(
  store: DaemonSqliteStore,
  ledgerEntry: SeededRoutineLedgerEntry | undefined,
  convId: string,
  templateRoutineId: string,
  isPrimary: boolean,
): string {
  if (ledgerEntry) {
    const existing = store.getRoutine(ledgerEntry.routineId);
    if (!existing || existing.conversationId === convId) return ledgerEntry.routineId;
  }
  if (isPrimary) {
    const existingPrimary = store.getRoutine(templateRoutineId);
    if (!existingPrimary || existingPrimary.conversationId === convId) return templateRoutineId;
  }
  return `${templateRoutineId}__${convId}`;
}

function notifySchedulerSync(scheduler: BundledRoutineSchedulerHook | undefined, routine: RoutineRecord): void {
  scheduler?.syncRoutine?.(routine);
  scheduler?.upsertRoutine?.(routine);
}

function createRoutineRecordDirect(
  store: DaemonSqliteStore,
  convId: string,
  routineId: string,
  spec: BundledGroupDefaultRoutine,
): RoutineRecord {
  const partner = store.getPartner(spec.partnerId)!;
  const now = new Date();
  const nextRunAt =
    spec.enabled && spec.scheduleKind === 'interval' && spec.intervalMs
      ? new Date(now.getTime() + spec.intervalMs).toISOString()
      : undefined;
  return store.createRoutine({
    id: routineId,
    name: spec.name,
    partnerId: spec.partnerId,
    harness: spec.harness ?? partner.defaultHarness,
    conversationId: convId,
    threadId: null,
    prompt: spec.prompt,
    scheduleKind: spec.scheduleKind,
    intervalMs: spec.intervalMs,
    cronExpr: spec.cronExpr,
    enabled: spec.enabled,
    persistentSession: spec.persistentSession,
    silentWhenIdle: spec.silentWhenIdle,
    executionMode: 'llm',
    nextRunAt,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
}

function createRoutineRecord(
  store: DaemonSqliteStore,
  scheduler: BundledRoutineSchedulerHook | undefined,
  convId: string,
  routineId: string,
  spec: BundledGroupDefaultRoutine,
): RoutineRecord {
  const input: CreateRoutineInput = {
    id: routineId,
    name: spec.name,
    partnerId: spec.partnerId,
    ...(spec.harness !== undefined ? { harness: spec.harness } : {}),
    conversationId: convId,
    threadId: null,
    prompt: spec.prompt,
    executionMode: 'llm',
    scheduleKind: spec.scheduleKind,
    ...(spec.intervalMs !== undefined ? { intervalMs: spec.intervalMs } : {}),
    ...(spec.cronExpr !== undefined ? { cronExpr: spec.cronExpr } : {}),
    enabled: spec.enabled,
    persistentSession: spec.persistentSession,
    silentWhenIdle: spec.silentWhenIdle,
  };
  const created = scheduler?.createRoutine
    ? scheduler.createRoutine(input)
    : createRoutineRecordDirect(store, convId, routineId, spec);
  notifySchedulerSync(scheduler, created);
  return created;
}

function overwriteExistingRoutine(
  store: DaemonSqliteStore,
  scheduler: BundledRoutineSchedulerHook | undefined,
  existing: RoutineRecord,
  spec: BundledGroupDefaultRoutine,
): RoutineRecord {
  if (existing.partnerId !== spec.partnerId || existing.scheduleKind !== spec.scheduleKind) {
    store.deleteRoutine(existing.id);
    return createRoutineRecord(store, scheduler, existing.conversationId, existing.id, spec);
  }
  const partner = store.getPartner(spec.partnerId)!;
  const patch: UpdateRoutineInput = {
    name: spec.name,
    harness: spec.harness ?? partner.defaultHarness,
    prompt: spec.prompt,
    executionMode: 'llm',
    scheduleKind: spec.scheduleKind,
    ...(spec.intervalMs !== undefined ? { intervalMs: spec.intervalMs } : {}),
    ...(spec.cronExpr !== undefined ? { cronExpr: spec.cronExpr } : {}),
    enabled: spec.enabled,
    persistentSession: spec.persistentSession,
    silentWhenIdle: spec.silentWhenIdle,
  };
  const updated = scheduler?.updateRoutine
    ? scheduler.updateRoutine(existing.id, patch)
    : store.updateRoutine(existing.id, {
        ...patch,
        nextRunAt: spec.enabled && spec.scheduleKind === 'interval' && spec.intervalMs
          ? new Date(Date.now() + spec.intervalMs).toISOString()
          : undefined,
      });
  notifySchedulerSync(scheduler, updated);
  return updated;
}

function syncSingleRoutineTarget(input: {
  store: DaemonSqliteStore;
  scheduler?: BundledRoutineSchedulerHook;
  ledger: SeededBundledRoutinesLedger;
  templateId: string;
  convId: string;
  spec: BundledGroupDefaultRoutine;
  isPrimary: boolean;
  overwriteExisting: boolean;
  recreateMissing: boolean;
}): { ledgerChanged: boolean; routineChanged: boolean } {
  const key = buildLedgerKey(input.convId, input.spec.id);
  const ledgerEntry = input.ledger.seeded[key];
  const routineId = resolveRoutineId(input.store, ledgerEntry, input.convId, input.spec.id, input.isPrimary);
  const existing = input.store.getRoutine(routineId);

  if (!input.overwriteExisting) {
    if (ledgerEntry && (!input.recreateMissing || existing)) return { ledgerChanged: false, routineChanged: false };
    if (existing) {
      input.ledger.seeded[key] = buildEntry(input.templateId, input.convId, input.spec.id, routineId);
      return { ledgerChanged: true, routineChanged: false };
    }
    createRoutineRecord(input.store, input.scheduler, input.convId, routineId, input.spec);
    input.ledger.seeded[key] = buildEntry(input.templateId, input.convId, input.spec.id, routineId);
    return { ledgerChanged: true, routineChanged: true };
  }

  if (existing) overwriteExistingRoutine(input.store, input.scheduler, existing, input.spec);
  else createRoutineRecord(input.store, input.scheduler, input.convId, routineId, input.spec);
  input.ledger.seeded[key] = buildEntry(input.templateId, input.convId, input.spec.id, routineId);
  return { ledgerChanged: true, routineChanged: true };
}

function buildEntry(
  templateId: string,
  conversationId: string,
  templateRoutineId: string,
  routineId: string,
): SeededRoutineLedgerEntry {
  return { templateId, conversationId, templateRoutineId, routineId, seededAt: new Date().toISOString() };
}

export function seedBundledGroupRoutines(options: SeedBundledGroupRoutinesOptions): number {
  const specs = options.template.defaultRoutines ?? [];
  if (specs.length === 0) return 0;

  const ledgerPath = path.join(options.stateDir, SEEDED_ROUTINES_LEDGER_FILE);
  const ledger = readSeededRoutinesLedger(ledgerPath);
  let ledgerChanged = false;
  let changedCount = 0;

  for (const spec of specs) {
    if (!options.store.getPartner(spec.partnerId)) continue;
    const targets = collectTargetConversations(options.store, options.template, spec, options.primaryConversation);
    for (const target of targets) {
      const recreateMissing = Boolean(options.recreateMissingForConvIds?.has(target.conversation.id));
      const outcome = syncSingleRoutineTarget({
        store: options.store,
        scheduler: options.scheduler,
        ledger,
        templateId: options.template.id,
        convId: target.conversation.id,
        spec,
        isPrimary: target.isPrimary,
        overwriteExisting: options.overwriteExisting,
        recreateMissing,
      });
      if (outcome.ledgerChanged) ledgerChanged = true;
      if (outcome.routineChanged) changedCount += 1;
    }
  }

  if (ledgerChanged) writeSeededRoutinesLedger(ledgerPath, ledger);
  if (changedCount > 0) options.scheduler?.reload?.();
  return changedCount;
}

function resolveExistingDirCandidate(raw: string, workspaceRoot: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || isHomeDirPath(trimmed)) return null;
  const expanded = expandTildeDir(trimmed);
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workspaceRoot, expanded);
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export function resolveBundledGroupExtraDirs(
  tpl: BundledGroupTemplate,
  workspaceRoot: string,
  dedicatedCwd: string,
): string[] {
  const rawCandidates = [
    ...(tpl.extraDirTemplates ?? []),
    ...(tpl.cwdTemplate && !isHomeDirPath(tpl.cwdTemplate) ? [tpl.cwdTemplate] : []),
  ];
  const seen = new Set<string>([dedicatedCwd]);
  const out: string[] = [];
  for (const raw of rawCandidates) {
    const resolved = resolveExistingDirCandidate(raw, workspaceRoot);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
    if (out.length >= MAX_GROUP_EXTRA_DIRS) break;
  }
  return out;
}
