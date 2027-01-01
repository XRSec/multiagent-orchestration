/**
 * Purpose: Read bounded micro-batch evidence and publish only the bound target's durable memory.
 * Context: Each instance is private to one scheduler MCP binding with fail-closed scope and hard byte-budget gates.
 * Exports: createMemoryCurationTools.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS, node:sqlite) and @multiagent/agent-bridge.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { MemoryCurationToolBridge } from '@multiagent/agent-bridge';
import { withImmediateTransaction } from '../db/sqlite-maintenance.ts';
import type { MemoryScope } from '../scheduler/memory-curation-scope.ts';
import { GroupBlackboardStore } from './group-blackboard-store.ts';
import { PartnerMemoryStore } from './partner-memory-store.ts';
import {
  projectGroupSharedMemoryMarkdown,
  projectPartnerDmMemoryMarkdown,
  projectPartnerGroupPrivateMemoryMarkdown,
} from './partner-memory-projection.ts';
import {
  buildDeltaPage,
  DEFAULT_DELTA_LIMIT,
  DEFAULT_DELTA_MAX_BYTES,
  MAX_DELTA_MAX_BYTES,
  MIN_DELTA_MAX_BYTES,
} from './memory-curation-pagination.ts';
import {
  selectEvidenceBatch,
  VISIBLE_CONVERSATION_SQL,
  type EvidenceRow,
} from './memory-curation-evidence.ts';
import {
  assertGroupHardBudget,
  buildGroupBudgetWarnings,
  buildPartnerBudgetWarnings,
  computeGroupBudgetSummary,
  computePartnerBudgetSummary,
  MAX_CURATION_ITEM_CHARS,
  simulateGroupDigestPatches,
} from './memory-curation-budget.ts';

type Context = { db: DatabaseSync; stateDir: string; scope: MemoryScope };
const segment = z.string().min(1).regex(/^[^/\\\x00-\x1f]+$/).refine((s) => !['.', '..'].includes(s) && s === s.trim());
const text = z.string().trim().min(1).max(MAX_CURATION_ITEM_CHARS);
const key = z.string().regex(/^S-[a-zA-Z0-9_.-]+$/);
const group = z.literal('group').default('group');
const patches = z.object({
  patches: z.array(z.discriminatedUnion('op', [
    z.object({ op: z.literal('ADD'), scopeType: group, keyId: key.optional(), prefix: z.literal('S').optional(), content: text }).strict(),
    z.object({ op: z.literal('SUPERSEDE'), scopeType: group, targetKeyId: key, newKeyId: key.optional(), prefix: z.literal('S').optional(), content: text }).strict(),
    z.object({ op: z.literal('REVOKE'), scopeType: group, targetKeyId: key, prefix: z.literal('S').optional() }).strict(),
  ])).min(1).max(80),
}).strict();
const readDeltaInputSchema = z.object({
  limit: z.number().int().min(1).default(DEFAULT_DELTA_LIMIT),
  offset: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(1).default(DEFAULT_DELTA_MAX_BYTES),
  includeMemories: z.boolean().optional(),
}).strict();
const opSchema = z.object({
  op: z.enum(['UPSERT', 'REVOKE']),
  tier: z.enum(['dm', 'group_private']),
  category: z.enum(['decision', 'fact', 'workflow', 'preference']).default('fact'),
  keyId: text.max(128),
  content: text.optional(),
  conversationId: segment.optional(),
}).strict();
const operations = z.object({ ops: z.array(opSchema).min(1).max(80) }).strict();

function deny(): never {
  throw new Error('[CURATION_SCOPE_FORBIDDEN] Invalid scope or snapshot.');
}

function checkPath(root: string, ...parts: string[]) {
  let dir = path.resolve(root);
  for (const name of parts) {
    dir = path.join(dir, segment.parse(name));
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) deny();
  }
}

function assertTarget({ db, scope }: Context) {
  segment.parse(scope.targetId);
  const sql = scope.mode === 'group'
    ? `SELECT 1 FROM conversations c WHERE id = ? AND kind = 'group' AND ${VISIBLE_CONVERSATION_SQL}`
    : `SELECT 1 FROM partners WHERE partner_id = ? AND partner_id != 'memory-curator' AND COALESCE(json_extract(config_json,'$.internalOnly'),0)=0`;
  if (!db.prepare(sql).get(scope.targetId)) deny();
}

function activeGroup(ctx: Context) {
  return new GroupBlackboardStore(ctx.db).listDigests({
    scopeType: 'group',
    conversationId: ctx.scope.targetId,
    status: 'active',
  });
}

function activePartner({ db, scope }: Context) {
  return db.prepare(
    `SELECT scope_kind tier, CASE WHEN scope_kind = 'group_private' THEN scope_id END conversationId,
       key_slug keyId, category, content
     FROM partner_memories
     WHERE partner_id = ? AND status = 'active'
       AND (
         (scope_kind = 'dm' AND scope_id = '*')
         OR (
           scope_kind = 'group_private'
           AND scope_id IN (
             SELECT c.id FROM conversations c
             JOIN conversation_members m ON c.id = m.conversation_id
             WHERE m.partner_id = ? AND c.kind = 'group' AND ${VISIBLE_CONVERSATION_SQL}
           )
         )
       )`,
  ).all(scope.targetId, scope.targetId) as Array<Record<string, unknown>>;
}

function patchGroup(ctx: Context, input: unknown) {
  if (ctx.scope.mode !== 'group') deny();
  const batch = patches.parse(input);
  const conversationId = ctx.scope.targetId;
  checkPath(ctx.stateDir, 'groups', conversationId);
  return withImmediateTransaction(ctx.db, () => {
    const store = new GroupBlackboardStore(ctx.db);
    const normalizedPatches = batch.patches.map((patch) => {
      if (patch.op === 'ADD') return patch;
      const { prefix: _ignored, ...rest } = patch;
      return rest;
    });
    const beforeDigests = activeGroup(ctx);
    const beforeBytes = computeGroupBudgetSummary(beforeDigests).activeBytes;
    const projectedBytes = simulateGroupDigestPatches(ctx.db, conversationId, beforeDigests, normalizedPatches);
    assertGroupHardBudget(beforeBytes, projectedBytes);
    store.applyDigestPatches(conversationId, normalizedPatches);
    const digests = activeGroup(ctx);
    const budget = computeGroupBudgetSummary(digests);
    projectGroupSharedMemoryMarkdown({ stateDir: ctx.stateDir, conversationId, digests });
    const warnings = buildGroupBudgetWarnings(budget);
    return warnings ? { digests, budget, warnings } : { digests, budget };
  });
}

function validateTier(ctx: Context, op: z.infer<typeof opSchema>) {
  if (op.tier === 'dm') {
    if (op.conversationId !== undefined) deny();
    checkPath(ctx.stateDir, 'partners', ctx.scope.targetId);
    return;
  }
  const id = segment.parse(op.conversationId);
  const allowed = ctx.db.prepare(
    `SELECT 1 FROM conversation_members m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.partner_id = ? AND c.id = ? AND c.kind = 'group' AND ${VISIBLE_CONVERSATION_SQL}`,
  ).get(ctx.scope.targetId, id);
  if (!allowed) deny();
  checkPath(ctx.stateDir, 'groups', id, 'partners', ctx.scope.targetId);
}

function patchPartner(ctx: Context, input: unknown, store: PartnerMemoryStore) {
  if (ctx.scope.mode !== 'partner') deny();
  const { ops } = operations.parse(input);
  const partnerId = ctx.scope.targetId;
  return withImmediateTransaction(ctx.db, () => {
    for (const op of ops) {
      validateTier(ctx, op);
      const target = { partnerId, scopeKind: op.tier, scopeId: op.conversationId };
      if (op.op === 'UPSERT') {
        store.upsertMemory({ ...target, keySlug: op.keyId, category: op.category, content: text.parse(op.content) });
      } else {
        const record = store.listActiveMemories(target).find((m) => m.keySlug === op.keyId);
        if (record) store.revokeMemory(record.id);
      }
    }
    for (const conversationId of new Set(ops.map((op) => op.conversationId))) {
      const scopeKind = conversationId ? 'group_private' : 'dm';
      const scopeMemories = store.listActiveMemories({ partnerId, scopeKind, scopeId: conversationId });
      const params = { stateDir: ctx.stateDir, partnerId, memories: scopeMemories };
      if (conversationId) projectPartnerGroupPrivateMemoryMarkdown({ ...params, conversationId });
      else projectPartnerDmMemoryMarkdown(params);
    }
    const memories = activePartner(ctx);
    const budget = computePartnerBudgetSummary(memories);
    const warnings = buildPartnerBudgetWarnings(budget);
    return warnings ? { memories, budget, warnings } : { memories, budget };
  });
}

function readState(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  return z.record(z.string(), z.unknown()).parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function watermark(ctx: Context) {
  const { mode, targetId } = ctx.scope;
  const file = path.join(ctx.stateDir, 'memory-curation-state.json');
  const key = `${mode}:${targetId}`;
  const state = readState(file);
  const prior = z.record(z.string(), z.unknown()).parse(state[key] ?? {});
  const routine = ctx.db.prepare('SELECT created_at FROM routines WHERE id = ?').get(`rtn_mem_${mode}_${targetId}`);
  const since = String(prior.lastReviewedAt ?? routine?.created_at ?? '');
  const sinceId = typeof prior.lastReviewedId === 'string' ? prior.lastReviewedId : '';
  return { file, key, state, prior, since, sinceId };
}

function advance(
  ctx: Context,
  bound: string,
  lastEvidenceId: string,
  hasBacklog: boolean,
  remainingCount: number,
) {
  const { file, key, state, prior, since, sinceId } = watermark(ctx);
  if (bound < since || (bound === since && lastEvidenceId < sinceId)) deny();
  state[key] = {
    ...prior,
    lastReviewedAt: bound,
    lastReviewedId: lastEvidenceId,
    hasBacklog,
    remainingCount,
    consecutiveErrors: 0,
    lastErrorAt: null,
  };
  fs.mkdirSync(ctx.stateDir, { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx' });
  fs.renameSync(tmp, file);
  return {
    advanced: true as const,
    lastReviewedAt: bound,
    lastReviewedId: lastEvidenceId,
    hasBacklog,
    remainingCount,
  };
}

function readActiveState(ctx: Context) {
  if (ctx.scope.mode === 'group') {
    const memories = activeGroup(ctx);
    return { memories, budget: computeGroupBudgetSummary(memories) };
  }
  const memories = activePartner(ctx);
  return { memories, budget: computePartnerBudgetSummary(memories) };
}

export function createMemoryCurationTools(ctx: Context): MemoryCurationToolBridge {
  assertTarget(ctx);
  const partnerStore = ctx.scope.mode === 'partner' ? new PartnerMemoryStore(ctx.db) : undefined;
  let snapshotBound = '';
  let lastEvidenceId = '';
  let hasBacklog = false;
  let remainingCount = 0;
  let batchEvidence: readonly EvidenceRow[] = [];
  let cursor = 0;
  let highWaterOffset = 0;
  let finished = false;

  return {
    readDelta(input = {}) {
      assertTarget(ctx);
      const args = readDeltaInputSchema.parse(input);
      if (args.offset !== undefined && args.offset > highWaterOffset) deny();
      if (!snapshotBound) {
        const wm = watermark(ctx);
        const now = new Date().toISOString();
        const selected = selectEvidenceBatch(ctx.db, ctx.scope, wm.since, wm.sinceId, now);
        batchEvidence = selected.batch;
        snapshotBound = selected.snapshotBound;
        lastEvidenceId = selected.lastEvidenceId;
        hasBacklog = selected.hasBacklog;
        remainingCount = selected.remainingCount;
      }
      const start = args.offset ?? cursor;
      const shouldIncludeMemories = args.includeMemories === true || (start === 0 && args.includeMemories !== false);
      const active = readActiveState(ctx);
      const page = buildDeltaPage({
        allEvidence: batchEvidence,
        memories: shouldIncludeMemories ? active.memories : undefined,
        budget: active.budget,
        snapshotBound,
        lastEvidenceId,
        start,
        limit: Math.min(args.limit, 500),
        maxBytes: Math.max(MIN_DELTA_MAX_BYTES, Math.min(args.maxBytes, MAX_DELTA_MAX_BYTES)),
        includeMemories: args.includeMemories,
        hasBacklog,
        remainingCount,
      });
      cursor = page.nextOffset;
      highWaterOffset = Math.max(highWaterOffset, page.nextOffset);
      return page;
    },
    readActiveMemory() {
      assertTarget(ctx);
      const active = readActiveState(ctx);
      return {
        scope: { mode: ctx.scope.mode, targetId: ctx.scope.targetId },
        memories: active.memories,
        budget: active.budget,
      };
    },
    patchGroupDigests(input) {
      assertTarget(ctx);
      if (finished) deny();
      return patchGroup(ctx, input);
    },
    patchPartnerMemories(input) {
      assertTarget(ctx);
      if (finished || !partnerStore) deny();
      return patchPartner(ctx, input, partnerStore);
    },
    advanceWatermark(input = {}) {
      assertTarget(ctx);
      const args = z.object({ snapshotBound: z.string().optional() }).strict().parse(input);
      if (
        !snapshotBound ||
        highWaterOffset < batchEvidence.length ||
        finished ||
        (args.snapshotBound ?? snapshotBound) !== snapshotBound
      ) {
        deny();
      }
      const result = advance(ctx, snapshotBound, lastEvidenceId, hasBacklog, remainingCount);
      finished = true;
      return result;
    },
  };
}
