/**
 * Purpose: Unit and route-level tests for Antigravity CLI 1.5.28 Pillar 1 & Pillar 4 engine alignment.
 * Context: Covers headless --no-browser login, --status, safe agy logout + session retirement, quota hardening, and model preservation.
 * Exports/Usage: Executed via `node --experimental-strip-types --test packages/daemon-server/tests/agy-1528-engines.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyAccountPool,
  AgyHeadlessLoginCoordinator,
  checkAgyCliLoginStatus,
  classifyAgyQuotaPool,
  computeAgyAccountStatus,
  detectAgyRuntimeModelFallback,
  EngineConfigStore,
  EngineService,
  normalizeAgyResetTime,
  parseAgyUsageJson,
  resolveAccountAgyAuthPaths,
  resolvePreservedAgyModel,
  runAgyCliLogout,
  type CatalogModelEntry,
  type DaemonServiceFacade,
  type StoredAntigravityToken,
} from '../src/index.ts';
import { resolveQuotaRemainingForBucket } from '../src/engines/agy-account-allocation.ts';
import { buildAgyAccountsRoutes } from '../src/http/agy-accounts-routes.ts';
import type { HttpRouteHelpers } from '../src/http/settings-partner-routes.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-agy-1528-'));
  tempDirs.push(root);
  const stateDir = path.join(root, '.mbot');
  const binDir = path.join(root, 'bin');
  const hostHomeDir = path.join(root, 'host-home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(hostHomeDir, { recursive: true });
  return { root, stateDir, binDir, hostHomeDir };
}

function makeToken(refreshToken: string, email?: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer',
    ...(email ? { id_token_email: email } : {}),
    token: {
      access_token: 'ya29.test-access',
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '2026-12-31T00:00:00Z',
    },
  };
}

function writeFakeHeadlessAgyBinary(binDir: string, options: {
  authUrl: string;
  tokenJson?: StoredAntigravityToken;
  exitCode?: number;
  writeSymlink?: boolean;
  captureEnvPath?: string;
}): string {
  const binPath = path.join(binDir, 'agy');
  const tokenPayload = options.tokenJson ? JSON.stringify(options.tokenJson) : '';
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const args = process.argv.slice(2);',
    options.captureEnvPath
      ? `fs.writeFileSync(${JSON.stringify(options.captureEnvPath)}, JSON.stringify({ args, home: process.env.HOME, forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, homeMode: fs.statSync(process.env.HOME).mode & 0o777 }));`
      : '',
    'if (args[0] === "--version") { console.log("1.5.28"); process.exit(0); }',
    'if (args[0] === "login" && args[1] === "--status") {',
    '  const tok = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");',
    '  process.exit(fs.existsSync(tok) ? 0 : 1);',
    '}',
    'if (args[0] === "logout") {',
    '  const tok = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");',
    '  if (!fs.existsSync(tok)) process.exit(1);',
    '  fs.rmSync(tok, { force: true });',
    '  process.exit(0);',
    '}',
    'if (args[0] === "login" && args[1] === "--no-browser") {',
    `  process.stdout.write(${JSON.stringify(`Visit URL: ${options.authUrl}\nPaste authorization code: `)});`,
    '  let buf = "";',
    '  process.stdin.setEncoding("utf8");',
    '  process.stdin.on("data", (chunk) => {',
    '    buf += chunk;',
    '    if (!buf.includes("\\n")) return;',
    `    const exitCode = ${options.exitCode ?? 0};`,
    '    if (exitCode !== 0) { process.stderr.write("OAuth code exchange failed"); process.exit(exitCode); }',
    '    const cliDir = path.join(process.env.HOME, ".gemini", "antigravity-cli");',
    '    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });',
    options.writeSymlink
      ? '    const target = path.join(process.env.HOME, "outside-token"); fs.writeFileSync(target, "{}"); fs.symlinkSync(target, path.join(cliDir, "antigravity-oauth-token"));'
      : tokenPayload
        ? `    fs.writeFileSync(path.join(cliDir, "antigravity-oauth-token"), ${JSON.stringify(tokenPayload)}, { mode: 0o600 });`
        : '',
    '    process.exit(0);',
    '  });',
    '}',
  ].filter(Boolean).join('\n');
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

describe('Pillar 1: AgyHeadlessLoginCoordinator & agy login --status', () => {
  it('captures OAuth URL from --no-browser, exchanges code via stdin, verifies --status, and isolates 0o700 HOME', async () => {
    const sb = makeSandbox();
    const capturePath = path.join(sb.root, 'captured-login-env.json');
    const authUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz';
    const fakeAgy = writeFakeHeadlessAgyBinary(sb.binDir, {
      authUrl,
      tokenJson: makeToken('1//0headless-refresh-1', 'headless@example.com'),
      captureEnvPath: capturePath,
    });
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const coordinator = new AgyHeadlessLoginCoordinator({
      workspaceRoot: sb.root,
      pool,
      getBinaryPath: () => fakeAgy,
    });

    try {
      const startRes = await coordinator.startLogin({ label: 'Headless Test' });
      assert.equal(startRes.authUrl, authUrl);
      assert.ok(startRes.sessionId.startsWith('headless_'));
      assert.equal(startRes.status.running, true);
      assert.equal(startRes.status.stage, 'awaiting-code');
      assert.equal(startRes.snapshot.headlessLogin?.stage, 'awaiting-code');

      const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8')) as {
        args: string[]; home: string; forceFile: string; homeMode: number;
      };
      assert.deepEqual(captured.args, ['login', '--no-browser']);
      assert.equal(captured.forceFile, '1');
      assert.equal(captured.homeMode, 0o700);

      await assert.rejects(() => coordinator.startLogin(), /already in progress/i);
      await assert.rejects(() => coordinator.submitCode({ sessionId: 'wrong', code: 'abc' }), /does not match/i);
      await assert.rejects(() => coordinator.submitCode({ sessionId: startRes.sessionId, code: '   ' }), /required/i);

      const completeRes = await coordinator.submitCode({
        sessionId: startRes.sessionId,
        code: '  4/0Atest-auth-code  ',
      });
      assert.equal(completeRes.action, 'created');
      assert.equal(completeRes.account.email, 'headless@example.com');
      assert.equal(completeRes.account.label, 'Headless Test');
      assert.equal(completeRes.account.status, 'ready');
      assert.equal(completeRes.snapshot.headlessLogin?.running, false);
      assert.equal(fs.existsSync(captured.home), false, 'Temp isolated HOME must be cleaned up');
    } finally {
      coordinator.cancelLogin();
    }
  });

  it('supports cancelLogin cleanup and rejects symlinked or missing token files and failed --status', async () => {
    const sb = makeSandbox();
    const fakeAgy = writeFakeHeadlessAgyBinary(sb.binDir, {
      authUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=cancel',
      writeSymlink: true,
    });
    const store = new EngineConfigStore(sb.stateDir);
    const pool = new AgyAccountPool({ stateDir: sb.stateDir, store });
    const coordinator = new AgyHeadlessLoginCoordinator({
      workspaceRoot: sb.root,
      pool,
      getBinaryPath: () => fakeAgy,
    });

    assert.equal(coordinator.cancelLogin().cancelled, false);
    await coordinator.startLogin();
    const cancelled = coordinator.cancelLogin();
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.snapshot.headlessLogin?.running, false);

    const s2 = await coordinator.startLogin();
    await assert.rejects(
      () => coordinator.submitCode({ sessionId: s2.sessionId, code: 'code-1' }),
      /without writing an isolated regular token file/i,
    );
    assert.equal(coordinator.getStatus().running, false);

    const emptyHome = path.join(sb.root, 'status-empty');
    const signedHome = path.join(sb.root, 'status-signed');
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(path.join(signedHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(signedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{}');
    assert.equal(await checkAgyCliLoginStatus(fakeAgy, { HOME: emptyHome }), false);
    assert.equal(await checkAgyCliLoginStatus(fakeAgy, { HOME: signedHome }), true);
  });
});

describe('Pillar 1: Safe agy logout, logged-out guard, session retirement, and HTTP routes', () => {
  it('clears isolated token files, persists logged-out status, blocks selection, retires sessions, and recovers on re-login', async () => {
    const sb = makeSandbox();
    const fakeAgy = writeFakeHeadlessAgyBinary(sb.binDir, {
      authUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=relogin',
      tokenJson: makeToken('1//0relogin-refresh', 'user@example.com'),
    });
    const retiredCalls: string[] = [];
    const engine = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      hostHomeDir: sb.hostHomeDir,
      binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir },
      onAgyAccountLoggedOut: async (accountId) => {
        retiredCalls.push(accountId);
        return 3;
      },
    });

    const imported = engine.agyAccountPool.upsertImportedAccount(
      { token: makeToken('1//0initial-refresh', 'user@example.com'), label: 'Primary' },
      { setDefault: true },
    );
    const accId = imported.account.id;
    const paths = resolveAccountAgyAuthPaths(sb.stateDir, accId);
    assert.equal(fs.existsSync(paths.tokenPath), true);
    assert.equal(fs.existsSync(paths.googleAccountsPath), true);
    assert.equal(engine.hasReadyAgyCredential(), true);

    const logoutRes = await engine.logoutAgyAccount(accId);
    assert.equal(logoutRes.accountId, accId);
    assert.equal(logoutRes.loggedOut, true);
    assert.equal(logoutRes.retiredSessions, 3);
    assert.deepEqual(retiredCalls, [accId]);
    assert.equal(logoutRes.snapshot.accounts[0]?.status, 'logged-out');
    assert.equal(logoutRes.snapshot.accounts[0]?.loggedOut, true);
    assert.equal(fs.existsSync(paths.tokenPath), false);
    assert.equal(fs.existsSync(paths.googleAccountsPath), false);

    // Reload store from disk and verify loggedOut persists and prevents selection/resurrection.
    const reloadedStore = new EngineConfigStore(sb.stateDir);
    const reloadedPool = new AgyAccountPool({ stateDir: sb.stateDir, store: reloadedStore });
    assert.equal(reloadedPool.listAccounts()[0]?.status, 'logged-out');
    assert.equal(reloadedPool.selectAccount({ preferredAccountId: accId }), null);
    assert.equal(reloadedPool.resolveLaunchIsolation(accId), null);
    assert.equal(engine.hasReadyAgyCredential(), false);
    const statusAfterLogout = await engine.getEnginesStatus({ refresh: false });
    assert.equal(statusAfterLogout.agy.loggedIn, false);

    // computeAgyAccountStatus prioritizes logged-out even when paused is toggled.
    const patched = engine.updateAgyAccount(accId, { paused: false });
    assert.equal(patched.account.status, 'logged-out');
    assert.equal(
      computeAgyAccountStatus({ ...patched.account, paused: true, verificationRequired: true }),
      'logged-out',
    );

    // Tolerate idempotent runAgyCliLogout when already logged out.
    await runAgyCliLogout({
      binaryPath: fakeAgy,
      accountDir: paths.accountDir,
      tokenPath: paths.tokenPath,
      googleAccountsPath: paths.googleAccountsPath,
    });

    // Explicit re-login recovers the same account back to ready.
    const started = await engine.startAgyHeadlessLogin();
    const relogged = await engine.completeAgyHeadlessLogin({ sessionId: started.sessionId, code: 'reauth-code' });
    assert.equal(relogged.action, 'updated');
    assert.equal(relogged.account.id, accId);
    assert.equal(relogged.account.status, 'ready');
    assert.equal(relogged.account.loggedOut, undefined);
    assert.equal(engine.hasReadyAgyCredential(), true);
  });

  it('wires headless start/complete/cancel and :id/logout REST routes in buildAgyAccountsRoutes', async () => {
    const sb = makeSandbox();
    const fakeAgy = writeFakeHeadlessAgyBinary(sb.binDir, {
      authUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=http-route',
      tokenJson: makeToken('1//0route-refresh', 'route@example.com'),
    });
    const engine = new EngineService({
      stateDir: sb.stateDir,
      workspaceRoot: sb.root,
      hostHomeDir: sb.hostHomeDir,
      binaryOptions: { env: { PATH: sb.binDir }, homeDir: sb.hostHomeDir },
    });
    engine.setOnAgyAccountLoggedOut(() => 2);
    assert.ok(fakeAgy);

    const helpers: HttpRouteHelpers = {
      route: (method, pathSpec, handler) => {
        const paramNames: string[] = [];
        const regexBody = pathSpec.replace(/:([a-zA-Z0-9_]+)/g, (_m, name: string) => {
          paramNames.push(name);
          return '([^/]+)';
        });
        return { method, pattern: new RegExp(`^${regexBody}$`), paramNames, handler };
      },
      sendJson: (res, status, payload) => {
        (res as unknown as { status: number; payload: unknown }).status = status;
        (res as unknown as { status: number; payload: unknown }).payload = payload;
      },
      readJsonBody: async (req) => (req as unknown as { body?: unknown }).body ?? {},
      parseSchema: (schema, raw) => schema.parse(raw),
    };
    const routes = buildAgyAccountsRoutes(
      { engineService: engine } as unknown as DaemonServiceFacade,
      helpers,
    );

    const invoke = async (method: string, reqPath: string, body: unknown = {}) => {
      for (const def of routes) {
        if (def.method !== method) continue;
        const match = def.pattern.exec(reqPath);
        if (!match) continue;
        const params: Record<string, string> = {};
        def.paramNames.forEach((name, idx) => { params[name] = decodeURIComponent(match[idx + 1] ?? ''); });
        const res: { status?: number; payload?: unknown } = {};
        await def.handler({ req: { body } as never, res: res as never, url: new URL(`http://localhost${reqPath}`) }, params);
        return res as { status: number; payload: { ok: boolean; data: Record<string, unknown> } };
      }
      assert.fail(`Route missing: ${method} ${reqPath}`);
    };

    const started = await invoke('POST', '/api/engines/antigravity/accounts/login/headless/start', { label: 'Route User' });
    assert.equal(started.status, 200);
    assert.ok(started.payload.data.sessionId);

    const cancelled = await invoke('POST', '/api/engines/antigravity/accounts/login/headless/cancel');
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.payload.data.cancelled, true);

    const started2 = await invoke('POST', '/api/engines/antigravity/accounts/login/headless/start', { label: 'Route User' });
    const completed = await invoke('POST', '/api/engines/antigravity/accounts/login/headless/complete', {
      sessionId: started2.payload.data.sessionId,
      code: 'route-code',
    });
    assert.equal(completed.status, 200);
    const accountId = String((completed.payload.data.account as { id: string }).id);

    const loggedOut = await invoke('POST', `/api/engines/antigravity/accounts/${accountId}/logout`);
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.payload.data.loggedOut, true);
    assert.equal(loggedOut.payload.data.retiredSessions, 2);
  });
});

describe('Pillar 4: Quota hardening (reset_time, null percent, Gemini vs 3P pools)', () => {
  it('normalizes zero/epoch/invalid reset_time to null and classifies Gemini vs 3P pools', () => {
    for (const bad of ['', '   ', '0', '-5', '0001-01-01T00:00:00Z', '1970-01-01T00:00:00Z', '1970-01-01T08:00:00+08:00', '1970-05-01T00:00:00Z', 'bad-date', null, undefined, 0]) {
      assert.equal(normalizeAgyResetTime(bad), null, `Expected null for ${String(bad)}`);
    }
    assert.equal(normalizeAgyResetTime(' 2026-12-08T07:05:49Z '), '2026-12-08T07:05:49Z');

    assert.equal(classifyAgyQuotaPool('Gemini Models'), 'gemini');
    assert.equal(classifyAgyQuotaPool('Claude and GPT models'), '3p');
    assert.equal(classifyAgyQuotaPool('3P Models'), '3p');
    assert.equal(classifyAgyQuotaPool('Anthropic / OpenAI'), '3p');
    assert.equal(classifyAgyQuotaPool('Misc Quota'), 'other');
  });

  it('preserves null remainingPercent vs explicit 0, filters zero reset_time, and sorts gemini -> 3p -> other', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Other Tools',
              buckets: [{ window: 'monthly', remaining_fraction: 0.5, reset_time: '0001-01-01T00:00:00Z' }],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { window: 'weekly', reset_time: '0' },
                { window: '5h', remaining_percent: '0', reset_time: '1970-01-01T00:00:00Z' },
              ],
            },
            {
              name: 'Gemini Models',
              buckets: [
                { window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-15T00:00:00Z' },
                { window: '5h', remaining_fraction: 0, reset_time: '2026-12-11T00:00:00Z' },
              ],
            },
          ],
        },
      },
    });

    const groups = parseAgyUsageJson(raw);
    assert.deepEqual(groups.map((g) => g.pool), ['gemini', '3p', 'other']);
    assert.equal(groups[0]?.buckets[0]?.id, 'gemini-weekly');
    assert.equal(groups[0]?.buckets[0]?.remainingPercent, 75);
    assert.equal(groups[0]?.buckets[0]?.pool, 'gemini');
    assert.equal(groups[0]?.buckets[1]?.id, 'gemini-5h');
    assert.equal(groups[0]?.buckets[1]?.remainingPercent, 0);

    assert.equal(groups[1]?.buckets[0]?.id, '3p-weekly');
    assert.equal(groups[1]?.buckets[0]?.remainingPercent, null);
    assert.equal(groups[1]?.buckets[0]?.resetTime, null);
    assert.equal(groups[1]?.buckets[1]?.id, '3p-5h');
    assert.equal(groups[1]?.buckets[1]?.remainingPercent, 0);
    assert.equal(groups[1]?.buckets[1]?.resetTime, null);

    assert.equal(groups[2]?.buckets[0]?.id, 'other-tools:monthly');
    assert.equal(groups[2]?.buckets[0]?.resetTime, null);

    // Null remainingPercent must be treated as unknown (100), not exhausted (0).
    assert.equal(
      resolveQuotaRemainingForBucket({ quotaGroups: [{ groupName: '3P', pool: '3p', buckets: [groups[1].buckets[0]] }] }, 'claude'),
      100,
    );
    assert.equal(
      resolveQuotaRemainingForBucket({ quotaGroups: groups }, 'claude'),
      0,
    );
  });
});

describe('Pillar 4: Model preservation & runtime fallback notice', () => {
  const mkEntry = (id: string, overrides?: Partial<CatalogModelEntry>): CatalogModelEntry => ({
    id,
    name: id,
    engine: 'agy',
    isOrchestrator: false,
    effortLevels: ['low', 'medium', 'high'],
    supportsUltracode: false,
    available: true,
    enabled: true,
    ...overrides,
  });

  it('preserves valid AGY model across empty/unprobed catalogs and account switches', () => {
    const restart = resolvePreservedAgyModel({ previousModelId: 'gemini-4-neon' });
    assert.deepEqual(restart, { effectiveModelId: 'gemini-4-neon', preserved: true });

    const unprobedFallback = resolvePreservedAgyModel({
      requestedModelId: 'gemini-4-hydrogen',
      catalogModels: [mkEntry('gemini-4-neon', { available: false }), mkEntry('gemini-4-hydrogen', { available: false })],
    });
    assert.deepEqual(unprobedFallback, { effectiveModelId: 'gemini-4-hydrogen', preserved: true });

    const customSlug = resolvePreservedAgyModel({
      requestedModelId: 'gemini-future-preview',
      catalogModels: [mkEntry('gemini-4-neon')],
    });
    assert.deepEqual(customSlug, { effectiveModelId: 'gemini-future-preview', preserved: true });
  });

  it('resolves fallback with AgyModelFallbackNotice when unavailable or disabled in populated catalog', () => {
    const unavailable = resolvePreservedAgyModel({
      requestedModelId: 'claude-opus-5-5',
      catalogModels: [
        mkEntry('claude-opus-5-5', { available: false }),
        mkEntry('claude-sonnet-5-5', { available: true }),
        mkEntry('gemini-4-hydrogen', { available: true }),
      ],
    });
    assert.equal(unavailable.preserved, false);
    assert.equal(unavailable.effectiveModelId, 'claude-sonnet-5-5');
    assert.deepEqual(unavailable.fallbackNotice, {
      requestedModelId: 'claude-opus-5-5',
      resolvedModelId: 'claude-sonnet-5-5',
      reason: 'Requested model is unavailable in the active Antigravity catalog.',
    });

    const disabled = resolvePreservedAgyModel({
      requestedModelId: 'gemini-4-neon',
      disabledModelIds: ['gemini-4-neon'],
      catalogModels: [mkEntry('gemini-4-neon'), mkEntry('gemini-4-hydrogen')],
    });
    assert.equal(disabled.preserved, false);
    assert.equal(disabled.effectiveModelId, 'gemini-4-hydrogen');
    assert.equal(disabled.fallbackNotice?.requestedModelId, 'gemini-4-neon');
    assert.equal(disabled.fallbackNotice?.resolvedModelId, 'gemini-4-hydrogen');

    assert.equal(detectAgyRuntimeModelFallback('gemini-4-neon', 'gemini-4-neon'), undefined);
    assert.deepEqual(detectAgyRuntimeModelFallback('claude-opus-5-5', 'gemini-4-hydrogen'), {
      requestedModelId: 'claude-opus-5-5',
      resolvedModelId: 'gemini-4-hydrogen',
      reason: 'Antigravity runtime resolved model "gemini-4-hydrogen" instead of requested "claude-opus-5-5".',
    });
  });
});
