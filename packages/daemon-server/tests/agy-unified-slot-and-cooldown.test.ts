/**
 * Purpose: Comprehensive unit and integration tests for AGY 1.5.28+/1.5.30+ dual-slot credentials, auto-update suppression, and cooldown recovery.
 * Context: Verifies agy-credential-slot.ts, agy-isolated-auth.ts, agy-cli-login.ts, agy-browser-login.ts, agy-account-usage.ts, and agy-account-pool.ts.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/agy-unified-slot-and-cooldown.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, node:test, node:assert/strict, ../src/engines/*.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { QuotaGroupStatus, StoredAntigravityToken } from '../src/contracts.ts';
import { AgyAccountPool } from '../src/engines/agy-account-pool.ts';
import {
  buildAgyUsageSpawnEnv,
  buildUsageProbeAccountPatch,
  readAgyLocalIdentity,
} from '../src/engines/agy-account-usage.ts';
import { AgyBrowserLoginCoordinator } from '../src/engines/agy-browser-login.ts';
import { AgyHeadlessLoginCoordinator, runAgyCliLogout } from '../src/engines/agy-cli-login.ts';
import {
  AGY_COOLDOWN_RECOVERY_MIN_PERCENT,
  AGY_LEGACY_TOKEN_FILENAME,
  AGY_UNIFIED_SESSION_FLAG_FILENAME,
  AGY_UNIFIED_TOKEN_FILENAME,
  agySupportsTopLevelLogin,
  agySupportsUnifiedSlot,
  clearAllAgyTokenFiles,
  extractAgyTokenEmailCaseInsensitive,
  extractAgyValidationUrl,
  isAgyUnifiedLoginEnabled,
  parseAgySemver,
  resolveActiveAgyTokenFile,
  shouldAutoClearAgyCooldown,
  writeSlottedAgyTokenAtomic,
} from '../src/engines/agy-credential-slot.ts';
import {
  buildAgyAccountCliEnv,
  clearIsolatedAgyAuthFiles,
  readAllHostAgyCredentialsForImport,
  resolveAccountAgyAuthPaths,
  resolveAgyStatusFromProbe,
  resolveIsolatedAgyAuthPaths,
  writeAccountAgyTokenAtomic,
} from '../src/engines/agy-isolated-auth.ts';
import { EngineConfigStore } from '../src/engines/engine-store.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'mbot-agy-slot-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function makeQuotaGroups(geminiPct: number | null, threePPct?: number | null): QuotaGroupStatus[] {
  const groups: QuotaGroupStatus[] = [];
  if (geminiPct !== null) {
    groups.push({
      groupName: 'Gemini Models',
      pool: 'gemini',
      buckets: [{ id: 'gemini-5h', label: '5h', window: '5h', remainingPercent: geminiPct, resetTime: null, pool: 'gemini' }],
    });
  }
  if (threePPct !== undefined && threePPct !== null) {
    groups.push({
      groupName: 'Claude and GPT models',
      pool: '3p',
      buckets: [{ id: '3p-5h', label: '5h', window: '5h', remainingPercent: threePPct, resetTime: null, pool: '3p' }],
    });
  }
  return groups;
}

describe('P0: agy-credential-slot pure dual-slot, semver, email, and validation URL helpers', () => {
  it('parses AGY_UNIFIED_LOGIN case-insensitively and defaults to enabled', () => {
    assert.equal(isAgyUnifiedLoginEnabled({}), true);
    assert.equal(isAgyUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: '1' }), true);
    assert.equal(isAgyUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: 'true' }), true);
    assert.equal(isAgyUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: '0' }), false);
    assert.equal(isAgyUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: 'false' }), false);
    assert.equal(isAgyUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: ' FALSE ' }), false);
    assert.equal(isAgyUnifiedLoginEnabled({ agy_unified_login: '0' }), false);
  });

  it('resolves unified vs legacy slot, enforces 0o700/0o600 atomic writes, and cleans opposite slot safely', () => {
    const cliDir = path.join(makeTempDir(), '.gemini', 'antigravity-cli');
    const empty = resolveActiveAgyTokenFile(cliDir, {});
    assert.equal(empty.slot, 'legacy');
    assert.equal(empty.exists, false);

    // Write legacy first
    const legacyPath = writeSlottedAgyTokenAtomic(cliDir, JSON.stringify(makeToken('1//legacy-1', 'a@example.com')), 'legacy');
    assert.equal(path.basename(legacyPath), AGY_LEGACY_TOKEN_FILENAME);
    assert.equal(fs.statSync(cliDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(legacyPath).mode & 0o777, 0o600);
    assert.deepEqual(resolveActiveAgyTokenFile(cliDir, {}).slot, 'legacy');

    // Switch to unified: writes unified token + 0-byte flag and removes stale legacy
    const unifiedPath = writeSlottedAgyTokenAtomic(cliDir, JSON.stringify(makeToken('1//unified-1', 'b@example.com')), 'unified');
    const flagPath = path.join(cliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME);
    assert.equal(path.basename(unifiedPath), AGY_UNIFIED_TOKEN_FILENAME);
    assert.equal(fs.statSync(unifiedPath).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(flagPath), true);
    assert.equal(fs.statSync(flagPath).size, 0);
    assert.equal(fs.statSync(flagPath).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(legacyPath), false);

    // Resolution prefers unified when enabled, falls back to legacy when AGY_UNIFIED_LOGIN=0
    const activeUnified = resolveActiveAgyTokenFile(cliDir, {});
    assert.equal(activeUnified.slot, 'unified');
    assert.equal(activeUnified.tokenPath, unifiedPath);
    assert.equal(activeUnified.exists, true);

    const disabledUnified = resolveActiveAgyTokenFile(cliDir, { AGY_UNIFIED_LOGIN: '0' });
    assert.equal(disabledUnified.slot, 'legacy');
    assert.equal(disabledUnified.exists, false);

    // Switch back to legacy removes flag and unified token
    writeSlottedAgyTokenAtomic(cliDir, JSON.stringify(makeToken('1//legacy-2', 'c@example.com')), 'legacy');
    assert.equal(fs.existsSync(legacyPath), true);
    assert.equal(fs.existsSync(flagPath), false);
    assert.equal(fs.existsSync(unifiedPath), false);

    // clearAllAgyTokenFiles removes all 3 files idempotently
    writeSlottedAgyTokenAtomic(cliDir, '{}', 'unified');
    fs.writeFileSync(legacyPath, '{}', { mode: 0o600 });
    clearAllAgyTokenFiles(cliDir);
    assert.equal(fs.existsSync(unifiedPath), false);
    assert.equal(fs.existsSync(flagPath), false);
    assert.equal(fs.existsSync(legacyPath), false);
    clearAllAgyTokenFiles(cliDir);
  });

  it('extracts id_token_email case-insensitively with last non-empty value winning', () => {
    assert.equal(extractAgyTokenEmailCaseInsensitive(undefined), null);
    assert.equal(extractAgyTokenEmailCaseInsensitive({ ID_TOKEN_EMAIL: 'upper@example.com' }), 'upper@example.com');
    assert.equal(
      extractAgyTokenEmailCaseInsensitive({
        id_token_email: 'first@example.com',
        Id_Token_Email: 'second@example.com',
        ID_TOKEN_EMAIL: '   ',
      }),
      'second@example.com',
    );
  });

  it('parses semver and evaluates 1.5.28+ login and 1.5.30+ unified slot capability flags', () => {
    assert.deepEqual(parseAgySemver('agy 1.5.30 (build 42)'), { major: 1, minor: 5, patch: 30 });
    assert.equal(parseAgySemver('unknown'), null);
    assert.equal(agySupportsTopLevelLogin('1.5.27'), false);
    assert.equal(agySupportsTopLevelLogin('1.5.28'), true);
    assert.equal(agySupportsTopLevelLogin('1.6.0'), true);
    assert.equal(agySupportsUnifiedSlot('1.5.29'), false);
    assert.equal(agySupportsUnifiedSlot('1.5.30'), true);
    assert.equal(agySupportsUnifiedSlot({ major: 2, minor: 0, patch: 0 }), true);
    assert.equal(agySupportsUnifiedSlot(null), false);
  });

  it('extracts validation_url from JSON, key-value text, and accounts.google.com signin/continue', () => {
    assert.equal(
      extractAgyValidationUrl('{"error":"VALIDATION_REQUIRED","validation_url":"https://accounts.google.com/v3/signin/continue?a=1\\u0026b=2"}'),
      'https://accounts.google.com/v3/signin/continue?a=1&b=2',
    );
    assert.equal(
      extractAgyValidationUrl('VALIDATION_REQUIRED: validation_url=https://example.test/verify?tok=abc.'),
      'https://example.test/verify?tok=abc',
    );
    assert.equal(
      extractAgyValidationUrl('Open https://accounts.google.com/signin/continue?sarp=1&scc=1 to continue.'),
      'https://accounts.google.com/signin/continue?sarp=1&scc=1',
    );
    assert.equal(extractAgyValidationUrl('plain failure without url'), null);
  });
});

describe('P1: Cooldown auto-clear policy & transient unconfirmed identity guard', () => {
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const activeCooldown = '2026-12-20T13:00:00Z';
  const expiredCooldown = '2026-12-20T11:30:00Z';

  it('keeps active cooldown when all numeric buckets are below threshold, and clears on gemini recovery even with 3p at 0%', () => {
    assert.equal(AGY_COOLDOWN_RECOVERY_MIN_PERCENT, 5);
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: false, quotaGroups: makeQuotaGroups(100) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      false,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(0, 0) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      false,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(4, 0) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      false,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(5, 0) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      true,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(100, 0) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      true,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(null, 20) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      true,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(null, 2) }, { cooldownUntil: activeCooldown }, nowMs, nowMs),
      false,
    );
    assert.equal(
      shouldAutoClearAgyCooldown({ ok: true, quotaGroups: makeQuotaGroups(0, 0) }, { cooldownUntil: expiredCooldown }, nowMs, nowMs),
      true,
    );
  });

  it('rejects stale probe started before newer quotaUpdatedAt and leaves transient failures non-destructive', () => {
    const staleStart = Date.parse('2026-12-20T11:55:00Z');
    const newerUpdated = '2026-12-20T11:58:00Z';
    assert.equal(
      shouldAutoClearAgyCooldown(
        { ok: true, quotaGroups: makeQuotaGroups(100) },
        { cooldownUntil: activeCooldown, quotaUpdatedAt: newerUpdated },
        staleStart,
        nowMs,
      ),
      false,
    );

    const exhaustedPatch = buildUsageProbeAccountPatch(
      { ok: true, quotaGroups: makeQuotaGroups(0, 0) },
      { cooldownUntil: activeCooldown, quotaUpdatedAt: null },
      { probeStartedAtMs: nowMs, nowMs },
    );
    assert.equal('cooldownUntil' in exhaustedPatch, false);

    const recoveredPatch = buildUsageProbeAccountPatch(
      { ok: true, quotaGroups: makeQuotaGroups(80, 0) },
      { cooldownUntil: activeCooldown, quotaUpdatedAt: null },
      { probeStartedAtMs: nowMs, nowMs },
    );
    assert.equal(recoveredPatch.cooldownUntil, null);

    const transientFailPatch = buildUsageProbeAccountPatch({
      ok: false,
      quotaGroups: [],
      error: 'temporary network timeout',
    });
    assert.equal(transientFailPatch.lastError, 'temporary network timeout');
    assert.equal('loggedOut' in transientFailPatch, false);
  });

  it('sets AGY_CLI_DISABLE_AUTO_UPDATE=true across platforms without clobbering explicit overrides', () => {
    const prev = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    try {
      const env = buildAgyUsageSpawnEnv({ HOME: '/tmp/agy-test-home' });
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

      const overridden = buildAgyUsageSpawnEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: 'false' });
      assert.equal(overridden.AGY_CLI_DISABLE_AUTO_UPDATE, 'false');

      const cliEnv = buildAgyAccountCliEnv('/tmp/agy-acct');
      assert.equal(cliEnv.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    } finally {
      if (prev !== undefined) process.env.AGY_CLI_DISABLE_AUTO_UPDATE = prev;
    }
  });
});

describe('P0/P1 integration: isolated auth, pool refresh cooldown recovery, headless & browser unified slot login', () => {
  it('reads unified slot credentials with case-insensitive ID_TOKEN_EMAIL in host import and local identity', () => {
    const root = makeTempDir();
    const cliDir = path.join(root, '.gemini', 'antigravity-cli');
    writeSlottedAgyTokenAtomic(
      cliDir,
      JSON.stringify({
        auth_method: 'consumer',
        ID_TOKEN_EMAIL: 'unified-host@example.com',
        token: { access_token: 'ya29.u', token_type: 'Bearer', refresh_token: '1//0unified-host-tok', expiry: '2026-12-31T00:00:00Z' },
      }),
      'unified',
    );

    const candidates = readAllHostAgyCredentialsForImport(root);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].email, 'unified-host@example.com');

    const identity = readAgyLocalIdentity({
      useImportedTokenFile: true,
      paths: {
        tokenFilePath: path.join(cliDir, AGY_LEGACY_TOKEN_FILENAME),
        googleAccountsPath: path.join(root, '.gemini', 'google_accounts.json'),
      },
    });
    assert.equal(identity.email, 'unified-host@example.com');

    const isolated = resolveIsolatedAgyAuthPaths(path.join(root, 'state'));
    writeSlottedAgyTokenAtomic(path.dirname(isolated.tokenFilePath), '{}', 'unified');
    clearIsolatedAgyAuthFiles(isolated);
    assert.equal(resolveActiveAgyTokenFile(path.dirname(isolated.tokenFilePath)).exists, false);
  });

  it('AgyAccountPool preserves active cooldown on 0% refresh, clears on recovery, and blocks stale in-flight probe', async () => {
    const stateDir = makeTempDir();
    const store = new EngineConfigStore(stateDir);
    const pool = new AgyAccountPool({ stateDir, store });
    const created = pool.upsertImportedAccount({ token: makeToken('1//0pool-cd-refresh', 'cd@example.com') }).account;

    const t0 = Date.parse('2026-12-20T12:00:00Z');
    store.updateAgyAccount(created.id, { cooldownUntil: new Date(t0 + 60 * 60_000).toISOString(), quotaUpdatedAt: new Date(t0 - 60_000).toISOString() });

    // Refresh returning 0% across pools must keep cooldown active
    const stillExhausted = await pool.refreshAccountUsage(
      created.id,
      '/usr/bin/true',
      async () => ({ ok: true, quotaGroups: makeQuotaGroups(0, 0) }),
      undefined,
      { force: true, nowMs: t0 },
    );
    assert.equal(stillExhausted.account.status, 'cooldown');
    assert.ok(stillExhausted.account.cooldownUntil);

    // Refresh where a newer quotaUpdatedAt lands while probe is in-flight must NOT clear cooldown
    const t1 = t0 + 10_000;
    const staleRace = await pool.refreshAccountUsage(
      created.id,
      '/usr/bin/true',
      async () => {
        store.updateAgyAccount(created.id, { quotaUpdatedAt: new Date(t1 + 5_000).toISOString() });
        return { ok: true, quotaGroups: makeQuotaGroups(100, 100) };
      },
      undefined,
      { force: true, nowMs: t1 },
    );
    assert.equal(staleRace.account.status, 'cooldown');

    // Fresh recovery refresh with gemini=60% and 3p=0% clears cooldown cleanly
    const t2 = t1 + 20_000;
    const recovered = await pool.refreshAccountUsage(
      created.id,
      '/usr/bin/true',
      async () => ({ ok: true, quotaGroups: makeQuotaGroups(60, 0) }),
      undefined,
      { force: true, nowMs: t2 },
    );
    assert.equal(recovered.account.status, 'ready');
    assert.equal(recovered.account.cooldownUntil, null);

    // Transient failure must not mark loggedOut
    const transient = await pool.refreshAccountUsage(
      created.id,
      '/usr/bin/true',
      async () => ({ ok: false, quotaGroups: [], error: 'ECONNRESET' }),
      undefined,
      { force: true, nowMs: t2 + 60_000 },
    );
    assert.equal(transient.account.loggedOut ?? false, false);
    assert.equal(transient.account.status, 'ready');
  });

  it('headless login preserves unified slot from agy 1.5.30+, attaches VALIDATION_REQUIRED URL on failure, and logout clears all slots', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    const unifiedAgy = path.join(binDir, 'agy-unified');
    fs.writeFileSync(
      unifiedAgy,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const args = process.argv.slice(2);',
        'const cliDir = path.join(process.env.HOME, ".gemini", "antigravity-cli");',
        'if (args[0] === "login" && args[1] === "--status") { process.exit(fs.existsSync(path.join(cliDir, "antigravity-oauth-token-unified")) ? 0 : 1); }',
        'if (args[0] === "logout") { process.exit(0); }',
        'if (args[0] === "login" && args[1] === "--no-browser") {',
        '  process.stdout.write("Open https://accounts.google.com/o/oauth2/auth?client_id=test\\nCode: ");',
        '  process.stdin.on("data", () => {',
        '    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });',
        '    fs.writeFileSync(path.join(cliDir, "antigravity-oauth-token-unified"), JSON.stringify({ auth_method: "consumer", ID_TOKEN_EMAIL: "u1530@example.com", token: { access_token: "ya29.x", token_type: "Bearer", refresh_token: "1//0u1530-refresh", expiry: "2026-12-31T00:00:00Z" } }), { mode: 0o600 });',
        '    fs.writeFileSync(path.join(cliDir, "antigravity-oauth-token-unified-session"), "", { mode: 0o600 });',
        '    process.exit(0);',
        '  });',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    );

    const store = new EngineConfigStore(stateDir);
    const pool = new AgyAccountPool({ stateDir, store });
    const headless = new AgyHeadlessLoginCoordinator({ workspaceRoot: root, pool, getBinaryPath: () => unifiedAgy });
    const started = await headless.startLogin({ label: 'Unified 1.5.30' });
    const completed = await headless.submitCode({ sessionId: started.sessionId, code: '4/0code' });
    assert.equal(completed.account.email, 'u1530@example.com');

    const acctPaths = resolveAccountAgyAuthPaths(stateDir, completed.account.id);
    const acctCliDir = path.dirname(acctPaths.tokenPath);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_TOKEN_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME)), true);
    assert.equal(fs.existsSync(acctPaths.tokenPath), false);

    // Logout removes unified token + flag
    await runAgyCliLogout({
      binaryPath: unifiedAgy,
      accountDir: acctPaths.accountDir,
      tokenPath: acctPaths.tokenPath,
      googleAccountsPath: acctPaths.googleAccountsPath,
    });
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_TOKEN_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME)), false);

    // VALIDATION_REQUIRED URL attached on failure
    const failingAgy = path.join(binDir, 'agy-validation-fail');
    fs.writeFileSync(
      failingAgy,
      [
        '#!/usr/bin/env node',
        'process.stderr.write(JSON.stringify({ error: "VALIDATION_REQUIRED", validation_url: "https://accounts.google.com/v3/signin/continue?sarp=1\\u0026scc=1" }));',
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );
    const failHeadless = new AgyHeadlessLoginCoordinator({ workspaceRoot: root, pool, getBinaryPath: () => failingAgy });
    await assert.rejects(
      () => failHeadless.startLogin(),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('https://accounts.google.com/v3/signin/continue?sarp=1&scc=1'),
    );
    assert.match(failHeadless.getStatus().lastError ?? '', /https:\/\/accounts\.google\.com\/v3\/signin\/continue\?sarp=1&scc=1/);
  });

  it('browser login accepts unified slot staged token and writeAccountAgyTokenAtomic defaults to legacy cleanly', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const store = new EngineConfigStore(stateDir);
    const pool = new AgyAccountPool({ stateDir, store });

    const browser = new AgyBrowserLoginCoordinator({
      workspaceRoot: root,
      pool,
      getBinaryPath: () => '/usr/bin/true',
      runProbe: async () => ({ authenticated: false }),
      runAuthSession: async ({ geminiDir }) => {
        writeSlottedAgyTokenAtomic(
          path.join(geminiDir, 'antigravity-cli'),
          JSON.stringify({
            auth_method: 'consumer',
            Id_Token_Email: 'browser-unified@example.com',
            token: { access_token: 'ya29.b', token_type: 'Bearer', refresh_token: '1//0browser-unified-ref', expiry: '2026-12-31T00:00:00Z' },
          }),
          'unified',
        );
        return { email: null, subscriptionTier: 'Google AI Pro' };
      },
    });

    const result = await browser.startLogin({ label: 'Browser Unified' });
    assert.equal(result.account.email, 'browser-unified@example.com');
    const acctPaths = resolveAccountAgyAuthPaths(stateDir, result.account.id);
    const acctCliDir = path.dirname(acctPaths.tokenPath);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_TOKEN_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME)), true);

    // Calling writeAccountAgyTokenAtomic with default slot ('legacy') cleans stale unified files
    writeAccountAgyTokenAtomic(acctPaths, makeToken('1//0legacy-overwrite', 'browser-unified@example.com'));
    assert.equal(fs.existsSync(acctPaths.tokenPath), true);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_TOKEN_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(acctCliDir, AGY_UNIFIED_SESSION_FLAG_FILENAME)), false);
  });

  it('gates unified slot below 1.5.30, rejects headless login below 1.5.28, and preserves loggedIn with identityUnconfirmed on offline probe jitter', async () => {
    const root = makeTempDir();
    const cliDir = path.join(root, '.gemini', 'antigravity-cli');
    writeSlottedAgyTokenAtomic(cliDir, '{"slot":"unified"}', 'unified');
    fs.writeFileSync(path.join(cliDir, AGY_LEGACY_TOKEN_FILENAME), '{"slot":"legacy"}', 'utf8');

    assert.equal(resolveActiveAgyTokenFile(cliDir, {}, '1.5.29').slot, 'legacy');
    assert.equal(resolveActiveAgyTokenFile(cliDir, {}, '1.5.30').slot, 'unified');

    const stateDir = path.join(root, '.mbot');
    const store = new EngineConfigStore(stateDir);
    const pool = new AgyAccountPool({ stateDir, store });
    const headless = new AgyHeadlessLoginCoordinator({
      workspaceRoot: root,
      pool,
      getBinaryPath: () => '/usr/bin/true',
      getVersion: () => '1.5.27',
    });
    await assert.rejects(
      () => headless.startLogin({ label: 'Old CLI' }),
      (err: unknown) => (err as { code?: string })?.code === 'AGY_HEADLESS_LOGIN_UNSUPPORTED_VERSION',
    );

    const bin = { binaryPath: '/usr/local/bin/agy', customPath: null, isCustomPath: false, installed: true };
    const offline = resolveAgyStatusFromProbe({
      bin,
      version: '1.6.1',
      identity: { email: null, subscriptionTier: null },
      disabledModelIds: [],
      usageProbe: { ok: false, quotaGroups: [], error: 'ETIMEDOUT: network unreachable' },
    });
    assert.equal(offline.status.loggedIn, true);
    assert.equal(offline.status.identityUnconfirmed, true);
    assert.equal(offline.status.quotaStale, true);
    assert.match(offline.status.quotaError ?? '', /ETIMEDOUT/);

    const authExpired = resolveAgyStatusFromProbe({
      bin,
      version: '1.6.1',
      identity: { email: null, subscriptionTier: null },
      disabledModelIds: [],
      usageProbe: { ok: false, quotaGroups: [], error: 'invalid_grant: token expired' },
    });
    assert.equal(authExpired.status.loggedIn, false);
    assert.equal(authExpired.status.identityUnconfirmed, undefined);
  });
});
