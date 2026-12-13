/**
 * Purpose: Comprehensive unit and integration tests for Track T132 / A-30 (PartnerMemoryStore, MemoryScribeService, RelayHandoffService).
 * Context: Verifies SQLite lazy DDL without touching db/schema.ts, Byte-0 cache-safe tail injection, rule/LLM memory distillation, and /relay transfer engine.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t132-partner-memory-scribe-and-relay.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:sqlite, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  MemoryScribeService,
  PartnerMemoryStore,
  RELAY_MAX_AFFAIRS,
  RELAY_MAX_MEMORIES,
  RELAY_MAX_RECENT_TURNS,
  RELAY_MAX_USER_NOTE_CHARS,
  RelayHandoffService,
  appendPartnerMemoryToUserPrompt,
  buildRelayTransferPacket,
  extractFallbackMemoryCandidates,
  formatPartnerMemoryTailBlock,
  formatRelayInboundPrompt,
  parseRelaySlashCommand,
  type BlackboardAffairRecord,
  type GroupAffairsSnapshot,
  type PartnerMemoryRecord,
} from '../src/blackboard/index.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function createMemoryDb(): DatabaseSync {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't132-mem-'));
  const db = new DatabaseSync(path.join(dir, 't132.sqlite'));
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

describe('Track T132 / A-30: PartnerMemoryStore & Cache-Safe Tail Injection', () => {
  it('lazily creates partner_memories table, deduplicates identical upserts, and supersedes changed content', () => {
    const db = createMemoryDb();
    const store = new PartnerMemoryStore(db);

    const first = store.upsertMemory({
      partnerId: 'alice',
      workspaceRoot: '/workspace/repo-a',
      category: 'preference',
      keySlug: 'db-engine',
      content: 'Prefer SQLite over Redis for local caches',
      sourceConversationId: 'conv_1',
      confidence: 0.7,
      nowIso: '2026-12-12T01:00:00.000Z',
    });
    assert.equal(first.status, 'active');
    assert.equal(first.workspaceRoot, path.resolve('/workspace/repo-a'));

    // Identical content refreshes existing row rather than duplicating
    const refreshed = store.upsertMemory({
      partnerId: 'alice',
      workspaceRoot: '/workspace/repo-a',
      category: 'preference',
      keySlug: 'db-engine',
      content: 'Prefer SQLite over Redis for local caches',
      sourceConversationId: 'conv_2',
      confidence: 0.9,
      nowIso: '2026-12-12T02:00:00.000Z',
    });
    assert.equal(refreshed.id, first.id);
    assert.equal(refreshed.confidence, 0.9);
    assert.equal(refreshed.sourceConversationId, 'conv_2');

    // Changed content for same (partnerId, workspaceRoot, keySlug) supersedes old active row
    const updated = store.upsertMemory({
      partnerId: 'alice',
      workspaceRoot: '/workspace/repo-a',
      category: 'preference',
      keySlug: 'db-engine',
      content: 'Use node:sqlite DatabaseSync with WAL mode',
      confidence: 0.95,
      nowIso: '2026-12-12T03:00:00.000Z',
    });
    assert.notEqual(updated.id, first.id);
    assert.equal(store.getById(first.id)?.status, 'superseded');
    const active = store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/repo-a' });
    assert.equal(active.length, 1);
    assert.equal(active[0]?.id, updated.id);
  });

  it('scopes active memories by partnerId + workspaceRoot + global (*), orders updatedAt DESC, and supports revoke/supersede/prune', () => {
    const db = createMemoryDb();
    const store = new PartnerMemoryStore(db);

    const g1 = store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '*', category: 'workflow', keySlug: 'global-lint',
      content: 'Always run typecheck after edits', nowIso: '2026-12-12T01:00:00.000Z',
    });
    const a1 = store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '/workspace/alpha', category: 'decision', keySlug: 'alpha-api',
      content: 'Alpha uses REST JSON', nowIso: '2026-12-12T02:00:00.000Z',
    });
    store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '/workspace/beta', category: 'fact', keySlug: 'beta-port',
      content: 'Beta runs on 4040', nowIso: '2026-12-12T03:00:00.000Z',
    });
    store.upsertMemory({
      partnerId: 'bob', workspaceRoot: '/workspace/alpha', category: 'preference', keySlug: 'bob-style',
      content: 'Bob prefers concise replies', nowIso: '2026-12-12T04:00:00.000Z',
    });

    const alphaAlice = store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/alpha' });
    assert.deepEqual(alphaAlice.map((m) => m.id), [a1.id, g1.id]);

    const onlyWorkflow = store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/alpha', category: 'workflow' });
    assert.deepEqual(onlyWorkflow.map((m) => m.id), [g1.id]);

    // Revoke & explicit supersede
    const revoked = store.revokeMemory(g1.id);
    assert.equal(revoked?.status, 'revoked');
    const replaced = store.supersedeMemory(a1.id, {
      partnerId: 'alice', workspaceRoot: '/workspace/alpha', category: 'decision', keySlug: 'alpha-api-v2',
      content: 'Alpha migrated to streaming JSON', nowIso: '2026-12-12T05:00:00.000Z',
    });
    assert.equal(store.getById(a1.id)?.status, 'superseded');
    assert.deepEqual(
      store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/alpha' }).map((m) => m.id),
      [replaced.id],
    );

    // Prune excess active memories
    for (let i = 0; i < 6; i += 1) {
      store.upsertMemory({
        partnerId: 'alice', workspaceRoot: '/workspace/alpha', category: 'fact',
        keySlug: `fact-${i}`, content: `Fact number ${i}`,
        nowIso: `2026-12-12T06:0${i}:00.000Z`,
      });
    }
    const pruned = store.pruneExcessMemories('alice', '/workspace/alpha', 3);
    assert.equal(pruned, 4);
    assert.equal(store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/alpha' }).length, 3);
  });

  it('appends <partner_companion_memory> strictly at user prompt tail and preserves empty prompts unchanged', () => {
    const prompt = 'Refactor the parser module cleanly.';
    assert.equal(appendPartnerMemoryToUserPrompt(prompt, []), prompt);
    assert.equal(formatPartnerMemoryTailBlock([]), '');

    const sampleMemories: PartnerMemoryRecord[] = [
      {
        id: 'pmem_1', partnerId: 'alice', workspaceRoot: '*', category: 'preference',
        keySlug: 'no-enum', content: 'Never use TypeScript enum syntax',
        sourceConversationId: null, confidence: 0.9, status: 'active',
        createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
      },
      {
        id: 'pmem_2', partnerId: 'alice', workspaceRoot: '*', category: 'workflow',
        keySlug: 'run-tests', content: 'Always verify with node --test after edits',
        sourceConversationId: null, confidence: 0.85, status: 'active',
        createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
      },
    ];

    const injected = appendPartnerMemoryToUserPrompt(prompt, sampleMemories);
    assert.ok(injected.startsWith(prompt), 'Byte-0 prefix of user prompt must remain untouched');
    assert.ok(injected.endsWith('</partner_companion_memory>'));
    assert.ok(injected.includes('[preference/no-enum] Never use TypeScript enum syntax'));

    const tightlyCapped = formatPartnerMemoryTailBlock(sampleMemories, 120);
    assert.ok(tightlyCapped.length <= 120);
    assert.ok(tightlyCapped.startsWith('<partner_companion_memory>'));
    assert.ok(tightlyCapped.endsWith('</partner_companion_memory>'));
  });
});

describe('Track T132 / A-30: MemoryScribeService', () => {
  it('extracts deterministic fallback preferences/constraints in English and Chinese when runner is absent', async () => {
    const db = createMemoryDb();
    const store = new PartnerMemoryStore(db);
    const scribe = new MemoryScribeService({ store });

    const turnText = [
      'Prefer node:sqlite over external database servers.',
      'Always run typecheck before finishing a task.',
      '约定：不要使用任何外部构建缓存。',
      '必须保持单文件不超过 500 行。',
      'Just a normal status question.',
    ].join('\n');

    const extracted = extractFallbackMemoryCandidates({
      partnerId: 'alice', conversationId: 'conv_fb', workspaceRoot: '/workspace/app',
      userMessage: turnText, assistantReply: 'Understood.',
    });
    assert.equal(extracted.length, 4);

    const res = await scribe.distillAndPersistTurn({
      partnerId: 'alice', conversationId: 'conv_fb', workspaceRoot: '/workspace/app',
      userMessage: turnText, assistantReply: 'Understood.',
    });
    assert.equal(res.source, 'fallback');
    assert.equal(res.written.length, 4);
    assert.equal(store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/app' }).length, 4);
  });

  it('uses LLM runner JSON output, filters low-confidence/noisy items, caps per turn, and falls back on runner error', async () => {
    const db = createMemoryDb();
    const store = new PartnerMemoryStore(db);

    const scribe = new MemoryScribeService({
      store,
      maxWritesPerTurn: 2,
      maxActiveMemories: 3,
      runner: async () => '```json\n' + JSON.stringify([
        { category: 'preference', keySlug: 'low-conf', content: 'Weak guess', confidence: 0.3 },
        { category: 'preference', keySlug: 'empty-noise', content: '...', confidence: 0.95 },
        { category: 'decision', keySlug: 'arch-1', content: 'Use append-only tail prompt injection', confidence: 0.92 },
        { category: 'workflow', keySlug: 'wf-1', content: 'Run audit-arch after every patch', confidence: 0.88 },
        { category: 'fact', keySlug: 'fact-extra', content: 'Third valid item capped by maxWritesPerTurn', confidence: 0.7 },
      ]) + '\n```',
    });

    const llmRes = await scribe.distillAndPersistTurn({
      partnerId: 'alice', conversationId: 'conv_llm', workspaceRoot: '/workspace/app',
      userMessage: 'Let us adopt append-only tail injection.', assistantReply: 'Done.',
    });
    assert.equal(llmRes.source, 'llm');
    assert.equal(llmRes.written.length, 2);
    assert.equal(llmRes.skippedCount, 3);
    assert.deepEqual(llmRes.written.map((m) => m.keySlug), ['arch-1', 'wf-1']);

    // Runner error falls back safely to deterministic extraction
    const failingScribe = new MemoryScribeService({
      store,
      runner: async () => { throw new Error('LLM timeout'); },
    });
    const fbRes = await failingScribe.distillAndPersistTurn({
      partnerId: 'alice', conversationId: 'conv_err', workspaceRoot: '/workspace/app',
      userMessage: 'Never commit hardcoded credentials to git.', assistantReply: 'Ack.',
    });
    assert.equal(fbRes.source, 'fallback');
    assert.equal(fbRes.written.length, 1);

    // Valid empty JSON array abstains cleanly without triggering fallback
    const abstainingScribe = new MemoryScribeService({
      store,
      runner: async () => '[]',
    });
    const abstainRes = await abstainingScribe.distillAndPersistTurn({
      partnerId: 'alice', conversationId: 'conv_empty', workspaceRoot: '/workspace/app',
      userMessage: 'Always verify carefully.', assistantReply: 'Sure.',
    });
    assert.equal(abstainRes.source, 'llm');
    assert.equal(abstainRes.written.length, 0);
  });
});

describe('Track T132 / A-30: RelayHandoffService & /relay Parser', () => {
  it('parses /relay @partnerId and /relay conv_<id> commands and rejects invalid or empty targets', () => {
    assert.deepEqual(parseRelaySlashCommand('/relay @alice continue auth work'), {
      targetPartnerId: 'alice', note: 'continue auth work',
    });
    assert.deepEqual(parseRelaySlashCommand('  /relay @lead-code  '), {
      targetPartnerId: 'lead-code', note: '',
    });
    assert.deepEqual(parseRelaySlashCommand('/relay conv_1234-abc check tests\nline 2'), {
      targetConversationId: 'conv_1234-abc', note: 'check tests\nline 2',
    });

    assert.equal(parseRelaySlashCommand('hello /relay @alice'), null);
    assert.equal(parseRelaySlashCommand('/relayout @alice'), null);
    assert.equal(parseRelaySlashCommand('/relay'), null);
    assert.equal(parseRelaySlashCommand('/relay   '), null);
    assert.equal(parseRelaySlashCommand('/relay @'), null);
    assert.equal(parseRelaySlashCommand('/relay conv_'), null);
    assert.equal(parseRelaySlashCommand('/relay plain-text'), null);
  });

  it('builds bounded RelayTransferPacket, formats <relay_handoff> XML, and executes relay via sink', async () => {
    const db = createMemoryDb();
    const store = new PartnerMemoryStore(db);
    store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '/workspace/repo-x', category: 'preference',
      keySlug: 'strict-esm', content: 'Always use Node ESM .ts imports',
    });
    store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '*', category: 'workflow',
      keySlug: 'verify-tests', content: 'Run unit tests before handoff',
    });

    const affairs: GroupAffairsSnapshot = {
      inProgress: [{
        id: 'aff_1', conversationId: 'conv_src', affairKey: 'A-30', status: 'in_progress',
        title: 'Partner companion memory + /relay', outcome: null, owner: 'lead',
        assignee: 'alice', workflowRunId: null, stage: 'impl', dependsOn: [],
        fromEntries: ['E-1'], files: [], revision: 2, verdict: 'pending',
        deliverables: [], evidence: [], updatedAt: '2026-12-12T00:00:00.000Z', createdAt: '2026-12-12T00:00:00.000Z',
      } satisfies BlackboardAffairRecord],
      awaitingVerify: [], todo: [], done: [],
    };

    const bigTurns = Array.from({ length: 10 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      actor: idx % 2 === 0 ? 'user' : 'bob',
      content: `Turn ${idx}: ` + 'x'.repeat(1_000),
      rawMessageId: `msg_${idx}`,
    }));

    const packet = buildRelayTransferPacket({
      sourceConversationId: 'conv_src',
      sourceTitle: 'Source Session',
      sourceWorkspaceRoot: '/workspace/repo-x',
      targetPartnerId: 'alice',
      userNote: 'n'.repeat(1_200),
      carriedAffairs: Array.from({ length: 15 }, (_, i) => `Affair ${i}`),
      carriedMemories: Array.from({ length: 20 }, (_, i) => `Memory ${i}`),
      recentTurns: bigTurns,
    });
    assert.equal(packet.version, 1);
    assert.ok(packet.userNote.length <= RELAY_MAX_USER_NOTE_CHARS);
    assert.ok(packet.carriedAffairs.length <= RELAY_MAX_AFFAIRS);
    assert.ok(packet.carriedMemories.length <= RELAY_MAX_MEMORIES);
    assert.ok(packet.recentTurns.length <= RELAY_MAX_RECENT_TURNS);

    const relayService = new RelayHandoffService({ memoryStore: store });
    let capturedPrompt = '';
    const result = await relayService.executeRelay(
      {
        rawCommandText: '/relay @alice Take over A-30 verification',
        sourceConversationId: 'conv_src',
        sourceTitle: 'Main Dev Room',
        sourceWorkspaceRoot: '/workspace/repo-x',
        affairs,
        recentTurns: [{ role: 'user', actor: 'user', content: 'Please hand this to Alice', rawMessageId: 'm1' }],
      },
      async (pkt, prompt) => {
        capturedPrompt = prompt;
        return { deliveredTo: pkt.targetPartnerId ?? pkt.targetConversationId, relayId: pkt.relayId };
      },
    );

    assert.equal(result.packet.targetPartnerId, 'alice');
    assert.equal(result.packet.userNote, 'Take over A-30 verification');
    assert.equal(result.packet.carriedAffairs.length, 1);
    assert.equal(result.packet.carriedMemories.length, 2);
    assert.equal(result.delivery.deliveredTo, 'alice');
    assert.ok(capturedPrompt.startsWith('<relay_handoff version="1"'));
    assert.ok(capturedPrompt.includes('## Partner Companion Memories'));
    assert.ok(capturedPrompt.includes('[preference/strict-esm] Always use Node ESM .ts imports'));
    assert.ok(capturedPrompt.endsWith('</relay_handoff>'));

    const formatted = formatRelayInboundPrompt(result.packet);
    assert.equal(formatted, capturedPrompt);
  });
});
