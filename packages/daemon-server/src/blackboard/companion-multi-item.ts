/**
 * Purpose: Beat 1 understanding parser, Beat 2 multi-item distillation parser, affair patch extractor, and atomic persistence helper.
 * Context: Extends CompanionDistillerService for Track T34 Pillar 1 compound-turn splitting and GroupAffairsStore linkage.
 * Exports/Usage: Export Beat2DistilledItem, parseBeat1Understanding, parseAffairPatches, parseBeat2MultiItems, persistBeat2RichEntries.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ./group-affairs-store.ts, ./group-blackboard-store.ts, ./types.ts.
 */
import { GroupAffairsStore } from './group-affairs-store.ts';
import type { ExtendedBlackboardEntryRecord, GroupBlackboardStore } from './group-blackboard-store.ts';
import type {
  AffairActorRole,
  AffairPatch,
  AffairPatchAction,
  BlackboardAffairStatus,
  BlackboardEntryPayload,
  GroupAffairsSnapshot,
} from './types.ts';

export interface Beat2DistilledItem {
  readonly topic?: string; readonly fact: string; readonly inferredIntent?: string;
  readonly userRequest?: string; readonly botSummary?: string; readonly deliverables?: readonly string[];
  readonly affairPatch?: AffairPatch;
}

export interface PersistBeat2RichEntriesInput {
  readonly store: GroupBlackboardStore; readonly affairsStore?: GroupAffairsStore;
  readonly conversationId: string; readonly threadId?: string | null; readonly actorId: string; readonly fact: string;
  readonly inferredIntent?: string; readonly anchors?: readonly string[]; readonly normalized?: string;
  readonly corrections?: readonly string[]; readonly topic?: string; readonly userText?: string;
  readonly assistantReply?: string; readonly rawMessageId?: string | null; readonly rawBytes?: number;
  readonly cwd?: string | null; readonly touchedFiles?: readonly string[];
  readonly items?: readonly Beat2DistilledItem[]; readonly affairPatches?: readonly AffairPatch[];
}

export interface PersistBeat2RichEntriesResult {
  readonly entries: readonly ExtendedBlackboardEntryRecord[];
  readonly affairs: GroupAffairsSnapshot;
  readonly touchedAffairKeys: readonly string[];
}

export const MAX_SPLIT_ITEMS = 5;
export const MAX_BEAT2_ITEMS = MAX_SPLIT_ITEMS;
export const MAX_PAYLOAD_BOT_SUMMARY_CHARS = 400;
export const MAX_PAYLOAD_USER_RAW_CHARS = 400;
const MAX_AFFAIR_PATCHES = 12;
const MAX_LIST_ITEMS = 12;

function truncateCleanSnippet(raw: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (!trimmed || maxLen <= 0) return '';
  if (trimmed.length <= maxLen) return trimmed;
  if (maxLen <= 3) return trimmed.slice(0, maxLen);
  const budget = maxLen - 3;
  const candidate = trimmed.slice(0, budget);
  const lastWs = Math.max(candidate.lastIndexOf(' '), candidate.lastIndexOf('\n'), candidate.lastIndexOf('\t'));
  const head = lastWs >= Math.floor(budget * 0.5) ? candidate.slice(0, lastWs) : candidate;
  return `${head.trimEnd()}...`;
}
const VALID_ACTIONS = new Set<AffairPatchAction>(['ADD', 'UPDATE', 'DONE', 'DROP']);
const VALID_ACTOR_ROLES = new Set<AffairActorRole>(['companion', 'lead', 'worker', 'verifier', 'admin']);

const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function pickField(obj: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  return undefined;
}

function pickStr(obj: Record<string, unknown>, keys: readonly string[], maxLen = 400): string | undefined {
  const val = pickField(obj, keys);
  if (typeof val !== 'string') return undefined;
  const clean = val.trim();
  return clean ? clean.slice(0, maxLen) : undefined;
}

