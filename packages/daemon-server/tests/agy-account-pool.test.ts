/**
 * Purpose: Comprehensive unit & HTTP integration tests for Track T28 multi-Antigravity account pool.
 * Context: Covers isolation dirs, legacy migration, cc-switch/.gemini import, batch rollback, pool routing, browser login guard, failover, and REST CRUD.
 * Exports/Usage: Executed via `node --test tests/agy-account-pool.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  AgyAccountPool,
  AgyBrowserLoginCoordinator,
  buildAgyAccountAcpIsolation,
  computeAgyAccountFingerprint,
  createMbotDaemon,
  EngineConfigStore,
  importAntigravityTokenBatch,
  parseEmailFromAgyAuthLog,
  readAllHostAgyCredentialsForImport,
  resolveAccountAgyAuthPaths,
  resolveIsolatedAgyAuthPaths,
  splitRawAntigravityTokenBatch,
  writeAccountAgyTokenAtomic,
  type AntigravityAccountsSnapshot,
  type AgyAccountDeleteResult,
  type AgyAccountMutationResult,
  type AgyBrowserLoginResult,
  type AgyCancelBrowserLoginResult,
  type ImportAgyBatchResult,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { classifyAgyAccountError, tryExecuteAgyAccountFailover } from '../src/orchestrator/agy-account-failover.ts';

const tempDirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t28-agy-pool-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const hostHomeDir = path.join(root, 'host-home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(hostHomeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, 'agy');
  fs.writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  return { root, stateDir, partnersRootDir, hostHomeDir, binDir, fakeAgy, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function makeToken(refreshToken: string, email?: string, accessToken = ''): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    ...(email ? { id_token_email: email } : {}),
    token: {
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
  };
}

function writePartnerFixture(partnersRootDir: string, partnerId = 'coder'): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: 'Coder',
      description: 'Writes code',
      defaultHarness: 'agy',
      modelTier: 'pro',
      defaultModel: 'gemini-2.5-pro',
      nativeTools: [],
      mcpServers: [],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '# Coder\nSolve tasks cleanly.\n', 'utf8');
}

type ScriptedTurnEvent = Record<string, unknown> & { kind: NormalizedTurnEvent['kind'] };

function createScriptedAgyAdapter(
  onPrompt: (req: OpenPartnerSessionRequest, promptText: string, sessionIdx: number, emit: (ev: ScriptedTurnEvent) => void, sessionId: string, partnerId: string) => void | Promise<void>,
): { adapter: HarnessAdapter; openRequests: OpenPartnerSessionRequest[]; sentPrompts: Array<{ sessionId: string; text: string; geminiDir?: string }> } {
  const openRequests: OpenPartnerSessionRequest[] = [];
  const sentPrompts: Array<{ sessionId: string; text: string; geminiDir?: string }> = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request);
      const sessionIdx = ++seqSeed;
      const sessionId = `t28_agy_${sessionIdx}`;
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
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId, harness: 'agy', cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          sentPrompts.push({ sessionId, text, geminiDir: request.geminiDir });
          state = 'running';
          await onPrompt(request, text, sessionIdx, (ev) => {
            if (state === 'closed') return;
            if (ev.kind === 'turn_completed' || ev.kind === 'turn_error') state = 'idle';
            emit({ ...ev, turnId: tid } as Omit<NormalizedTurnEvent, 'seq'>);
          }, sessionId, partnerId);
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, openRequests, sentPrompts };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Track T28.1: Per-account dir isolation & non-destructive legacy migration', () => {
  it('writes 0o700 dirs and 0o600 token files and builds ACP isolation without overwriting HOME', () => {
    const sb = makeSandbox();
    const paths = resolveAccountAgyAuthPaths(sb.stateDir, 'agy-acct-1');
    writeAccountAgyTokenAtomic(paths, makeToken('1//0secret-refresh-a', 'alice@example.com'));

    assert.equal(fs.statSync(paths.accountDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(paths.geminiDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(paths.tokenPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(paths.googleAccountsPath).mode & 0o777, 0o600);

    const iso = buildAgyAccountAcpIsolation(paths);
    assert.equal(iso.geminiDir, paths.geminiDir);
    assert.equal(iso.appDataDir, 'antigravity-cli');
    assert.deepEqual(iso.extraEnv, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
    assert.equal('HOME' in iso.extraEnv, false);
  });

  it('non-destructively migrates legacy .mbot/engines/antigravity/home/ on first pool read', () => {
    const sb = makeSandbox();
    const legacy = resolveIsolatedAgyAuthPaths(sb.stateDir);
    fs.mkdirSync(path.dirname(legacy.tokenFilePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(legacy.tokenFilePath, JSON.stringify(makeToken('1//0legacy-refresh', 'legacy@example.com')), { mode: 0o600 });
    fs.writeFileSync(legacy.googleAccountsPath, JSON.stringify({ active: 'legacy@example.com' }), { mode: 0o600 });

    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const accounts = pool.listAccounts();

    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].email, 'legacy@example.com');
    assert.equal(accounts[0].isDefault, true);
    assert.equal(accounts[0].fingerprint, computeAgyAccountFingerprint('legacy@example.com'));
    const migratedPaths = resolveAccountAgyAuthPaths(sb.stateDir, accounts[0].id);
    assert.equal(fs.existsSync(migratedPaths.tokenPath), true);
    assert.equal(fs.existsSync(legacy.tokenFilePath), true);
    assert.equal(fs.existsSync(legacy.googleAccountsPath), true);
  });
});

describe('Track T28.2: .gemini local discovery & batch token import', () => {
  it('discovers host ~/.gemini account, ignores ~/.cc-switch/agy_accounts.json, and parses JSON email field', () => {
    const sb = makeSandbox();
    const ccDir = path.join(sb.hostHomeDir, '.cc-switch');
    const gemDir = path.join(sb.hostHomeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(ccDir, { recursive: true });
    fs.mkdirSync(gemDir, { recursive: true });

    fs.writeFileSync(
      path.join(ccDir, 'agy_accounts.json'),
      JSON.stringify({
        current_account_id: 'acc-b',
        accounts: [{ id: 'acc-b', email: 'bob@example.com', refresh_token: '1//0cc-bob' }],
      }),
    );
    fs.writeFileSync(
      path.join(gemDir, 'antigravity-oauth-token'),
      JSON.stringify(makeToken('1//0gemini-alice', 'alice@example.com', 'ya29.alice-richer')),
    );

    const candidates = readAllHostAgyCredentialsForImport(sb.hostHomeDir);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.email?.toLowerCase(), 'alice@example.com');
    assert.equal(candidates[0]?.fingerprint, computeAgyAccountFingerprint('alice@example.com'));
  });

  it('imports single, multi-line, and JSON-array tokens, dedups updates, and rolls back atomically on verify failure', async () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });

    assert.equal(splitRawAntigravityTokenBatch('# comment\n1//0tok-1\n\n1//0tok-2\n').length, 2);

    const multi = await importAntigravityTokenBatch(pool, {
      rawTokens: `# header\n${JSON.stringify(makeToken('1//0tok-one', 'one@example.com'))}\n${JSON.stringify(makeToken('1//0tok-two', 'two@example.com'))}\n`,
      binaryPath: sb.fakeAgy,
      cwd: sb.root,
      verifyFn: async () => ({ subscriptionTier: 'Google AI Pro' }),
    });
    assert.equal(multi.createdCount, 2);
    assert.equal(multi.updatedCount, 0);
    assert.equal(multi.failedCount, 0);

    const jsonArray = await importAntigravityTokenBatch(pool, {
      rawTokens: JSON.stringify([
        makeToken('1//0tok-one-refreshed', 'ONE@example.com'),
        { email: 'three@example.com', refresh_token: '1//0tok-three' },
      ]),
      binaryPath: sb.fakeAgy,
      cwd: sb.root,
      verifyFn: async () => ({ subscriptionTier: 'Google AI Ultra' }),
    });
    assert.equal(jsonArray.createdCount, 1);
    assert.equal(jsonArray.updatedCount, 1);
    assert.equal(pool.listAccounts().length, 3);

    const oneAccount = pool.listAccounts().find((a) => a.email?.toLowerCase() === 'one@example.com')!;
    const oneTokenPath = resolveAccountAgyAuthPaths(sb.stateDir, oneAccount.id).tokenPath;
    const beforeRollbackBytes = fs.readFileSync(oneTokenPath, 'utf8');

    const failedBatch = await importAntigravityTokenBatch(pool, {
      rawTokens: JSON.stringify([
        makeToken('1//0tok-one-bad', 'one@example.com'),
        makeToken('1//0tok-four-bad', 'four@example.com'),
      ]),
      binaryPath: sb.fakeAgy,
      cwd: sb.root,
      verifyFn: async () => {
        throw new Error('ACP verification failed 401');
      },
    });
    assert.equal(failedBatch.importedCount, 0);
    assert.equal(failedBatch.failedCount, 2);
    assert.equal(pool.listAccounts().length, 3);
    assert.equal(fs.readFileSync(oneTokenPath, 'utf8'), beforeRollbackBytes);
    const accountsDirs = fs.readdirSync(path.join(sb.stateDir, 'engines', 'antigravity', 'accounts'));
    assert.equal(accountsDirs.length, 3);
  });
});

describe('Track T28.3: AgyAccountPool routing, leases, and health skipping', () => {
  it('routes by least-busy, round-robin, and order while skipping paused, cooldown, and verificationRequired', () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });

    const a1 = pool.upsertImportedAccount({ token: makeToken('1//0a1', 'a1@example.com'), label: 'A1' }, { setDefault: true }).account;
    const a2 = pool.upsertImportedAccount({ token: makeToken('1//0a2', 'a2@example.com'), label: 'A2' }).account;
    const a3 = pool.upsertImportedAccount({ token: makeToken('1//0a3', 'a3@example.com'), label: 'A3' }).account;

    // least-busy (default)
    const releaseA1 = pool.acquireLease(a1.id);
    assert.equal(pool.getActiveLeases(a1.id), 1);
    const pick1 = pool.selectAccount();
    assert.equal(pick1?.id, a2.id);
    const releaseA2 = pool.acquireLease(a2.id);
    assert.equal(pool.selectAccount()?.id, a3.id);
    releaseA1();
    releaseA1(); // double-release guard
    assert.equal(pool.getActiveLeases(a1.id), 0);
    releaseA2();

    // round-robin
    pool.updatePoolStrategy('round-robin');
    assert.deepEqual(
      [pool.selectAccount()?.id, pool.selectAccount()?.id, pool.selectAccount()?.id, pool.selectAccount()?.id],
      [a1.id, a2.id, a3.id, a1.id],
    );

    // order (prefers defaultAccountId first)
    pool.updatePoolStrategy('order');
    pool.updateAccount(a2.id, { setDefault: true });
    assert.equal(pool.selectAccount()?.id, a2.id);

    // health skipping
    pool.updateAccount(a2.id, { paused: true });
    assert.equal(pool.selectAccount()?.id, a1.id);
    pool.markAccountCooldown(a1.id, 60_000, '429 rate limit');
    assert.equal(pool.selectAccount()?.id, a3.id);
    pool.markAccountVerificationRequired(a3.id, 'https://accounts.google.com/verify', '#3501');
    assert.equal(pool.selectAccount(), null);

    // expired cooldown becomes ready again
    const futureMs = Date.now() + 120_000;
    assert.equal(pool.selectAccount({ now: futureMs })?.id, a1.id);
  });
});

describe('Track T28.4: AgyBrowserLoginCoordinator 3-step isolation guard', () => {
  it('aborts on pre-probe keyring leak, completes happy path with sentinel + log email, and supports cancelLogin', async () => {
    const sb = makeSandbox();
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });

    // 1. Pre-probe keyring-leak abort
    let authCalled = false;
    const leakyCoord = new AgyBrowserLoginCoordinator({
      workspaceRoot: sb.root,
      pool,
      getBinaryPath: () => sb.fakeAgy,
      runProbe: async () => ({ authenticated: true }),
      runAuthSession: async () => { authCalled = true; return {}; },
    });
    await assert.rejects(() => leakyCoord.startLogin(), /AGY_ISOLATION_KEYRING_LEAK|pre-probe/i);
    assert.equal(authCalled, false);

    // 2. Log email parser checks
    assert.equal(
      parseEmailFromAgyAuthLog('INFO OAuth: authenticated successfully as oauth-log@example.com\n'),
      'oauth-log@example.com',
    );
    assert.equal(
      parseEmailFromAgyAuthLog('applyAuthResult: email=applied@example.com ok\n'),
      'applied@example.com',
    );

    // 3. Full 3-step happy path
    let probeCalls = 0;
    let sawSentinelDuringAuth = false;
    const happyCoord = new AgyBrowserLoginCoordinator({
      workspaceRoot: sb.root,
      pool,
      getBinaryPath: () => sb.fakeAgy,
      runProbe: async () => {
        probeCalls += 1;
        return { authenticated: false };
      },
      runAuthSession: async ({ geminiDir, logFilePath }) => {
        sawSentinelDuringAuth = fs.existsSync(path.join(geminiDir, 'mbot-isolation-unverified'));
        const tokenPath = path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
        fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(tokenPath, JSON.stringify(makeToken('1//0browser-refresh')), { mode: 0o600 });
        fs.writeFileSync(logFilePath, 'OAuth: authenticated successfully as browser-user@example.com\n', 'utf8');
        return { subscriptionTier: 'Google AI Ultra' };
      },
    });
    const loginRes = await happyCoord.startLogin({ label: 'Browser Account' });
    assert.equal(probeCalls, 2);
    assert.equal(sawSentinelDuringAuth, true);
    assert.equal(loginRes.action, 'created');
    assert.equal(loginRes.account.email, 'browser-user@example.com');
    assert.equal(loginRes.account.label, 'Browser Account');
    assert.equal(happyCoord.getStatus().running, false);

    // 4. Mid-flight cancelLogin()
    let cancelSignalTriggered = false;
    const cancelCoord = new AgyBrowserLoginCoordinator({
      workspaceRoot: sb.root,
      pool,
      getBinaryPath: () => sb.fakeAgy,
      runProbe: async () => ({ authenticated: false }),
      runAuthSession: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            cancelSignalTriggered = true;
            reject(new Error('Browser login cancelled.'));
          }, { once: true });
        }),
    });
    const pendingLogin = cancelCoord.startLogin();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cancelCoord.getStatus().running, true);
    const cancelled = cancelCoord.cancelLogin();
    assert.equal(cancelled.cancelled, true);
    await assert.rejects(() => pendingLogin, /cancelled/i);
    assert.equal(cancelSignalTriggered, true);
    assert.equal(cancelCoord.getStatus().running, false);
  });
});

describe('Track T28.5: Error classification, sticky isolation & automatic account failover', () => {
  it('classifies #3501, quota/429, auth-required, and non-account errors accurately', () => {
    const v = classifyAgyAccountError('Account (#3501) requires verification at https://accounts.google.com/verify?flow=1.');
    assert.deepEqual(v, { kind: 'verification-required', verificationUrl: 'https://accounts.google.com/verify?flow=1' });

    const q = classifyAgyAccountError('429 RESOURCE_EXHAUSTED: usage-limit reached for gemini-2.5-pro');
    assert.deepEqual(q, { kind: 'cooldown', cooldownMs: 15 * 60_000 });

    const a = classifyAgyAccountError('ACP error (-32000): Authentication required (invalid_grant)');
    assert.deepEqual(a, { kind: 'cooldown', cooldownMs: 10 * 60_000 });

    assert.equal(classifyAgyAccountError('ENOENT: file not found in workspace'), null);
  });

  it('threads sticky geminiDir + appDataDir without HOME and executes automatic failover on #3501 turn_error', async () => {
    const sb = makeSandbox();
    writePartnerFixture(sb.partnersRootDir, 'coder');

    const rig = createScriptedAgyAdapter(async (_req, text, sessionIdx, emit, sessionId, partnerId) => {
      const ts = new Date().toISOString();
      queueMicrotask(() => {
        emit({ kind: 'turn_started', sessionId, partnerId, timestamp: ts, promptText: text });
        if (sessionIdx === 1) {
          emit({
            kind: 'turn_error',
            sessionId,
            partnerId,
            timestamp: ts,
            code: 'LICENSE_VERIFICATION',
            message: 'Error (#3501): please verify your account at https://accounts.google.com/verify?x=9',
          });
          return;
        }
        emit({ kind: 'text_delta', sessionId, partnerId, timestamp: ts, delta: 'Recovered on account 2' });
        emit({ kind: 'turn_completed', sessionId, partnerId, timestamp: ts, stopReason: 'end_turn' });
      });
    });

    const daemon = createMbotDaemon({
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      dbPath: sb.dbPath,
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter },
      engineServiceOptions: {
        binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir },
      },
    });

    try {
      await daemon.start();
      await daemon.service.createConversation({
        id: 'conv_t28_failover',
        kind: 'dm',
        title: 'T28 Failover',
        cwd: sb.root,
        partnerIds: ['coder'],
      });
      const pool = daemon.service.engineService.agyAccountPool;
      const acc1 = pool.upsertImportedAccount({ token: makeToken('1//0failover-1', 'acc1@example.com') }, { setDefault: true }).account;
      const acc2 = pool.upsertImportedAccount({ token: makeToken('1//0failover-2', 'acc2@example.com') }).account;

      const result = await daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_t28_failover',
        threadId: null,
        partnerId: 'coder',
        harness: 'agy',
        cwd: sb.root,
        promptText: 'Implement multi-account failover check',
        deliveryMode: 'queue',
        provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
      });

      assert.equal(result.replyText, 'Recovered on account 2');
      assert.equal(rig.openRequests.length, 2);

      // Verify --gemini-dir + appDataDir + no HOME overwrite on both opens
      const req1 = rig.openRequests[0];
      const req2 = rig.openRequests[1];
      assert.equal(req1.geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, acc1.id).geminiDir);
      assert.equal(req1.appDataDir, 'antigravity-cli');
      assert.equal(req1.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      assert.equal(req1.extraEnv?.HOME, undefined);

      assert.equal(req2.geminiDir, resolveAccountAgyAuthPaths(sb.stateDir, acc2.id).geminiDir);
      assert.equal(req2.resumeExternalSessionId, undefined);
      assert.match(rig.sentPrompts[1].text, /AGY account failover/);
      assert.match(rig.sentPrompts[1].text, /Implement multi-account failover check/);

      // Account 1 marked verificationRequired with extracted URL; lease moved cleanly to Account 2
      const snap = daemon.service.engineService.getAgyAccountsSnapshot();
      const updated1 = snap.accounts.find((a) => a.id === acc1.id)!;
      const updated2 = snap.accounts.find((a) => a.id === acc2.id)!;
      assert.equal(updated1.status, 'verification-required');
      assert.equal(updated1.verificationUrl, 'https://accounts.google.com/verify?x=9');
      assert.equal(updated1.activeLeases, 0);
      assert.equal(updated2.activeLeases, 1);

      // Direct tryExecuteAgyAccountFailover check for 429 cooldown
      const liveSessions = daemon.service.sessionPool.listConversationSessions('conv_t28_failover');
      assert.equal(liveSessions.length, 1);
      assert.equal(liveSessions[0].agyAccountId, acc2.id);
      const directHandled = await tryExecuteAgyAccountFailover(
        {
          store: daemon.service.store,
          engineService: daemon.service.engineService,
          promptText: 'Should fail over only if eligible exists',
          closeScopeSession: (k) => daemon.service.sessionPool.closeScopeSession(k),
          ensureScopeSession: (i) => daemon.service.sessionPool.ensureScopeSession(i),
          startBackgroundTurn: () => {},
        },
        liveSessions[0],
        '429 quota exceeded',
      );
      assert.equal(directHandled, false);
      const after429 = daemon.service.engineService.getAgyAccountsSnapshot().accounts.find((a) => a.id === acc2.id)!;
      assert.equal(after429.status, 'cooldown');
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });

  it('keeps agyAccountId sticky across turns under round-robin and releases lease cleanly on close', async () => {
    const sb = makeSandbox();
    writePartnerFixture(sb.partnersRootDir, 'coder');

    const rig = createScriptedAgyAdapter(async (_req, text, _idx, emit, sessionId, partnerId) => {
      const ts = new Date().toISOString();
      queueMicrotask(() => {
        emit({ kind: 'turn_started', sessionId, partnerId, timestamp: ts, promptText: text });
        emit({ kind: 'text_delta', sessionId, partnerId, timestamp: ts, delta: `ok:${text}` });
        emit({ kind: 'turn_completed', sessionId, partnerId, timestamp: ts, stopReason: 'end_turn' });
      });
    });

    const daemon = createMbotDaemon({
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      dbPath: sb.dbPath,
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerMode: 'in-process',
      adapters: { agy: rig.adapter },
      engineServiceOptions: { binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir } },
    });

    try {
      await daemon.start();

      await daemon.service.createConversation({ id: 'conv_sticky', kind: 'dm', title: 'Sticky', cwd: sb.root, partnerIds: ['coder'] });
      const pool = daemon.service.engineService.agyAccountPool;
      const acc1 = pool.upsertImportedAccount({ token: makeToken('1//0sticky-1', 's1@example.com') }, { setDefault: true }).account;
      pool.upsertImportedAccount({ token: makeToken('1//0sticky-2', 's2@example.com') });
      pool.updatePoolStrategy('round-robin');

      await daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_sticky', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
        promptText: 'Turn 1', deliveryMode: 'queue', provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
      });
      await daemon.service.sessionPool.dispatchAndWait({
        conversationId: 'conv_sticky', threadId: null, partnerId: 'coder', harness: 'agy', cwd: sb.root,
        promptText: 'Turn 2', deliveryMode: 'queue', provenance: { callerId: 'operator', callerKind: 'lead', attested: true },
      });

      assert.equal(rig.openRequests.length, 1);
      assert.equal(pool.getActiveLeases(acc1.id), 1);

      const sessions = daemon.service.sessionPool.listConversationSessions('conv_sticky');
      await daemon.service.sessionPool.closeScopeSession(sessions[0].scopeKey);
      await daemon.service.sessionPool.closeScopeSession(sessions[0].scopeKey);
      assert.equal(pool.getActiveLeases(acc1.id), 0);
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});

describe('Track T28.6: End-to-end HTTP REST CRUD & zero token leak guard', () => {
  it('supports all /api/engines/antigravity/* endpoints with zero raw secrets in HTTP responses or engines.json', async () => {
    const sb = makeSandbox();
    const gemDir = path.join(sb.hostHomeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(gemDir, { recursive: true });
    const rawCcRefresh = '1//0secret-gemini-local-refresh-9991';
    const rawCcAccess = 'ya29.secret-gemini-local-access-9991';
    const rawPasteRefresh = '1//0secret-paste-refresh-8882';
    const rawPasteAccess = 'ya29.secret-paste-access-8882';
    const rawBrowserRefresh = '1//0secret-browser-refresh-7773';

    fs.writeFileSync(
      path.join(gemDir, 'antigravity-oauth-token'),
      JSON.stringify(makeToken(rawCcRefresh, 'local-user@example.com', rawCcAccess)),
    );

    const probedUsageEnvs: Array<Record<string, string> | undefined> = [];
    const daemon = createMbotDaemon({
      workspaceRoot: sb.root,
      stateDir: sb.stateDir,
      partnersRootDir: sb.partnersRootDir,
      dbPath: sb.dbPath,
      host: '127.0.0.1',
      port: 0,
      autoStartScheduler: false,
      webUiDistDir: false,
      brokerMode: 'in-process',
      engineServiceOptions: {
        hostHomeDir: sb.hostHomeDir,
        binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir },
        verifyAntigravityTokenFn: async () => ({ subscriptionTier: 'Google AI Pro' }),
        probeAgyUsageFn: async (_bin, extraEnv) => {
          probedUsageEnvs.push(extraEnv);
          return {
            ok: true,
            quotaGroups: [{ groupName: 'Gemini Pro', buckets: [{ id: '5h', label: '5h', window: '5h', remainingPercent: 92, resetTime: null }] }],
          };
        },
        runAgyLoginProbeFn: async () => ({ authenticated: false }),
        runAgyLoginAuthFn: async ({ geminiDir, logFilePath }) => {
          const tokenPath = path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
          fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(tokenPath, JSON.stringify(makeToken(rawBrowserRefresh)), { mode: 0o600 });
          fs.writeFileSync(logFilePath, 'OAuth: authenticated successfully as browser-http@example.com\n', 'utf8');
          return { subscriptionTier: 'Google AI Ultra' };
        },
      },
    });

    const allResponseBodies: string[] = [];
    const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
      const res = await fetch(url, init);
      const rawText = await res.text();
      allResponseBodies.push(rawText);
      assert.equal(res.status, 200, `Expected 200 for ${url}, got ${res.status}: ${rawText}`);
      return (JSON.parse(rawText) as { ok: true; data: T }).data;
    };

    try {
      const addr = await daemon.start();
      const base = `${addr.baseUrl}/api/engines/antigravity`;

      const initial = await fetchJson<AntigravityAccountsSnapshot>(`${base}/accounts`);
      assert.equal(initial.accounts.length, 0);
      assert.equal(initial.strategy, 'least-busy');

      const importedToken = await fetchJson<ImportAgyBatchResult>(`${base}/accounts/import-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rawTokens: JSON.stringify(makeToken(rawPasteRefresh, 'paste@example.com', rawPasteAccess)), label: 'Pasted' }),
      });
      assert.equal(importedToken.createdCount, 1);
      const pastedId = importedToken.results[0].account!.id;

      const importedLocal = await fetchJson<ImportAgyBatchResult>(`${base}/accounts/import-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(importedLocal.createdCount, 1);
      const ccId = importedLocal.results[0].account!.id;

      const loginRes = await fetchJson<AgyBrowserLoginResult>(`${base}/accounts/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Browser HTTP' }),
      });
      assert.equal(loginRes.account.email, 'browser-http@example.com');

      const cancelIdle = await fetchJson<AgyCancelBrowserLoginResult>(`${base}/accounts/login/cancel`, { method: 'POST' });
      assert.equal(cancelIdle.cancelled, false);

      const patched = await fetchJson<AgyAccountMutationResult>(`${base}/accounts/${ccId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'CC Renamed', paused: true, weight: 5, concurrencyLimit: 3, setDefault: true }),
      });
      assert.equal(patched.account.label, 'CC Renamed');
      assert.equal(patched.account.paused, true);
      assert.equal(patched.account.weight, 5);
      assert.equal(patched.account.concurrencyLimit, 3);
      assert.equal(patched.account.isDefault, true);

      const poolUpdated = await fetchJson<AntigravityAccountsSnapshot>(`${base}/pool`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strategy: 'round-robin' }),
      });
      assert.equal(poolUpdated.strategy, 'round-robin');

      const refreshed1 = await fetchJson<AgyAccountMutationResult>(`${base}/accounts/${pastedId}/refresh-usage`, { method: 'POST' });
      const refreshed2 = await fetchJson<AgyAccountMutationResult>(`${base}/accounts/${pastedId}/usage`, { method: 'POST' });
      assert.equal(refreshed1.account.quotaGroups[0]?.buckets[0]?.remainingPercent, 92);
      assert.equal(refreshed2.account.quotaGroups[0]?.buckets[0]?.remainingPercent, 92);
      assert.equal(probedUsageEnvs[0]?.HOME, resolveAccountAgyAuthPaths(sb.stateDir, pastedId).accountDir);
      assert.equal(probedUsageEnvs[0]?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');

      const deleted = await fetchJson<AgyAccountDeleteResult>(`${base}/accounts/${pastedId}`, { method: 'DELETE' });
      assert.equal(deleted.deletedId, pastedId);
      assert.equal(fs.existsSync(resolveAccountAgyAuthPaths(sb.stateDir, pastedId).accountDir), false);

      // Zero raw refresh/access token leaks anywhere in HTTP responses or engines.json
      const enginesJson = fs.readFileSync(path.join(sb.stateDir, 'engines.json'), 'utf8');
      const combined = [...allResponseBodies, enginesJson].join('\n');
      for (const secret of [rawCcRefresh, rawCcAccess, rawPasteRefresh, rawPasteAccess, rawBrowserRefresh]) {
        assert.equal(combined.includes(secret), false, `Secret leaked: ${secret}`);
      }
    } finally {
      await daemon.stop({ shutdownSessions: true, killSessions: true });
    }
  });
});

describe('Track T28.7: Antigravity account priority reorder', () => {
  it('reorderAgyAccounts persists custom priority order, preserves unlisted accounts, and drives order strategy selection', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-reorder-'));
    try {
      const store = new EngineConfigStore(root);
      const pool = new AgyAccountPool({ store, stateDir: root });
      const mk = (rt: string, email: string) => ({ auth_method: 'oauth' as const, token: { access_token: 'ya29.test', refresh_token: rt, token_type: 'Bearer', expiry_date: Date.now() + 3600_000 }, id_token_email: email });
      const a1 = pool.upsertImportedAccount({ token: mk('1//0g_order_1', 'first@example.com') }).account;
      const a2 = pool.upsertImportedAccount({ token: mk('1//0g_order_2', 'second@example.com') }).account;
      const a3 = pool.upsertImportedAccount({ token: mk('1//0g_order_3', 'third@example.com') }).account;

      const snap = pool.reorderAccounts([a3.id, a1.id]);
      assert.deepEqual(snap.accounts.map((a) => a.id), [a3.id, a1.id, a2.id]);
      pool.updatePoolStrategy('order');
      pool.updateAccount(a3.id, { setDefault: true });
      assert.equal(pool.selectAccount()?.id, a3.id);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
