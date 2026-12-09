/**
 * Purpose: Comprehensive backend unit and HTTP integration tests for Track T58 Token Usage Analytics.
 * Context: Verifies AGY protobuf SQLite decoding, Claude JSONL deduplication, incremental scan cache, pricing, and GET /api/usage/summary.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t58-usage-analytics.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:sqlite, node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import {
  UsageAnalyticsService,
  UsageScanCache,
  lookupModelRate,
  parseClaudeJsonlLine,
  priceUsageRecord,
  readAgyDatabaseUsage,
  readClaudeJsonlUsage,
  type RawUsageRecord,
  type UsageSummarySnapshot,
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
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function buildUsageBlob(opts: {
  modelId?: number;
  input?: number;
  output?: number;
  cacheCreation?: number;
  cacheRead?: number;
  reasoning?: number;
  nonReasoningOutput?: number;
  responseId?: string;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (opts.modelId) parts.push(protoVarintField(1, opts.modelId));
  if (opts.input) parts.push(protoVarintField(2, opts.input));
  if (opts.output) parts.push(protoVarintField(3, opts.output));
  if (opts.cacheCreation) parts.push(protoVarintField(4, opts.cacheCreation));
  if (opts.cacheRead) parts.push(protoVarintField(5, opts.cacheRead));
  if (opts.reasoning) parts.push(protoVarintField(9, opts.reasoning));
  if (opts.nonReasoningOutput) parts.push(protoVarintField(10, opts.nonReasoningOutput));
  if (opts.responseId) parts.push(protoStringField(11, opts.responseId));
  return concatBytes(...parts);
}

function buildTimestampBlob(timestampMs: number): Uint8Array {
  const seconds = Math.floor(timestampMs / 1000);
  const nanos = (timestampMs % 1000) * 1_000_000;
  return concatBytes(protoVarintField(1, seconds), protoVarintField(2, nanos));
}

function buildGenMetadataBlob(opts: {
  modelId: number;
  modelName?: string;
  timestampMs: number;
  usage: Uint8Array;
}): Uint8Array {
  const timeWrapper = protoBytesField(4, buildTimestampBlob(opts.timestampMs));
  const innerParts = [
    protoVarintField(3, opts.modelId),
    protoBytesField(4, opts.usage),
    protoBytesField(9, timeWrapper),
  ];
  if (opts.modelName) innerParts.push(protoStringField(19, opts.modelName));
  return protoBytesField(1, concatBytes(...innerParts));
}

function buildStepMetadataBlob(opts: {
  modelId: number;
  modelName?: string;
  timestampMs: number;
  usage: Uint8Array;
}): Uint8Array {
  const modelMsgParts = [protoVarintField(1, opts.modelId)];
  if (opts.modelName) modelMsgParts.push(protoStringField(12, opts.modelName));
  return concatBytes(
    protoBytesField(8, buildTimestampBlob(opts.timestampMs)),
    protoBytesField(9, opts.usage),
    protoBytesField(24, concatBytes(...modelMsgParts)),
  );
}

function createSyntheticAgyDb(dbPath: string, setup: (db: DatabaseSync) => void): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
    db.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
    setup(db);
  } finally {
    db.close();
  }
}

function makeTempWorkspace(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t58-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('T58 Antigravity protobuf SQLite reader', () => {
  it('decodes gen_metadata and steps blobs, maps AGY model IDs, and deduplicates by responseId', (t) => {
    const tmp = makeTempWorkspace(t);
    const dbPath = path.join(tmp, 'conv-agy-1.db');
    const ts1 = Date.UTC(2026, 11, 8, 10, 0, 0);
    const ts2 = Date.UTC(2026, 11, 8, 11, 0, 0);
    const ts3 = Date.UTC(2026, 11, 7, 9, 0, 0);
    const ts4 = Date.UTC(2026, 11, 6, 8, 0, 0);

    createSyntheticAgyDb(dbPath, (db) => {
      const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
      const insertStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');

      // 1532 -> gemini-4-neon (gen_metadata + duplicate step with larger outputTokens)
      insertGen.run(
        1,
        buildGenMetadataBlob({
          modelId: 1532,
          timestampMs: ts1,
          usage: buildUsageBlob({
            modelId: 1532,
            input: 1200,
            cacheRead: 8800,
            cacheCreation: 200,
            output: 400,
            reasoning: 150,
            responseId: 'resp-neon-1',
          }),
        }),
      );
      insertStep.run(
        1,
        buildStepMetadataBlob({
          modelId: 1532,
          timestampMs: ts1,
          usage: buildUsageBlob({
            modelId: 1532,
            input: 1200,
            cacheRead: 8800,
            cacheCreation: 200,
            output: 650,
            reasoning: 250,
            responseId: 'resp-neon-1',
          }),
        }),
      );

      // 1427 -> gemini-4-carbon (steps-only fallback)
      insertStep.run(
        2,
        buildStepMetadataBlob({
          modelId: 1427,
          timestampMs: ts2,
          usage: buildUsageBlob({
            modelId: 1427,
            input: 2000,
            cacheRead: 10000,
            output: 900,
            responseId: 'resp-carbon-2',
          }),
        }),
      );

      // 1525 -> gemini-4-hydrogen
      insertGen.run(
        3,
        buildGenMetadataBlob({
          modelId: 1525,
          timestampMs: ts3,
          usage: buildUsageBlob({
            modelId: 1525,
            input: 500,
            cacheRead: 1500,
            output: 300,
            responseId: 'resp-hydro-3',
          }),
        }),
      );

      // 1026 -> claude-opus-4-6
      insertGen.run(
        4,
        buildGenMetadataBlob({
          modelId: 1026,
          timestampMs: ts4,
          usage: buildUsageBlob({
            modelId: 1026,
            input: 3000,
            cacheRead: 12000,
            cacheCreation: 1000,
            output: 800,
            responseId: 'resp-opus-4',
          }),
        }),
      );
    });

    const records = readAgyDatabaseUsage(
      {
        provider: 'agy',
        scope: 'mbot',
        accountId: 'agy-acc-1',
        accountLabel: 'alice@example.com',
        filePath: dbPath,
      },
      ts1,
    );

    assert.ok(records);
    assert.equal(records.length, 4);
    const byModel = new Map(records.map((r) => [r.model, r]));
    assert.equal(byModel.get('gemini-4-neon')?.outputTokens, 650);
    assert.equal(byModel.get('gemini-4-neon')?.reasoningTokens, 250);
    assert.equal(byModel.get('gemini-4-carbon')?.cacheReadTokens, 10000);
    assert.equal(byModel.get('gemini-4-hydrogen')?.inputTokens, 500);
    assert.equal(byModel.get('claude-opus-4-6')?.cacheCreationTokens, 1000);
  });

  it('gracefully skips corrupt and non-conversation SQLite databases', (t) => {
    const tmp = makeTempWorkspace(t);
    const corruptPath = path.join(tmp, 'corrupt.db');
    fs.writeFileSync(corruptPath, 'not-a-sqlite-db', 'utf8');
    const summaryPath = path.join(tmp, 'conversation_summaries.db');
    const db = new DatabaseSync(summaryPath);
    db.exec('CREATE TABLE summaries (id TEXT)');
    db.close();

    assert.equal(
      readAgyDatabaseUsage(
        { provider: 'agy', scope: 'mbot', accountId: 'a', accountLabel: 'a', filePath: corruptPath },
        Date.now(),
      ),
      null,
    );
    assert.equal(
      readAgyDatabaseUsage(
        { provider: 'agy', scope: 'mbot', accountId: 'a', accountLabel: 'a', filePath: summaryPath },
        Date.now(),
      ),
      null,
    );
  });
});

describe('T58 Claude JSONL reader & pricing engine', () => {
  it('deduplicates streaming chunks by messageId/requestId using max-per-channel and excludes <synthetic>', (t) => {
    const tmp = makeTempWorkspace(t);
    const jsonlPath = path.join(tmp, 'session-claude-1.jsonl');
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T08:00:00.000Z',
        requestId: 'req_1',
        sessionId: 'sess_c1',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 120 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T08:00:02.000Z',
        requestId: 'req_1',
        sessionId: 'sess_c1',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 580 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T08:05:00.000Z',
        requestId: 'req_syn',
        sessionId: 'sess_c1',
        message: {
          id: 'msg_syn',
          model: '<synthetic>',
          usage: { input_tokens: 9999, output_tokens: 9999 },
        },
      }),
    ];
    fs.writeFileSync(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

    const records = readClaudeJsonlUsage({
      provider: 'claude-code',
      scope: 'global',
      accountId: 'claude-local',
      accountLabel: 'Claude Code (本地)',
      filePath: jsonlPath,
    });
    assert.ok(records);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.outputTokens, 580);
    assert.equal(records[0]?.cacheReadTokens, 4000);
    assert.equal(parseClaudeJsonlLine(lines[2]!, { scope: 'global', accountId: 'x', accountLabel: 'x' }, 's').length, 0);
  });

  it('prices built-in Gemini 4 and Claude 4.x models accurately and tracks unpriced tokens honestly', () => {
    assert.ok(lookupModelRate('gemini-4-neon'));
    assert.ok(lookupModelRate('gemini-4-carbon'));
    assert.ok(lookupModelRate('gemini-4-hydrogen'));
    assert.ok(lookupModelRate('gemini-4-argon'));
    assert.ok(lookupModelRate('claude-opus-4-6'));
    assert.ok(lookupModelRate('claude-sonnet-4-6-20260201'));

    const pricedSample: RawUsageRecord = {
      provider: 'agy',
      scope: 'mbot',
      accountId: 'a',
      accountLabel: 'a',
      sessionId: 's',
      timestampMs: Date.UTC(2026, 11, 8, 12, 0, 0),
      model: 'gemini-4-neon',
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 0,
      outputTokens: 100_000,
      reasoningTokens: 0,
      reportedCostUsd: null,
      dedupeKey: null,
    };
    const priced = priceUsageRecord(pricedSample);
    assert.equal(priced.priced, true);
    assert.equal(priced.unpricedTokens, 0);
    // 1M * $2.0 + 1M * $0.2 + 0.1M * $12.0 = $3.40; savings = 1M * ($2.0 - $0.2) = $1.80
    assert.ok(Math.abs(priced.costUsd - 3.4) < 1e-6);
    assert.ok(Math.abs(priced.cacheSavingsUsd - 1.8) < 1e-6);

    const unknown = priceUsageRecord({ ...pricedSample, model: 'custom-unlisted-model-v9' });
    assert.equal(unknown.priced, false);
    assert.equal(unknown.costUsd, 0);
    assert.equal(unknown.unpricedTokens, 2_100_000);
  });
});

describe('T58 incremental scan cache & GET /api/usage/summary HTTP endpoint', () => {
  it('hits cache on unchanged (mtimeMs, size) and invalidates when file changes', (t) => {
    const tmp = makeTempWorkspace(t);
    const jsonlPath = path.join(tmp, 'cached.jsonl');
    const mkLine = (out: number) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-08T10:00:00.000Z',
        requestId: 'req_cache',
        sessionId: 'sess_cache',
        message: { id: 'msg_cache', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: out } },
      });

    fs.writeFileSync(jsonlPath, `${mkLine(50)}\n`, 'utf8');
    const source = {
      provider: 'claude-code' as const,
      scope: 'global' as const,
      accountId: 'claude-local',
      accountLabel: 'Claude Code (本地)',
      filePath: jsonlPath,
    };
    const cache = new UsageScanCache({ stateDir: tmp });

    const first = cache.scan([source]);
    assert.equal(first.stats.rescannedFiles, 1);
    assert.equal(first.stats.cacheHits, 0);
    assert.equal(first.records[0]?.outputTokens, 50);

    const second = cache.scan([source]);
    assert.equal(second.stats.rescannedFiles, 0);
    assert.equal(second.stats.cacheHits, 1);

    // Mutate file size + mtime -> cache invalidates automatically
    fs.writeFileSync(jsonlPath, `${mkLine(250)}\n${mkLine(350)}\n`, 'utf8');
    const third = cache.scan([source]);
    assert.equal(third.stats.rescannedFiles, 1);
    assert.equal(third.stats.cacheHits, 0);
    assert.equal(third.records[0]?.outputTokens, 350);
  });

  it('serves GET /api/usage/summary with window, scope, provider, refresh, streak, heatmap, and breakdowns', async (t) => {
    const tmp = makeTempWorkspace(t);
    const stateDir = path.join(tmp, 'state');
    const agyConvDir = path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acct-01', '.gemini', 'antigravity-cli', 'conversations');
    const agyGlobalDir = path.join(tmp, 'global-agy-conversations');
    const claudeDir = path.join(tmp, 'claude-projects', 'demo-proj');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acct-01', '.gemini'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'engines', 'antigravity', 'accounts', 'agy-acct-01', '.gemini', 'google_accounts.json'),
      JSON.stringify({ active: 'team-lead@mbot.dev' }),
      'utf8',
    );

    const nowMs = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    // MBot-managed AGY usage across today, yesterday, and 2 days ago (3-day streak)
    createSyntheticAgyDb(path.join(agyConvDir, 'conv-mbot-1.db'), (db) => {
      const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
      insertGen.run(
        1,
        buildGenMetadataBlob({
          modelId: 1532,
          timestampMs: nowMs - 2 * hourMs,
          usage: buildUsageBlob({ modelId: 1532, input: 1000, cacheRead: 9000, output: 500, responseId: 'mbot-d0' }),
        }),
      );
      insertGen.run(
        2,
        buildGenMetadataBlob({
          modelId: 1427,
          timestampMs: nowMs - dayMs,
          usage: buildUsageBlob({ modelId: 1427, input: 2000, cacheRead: 8000, output: 1000, responseId: 'mbot-d1' }),
        }),
      );
      insertGen.run(
        3,
        buildGenMetadataBlob({
          modelId: 1525,
          timestampMs: nowMs - 2 * dayMs,
          usage: buildUsageBlob({ modelId: 1525, input: 500, cacheRead: 1500, output: 200, responseId: 'mbot-d2' }),
        }),
      );
    });

    // Global Claude Code usage today
    fs.writeFileSync(
      path.join(claudeDir, 'claude-sess.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(nowMs - hourMs).toISOString(),
        requestId: 'req_live',
        sessionId: 'claude-live-1',
        message: {
          id: 'msg_live',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 1500, cache_read_input_tokens: 8500, cache_creation_input_tokens: 500, output_tokens: 600 },
        },
      })}\n`,
      'utf8',
    );

    const mockFacade = {
      getHealth: () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0, stateDir }),
      listPartners: () => [],
      listConversations: () => [],
      getSettings: () => ({ defaultCwd: tmp }),
      subscribeEvents: () => () => {},
      close: async () => {},
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(mockFacade, {
      port: 0,
      webUiDistDir: false,
      usageSourceRoots: {
        stateDir,
        agyGlobalDirs: [agyGlobalDir],
        claudeGlobalProjectsDir: path.join(tmp, 'claude-projects'),
        disableDiskCache: true,
      },
    });
    const addr = await server.start();
    t.after(() => server.stop());

    // 1. All scope, 30d window
    const resAll = await fetch(`${addr.baseUrl}/api/usage/summary?window=30d&scope=all&provider=all&tz=UTC`);
    assert.equal(resAll.status, 200);
    const bodyAll = (await resAll.json()) as { ok: boolean; data: UsageSummarySnapshot };
    assert.equal(bodyAll.ok, true);
    const snap = bodyAll.data;
    assert.equal(snap.window, '30d');
    assert.equal(snap.resolution, 'day');
    assert.equal(snap.heatmap.length, 140);
    assert.equal(snap.series.length, 30);
    assert.equal(snap.totals.totalTokens, 10500 + 11000 + 2200 + 11100);
    assert.ok(snap.totals.cacheHitRate > 0.75);
    assert.ok(snap.totals.cacheSavingsUsd > 0);
    assert.equal(snap.streak.currentDays, 3);
    assert.equal(snap.streak.longestDays, 3);
    assert.equal(snap.models.length, 4);
    assert.equal(snap.accounts.length, 2);
    assert.equal(snap.accounts.find((a) => a.accountId === 'agy-acct-01')?.label, 'team-lead@mbot.dev');

    // 2. Scope=mbot excludes global Claude Code
    const resMbot = await fetch(`${addr.baseUrl}/api/usage/summary?window=7d&scope=mbot&provider=all&tz=UTC`);
    const bodyMbot = (await resMbot.json()) as { ok: boolean; data: UsageSummarySnapshot };
    assert.equal(bodyMbot.data.totals.totalTokens, 10500 + 11000 + 2200);
    assert.equal(bodyMbot.data.scanStats.cacheHits, 2);

    // 3. 24h hourly + provider=claude-code + refresh=1
    const res24h = await fetch(`${addr.baseUrl}/api/usage/summary?window=24h&scope=all&provider=claude-code&refresh=1&tz=UTC`);
    const body24h = (await res24h.json()) as { ok: boolean; data: UsageSummarySnapshot };
    assert.equal(body24h.data.resolution, 'hour');
    assert.equal(body24h.data.series.length, 24);
    assert.equal(body24h.data.totals.totalTokens, 11100);
    assert.equal(body24h.data.scanStats.rescannedFiles, 2);

    // 4. Direct service sanity on empty dirs
    const emptySvc = new UsageAnalyticsService({
      roots: {
        stateDir: path.join(tmp, 'nonexistent'),
        agyGlobalDirs: [path.join(tmp, 'nope-agy')],
        claudeGlobalProjectsDir: path.join(tmp, 'nope-claude'),
        disableDiskCache: true,
      },
    });
    const emptySnap = emptySvc.getSummary({ window: 'all', scope: 'all', provider: 'all', refresh: false, timeZone: 'UTC' });
    assert.equal(emptySnap.totals.totalTokens, 0);
    assert.equal(emptySnap.heatmap.length, 140);
  });
});