function pickNullableStr(obj: Record<string, unknown>, keys: readonly string[], maxLen = 400): string | null | undefined {
  for (const key of keys) {
    if (!(key in obj)) continue;
    if (obj[key] === null) return null;
    if (typeof obj[key] === 'string') return obj[key].trim().slice(0, maxLen) || null;
  }
  return undefined;
}

function normalizeStrArray(raw: unknown, limit = MAX_LIST_ITEMS): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

const AFFAIR_STATUS_ALIASES: Readonly<Record<string, BlackboardAffairStatus>> = {
  todo: 'todo',
  in_progress: 'in_progress',
  inProgress: 'in_progress',
  'in-progress': 'in_progress',
  awaiting_verify: 'awaiting_verify',
  awaitingVerify: 'awaiting_verify',
  'awaiting-verify': 'awaiting_verify',
  done: 'done',
  dropped: 'dropped',
};

function normalizeAffairStatus(raw: unknown): BlackboardAffairStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  return AFFAIR_STATUS_ALIASES[raw.trim()];
}

function normalizeActorRole(raw: unknown): AffairActorRole | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return VALID_ACTOR_ROLES.has(clean as AffairActorRole) ? (clean as AffairActorRole) : undefined;
}

function normalizeAffairKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = raw.match(/^a-(\d+)$/i);
  return m ? `A-${m[1]}` : raw;
}

const NULLABLE_PATCH_FIELDS: ReadonlyArray<readonly [string, readonly string[], number]> = [
  ['outcome', ['outcome'], 400], ['owner', ['owner'], 80], ['assignee', ['assignee'], 80],
  ['workflowRunId', ['workflowRunId', 'workflow_run_id'], 80], ['stage', ['stage'], 80],
];

function parseAffairNullableFields(raw: Record<string, unknown>): Partial<AffairPatch> {
  const out: Record<string, unknown> = {};
  for (const [prop, keys, maxLen] of NULLABLE_PATCH_FIELDS) {
    const val = pickNullableStr(raw, keys, maxLen);
    if (val !== undefined) out[prop] = val;
  }
  return out as Partial<AffairPatch>;
}

function parseAffairPatchArrays(raw: Record<string, unknown>): Partial<AffairPatch> {
  const rawDeps = pickField(raw, ['dependsOn', 'depends_on']);
  const rawEntries = pickField(raw, ['fromEntries', 'from_entries']);
  return {
    ...(rawDeps !== undefined ? { dependsOn: normalizeStrArray(rawDeps) } : {}),
    ...(rawEntries !== undefined ? { fromEntries: normalizeStrArray(rawEntries) } : {}),
    ...(raw.files !== undefined ? { files: normalizeStrArray(raw.files) } : {}),
  };
}

function parsePatchAction(raw: Record<string, unknown>): AffairPatchAction | null {
  const rawAction = pickStr(raw, ['action', 'op'], 16)?.toUpperCase();
  if (!rawAction || !VALID_ACTIONS.has(rawAction as AffairPatchAction)) return null;
  return rawAction as AffairPatchAction;
}

function parseAffairPatchCoreFields(
  raw: Record<string, unknown>,
  affairKey: string | undefined,
  title: string | undefined,
): Partial<AffairPatch> {
  const status = normalizeAffairStatus(raw.status);
  const actorRole = normalizeActorRole(pickField(raw, ['actorRole', 'actor_role']));
  return {
    ...(affairKey ? { affairKey } : {}),
    ...(status ? { status } : {}),
    ...(title ? { title } : {}),
    ...(actorRole ? { actorRole } : {}),
  };
}

function parseSingleAffairPatch(raw: unknown): AffairPatch | null {
  if (!isPlainRecord(raw)) return null;
  const action = parsePatchAction(raw);
  if (!action) return null;
  const affairKey = normalizeAffairKey(pickStr(raw, ['affairKey', 'affair_key', 'key'], 40));
  const title = pickStr(raw, ['title', 'summary'], 240);
  if ((action === 'ADD' && !title) || (action !== 'ADD' && !affairKey)) return null;
  return {
    action,
    ...parseAffairPatchCoreFields(raw, affairKey, title),
    ...parseAffairNullableFields(raw),
    ...parseAffairPatchArrays(raw),
  };
}

