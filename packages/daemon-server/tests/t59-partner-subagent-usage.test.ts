/**
 * Purpose: Comprehensive backend verification suite for Track T59 Partner & Subagent Token Usage attribution.
 * Context: Verifies SQLite direct/epoch/companion/managed_harness_runs links, multi-hop AGY conversation_summaries.db parent walking, Claude subagent transcripts, and UsageAnalyticsService integration.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t59-partner-subagent-usage.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:sqlite, node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  COMPANION_PARTNER_ID,
  UNASSIGNED_PARTNER_ID,
  UNASSIGNED_PARTNER_NAME,
  UsageAnalyticsService,
  buildPartnerAttributionIndex,
} from '../src/usage/index.ts';

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return bytes;
}

function protoVarintField(fieldNumber: number, value: number): Uint8Array {
  return Uint8Array.from([...encodeVarint(fieldNumber * 8), ...encodeVarint(value)]);
}

function protoBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.from([...encodeVarint(fieldNumber * 8 + 2), ...encodeVarint(payload.length), ...payload]);
}

function protoStringField(fieldNumber: number, text: string): Uint8Array {
  return protoBytesField(fieldNumber, new TextEncoder().encode(text));
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function writeAgyConversationDb(
  filePath: string,
  opts: {
    modelId: number;
    modelName: string;
    input: number;
    cacheRead: number;
    output: number;
    timestampMs: number;
    responseId: string;
  },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const usageBlob = concatBytes(
    protoVarintField(1, opts.modelId),
    protoVarintField(2, opts.input),
    protoVarintField(3, opts.output),
    protoVarintField(5, opts.cacheRead),
    protoStringField(11, opts.responseId),
  );
  const tsBlob = concatBytes(
    protoVarintField(1, Math.floor(opts.timestampMs / 1000)),
    protoVarintField(2, (opts.timestampMs % 1000) * 1_000_000),
  );
  const timeWrapper = protoBytesField(4, tsBlob);
  const metaBlob = protoBytesField(
    1,
    concatBytes(
      protoVarintField(3, opts.modelId),
      protoBytesField(4, usageBlob),
      protoBytesField(9, timeWrapper),
      protoStringField(19, opts.modelName),
    ),
  );
  const db = new DatabaseSync(filePath);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, metaBlob);
  db.close();
}

function seedDaemonSqlite(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE partners (partner_id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE partner_thread_sessions (scope_key TEXT PRIMARY KEY, partner_id TEXT NOT NULL, external_session_id TEXT);
    CREATE TABLE session_epochs (id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, external_session_id TEXT);
    CREATE TABLE managed_harness_runs (run_id TEXT PRIMARY KEY, parent_partner_id TEXT NOT NULL, external_session_id TEXT, role TEXT NOT NULL, title TEXT NOT NULL);
    CREATE TABLE companion_sessions (conversation_id TEXT PRIMARY KEY, external_session_id TEXT);
  `);
  db.prepare('INSERT INTO partners (partner_id, name) VALUES (?, ?)').run('lead-orchestrator', 'Lead Orchestrator');
  db.prepare('INSERT INTO partners (partner_id, name) VALUES (?, ?)').run('mtcode', 'MTCode Engineer');
  db.prepare('INSERT INTO partner_thread_sessions (scope_key, partner_id, external_session_id) VALUES (?, ?, ?)').run(
    'conv-1::lead',
    'lead-orchestrator',
    'agy-root-lead',
  );
  db.prepare('INSERT INTO partner_thread_sessions (scope_key, partner_id, external_session_id) VALUES (?, ?, ?)').run(
    'conv-2::mtcode',
    'mtcode',
    'claude-parent-mtcode',
  );
  db.prepare('INSERT INTO session_epochs (id, partner_id, external_session_id) VALUES (?, ?, ?)').run(
    'ep-1',
    'lead-orchestrator',
    'agy-epoch-lead',
  );
  db.prepare('INSERT INTO managed_harness_runs (run_id, parent_partner_id, external_session_id, role, title) VALUES (?, ?, ?, ?, ?)').run(
    'run-1',
    'lead-orchestrator',
    'claude-managed-child',
    'spawn_harness',
    'Managed Backend Worker',
  );
  db.prepare('INSERT INTO companion_sessions (conversation_id, external_session_id) VALUES (?, ?)').run(
    'conv-1',
    'agy-companion-1',
  );
  db.close();
}

function seedAgySummaryDb(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, agent_name, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?)',
  );
  insert.run('agy-root-lead', 'lead-orchestrator', '', 0);
  insert.run('agy-sub-scout', 'lo-scout', 'agy-root-lead', 1);
  insert.run('agy-sub-impl', 'lo-implementer', 'agy-sub-scout', 2);
  insert.run('agy-epoch-lead', 'lead-orchestrator', '', 0);
  insert.run('agy-sub-verifier', 'lo-verifier', 'agy-epoch-lead', 1);
  insert.run('agy-historical-mtcode', 'mtcode', '', 0);
  // Cycle guard case: A -> B -> A should not infinite-loop and should safely fall back to unassigned.
  insert.run('agy-cycle-a', 'lo-cycle', 'agy-cycle-b', 1);
  insert.run('agy-cycle-b', 'lo-cycle', 'agy-cycle-a', 1);
  db.close();
}

function writeClaudeJsonl(filePath: string, lines: readonly Record<string, unknown>[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

describe('T59 Partner & Subagent Token Usage attribution', () => {
  it('attributes AGY direct/epoch/multi-hop native subagents, Broker managed runs, Claude subagents, companion, and unassigned sessions', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t59-usage-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const stateDir = path.join(tmpDir, 'state');
    const daemonDbPath = path.join(stateDir, 'daemon.sqlite');
    const agyAccDir = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini', 'antigravity-cli');
    const agyConvDir = path.join(agyAccDir, 'conversations');
    const agyGlobalDir = path.join(tmpDir, 'global-agy', 'conversations');
    const claudeProjectsDir = path.join(tmpDir, 'claude-projects');

    seedDaemonSqlite(daemonDbPath);
    seedAgySummaryDb(path.join(agyAccDir, 'conversation_summaries.db'));

    const ts = Date.parse('2026-12-08T10:00:00.000Z');
    // 1. Lead Orchestrator direct (partner_thread_sessions): 1000 in + 4000 cacheRead + 500 out = 5500
    writeAgyConversationDb(path.join(agyConvDir, 'agy-root-lead.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 1000, cacheRead: 4000, output: 500, timestampMs: ts, responseId: 'r-root',
    });
    // 2. Lead Orchestrator epoch direct (session_epochs): 500 in + 0 cache + 500 out = 1000
    writeAgyConversationDb(path.join(agyConvDir, 'agy-epoch-lead.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 500, cacheRead: 0, output: 500, timestampMs: ts + 1000, responseId: 'r-epoch',
    });
    // 3. AGY depth-1 subagent lo-scout -> agy-root-lead: 2000 in + 8000 cacheRead + 1000 out = 11000
    writeAgyConversationDb(path.join(agyConvDir, 'agy-sub-scout.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 2000, cacheRead: 8000, output: 1000, timestampMs: ts + 2000, responseId: 'r-scout',
    });
    // 4. AGY depth-2 multi-hop subagent lo-implementer -> agy-sub-scout -> agy-root-lead: 4000 in + 16000 cacheRead + 2000 out = 22000
    writeAgyConversationDb(path.join(agyConvDir, 'agy-sub-impl.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 4000, cacheRead: 16000, output: 2000, timestampMs: ts + 3000, responseId: 'r-impl',
    });
    // 5. AGY depth-1 subagent lo-verifier -> agy-epoch-lead (epoch): 1000 in + 2000 cacheRead + 500 out = 3500
    writeAgyConversationDb(path.join(agyConvDir, 'agy-sub-verifier.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 1000, cacheRead: 2000, output: 500, timestampMs: ts + 4000, responseId: 'r-ver',
    });
    // 6. Historical AGY MBot session (not in SQLite, attributed via conversation_summaries.agent_name = 'mtcode'): 1200 total
    writeAgyConversationDb(path.join(agyConvDir, 'agy-historical-mtcode.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 1000, cacheRead: 0, output: 200, timestampMs: ts + 5000, responseId: 'r-hist',
    });
    // 7. Companion session: 800 total
    writeAgyConversationDb(path.join(agyConvDir, 'agy-companion-1.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 600, cacheRead: 0, output: 200, timestampMs: ts + 6000, responseId: 'r-comp',
    });
    // 8. Global CLI session outside MBot -> __unassigned__: 3000 total
    writeAgyConversationDb(path.join(agyGlobalDir, 'agy-external-99.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 2500, cacheRead: 0, output: 500, timestampMs: ts + 7000, responseId: 'r-ext',
    });
    // 9. Cyclic AGY summary -> safely terminates and lands in __unassigned__: 400 total
    writeAgyConversationDb(path.join(agyConvDir, 'agy-cycle-a.db'), {
      modelId: 1030, modelName: 'gemini-4-neon', input: 300, cacheRead: 0, output: 100, timestampMs: ts + 8000, responseId: 'r-cyc',
    });

    // 10. Broker managed_harness_runs Claude child -> parent_partner_id = lead-orchestrator, kind='managed', role='spawn_harness': 5000 total
    writeClaudeJsonl(path.join(claudeProjectsDir, 'proj', 'claude-managed-child.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'claude-managed-child',
        requestId: 'req-m1',
        timestamp: '2026-12-08T10:10:00.000Z',
        message: {
          id: 'msg-m1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 1000, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500, output_tokens: 500 },
        },
      },
    ]);

    // 11. Claude direct session for mtcode + Claude native subagent under */subagents/*.jsonl
    writeClaudeJsonl(path.join(claudeProjectsDir, 'proj', 'claude-parent-mtcode.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'claude-parent-mtcode',
        requestId: 'req-c1',
        timestamp: '2026-12-08T10:12:00.000Z',
        message: {
          id: 'msg-c1',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 800, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 200 },
        },
      },
    ]);
    writeClaudeJsonl(path.join(claudeProjectsDir, 'proj', 'claude-parent-mtcode', 'subagents', 'agent-explore.jsonl'), [
      {
        type: 'assistant',
        sessionId: 'claude-parent-mtcode',
        requestId: 'req-csub1',
        timestamp: '2026-12-08T10:13:00.000Z',
        message: {
          id: 'msg-csub1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 500 },
        },
      },
    ]);

    const service = new UsageAnalyticsService({
      roots: {
        stateDir,
        agyGlobalDirs: [agyGlobalDir],
        claudeGlobalProjectsDir: claudeProjectsDir,
        disableDiskCache: true,
      },
    });

    const summary = service.getSummary({
      window: '30d',
      scope: 'all',
      provider: 'all',
      refresh: false,
      timeZone: 'UTC',
      nowMs: Date.parse('2026-12-08T12:00:00.000Z'),
    });

    // Verify Lead Orchestrator totals:
    // direct = 5500 (root) + 1000 (epoch) = 6500 (2 sessions)
    // subagents = 22000 (lo-implementer) + 11000 (lo-scout) + 5000 (spawn_harness managed) + 3500 (lo-verifier) = 41500 (4 sessions)
    // total = 48000 (6 sessions)
    const lead = summary.partners.find((p) => p.partnerId === 'lead-orchestrator');
    assert.ok(lead, 'Expected lead-orchestrator row');
    assert.equal(lead.partnerName, 'Lead Orchestrator');
    assert.equal(lead.directTokens, 6500);
    assert.equal(lead.directSessions, 2);
    assert.equal(lead.subagentTokens, 41500);
    assert.equal(lead.subagentSessions, 4);
    assert.equal(lead.totalTokens, 48000);
    assert.equal(lead.sessions, 6);
    assert.ok(Math.abs(lead.subagentTokenShare - 41500 / 48000) < 1e-6);
    assert.deepEqual(
      lead.subagents.map((s) => ({ role: s.role, kind: s.kind, totalTokens: s.totalTokens })),
      [
        { role: 'lo-implementer', kind: 'native', totalTokens: 22000 },
        { role: 'lo-scout', kind: 'native', totalTokens: 11000 },
        { role: 'spawn_harness', kind: 'managed', totalTokens: 5000 },
        { role: 'lo-verifier', kind: 'native', totalTokens: 3500 },
      ],
    );

    // Verify MTCode Engineer:
    // direct = 1200 (historical AGY) + 2000 (Claude parent) = 3200 (2 sessions)
    // subagent = 3000 (Claude native agent-explore) (1 session)
    const mtcode = summary.partners.find((p) => p.partnerId === 'mtcode');
    assert.ok(mtcode, 'Expected mtcode row');
    assert.equal(mtcode.partnerName, 'MTCode Engineer');
    assert.equal(mtcode.directTokens, 3200);
    assert.equal(mtcode.directSessions, 2);
    assert.equal(mtcode.subagentTokens, 3000);
    assert.equal(mtcode.subagentSessions, 1);
    assert.equal(mtcode.subagents.length, 1);
    assert.equal(mtcode.subagents[0]?.kind, 'native');
    assert.equal(mtcode.subagents[0]?.role, 'agent-explore');

    // Verify Companion Distiller
    const companion = summary.partners.find((p) => p.partnerId === COMPANION_PARTNER_ID);
    assert.ok(companion, 'Expected companion_distiller row');
    assert.equal(companion.directTokens, 800);
    assert.equal(companion.subagentTokens, 0);

    // Verify Unassigned global + cyclic sessions (3000 direct + 400 cycle subagent = 3400)
    const unassigned = summary.partners.find((p) => p.partnerId === UNASSIGNED_PARTNER_ID);
    assert.ok(unassigned, 'Expected __unassigned__ row');
    assert.equal(unassigned.partnerName, UNASSIGNED_PARTNER_NAME);
    assert.equal(unassigned.isUnassigned, true);
    assert.equal(unassigned.totalTokens, 3400);

    // Verify global subagentTotals match sum of direct + subagent
    assert.equal(summary.subagentTotals.directTokens + summary.subagentTotals.subagentTokens, summary.totals.totalTokens);
    assert.equal(summary.subagentTotals.directTokens, 6500 + 3200 + 800 + 3000);
    assert.equal(summary.subagentTotals.subagentTokens, 41500 + 3000 + 400);
    assert.ok(summary.subagentTotals.subagentTokenShare > 0.75);

    // Second call hits file scan cache but re-reads fresh SQLite attribution (e.g. newly renamed partner)
    const db = new DatabaseSync(daemonDbPath);
    db.prepare('UPDATE partners SET name = ? WHERE partner_id = ?').run('Lead Architect Renamed', 'lead-orchestrator');
    db.close();
    const cachedSummary = service.getSummary({
      window: '30d',
      scope: 'all',
      provider: 'all',
      refresh: false,
      timeZone: 'UTC',
      nowMs: Date.parse('2026-12-08T12:00:00.000Z'),
    });
    assert.ok(cachedSummary.scanStats.cacheHits > 0, 'Expected scan cache hits on second call');
    assert.equal(
      cachedSummary.partners.find((p) => p.partnerId === 'lead-orchestrator')?.partnerName,
      'Lead Architect Renamed',
    );
  });

  it('gracefully handles missing daemon.sqlite and missing conversation_summaries.db without throwing', () => {
    const index = buildPartnerAttributionIndex({
      stateDir: path.join(os.tmpdir(), 'non-existent-mbot-t59-dir'),
      agyGlobalDirs: [],
    });
    const resolved = index.resolve({
      provider: 'agy',
      scope: 'global',
      accountId: 'local',
      accountLabel: 'Local',
      sessionId: 'unknown-session',
      timestampMs: Date.now(),
      model: 'gemini-4-neon',
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 50,
      reasoningTokens: 0,
      reportedCostUsd: null,
      dedupeKey: null,
    });
    assert.equal(resolved.partnerId, UNASSIGNED_PARTNER_ID);
    assert.equal(resolved.partnerName, UNASSIGNED_PARTNER_NAME);
    assert.equal(resolved.isUnassigned, true);
    assert.equal(resolved.isSubagent, false);
  });
});
