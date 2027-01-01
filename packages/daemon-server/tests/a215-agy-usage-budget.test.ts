/**
 * Purpose: Regression tests for A-215 Wave 1 Slice A daemon-server AGY usage budget & CHECKPOINT_STEP_TYPE=23.
 * Context: Verifies 1M working window calibration (512K/840K), AGY_CLI_AUTO_COMPACT_OVERRIDE parsing, and CHECKPOINT_STEP_TYPE=23 tracking.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/a215-agy-usage-budget.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite) and ../src/usage/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_CLAUDE55_WORKING_BUDGET,
  AGY_GEMINI4_WORKING_BUDGET,
  AGY_RAW_1M_CONTEXT_WINDOW,
  calibrateAgyContextWindow,
  parseAgyAutoCompactOverride,
  resolveLiveAgyTurnUsage,
} from '../src/usage/agy-live-usage-fallback.ts';
import {
  CHECKPOINT_STEP_TYPE,
  extractAgyMetadata,
  isAgyCheckpointStepType,
  normalizeAgyStepType,
} from '../src/usage/agy-protobuf.ts';
import {
  readAgyDatabaseUsage,
  readAgyLatestStepSnapshotFromDb,
  readAgyLatestStepUsageFromDb,
} from '../src/usage/agy-usage-reader.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a215-usage-'));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) { bytes.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  bytes.push(Number(v));
  return bytes;
}

function protoVarint(field: number, value: number): Uint8Array {
  return Uint8Array.from([...encodeVarint(field * 8), ...encodeVarint(value)]);
}

function protoBytes(field: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.from([...encodeVarint(field * 8 + 2), ...encodeVarint(payload.length), ...payload]);
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

function buildStepBlob(modelId: number, input: number, cacheRead: number, cacheCreation: number, output: number): Uint8Array {
  const usage = concat(
    protoVarint(1, modelId), protoVarint(2, input), protoVarint(3, output),
    ...(cacheCreation > 0 ? [protoVarint(4, cacheCreation)] : []),
    ...(cacheRead > 0 ? [protoVarint(5, cacheRead)] : []),
  );
  return concat(protoBytes(9, usage), protoBytes(24, protoVarint(1, modelId)));
}

describe('A-215: CHECKPOINT_STEP_TYPE = 23 parsing & background command boundary tracking', () => {
  it('recognizes CHECKPOINT_STEP_TYPE = 23 in agy-protobuf and stops stale pre-compact fallback across background steps', () => {
    const prevCompact = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    try {
      assert.equal(CHECKPOINT_STEP_TYPE, 23);
      assert.equal(normalizeAgyStepType(23), 23);
      assert.equal(normalizeAgyStepType('CHECKPOINT'), 23);
      assert.equal(isAgyCheckpointStepType(23), true);
      assert.equal(isAgyCheckpointStepType('23'), true);
      assert.equal(isAgyCheckpointStepType(17), false);

      const stepBlob = buildStepBlob(1525, 400, 10_000, 0, 200);
      const decoded = extractAgyMetadata(stepBlob, true, { stepType: 23 });
      assert.equal(decoded.stepType, 23);
      assert.equal(decoded.isCheckpoint, true);

      const tmp = makeTempDir();
      const geminiDir = path.join(tmp, 'acc-1', '.gemini');
      const dbPath = path.join(geminiDir, 'antigravity-cli', 'conversations', 'sess-ckpt-1.db');
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB)');
      const stmt = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
      stmt.run(1, 15, buildStepBlob(1525, 2_000, 448_000, 0, 500)); // pre-compact 450K
      stmt.run(2, 23, null); // /compact checkpoint (CHECKPOINT_STEP_TYPE = 23)
      stmt.run(3, 9, null); // trailing background command step with no usage yet
      db.close();

      // Must NOT leak pre-compaction 450K usage across CHECKPOINT_STEP_TYPE=23
      assert.equal(readAgyLatestStepUsageFromDb(dbPath), undefined);
      const snap = readAgyLatestStepSnapshotFromDb(dbPath);
      assert.equal(snap?.checkpointDetected, true);
      assert.equal(snap?.checkpointIdx, 2);
      assert.equal(snap?.latestStepIdx, 3);
      assert.equal(snap?.usage, undefined);

      // resolveLiveAgyTurnUsage trusts post-compact explicitUsage instead of clobbering with pre-compact 450K
      const resolved = resolveLiveAgyTurnUsage({
        harness: 'agy',
        externalSessionId: 'sess-ckpt-1',
        geminiDir,
        modelId: 'gemini-4-hydrogen',
        explicitUsage: { inputTokens: 800, outputTokens: 200, totalContextTokens: 32_000, contextWindow: AGY_RAW_1M_CONTEXT_WINDOW },
        priorContextTokens: 450_000,
      });
      assert.equal(resolved?.totalContextTokens, 32_000);
      assert.equal(resolved?.contextWindow, 512_000);

      // Once a post-checkpoint step with usage lands, it is returned even if followed by a background command
      const db2 = new DatabaseSync(dbPath);
      db2.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(4, 15, buildStepBlob(1525, 900, 31_100, 0, 350));
      db2.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(5, 9, null);
      db2.close();
      const postSnap = readAgyLatestStepSnapshotFromDb(dbPath);
      assert.equal(postSnap?.usage?.totalContextTokens, 32_000);
      assert.equal(postSnap?.usage?.outputTokens, 350);

      // readAgyDatabaseUsage still reads billing records cleanly when step_type column is present
      const records = readAgyDatabaseUsage({ provider: 'agy', scope: 'mbot', accountId: 'acc-1', accountLabel: 'acc-1', filePath: dbPath }, 1_000);
      assert.ok(records && records.length === 2);
    } finally {
      if (prevCompact === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prevCompact;
    }
  });
});

describe('A-215: 1M context window calibration and AGY_CLI_AUTO_COMPACT_OVERRIDE parsing', () => {
  it('calibrates 1_048_576 to 512K/840K by family and honors explicit K/M/numeric overrides', () => {
    const prev = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    try {
      delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      assert.equal(parseAgyAutoCompactOverride('512K'), 512_000);
      assert.equal(parseAgyAutoCompactOverride('840k'), 840_000);
      assert.equal(parseAgyAutoCompactOverride('1M'), 1_000_000);
      assert.equal(parseAgyAutoCompactOverride('0.75m'), 750_000);
      assert.equal(parseAgyAutoCompactOverride('650_000'), 650_000);
      assert.equal(parseAgyAutoCompactOverride('0'), undefined);
      assert.equal(parseAgyAutoCompactOverride('invalid'), undefined);

      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'gemini-4-carbon' }), AGY_GEMINI4_WORKING_BUDGET);
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'gemini-pro-orchestrator' }), AGY_GEMINI4_WORKING_BUDGET);
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'claude-opus-5-5' }), AGY_CLAUDE55_WORKING_BUDGET);
      assert.equal(calibrateAgyContextWindow({ contextWindow: AGY_RAW_1M_CONTEXT_WINDOW, modelId: 'claude-sonnet-5.5' }), AGY_CLAUDE55_WORKING_BUDGET);
      assert.equal(calibrateAgyContextWindow({ contextWindow: 200_000, modelId: 'claude-sonnet-4-5' }), 200_000);

      // Explicit override in K/M/numeric tokens wins
      process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '720K';
      const usage = resolveLiveAgyTurnUsage({
        harness: 'agy',
        modelId: 'gemini-4-hydrogen',
        explicitUsage: { inputTokens: 1000, outputTokens: 250, totalContextTokens: 1000, contextWindow: AGY_RAW_1M_CONTEXT_WINDOW },
      });
      assert.equal(usage?.contextWindow, 720_000);
    } finally {
      if (prev === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prev;
    }
  });
});
