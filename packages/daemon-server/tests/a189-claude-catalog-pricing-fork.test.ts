/**
 * Purpose: Regression tests for A-189 Wave 1B daemon-server Claude Code updates.
 * Context: Verifies CC 5.6 catalog + cached list retention, LF-only probe/usage parsing, fast 2x pricing, native fork wake skipping & title extraction, fastMode threading, and P2 network-change recycling.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/a189-claude-catalog-pricing-fork.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { PartnerManifestSchema, createDefaultBuiltInArtifact, type HarnessAdapter, type HarnessSessionHandle, type OpenPartnerSessionRequest } from '@multiagent/agent-bridge';
import {
  EngineService,
  PartnerSessionPool,
  buildClaudeCatalogModels,
  lookupModelRate,
  priceUsageRecord,
  probeClaudeCatalogViaCli,
  type CatalogModelEntry,
} from '../src/index.ts';
import { PartnerRegistryManager } from '../src/orchestrator/partner-registry.ts';
import { extractClaudeTranscriptTitle, tryNativeClaudeFork } from '../src/orchestrator/claude-native-fork.ts';
import { readClaudeJsonlUsage } from '../src/usage/claude-usage-reader.ts';
import { lookupFastModeMultiplier } from '../src/usage/usage-pricing.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { buildScopeSessionRequest } from '../src/orchestrator/session-lease-helper.ts';
import { mergeConversationRuntimeConfig, resolveRuntimeUpdatePlan } from '../src/orchestrator/conversation-runtime-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a189-daemon-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const binDir = path.join(root, 'bin');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "2.1.400"\n', { mode: 0o755 });
  return { root, stateDir, binDir, partnersRootDir };
}

describe('A-189 P0: Canonical CC 5.6 catalog, LF-only CLI probe, & cached model retention', () => {
  it('exposes Opus 5.6, Sonnet 5.6, Haiku 5.5/4.5 with default effort & supportsFastMode metadata', () => {
    const models = buildClaudeCatalogModels(true);
    const byId = new Map(models.map((m) => [m.id, m]));

    const opus56 = byId.get('claude-opus-5-6');
    assert.ok(opus56);
    assert.equal(opus56.contextWindow, 1_000_000);
    assert.equal(opus56.maxOutputTokens, 128_000);
    assert.deepEqual(opus56.effortLevels, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(opus56.defaultEffort, 'high');
    assert.equal(opus56.supportsFastMode, true);

    const sonnet56 = byId.get('claude-sonnet-5-6');
    assert.ok(sonnet56);
    assert.equal(sonnet56.contextWindow, 1_000_000);
    assert.equal(sonnet56.maxOutputTokens, 128_000);
    assert.deepEqual(sonnet56.effortLevels, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(sonnet56.defaultEffort, 'high');
    assert.equal(sonnet56.supportsFastMode, false);

    const haiku55 = byId.get('claude-haiku-5-5');
    const haiku45 = byId.get('claude-haiku-4-5');
    assert.deepEqual(haiku55?.effortLevels, ['default', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(haiku45?.effortLevels, ['default', 'low', 'medium', 'high', 'max']);
  });

  it('retains cached Claude model list when subsequent CLI probe returns signed-out/incomplete/empty and handles U+2028 in probe', async () => {
    const sb = makeSandbox();
    const fakeClaude = path.join(sb.binDir, 'claude-u2028');
    fs.writeFileSync(
      fakeClaude,
      [
        '#!/usr/bin/env node',
        'const { createInterface } = require("node:readline");',
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.type === "control_request" && req.request?.subtype === "initialize") {',
        '    process.stdout.write(JSON.stringify({',
        '      type: "control_response",',
        '      response: {',
        '        subtype: "success",',
        '        request_id: req.request_id,',
        '        response: {',
        '          models: [{ value: "claude-opus-5-6", displayName: "Opus 5.6", description: "Line\\u2028Break\\u2029Safe", supportedEffortLevels: ["default", "high"], supportsFastMode: true }]',
        '        }',
        '      }',
        '    }) + "\\r\\n");',
        '    process.exit(0);',
        '  }',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );
    const probed = await probeClaudeCatalogViaCli({ binaryPath: fakeClaude, cwd: sb.root, timeoutMs: 3000 });
    assert.equal(probed.length, 1);
    assert.equal(probed[0]?.id, 'claude-opus-5-6');
    assert.equal(probed[0]?.description, 'Line\u2028Break\u2029Safe');
    assert.equal(probed[0]?.supportsFastMode, true);

    let probeMode: 'full' | 'signed_out' | 'empty' = 'full';
    const richEntry: CatalogModelEntry = {
      id: 'claude-custom-discovered-5-6',
      name: 'Discovered 5.6',
      engine: 'claude-code',
      isOrchestrator: false,
      effortLevels: ['default', 'high'],
      defaultEffort: 'high',
      supportsUltracode: true,
      supportsFastMode: true,
      available: true,
    };
    const svc = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
      probeAgyModelsFn: async () => ({ models: [], agyModes: ['default'], subscriptionTier: null }),
      probeClaudeModelsFn: async () => {
        if (probeMode === 'full') return [richEntry];
        if (probeMode === 'signed_out') return [{ id: 'default', name: 'Default', engine: 'claude-code', isOrchestrator: false, effortLevels: ['default'], supportsUltracode: true, available: true }];
        return [];
      },
    });
    await svc.upsertClaudeProvider({ id: 'official', name: 'Official', providerKind: 'anthropic-official', activate: true });

    const first = await svc.getModelsCatalog({ refresh: true });
    assert.ok(first.models.some((m) => m.id === 'claude-custom-discovered-5-6'));

    probeMode = 'signed_out';
    const afterSignedOut = await svc.getModelsCatalog({ refresh: true });
    assert.ok(afterSignedOut.models.some((m) => m.id === 'claude-custom-discovered-5-6'));

    probeMode = 'empty';
    const afterEmpty = await svc.getModelsCatalog({ refresh: true });
    assert.ok(afterEmpty.models.some((m) => m.id === 'claude-custom-discovered-5-6'));
  });
});

describe('A-189 P0/P1: JSONL U+2028 safety, speed preservation, & Fast 2x pricing', () => {
  it('reads Claude JSONL safely with U+2028/U+2029, preserves speed, and applies 2x fastMultiplier', () => {
    const sb = makeSandbox();
    const jsonlPath = path.join(sb.root, 'sess-fast.jsonl');
    const row1 = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-26T00:00:00.000Z',
      requestId: 'req-1',
      message: {
        id: 'msg-1',
        model: 'claude-opus-5-6',
        content: [{ type: 'text', text: 'line\u2028with\u2029separators' }],
        usage: { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100_000, speed: 'fast' },
      },
    });
    fs.writeFileSync(jsonlPath, `${row1}\r\n`, 'utf8');

    const records = readClaudeJsonlUsage({
      provider: 'claude-code',
      scope: 'mbot',
      accountId: 'claude-mbot',
      accountLabel: 'Claude Code',
      filePath: jsonlPath,
    });
    assert.ok(records && records.length === 1);
    assert.equal(records[0]!.speed, 'fast');

    // Opus 5.6 base: $4/1M input + $20/1M output => $4 + $2 = $6; fast 2x => $12
    assert.deepEqual(lookupModelRate('claude-opus-5-6'), { inputPerMillion: 4, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5, outputPerMillion: 20 });
    assert.equal(priceUsageRecord(records[0]!).costUsd, 12);
    assert.equal(priceUsageRecord({ ...records[0]!, speed: 'standard' }).costUsd, 6);

    for (const model of ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2']) {
      assert.equal(lookupFastModeMultiplier(model, undefined, 'fast'), 2);
      assert.equal(lookupFastModeMultiplier(model, undefined, 'standard'), 1);
    }
    assert.equal(lookupFastModeMultiplier('claude-sonnet-5-6', undefined, 'fast'), 1);
  });
});

describe('A-189 P0: Native fork empty-wake skip & extractClaudeTranscriptTitle', () => {
  it('extracts transcript title with custom-title > ai-title > summary and U+2028 safety', () => {
    const jsonl = [
      JSON.stringify({ type: 'summary', summary: 'Summary\u2028Title' }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI Auto Title' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'Sidechain Custom', isSidechain: true }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
    ].join('\r\n');
    assert.equal(extractClaudeTranscriptTitle(jsonl), 'AI Auto Title');

    const withCustom = `${jsonl}\n${JSON.stringify({ type: 'custom-title', customTitle: 'User Renamed\u2029Title' })}\n`;
    assert.equal(extractClaudeTranscriptTitle(withCustom), 'User Renamed\u2029Title');
    assert.equal(extractClaudeTranscriptTitle(JSON.stringify({ type: 'summary', summary: 'Only\u2028Summary' })), 'Only\u2028Summary');
    assert.equal(extractClaudeTranscriptTitle('not json\n{"type":"user"}'), undefined);
  });

  it('skips empty provider-wake turns when resolving fork cursor in tryNativeClaudeFork', async () => {
    const sb = makeSandbox();
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-wake',
      title: 'Wake Fork',
      kind: 'dm',
      cwd: sb.root,
      keepAlive: false,
      replyMode: 'all',
      members: [{ conversationId: 'conv-wake', partnerId: 'lead', role: 'lead', harness: 'claude-code', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    const m1 = store.appendMessage({ conversationId: 'conv-wake', streamSeq: 1, senderId: 'lead', senderKind: 'partner', content: 'Real answer' }).message;
    const mEmpty = store.appendMessage({ conversationId: 'conv-wake', streamSeq: 2, senderId: 'lead', senderKind: 'partner', content: 'NO_REPLY', meta: { providerWake: true } }).message;
    const mBlank = store.appendMessage({ conversationId: 'conv-wake', streamSeq: 3, senderId: 'lead', senderKind: 'partner', content: '   ' }).message;

    let forkCalled = false;
    const res = await tryNativeClaudeFork({
      source: store.getConversation('conv-wake')!,
      targetMessage: m1,
      scopeMessages: [m1, mEmpty, mBlank],
      newConversationId: 'conv-forked',
      threadId: null,
      store,
      sessionPool: {
        listConversationSessions: () => [{ partnerId: 'lead', threadId: null, harness: 'claude-code', handle: { externalSessionId: 'ext-src' } }],
        async ensureScopeSession() {
          forkCalled = true;
          return { harness: 'claude-code', handle: { externalSessionId: 'ext-fork' } };
        },
        async closeScopeSession() {},
        clearScopeExternalSessionBinding() {},
      } as unknown as Parameters<typeof tryNativeClaudeFork>[0]['sessionPool'],
    });
    assert.equal(forkCalled, true);
    assert.equal(res.usedNativeFork, true);
  });
});

describe('A-189 P0/P2: fastMode runtime threading & PartnerSessionPool network-change recycle', () => {
  it('threads fastMode from manifest/runtimeConfig into OpenPartnerSessionRequest and recycles idle CC on network change', async () => {
    const sb = makeSandbox();
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const importStore = new DaemonImportStore(store);

    const partnerDir = path.join(sb.partnersRootDir, 'fast-bot');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify(PartnerManifestSchema.parse({
      id: 'fast-bot',
      name: 'Fast Bot',
      description: 'Test fastMode',
      defaultHarness: 'claude-code',
      defaultEffort: 'default',
      fastMode: true,
      nativeTools: ['Read'],
      mcpServers: [],
    })));
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# Fast Bot\nReady.\n');
    fs.writeFileSync(path.join(partnerDir, 'mcp.json'), JSON.stringify({ servers: {} }));

    const registry = new PartnerRegistryManager({ store, importStore, partnersRootDir: sb.partnersRootDir, stateDir: sb.stateDir, workspaceRoot: sb.root, seedOptionalBundled: false });
    const record = await registry.syncPartner('fast-bot', 'claude-code');
    assert.equal(record.fastMode, true);
    assert.equal(record.defaultEffort, 'default');

    const artifact = createDefaultBuiltInArtifact({ partnerId: 'fast-bot', harness: 'claude-code' });
    const mergedCfg = mergeConversationRuntimeConfig({ updatedAt: 'now' }, { fastMode: true, effortLevel: 'default' });
    assert.equal(mergedCfg.fastMode, true);
    assert.equal(mergedCfg.effortLevel, 'default');

    const openReq = buildScopeSessionRequest({
      input: { partnerId: 'fast-bot', cwd: sb.root },
      artifact,
      launchSpec: undefined,
      resumeExternalSessionId: undefined,
      permissionPolicy: 'ask',
      convConfig: mergedCfg,
      partnerRecord: record,
    });
    assert.equal(openReq.fastMode, true);
    assert.equal(openReq.effortLevel, 'default');

    const plan = resolveRuntimeUpdatePlan({
      existing: { id: 'c1', kind: 'dm', title: 'T', replyMode: 'all', cwd: sb.root, keepAlive: true, members: [], archivedAt: null, trashedAt: null, createdAt: 'now', updatedAt: 'now' },
      prev: mergedCfg,
      patch: { fastMode: false },
      catalogModels: [],
      fallbackHarness: 'claude-code',
    });
    assert.equal(plan.sessionPatch.fastMode, false);

    // P2: PartnerSessionPool recycles idle CC session when network fingerprint changes
    let currentFp = 'en0:IPv4:192.168.1.10';
    let openCount = 0;
    let closeCount = 0;
    const openedReqs: OpenPartnerSessionRequest[] = [];
    const mockAdapter: HarnessAdapter = {
      id: 'claude-code',
      async openSession(req) {
        openedReqs.push(req);
        openCount += 1;
        const sid = req.sessionId ?? `s-${openCount}`;
        const extId = req.resumeExternalSessionId ?? `ext-cc-${openCount}`;
        let state: 'idle' | 'closed' = 'idle';
        return {
          sessionId: sid,
          externalSessionId: extId,
          partnerId: req.artifact.partnerId,
          harness: 'claude-code',
          snapshot: req.artifact.snapshot,
          getState: () => ({
            sessionId: sid, partnerId: req.artifact.partnerId, harness: 'claude-code',
            cwd: req.cwd, state, latestSeq: 0, runtimeEpochSha256: req.artifact.snapshot.runtimeEpochSha256,
            driftDetected: false, updatedAt: new Date().toISOString(),
          }),
          async sendPrompt() { return { turnId: 't1' }; },
          async steer() { return { outcome: 'injected' }; },
          async respondPermission() {},
          async updateSessionConfig() {},
          async abort() {},
          async close() { if (state !== 'closed') { state = 'closed'; closeCount += 1; } },
          subscribe: () => () => {},
        } satisfies HarnessSessionHandle;
      },
    };

    const pool = new PartnerSessionPool({
      store,
      importStore,
      partnersRootDir: sb.partnersRootDir,
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': mockAdapter },
      enforceClaudeAvailability: false,
      emitStreamEvent: () => ({ seq: 1, timestamp: 'now', payload: { type: 'partner_skipped', partnerId: 'fast-bot', reason: 'no_reply_suppressed' } }),
      appendChatMessage: () => ({
        deduplicated: false,
        message: { rowId: 1, id: 'm1', streamSeq: 1, conversationId: 'conv-net', threadId: null, senderKind: 'partner', senderId: 'fast-bot', content: '', mentions: [], createdAt: 'now' },
      }),
    });
    pool.setNetworkFingerprintProvider(() => currentFp);
    cleanups.push(() => pool.closeAll());

    const now = new Date().toISOString();
    store.createConversation({
      id: 'conv-net', title: 'Net', kind: 'dm', cwd: sb.root, keepAlive: true, replyMode: 'all',
      members: [{ conversationId: 'conv-net', partnerId: 'fast-bot', role: 'lead', harness: 'claude-code', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });

    const firstSession = await pool.ensureScopeSession({ conversationId: 'conv-net', threadId: null, partnerId: 'fast-bot', harness: 'claude-code', cwd: sb.root });
    assert.equal(openCount, 1);
    assert.equal(firstSession.handle.externalSessionId, 'ext-cc-1');

    // Same fingerprint -> reuses cached idle session
    const reused = await pool.ensureScopeSession({ conversationId: 'conv-net', threadId: null, partnerId: 'fast-bot', harness: 'claude-code', cwd: sb.root });
    assert.equal(reused.handle.sessionId, firstSession.handle.sessionId);
    assert.equal(openCount, 1);

    // Network changes -> next ensureScopeSession recycles idle CC and opens fresh process resuming ext-cc-1
    currentFp = 'utun3:IPv4:10.99.0.5';
    const recycled = await pool.ensureScopeSession({ conversationId: 'conv-net', threadId: null, partnerId: 'fast-bot', harness: 'claude-code', cwd: sb.root });
    assert.notEqual(recycled.handle.sessionId, firstSession.handle.sessionId);
    assert.equal(closeCount, 1);
    assert.equal(openCount, 2);
    assert.equal(openedReqs[1]?.resumeExternalSessionId, 'ext-cc-1');

    // Explicit sweep releases idle changed sessions too
    currentFp = 'en0:IPv4:172.16.0.9';
    const releasedCount = await pool.releaseIdleClaudeSessionsOnNetworkChange();
    assert.equal(releasedCount, 1);
    assert.equal(closeCount, 2);
  });
});