export function parseAffairPatches(raw: unknown): AffairPatch[] {
  if (!Array.isArray(raw)) return [];
  const patches: AffairPatch[] = [];
  for (const item of raw) {
    const parsed = parseSingleAffairPatch(item);
    if (parsed) patches.push({ ...parsed, actorRole: parsed.actorRole ?? 'companion' });
    if (patches.length >= MAX_AFFAIR_PATCHES) break;
  }
  return patches;
}

export function parseBeat1Understanding(parsed: Record<string, unknown>): { normalized?: string; corrections: readonly string[] } {
  const normalized = pickStr(parsed, ['normalized'], 400);
  return { ...(normalized ? { normalized } : {}), corrections: normalizeStrArray(parsed.corrections, 8) };
}

function parseBeat2ItemMeta(raw: Record<string, unknown>): Omit<Beat2DistilledItem, 'fact'> {
  const topic = pickStr(raw, ['topic'], 120);
  const inferredIntent = pickStr(raw, ['inferred_intent', 'inferredIntent'], 400);
  const userRequest = pickStr(raw, ['user_request', 'userRequest'], 500);
  const deliverables = normalizeStrArray(raw.deliverables, MAX_LIST_ITEMS);
  const affairPatch = parseSingleAffairPatch(raw.affair_patch ?? raw.affairPatch) ?? undefined;
  return {
    ...(topic ? { topic } : {}),
    ...(inferredIntent ? { inferredIntent } : {}),
    ...(userRequest ? { userRequest } : {}),
    ...(deliverables.length > 0 ? { deliverables } : {}),
    ...(affairPatch ? { affairPatch } : {}),
  };
}

function parseSingleBeat2Item(raw: unknown): Beat2DistilledItem | null {
  if (!isPlainRecord(raw)) return null;
  const botSummary = pickStr(raw, ['bot_summary', 'botSummary'], 500);
  const fact = pickStr(raw, ['fact'], 500) ?? botSummary;
  if (!fact) return null;
  return { fact, ...(botSummary ? { botSummary } : {}), ...parseBeat2ItemMeta(raw) };
}

function consolidateOverflowItems(
  kept: Beat2DistilledItem[],
  overflow: readonly Beat2DistilledItem[],
): Beat2DistilledItem[] {
  if (overflow.length === 0 || kept.length === 0) return kept;
  const checklist = overflow
    .map((item) => `- ${item.topic ? `[${item.topic}] ` : ''}${item.affairPatch?.title ?? item.fact}`)
    .join('\n');
  const suffix = `\n[Overflow Checklist]\n${checklist}`;
  const lastIdx = kept.length - 1;
  const last = kept[lastIdx]!;
  const updatedPatch = last.affairPatch
    ? { ...last.affairPatch, outcome: last.affairPatch.outcome ? `${last.affairPatch.outcome}${suffix}` : checklist }
    : undefined;
  kept[lastIdx] = {
    ...last,
    fact: `${last.fact}${suffix}`,
    ...(last.botSummary !== undefined ? { botSummary: `${last.botSummary}${suffix}` } : {}),
    ...(updatedPatch ? { affairPatch: updatedPatch } : {}),
  };
  return kept;
}

export function parseBeat2MultiItems(parsed: Record<string, unknown>): {
  items: readonly Beat2DistilledItem[];
  affairPatches: readonly AffairPatch[];
} {
  const allItems: Beat2DistilledItem[] = [];
  if (Array.isArray(parsed.items)) {
    for (const rawItem of parsed.items) {
      const item = parseSingleBeat2Item(rawItem);
      if (item) allItems.push(item);
    }
  }
  const items = consolidateOverflowItems(
    allItems.slice(0, MAX_SPLIT_ITEMS),
    allItems.slice(MAX_SPLIT_ITEMS),
  );
  const combinedPatches: AffairPatch[] = [];
  for (const item of items) if (item.affairPatch && combinedPatches.length < MAX_AFFAIR_PATCHES) combinedPatches.push(item.affairPatch);
  for (const topPatch of parseAffairPatches(parsed.affair_patches ?? parsed.affairPatches)) {
    if (combinedPatches.length >= MAX_AFFAIR_PATCHES) break;
    combinedPatches.push(topPatch);
  }
  return { items, affairPatches: combinedPatches };
}

