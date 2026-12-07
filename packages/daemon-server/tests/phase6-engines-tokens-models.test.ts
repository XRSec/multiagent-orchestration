/**
 * Purpose: Phase 6A & 6B integration tests for Engines, Token/Provider Auto-Completion, Model Catalog, Dual-Mode, and 5-Variant Imports.
 * Context: Verifies lossless token rollback, cc-switch lock-free scan, zero-turn catalog ordering, runtime-config PATCH, and mtimeMs dedup.
 * Exports/Usage: Executed via `node --test tests/phase6-engines-tokens-models.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  SessionRuntimeConfigPatch,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  parseAgyUsageJson,
  parseAntigravityImportToken,
  parseClaudeEnvOrJsonSnippet,
  probeAgyUsage,
  scanImportCandidates,
  type ConversationRecord,
  type EnginesStatusSnapshot,
  type ImportAntigravityTokenResult,
  type ImportClaudeConfigResult,
  type LocalClaudeProviderSummary,
  type ModelsCatalogResponse,
  type PartnerDetailRecord,
} from '../src/index.ts';

const tempDirs: string[] = [];

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-phase6-test-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, 'agy');
  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "2.1.331 (Claude Code)"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, binDir, fakeAgy, fakeClaude, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createRecordingRig(harness: 'agy' | 'claude-code') {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const configPatches: SessionRuntimeConfigPatch[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionId = `p6_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness, cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'ok' } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig(patch) { configPatches.push(patch); },
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests, configPatches };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Phase 6A: Pure parsers (Antigravity token, Claude env/JSON, agy usage --json)', () => {
  it('auto-completes quoted bare refresh_token, preserves full JSON, and rejects invalid tokens', () => {
    const bare = parseAntigravityImportToken('  "1//0test-refresh-token_ABC"  ');
    assert.equal(bare.wasAutoCompleted, true);
    assert.equal(bare.normalized.auth_method, 'consumer');
    assert.equal(bare.normalized.token.refresh_token, '1//0test-refresh-token_ABC');
    assert.equal(bare.normalized.token.access_token, '');
    assert.equal(bare.normalized.token.token_type, 'Bearer');
    assert.equal(bare.normalized.token.expiry, '1970-01-01T00:00:00Z');

    const full = parseAntigravityImportToken(
      JSON.stringify({
        auth_method: 'consumer',
        id_token_email: 'user@example.com',
        token: { access_token: 'ya29.x', token_type: 'Bearer', refresh_token: '1//0full', expiry: '2026-12-31T00:00:00Z' },
      }),
    );
    assert.equal(full.wasAutoCompleted, false);
    assert.equal(full.normalized.id_token_email, 'user@example.com');
    assert.equal(full.normalized.token.refresh_token, '1//0full');

    for (const invalid of ['', '   ', 'token with spaces', '{broken-json', 'null', 'a'.repeat(33 * 1024)]) {
      assert.throws(() => parseAntigravityImportToken(invalid), (err: unknown) => {
        return (err as { code?: string })?.code === 'ANTIGRAVITY_TOKEN_INVALID';
      });
    }
  });

  it('parses Claude export env snippets with https auto-completion and JSON objects', () => {
    const snippet = [
      'export ANTHROPIC_AUTH_TOKEN="sk-ant-secret-998877"',
      'export ANTHROPIC_BASE_URL=relay.example.com/v1',
      'ANTHROPIC_MODEL="claude-sonnet-4-6"',
      'ANTHROPIC_CUSTOM_HEADERS="X-Proxy: mbot"',
    ].join('\n');
    const parsed = parseClaudeEnvOrJsonSnippet(snippet);
    assert.equal(parsed.wasAutoCompleted, true);
    assert.equal(parsed.baseUrl, 'https://relay.example.com/v1');
    assert.equal(parsed.authToken, 'sk-ant-secret-998877');
    assert.equal(parsed.model, 'claude-sonnet-4-6');
    assert.deepEqual(parsed.customHeaders, { 'X-Proxy': 'mbot' });
    assert.match(parsed.maskedCredential ?? '', /^sk-an\*\*\*8877$/);

    const jsonParsed = parseClaudeEnvOrJsonSnippet(
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_API_KEY: 'key-12345678' } }),
    );
    assert.equal(jsonParsed.wasAutoCompleted, false);
    assert.equal(jsonParsed.baseUrl, 'http://127.0.0.1:8080');
    assert.equal(jsonParsed.apiKey, 'key-12345678');

    assert.throws(() => parseClaudeEnvOrJsonSnippet('   '));
    assert.throws(() => parseClaudeEnvOrJsonSnippet('ANTHROPIC_BASE_URL="ftp://bad.host"'));
  });

  it('parses agy usage --json into QuotaGroupStatus[]', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.831, reset_time: '2026-12-08T07:05:49Z' },
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.403, reset_time: '2026-12-02T20:43:15Z' },
              ],
            },
          ],
        },
      },
    });
    const groups = parseAgyUsageJson(raw);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].groupName, 'Gemini Models');
    assert.equal(groups[0].buckets[0].remainingPercent, 83);
    assert.equal(groups[0].buckets[1].remainingPercent, 40);
  });

  it('parses NDJSON stream-json usage output with missing bucket id/name, camelCase aliases, and disabled buckets', () => {
    const ndjson = [
      JSON.stringify({
        event: 'command_result',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ window: 'weekly', remaining_fraction: 0.1 }],
              },
            ],
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          num_turns: 0,
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  description: 'Models within this group: Gemini 4 Neon',
                  buckets: [
                    { window: 'weekly', remaining_fraction: 0.704, reset_time: '2026-12-08T07:05:49Z' },
                    { window: '5h', remaining_fraction: 0.946, reset_time: '2026-12-03T08:23:26Z' },
                    { window: 'monthly', disabled: true },
                  ],
                },
                {
                  groupName: 'Claude and GPT models',
                  buckets: [
                    { label: 'Custom Quota', window: 'weekly', remaining_percent: 105, resetTime: '2026-12-10T00:00:00Z' },
                  ],
                },
              ],
            },
          },
        },
      }),
    ].join('\n');

    const groups = parseAgyUsageJson(ndjson);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].groupName, 'Gemini Models');
    assert.equal(groups[0].buckets.length, 2);
    assert.deepEqual(groups[0].buckets[0], {
      id: 'gemini-models:weekly',
      label: '每周限额',
      window: 'weekly',
      remainingPercent: 70,
      resetTime: '2026-12-08T07:05:49Z',
    });
    assert.deepEqual(groups[0].buckets[1], {
      id: 'gemini-models:5h',
      label: '5 小时限额',
      window: '5h',
      remainingPercent: 95,
      resetTime: '2026-12-03T08:23:26Z',
    });
    assert.equal(groups[1].groupName, 'Claude and GPT models');
    assert.deepEqual(groups[1].buckets[0], {
      id: 'claude-and-gpt-models:weekly',
      label: 'Custom Quota',
      window: 'weekly',
      remainingPercent: 100,
      resetTime: '2026-12-10T00:00:00Z',
    });

    assert.throws(
      () => parseAgyUsageJson(JSON.stringify({ event: 'result', result: { status: 'ERROR', command: { name: 'usage', data: { groups: [] } } } })),
      /status "ERROR"/,
    );
  });

  it('probes agy usage via `-p /usage --output-format stream-json` with closed stdin', async () => {
    const sb = createSandbox();
    const argsLog = path.join(sb.root, 'agy-args.txt');
    const fakeStreamAgy = path.join(sb.binDir, 'agy-stream');
    fs.writeFileSync(
      fakeStreamAgy,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > "${argsLog}"`,
        // Reading stdin must hit EOF immediately (not block) when stdin is ignored.
        'IFS= read -r _stdin_line || true',
        'echo \'{"event":"command_result","command":{"name":"usage","data":{"groups":[]}}}\'',
        'echo \'{"event":"result","result":{"status":"SUCCESS","num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.62,"reset_time":"2026-12-03T12:00:00Z"}]}]}}}}\'',
      ].join('\n'),
      { mode: 0o755 },
    );

    const okRes = await probeAgyUsage(fakeStreamAgy);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.quotaGroups.length, 1);
    assert.equal(okRes.quotaGroups[0].buckets[0]?.id, 'gemini-models:5h');
    assert.equal(okRes.quotaGroups[0].buckets[0]?.label, '5 小时限额');
    assert.equal(okRes.quotaGroups[0].buckets[0]?.remainingPercent, 62);
    assert.deepEqual(fs.readFileSync(argsLog, 'utf8').trim().split('\n'), ['-p', '/usage', '--output-format', 'stream-json']);

    const failAgy = path.join(sb.binDir, 'agy-fail');
    fs.writeFileSync(failAgy, '#!/bin/sh\necho "not logged in" >&2\nexit 1\n', { mode: 0o755 });
    const failRes = await probeAgyUsage(failAgy);
    assert.equal(failRes.ok, false);
    assert.match(failRes.error ?? '', /not logged in/);
  });
});

describe('Phase 6A/6B: Engine Status, Lossless Rollback, cc-switch Scan, Catalog & Runtime Config E2E', () => {
  it('supports engine status/custom path, lossless AGY token rollback, cc-switch scan, and catalog ordering', async () => {
    const sb = createSandbox();
    const tokenPath = path.join(sb.root, 'agy-auth', 'antigravity-oauth-token');
    const googleAccountsPath = path.join(sb.root, 'google_accounts.json');
    const claudeSettingsPath = path.join(sb.root, 'claude-settings.json');
    const ccSwitchDbPath = path.join(sb.root, 'cc-switch.db');

    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    const originalTokenContent = '{"auth_method":"consumer","token":{"refresh_token":"1//0original-good"}}\n';
    fs.writeFileSync(tokenPath, originalTokenContent, { mode: 0o600 });
    fs.writeFileSync(googleAccountsPath, JSON.stringify({ active: 'tester@example.com' }));
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://settings.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-settings-123456' }, model: 'claude-sonnet-4-6' }),
    );

    const ccDb = new DatabaseSync(ccSwitchDbPath);
    ccDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER, sort_index INTEGER);');
    ccDb.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)').run(
      'relay-1',
      'claude',
      'My Relay',
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://relay.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-cc-99998888' }, model: 'claude-opus-4-6' }),
      1,
      0,
    );

    let shouldFailVerify = true;
    let agyUsageProbes = 0;
    const rigAgy = createRecordingRig('agy');
    const rigClaude = createRecordingRig('claude-code');
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir,
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      brokerMode: 'in-process',
      autoStartScheduler: false, sseKeepaliveMs: 0,
      engineServiceOptions: {
        binaryOptions: { homeDir: sb.root, env: { PATH: sb.binDir } },
        agyIdentityPaths: { tokenFilePath: tokenPath, googleAccountsPath },
        claudeProbePaths: { claudeSettingsPath, ccSwitchDbPath },
        probeAgyUsageFn: async () => {
          agyUsageProbes += 1;
          return {
            ok: true,
            quotaGroups: [{ groupName: 'Gemini Models', buckets: [{ id: 'g-5h', label: '5h', window: '5h', remainingPercent: 88, resetTime: '2026-12-03T00:00:00Z' }] }],
          };
        },
        verifyAntigravityTokenFn: async () => {
          if (shouldFailVerify) throw new Error('ACP -32000 Authentication required');
          return { subscriptionTier: 'Google AI Ultra' };
        },
        probeAgyModelsFn: async () => ({
          subscriptionTier: 'Google AI Ultra',
          agyModes: ['default', 'accept-edits', 'auto', 'plan'],
          models: [
            { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', engine: 'agy', isOrchestrator: true, effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high', supportsUltracode: false, available: true },
            { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', engine: 'agy', isOrchestrator: false, effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsUltracode: false, available: true },
          ],
        }),
      },
    });

    try {
      const addr = await daemon.start();

      // 1. Engine status (unauthenticated on clean MBot state without silent host reads) & custom path set + clear
      const stCold = ((await (await fetch(`${addr.baseUrl}/api/engines/status`)).json()) as { data: EnginesStatusSnapshot }).data;
      assert.equal(agyUsageProbes, 0);
      assert.equal(stCold.agy.installed, true);
      assert.equal(stCold.agy.version, '1.5.22');
      assert.equal(stCold.agy.loggedIn, false);
      assert.equal(stCold.agy.authSource, 'unauthenticated');
      assert.equal(stCold.agy.email, null);
      assert.deepEqual(stCold.agy.quotaGroups, []);
      assert.equal(stCold.claude.installed, true);
      assert.equal(stCold.claude.version, '2.1.331 (Claude Code)');

      const st1 = ((await (await fetch(`${addr.baseUrl}/api/engines/status?refresh=true`)).json()) as { data: EnginesStatusSnapshot }).data;
      assert.equal(agyUsageProbes, 0);
      assert.equal(st1.agy.loggedIn, false);
      assert.equal(st1.agy.authSource, 'unauthenticated');

      const customAgy = path.join(sb.root, 'custom-agy');
      fs.writeFileSync(customAgy, '#!/bin/sh\necho "1.6.0-custom"\n', { mode: 0o755 });
      const stCustom = ((await (await fetch(`${addr.baseUrl}/api/engines/status`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agyCustomPath: customAgy }),
      })).json()) as { data: EnginesStatusSnapshot }).data;
      assert.equal(stCustom.agy.isCustomPath, true);
      assert.equal(stCustom.agy.version, '1.6.0-custom');

      const stCleared = ((await (await fetch(`${addr.baseUrl}/api/engines/status`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agyCustomPath: '' }),
      })).json()) as { data: EnginesStatusSnapshot }).data;
      assert.equal(stCleared.agy.isCustomPath, false);
      assert.equal(stCleared.agy.version, '1.5.22');

      // 2. Failed AGY token import must losslessly restore original token file
      const failImp = await fetch(`${addr.baseUrl}/api/engines/antigravity/import-token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawToken: '"1//0bad-token"' }),
      });
      assert.equal(failImp.status, 400);
      assert.equal(fs.readFileSync(tokenPath, 'utf8'), originalTokenContent);
      assert.equal(daemon.service.engineService.configStore.getConfig().agyUseImportedTokenFile, false);

      // 3. Successful AGY token import writes 0o600 and injects AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
      shouldFailVerify = false;
      const okImpRes = await fetch(`${addr.baseUrl}/api/engines/antigravity/import-token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawToken: '"1//0valid-refresh-9999"' }),
      });
      assert.equal(okImpRes.status, 200);
      const okImp = ((await okImpRes.json()) as { data: ImportAntigravityTokenResult }).data;
      assert.equal(okImp.wasAutoCompleted, true);
      assert.equal(okImp.status.loggedIn, true);
      assert.equal(okImp.status.authSource, 'imported-token');
      assert.equal(okImp.status.subscriptionTier, 'Google AI Ultra');
      assert.equal(okImp.status.quotaGroups[0]?.buckets[0]?.remainingPercent, 88);
      assert.equal(agyUsageProbes, 1);
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(sb.stateDir, 'engines.json')).mode & 0o777, 0o600);

      // 4. Lock-free Claude provider scan (redacted) & import-config
      const providers = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/local-providers`)).json()) as { data: LocalClaudeProviderSummary[] }).data;
      assert.equal(providers.length, 2);
      assert.equal(JSON.stringify(providers).includes('sk-cc-99998888'), false);
      assert.equal(providers.some((p) => p.id === 'cc-switch:relay-1' && p.maskedCredential?.includes('***')), true);

      const claudeImp = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/import-config`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'cc-switch:relay-1' }),
      })).json()) as { data: ImportClaudeConfigResult }).data;
      assert.equal(claudeImp.appliedSource, 'local-provider');
      assert.equal(claudeImp.status.authSource, 'env-override');
      assert.equal(claudeImp.baseUrl, 'https://relay.example.com');

      // 5. Dynamic model catalog sorts direct models before Orchestrator and merges Claude models
      const catalog = ((await (await fetch(`${addr.baseUrl}/api/models/catalog`)).json()) as { data: ModelsCatalogResponse }).data;
      const agyModels = catalog.models.filter((m) => m.engine === 'agy');
      assert.equal(agyModels[0]?.id, 'gemini-4-carbon');
      assert.equal(agyModels[0]?.isOrchestrator, false);
      assert.equal(agyModels[1]?.id, 'gemini-pro-orchestrator');
      assert.equal(agyModels[1]?.isOrchestrator, true);
      assert.ok(catalog.models.some((m) => m.engine === 'claude-code' && m.supportsUltracode === true));

      // 6. Phase 6B Partner CRUD + Main Agent conversation + live PATCH runtime-config
      const partnerRes = await fetch(`${addr.baseUrl}/api/partners`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'architect', name: 'Architect', description: 'Plans systems',
          defaultHarness: 'agy', modelTier: 'pro', defaultModel: 'gemini-4-carbon',
          defaultEffort: 'xhigh', ultracode: false, fallbackModels: ['gemini-4-neon'],
          defaultPermissionMode: 'accept-edits', mainAgent: true, subagent: false,
          nativeTools: ['read_file'], soulMarkdown: '# Architect\nDesign cleanly.\n',
        }),
      });
      assert.equal(partnerRes.status, 201);
      const partnerDetail = ((await partnerRes.json()) as { data: PartnerDetailRecord }).data;
      assert.equal(partnerDetail.manifest.defaultModel, 'gemini-4-carbon');
      assert.equal(partnerDetail.manifest.defaultEffort, 'xhigh');
      assert.equal(partnerDetail.manifest.defaultPermissionMode, 'accept-edits');
      assert.deepEqual(partnerDetail.manifest.fallbackModels, ['gemini-4-neon']);

      // Main Agent mode auto-binds unified default
      const mainConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'conv_main_claude', kind: 'dm', title: 'Main Claude', cwd: sb.root,
          agentMode: 'main-agent', defaultHarness: 'claude-code', partnerIds: [],
          effortLevel: 'max', ultracode: true, permissionMode: 'auto',
        }),
      });
      assert.equal(mainConvRes.status, 201);
      const mainConv = ((await mainConvRes.json()) as { data: ConversationRecord }).data;
      assert.equal(mainConv.members[0]?.partnerId, 'default');
      assert.equal(mainConv.runtimeConfig?.agentMode, 'main-agent');

      await fetch(`${addr.baseUrl}/api/conversations/conv_main_claude/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Ping Claude Main' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigClaude.openRequests[0]?.sessionMode, 'main-agent');
      assert.equal(rigClaude.openRequests[0]?.effortLevel, 'max');
      assert.equal(rigClaude.openRequests[0]?.ultracode, true);
      assert.equal(rigClaude.openRequests[0]?.permissionMode, 'auto');
      assert.equal(rigClaude.openRequests[0]?.extraEnv?.ANTHROPIC_BASE_URL, 'https://relay.example.com');

      const patchRes = await fetch(`${addr.baseUrl}/api/conversations/conv_main_claude/runtime-config`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelOverride: 'claude-opus-4-6', effortLevel: 'high', ultracode: false, permissionMode: 'bypass' }),
      });
      assert.equal(patchRes.status, 200);
      const patched = ((await patchRes.json()) as { data: ConversationRecord }).data;
      assert.equal(patched.runtimeConfig?.modelOverride, 'claude-opus-4-6');
      assert.equal(patched.modelOverride, 'claude-opus-4-6');
      assert.equal(patched.effortLevel, 'high');
      assert.equal(patched.ultracode, false);
      assert.equal(patched.permissionMode, 'bypass');
      assert.equal(rigClaude.configPatches.length, 1);
      assert.deepEqual(rigClaude.configPatches[0], {
        model: 'claude-opus-4-6', effortLevel: 'high', ultracode: false, permissionMode: 'bypass',
      });

      // 7. Partner manifest Phase 6B defaults vs conversation runtimeConfig precedence & snippet/reset endpoints
      const agyConvRes = await fetch(`${addr.baseUrl}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'conv_agy_partner', kind: 'dm', title: 'AGY Partner', cwd: sb.root,
          members: [{ partnerId: 'architect', role: 'lead' }],
        }),
      });
      assert.equal(agyConvRes.status, 201);
      await fetch(`${addr.baseUrl}/api/conversations/conv_agy_partner/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Ping Architect' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rigAgy.openRequests[0]?.sessionMode, 'custom-partner');
      assert.equal(rigAgy.openRequests[0]?.modelOverride, 'gemini-4-carbon');
      assert.equal(rigAgy.openRequests[0]?.effortLevel, 'xhigh');
      assert.equal(rigAgy.openRequests[0]?.permissionMode, 'accept-edits');
      assert.equal(rigAgy.openRequests[0]?.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');

      const snippetImp = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/import-config`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawSnippet: 'export ANTHROPIC_BASE_URL=custom.proxy.dev/v2\nexport ANTHROPIC_AUTH_TOKEN=sk-custom-1122' }),
      })).json()) as { data: ImportClaudeConfigResult }).data;
      assert.equal(snippetImp.wasAutoCompleted, true);
      assert.equal(snippetImp.baseUrl, 'https://custom.proxy.dev/v2');

      const claudeClear = ((await (await fetch(`${addr.baseUrl}/api/engines/claude/import-config`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      })).json()) as { data: ImportClaudeConfigResult }).data;
      assert.equal(claudeClear.appliedSource, 'cleared');

      const resetAgy = ((await (await fetch(`${addr.baseUrl}/api/engines/antigravity/reset-auth`, {
        method: 'POST',
      })).json()) as { data: EnginesStatusSnapshot & { status: EnginesStatusSnapshot['agy'] } }).data;
      assert.equal(resetAgy.agy.loggedIn, false);
      assert.equal(resetAgy.agy.authSource, 'unauthenticated');
      assert.equal(resetAgy.status.authSource, 'unauthenticated');
    } finally {
      ccDb.close();
      await daemon.stop({ shutdownSessions: true });
    }
  });

  it('discovers all 5 Antigravity variants under ~/.gemini and deduplicates by latest transcript mtimeMs', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-variants-'));
    tempDirs.push(base);
    const geminiRoot = path.join(base, '.gemini');
    const claudeDir = path.join(base, '.claude', 'projects');
    fs.mkdirSync(claudeDir, { recursive: true });

    const createVariant = (dirName: string, convId: string, title: string, mtimeIso: string) => {
      const vDir = path.join(geminiRoot, dirName);
      fs.mkdirSync(vDir, { recursive: true });
      const db = new DatabaseSync(path.join(vDir, 'conversation_summaries.db'));
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT,
        workspace_uris TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, app_data_dir TEXT
      );`);
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        convId, title, 5, mtimeIso, JSON.stringify([`file://${base}`]), '', '', 0, dirName,
      );
      db.close();
      const tDir = path.join(vDir, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(tDir, { recursive: true });
      const tFile = path.join(tDir, 'transcript_full.jsonl');
      fs.writeFileSync(tFile, `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: mtimeIso, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' })}\n`);
      const dt = new Date(mtimeIso);
      fs.utimesSync(tFile, dt, dt);
    };

    createVariant('antigravity', 'shared-uuid', 'Old Desktop Copy', '2026-12-01T10:00:00Z');
    createVariant('antigravity-preview', 'shared-uuid', 'New Preview Copy', '2026-12-02T12:00:00Z');
    createVariant('antigravity-ide', 'ide-uuid', 'IDE Session', '2026-12-02T11:00:00Z');
    createVariant('antigravity-cli', 'cli-uuid', 'CLI Session', '2026-12-02T10:00:00Z');
    createVariant('gemini', 'gemini-uuid', 'Gemini App Session', '2026-12-02T09:00:00Z');

    // Dynamic extra directory without conversation_summaries.db (transcript-only discovery)
    const dynLogDir = path.join(geminiRoot, 'antigravity-custom', 'brain', 'dyn-uuid', '.system_generated', 'logs');
    fs.mkdirSync(dynLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(dynLogDir, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T08:00:00Z', content: '<USER_REQUEST>\ndyn\n</USER_REQUEST>' })}\n`,
    );

    const candidates = scanImportCandidates({
      roots: { geminiRootDir: geminiRoot, claudeProjectsDir: claudeDir },
    });
    assert.equal(candidates.length, 5);
    assert.equal(candidates.every((c) => c.source === 'antigravity'), true);

    const shared = candidates.find((c) => c.externalId === 'shared-uuid');
    assert.equal(shared?.title, 'New Preview Copy');
    assert.equal(shared?.variantLabel, undefined);
    assert.equal(shared?.appDataDir, 'antigravity-preview');
    assert.equal(candidates.find((c) => c.externalId === 'ide-uuid')?.variantLabel, undefined);
    assert.equal(candidates.find((c) => c.externalId === 'cli-uuid')?.variantLabel, undefined);
    assert.equal(candidates.find((c) => c.externalId === 'gemini-uuid')?.variantLabel, undefined);
    assert.equal(candidates.find((c) => c.externalId === 'dyn-uuid')?.variantLabel, undefined);
    assert.equal(candidates.find((c) => c.externalId === 'dyn-uuid')?.appDataDir, 'antigravity-custom');
  });
});