function buildCompanionUnderstanding(
  intent: string | undefined,
  args: PersistBeat2RichEntriesInput,
): BlackboardEntryPayload['companionUnderstanding'] | undefined {
  const cu: Record<string, unknown> = {};
  if (args.normalized) cu.normalized = args.normalized;
  if (intent) cu.inferredIntent = intent;
  if (args.corrections?.length) cu.corrections = args.corrections;
  if (args.anchors?.length) cu.anchors = args.anchors;
  return Object.keys(cu).length > 0 ? (cu as BlackboardEntryPayload['companionUnderstanding']) : undefined;
}

function buildBotReplySection(
  item: Beat2DistilledItem,
  messageId: string | null,
): BlackboardEntryPayload['botReply'] | undefined {
  const rawSummary = item.botSummary ?? item.fact;
  const summary = rawSummary ? truncateCleanSnippet(rawSummary, MAX_PAYLOAD_BOT_SUMMARY_CHARS) : '';
  if (!summary) return undefined;
  return {
    summary,
    ...(item.deliverables?.length ? { deliverables: item.deliverables } : {}),
    messageId,
  };
}

function buildEntryPayload(item: Beat2DistilledItem, args: PersistBeat2RichEntriesInput): BlackboardEntryPayload {
  const topic = item.topic ?? args.topic;
  const rawUserText = item.userRequest ?? args.userText;
  const userRaw = rawUserText ? truncateCleanSnippet(rawUserText, MAX_PAYLOAD_USER_RAW_CHARS) : '';
  const messageId = args.rawMessageId ?? null;
  const cu = buildCompanionUnderstanding(item.inferredIntent ?? args.inferredIntent, args);
  const botReply = buildBotReplySection(item, messageId);
  return {
    ...(topic ? { topic } : {}),
    ...(userRaw ? { userRequest: { raw: userRaw, messageId } } : {}),
    ...(cu ? { companionUnderstanding: cu } : {}),
    ...(botReply ? { botReply } : {}),
  };
}

interface LinkedPatchSlot { readonly patch: AffairPatch; readonly entryIndex?: number; }

function isValidPatchSlot(
  slot: LinkedPatchSlot,
  knownKeys: Set<string>,
  affairsStore: GroupAffairsStore,
  conversationId: string,
): boolean {
  const key = slot.patch.affairKey;
  if (slot.patch.action === 'ADD') {
    if (key) knownKeys.add(key);
    return Boolean(slot.patch.title?.trim() || (key && affairsStore.getAffairByKey(conversationId, key)));
  }
  return Boolean(key && (knownKeys.has(key) || affairsStore.getAffairByKey(conversationId, key)));
}

function collectCandidatePatchSlots(
  items: readonly Beat2DistilledItem[],
  topPatches: readonly AffairPatch[],
  entries: readonly ExtendedBlackboardEntryRecord[],
): LinkedPatchSlot[] {
  const slots: LinkedPatchSlot[] = [];
  const seenItemPatches = new Set<AffairPatch>();
  items.forEach((item, idx) => {
    if (!item.affairPatch) return;
    seenItemPatches.add(item.affairPatch);
    slots.push({ patch: { ...item.affairPatch, fromEntries: [...(item.affairPatch.fromEntries ?? []), `E-${entries[idx]!.entrySeq}`] }, entryIndex: idx });
  });
  const allRefs = entries.map((e) => `E-${e.entrySeq}`);
  const singleEntryIndex = entries.length === 1 ? 0 : undefined;
  for (const p of topPatches) {
    if (!seenItemPatches.has(p)) {
      slots.push({ patch: { ...p, fromEntries: [...(p.fromEntries ?? []), ...allRefs] }, entryIndex: singleEntryIndex });
    }
  }
  return slots;
}

function buildValidPatchSlots(
  affairsStore: GroupAffairsStore, conversationId: string, items: readonly Beat2DistilledItem[],
  topPatches: readonly AffairPatch[], entries: readonly ExtendedBlackboardEntryRecord[],
): LinkedPatchSlot[] {
  const candidates = collectCandidatePatchSlots(items, topPatches, entries).slice(0, MAX_AFFAIR_PATCHES);
  const knownKeys = new Set<string>();
  return candidates.filter((slot) => isValidPatchSlot(slot, knownKeys, affairsStore, conversationId));
}

function resolveItemsToPersist(args: PersistBeat2RichEntriesInput): readonly Beat2DistilledItem[] {
  if (args.items && args.items.length >= 2) return args.items;
  if (args.items?.[0]) return [args.items[0]];
  return [{
    topic: args.topic,
    fact: args.fact,
    inferredIntent: args.inferredIntent,
    userRequest: args.userText ? truncateCleanSnippet(args.userText, MAX_PAYLOAD_USER_RAW_CHARS) : undefined,
    botSummary: truncateCleanSnippet(args.fact, MAX_PAYLOAD_BOT_SUMMARY_CHARS),
  }];
}

function appendBeat2Entries(
  args: PersistBeat2RichEntriesInput,
  itemsToPersist: readonly Beat2DistilledItem[],
): ExtendedBlackboardEntryRecord[] {
  const defaultBytes = args.rawBytes ?? Buffer.byteLength(args.assistantReply ?? args.fact, 'utf8');
  return itemsToPersist.map((item, idx) => args.store.appendEntry({
    conversationId: args.conversationId, threadId: args.threadId,
    actorId: args.actorId,
    summary: item.fact,
    cwd: args.cwd ?? null,
    fact: item.fact,
    inferredIntent: item.inferredIntent ?? args.inferredIntent ?? null,
    rawMessageId: args.rawMessageId ?? null,
    rawBytes: defaultBytes,
    touchedFiles: args.touchedFiles,
    payload: buildEntryPayload(item, args),
    affairId: item.affairPatch?.affairKey ?? null,
    topic: item.topic ?? args.topic ?? null,
    subIndex: idx,
  }));
}

function linkEntriesToTouchedAffairs(
  store: GroupBlackboardStore,
  entries: ExtendedBlackboardEntryRecord[],
  validSlots: readonly LinkedPatchSlot[],
  touchedKeys: readonly string[],
): void {
  validSlots.forEach((slot, idx) => {
    const touchedKey = touchedKeys[idx];
    const entry = slot.entryIndex !== undefined ? entries[slot.entryIndex] : undefined;
    if (entry && touchedKey && !entry.affairId) {
      store.db.prepare('UPDATE group_blackboard_entries SET affair_id = ? WHERE id = ?').run(touchedKey, entry.id);
      entries[slot.entryIndex!] = { ...entry, affairId: touchedKey };
    }
  });
}

export function persistBeat2RichEntries(args: PersistBeat2RichEntriesInput): PersistBeat2RichEntriesResult {
  const affairsStore = args.affairsStore ?? new GroupAffairsStore(args.store.db);
  const itemsToPersist = resolveItemsToPersist(args);
  const entries = appendBeat2Entries(args, itemsToPersist);
  const validSlots = buildValidPatchSlots(affairsStore, args.conversationId, itemsToPersist, args.affairPatches ?? [], entries);
  const patchResult = affairsStore.applyAffairPatches(args.conversationId, validSlots.map((s) => s.patch));
  linkEntriesToTouchedAffairs(args.store, entries, validSlots, patchResult.touchedKeys);
  args.store.projectBlackboardJson(args.conversationId, { affairs: patchResult.affairs });
  return { entries, affairs: patchResult.affairs, touchedAffairKeys: patchResult.touchedKeys };
}
