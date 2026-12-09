/**
 * Purpose: Automated verification suite for Track T63 remote access Host/Origin guard, password-only auth, pair codes, session revocation, settings persistence, and CLI port/host reload.
 * Context: Exercises real loopback HTTP requests with spoofed reverse-proxy headers (Host / X-Forwarded-Host / X-Forwarded-For) without leaking processes.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t63-remote-access-auth.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  type DaemonServiceFacade,
  type UpdateWorkbenchSettingsInput,
  type WorkbenchSettings,
} from '../src/contracts.ts';
import {
  applyLatestRemoteSettingsToArgv,
  parseCliArgs,
} from '../src/cli.ts';
import {
  createDaemonHttpServer,
  isAllowedRequestHost,
  isAllowedRequestOrigin,
  isDirectLoopbackRequest,
} from '../src/http/index.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown>;
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = body ? (JSON.parse(body) as Record<string, unknown>) : {};
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function createFakeFacade(settingsStore: WorkbenchSettingsStore, stateDir: string): DaemonServiceFacade {
  return {
    getHealth: () => ({
      ok: true,
      keepDaemonAlive: true,
      activeSessions: 0,
      latestSeq: 0,
      partnerCount: 0,
      stateDir,
    }),
    getSettings: () => settingsStore.getSettings(),
    updateSettings: (input: UpdateWorkbenchSettingsInput) => settingsStore.updateSettings(input),
    listPartners: () => [],
    listConversations: () => [],
  } as unknown as DaemonServiceFacade;
}

function extractCookiePair(setCookie: string | string[] | undefined): string {
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(first, 'Expected Set-Cookie header');
  return first.split(';')[0];
}

describe('Track T63: Remote Access Settings, Host/Origin Guard, Password-Only Auth & Pair Codes', () => {
  it('persists remoteAccess fields including plaintext password and Phase 2 shells in settings.json', () => {
    const dir = makeTempDir('t63-settings-');
    const store = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
    const initial = store.getSettings();
    assert.deepEqual(initial.remoteAccess, DEFAULT_REMOTE_ACCESS_SETTINGS);

    const updated = store.updateSettings({
      remoteAccess: {
        listenPort: 4820,
        bindHost: '0.0.0.0',
        allowedDomains: ['MBot.Example.COM', '*.Tail.Example.com', 'mbot.example.com'],
        publicBaseUrl: 'https://mbot.example.com/',
        password: 'plain-secret-password',
        connectionMode: 'local',
        remoteServers: [
          { id: 'srv_1', name: 'Linux Box', url: 'https://linux.example.com', updatedAt: '2026-12-09T00:00:00.000Z' },
        ],
      },
    });
    assert.equal(updated.remoteAccess?.listenPort, 4820);
    assert.equal(updated.remoteAccess?.bindHost, '0.0.0.0');
    assert.deepEqual(updated.remoteAccess?.allowedDomains, ['mbot.example.com', '*.tail.example.com']);
    assert.equal(updated.remoteAccess?.publicBaseUrl, 'https://mbot.example.com');
    assert.equal(updated.remoteAccess?.password, 'plain-secret-password');
    assert.equal(updated.remoteAccess?.connectionMode, 'local');
    assert.equal(updated.remoteAccess?.remoteServers.length, 1);

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as WorkbenchSettings;
    assert.equal(onDisk.remoteAccess?.password, 'plain-secret-password');
    assert.equal(onDisk.remoteAccess?.listenPort, 4820);

    const cliCfg = parseCliArgs(['--workspace', dir, '--state-dir', dir], {});
    assert.equal(cliCfg.port, 4820);
    assert.equal(cliCfg.host, '0.0.0.0');

    const envOverrideCfg = parseCliArgs(['--workspace', dir, '--state-dir', dir], { MBOT_DAEMON_PORT: '4901' });
    assert.equal(envOverrideCfg.port, 4901);

    const respawnArgv = applyLatestRemoteSettingsToArgv(['--workspace', dir, '--state-dir', dir, '--port', '4310'], dir);
    assert.ok(respawnArgv.includes('4820'));
    assert.ok(respawnArgv.includes('0.0.0.0'));
  });

  it('validates loopback, exact, and wildcard allowedDomains for Host and Origin', () => {
    const allowed = ['mbot.example.com', '*.proxy.example.org'];
    assert.equal(isAllowedRequestHost({ headers: { host: '127.0.0.1:4310' } } as unknown as http.IncomingMessage, []), true);
    assert.equal(isAllowedRequestHost({ headers: { host: 'mbot.example.com:443' } } as unknown as http.IncomingMessage, allowed), true);
    assert.equal(isAllowedRequestHost({ headers: { host: 'sub.proxy.example.org' } } as unknown as http.IncomingMessage, allowed), true);
    assert.equal(
      isAllowedRequestHost({ headers: { host: '127.0.0.1:4310', 'x-forwarded-host': 'app.proxy.example.org' } } as unknown as http.IncomingMessage, allowed),
      true,
    );
    assert.equal(isAllowedRequestHost({ headers: { host: 'evil.example.org' } } as unknown as http.IncomingMessage, allowed), false);
    assert.equal(isAllowedRequestHost({ headers: { host: 'proxy.example.org' } } as unknown as http.IncomingMessage, allowed), false);

    assert.equal(isAllowedRequestOrigin('http://localhost:5173', []), true);
    assert.equal(isAllowedRequestOrigin('https://mbot.example.com', allowed), true);
    assert.equal(isAllowedRequestOrigin('https://a.proxy.example.org', allowed), true);
    assert.equal(isAllowedRequestOrigin('https://evil.com', allowed), false);

    assert.equal(
      isDirectLoopbackRequest({ headers: { host: '127.0.0.1:4310' }, socket: { remoteAddress: '127.0.0.1' } } as unknown as http.IncomingMessage),
      true,
    );
    assert.equal(
      isDirectLoopbackRequest({
        headers: { host: '127.0.0.1:4310', 'x-forwarded-host': 'mbot.example.com' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as http.IncomingMessage),
      false,
    );
    assert.equal(
      isDirectLoopbackRequest({
        headers: { host: '127.0.0.1:4310', 'x-forwarded-for': '203.0.113.10' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as http.IncomingMessage),
      false,
    );
  });

  it('enforces Host allowlist, loopback bypass, password-only login, pair-code single use, and session revocation over HTTP', async () => {
    const dir = makeTempDir('t63-http-');
    const settingsStore = new WorkbenchSettingsStore({ stateDir: dir, workspaceRoot: dir });
    settingsStore.updateSettings({
      remoteAccess: {
        allowedDomains: ['mbot.example.com', '*.frp.example.net'],
        publicBaseUrl: 'https://mbot.example.com',
        password: '',
      },
    });
    const facade = createFakeFacade(settingsStore, dir);
    const server = createDaemonHttpServer(facade, { host: '127.0.0.1', port: 0, stateDir: dir, webUiDistDir: false });
    const addr = await server.start();

    try {
      // 1. Unlisted Host -> 403 FORBIDDEN_HOST
      const badHost = await rawHttpRequest({ port: addr.port, path: '/api/health', headers: { Host: 'evil.invalid' } });
      assert.equal(badHost.status, 403);
      assert.equal((badHost.json.error as { code: string }).code, 'FORBIDDEN_HOST');

      // 2. Direct loopback bypasses password -> 200 OK & isLocal: true
      const localStatus = await rawHttpRequest({ port: addr.port, path: '/api/auth/status' });
      assert.equal(localStatus.status, 200);
      assert.equal((localStatus.json.data as { isLocal: boolean; authenticated: boolean }).isLocal, true);
      assert.equal((localStatus.json.data as { isLocal: boolean; authenticated: boolean }).authenticated, true);
      const localPartners = await rawHttpRequest({ port: addr.port, path: '/api/partners' });
      assert.equal(localPartners.status, 200);

      // 3. Reverse-proxied request with empty password -> 403 REMOTE_PASSWORD_NOT_SET
      const remoteNoPwd = await rawHttpRequest({
        port: addr.port,
        path: '/api/partners',
        headers: { Host: 'mbot.example.com', Origin: 'https://mbot.example.com' },
      });
      assert.equal(remoteNoPwd.status, 403);
      assert.equal((remoteNoPwd.json.error as { code: string }).code, 'REMOTE_PASSWORD_NOT_SET');
      assert.equal(remoteNoPwd.headers['access-control-allow-origin'], 'https://mbot.example.com');
      assert.equal(remoteNoPwd.headers['access-control-allow-credentials'], 'true');

      // 4. Configure plaintext password -> unauthenticated remote gets 401 AUTH_REQUIRED
      settingsStore.updateSettings({ remoteAccess: { password: 'top-secret-password' } });
      const remoteUnauth = await rawHttpRequest({
        port: addr.port,
        path: '/api/partners',
        headers: { Host: '127.0.0.1:' + addr.port, 'X-Forwarded-Host': 'app.frp.example.net' },
      });
      assert.equal(remoteUnauth.status, 401);
      assert.equal((remoteUnauth.json.error as { code: string }).code, 'AUTH_REQUIRED');

      // 5. Wrong password -> 401 INVALID_PASSWORD
      const badLogin = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { Host: 'mbot.example.com' },
        body: { password: 'wrong-password' },
      });
      assert.equal(badLogin.status, 401);
      assert.equal((badLogin.json.error as { code: string }).code, 'INVALID_PASSWORD');

      // 6. Correct password -> 200 OK + HttpOnly Cookie + Secure (since publicBaseUrl is https)
      const goodLogin = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/login',
        headers: { Host: 'mbot.example.com', 'X-Forwarded-Proto': 'https', 'User-Agent': 'iPhone Safari' },
        body: { password: 'top-secret-password' },
      });
      assert.equal(goodLogin.status, 200);
      const setCookieRaw = String(goodLogin.headers['set-cookie']);
      assert.match(setCookieRaw, /mbot_session=/);
      assert.match(setCookieRaw, /HttpOnly/i);
      assert.match(setCookieRaw, /Secure/i);
      const loginCookie = extractCookiePair(goodLogin.headers['set-cookie']);

      const authedPartners = await rawHttpRequest({
        port: addr.port,
        path: '/api/partners',
        headers: { Host: 'mbot.example.com', Cookie: loginCookie },
      });
      assert.equal(authedPartners.status, 200);

      // Bearer plaintext password also works
      const bearerPartners = await rawHttpRequest({
        port: addr.port,
        path: '/api/partners',
        headers: { Host: 'mbot.example.com', Authorization: 'Bearer top-secret-password' },
      });
      assert.equal(bearerPartners.status, 200);

      // 7. Pair code -> redeem once succeeds, 2nd replay rejected with 401
      const pairRes = await rawHttpRequest({ port: addr.port, method: 'POST', path: '/api/auth/pair-code', body: {} });
      assert.equal(pairRes.status, 200);
      const pairData = pairRes.json.data as { code: string; pairPath: string; pairUrl: string | null };
      assert.ok(pairData.code.length > 8);
      assert.equal(pairData.pairUrl, `https://mbot.example.com/?pair=${encodeURIComponent(pairData.code)}`);

      const redeem1 = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/redeem',
        headers: { Host: 'mbot.example.com' },
        body: { code: pairData.code },
      });
      assert.equal(redeem1.status, 200);
      const redeemCookie = extractCookiePair(redeem1.headers['set-cookie']);
      const redeemedSessionId = (redeem1.json.data as { session: { id: string } }).session.id;

      const redeem2 = await rawHttpRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/auth/redeem',
        headers: { Host: 'mbot.example.com' },
        body: { code: pairData.code },
      });
      assert.equal(redeem2.status, 401);
      assert.equal((redeem2.json.error as { code: string }).code, 'INVALID_PAIR_CODE');

      // 8. Revoking session immediately invalidates its cookie
      const sessionsRes = await rawHttpRequest({ port: addr.port, path: '/api/auth/sessions' });
      assert.equal(sessionsRes.status, 200);
      assert.ok((sessionsRes.json.data as Array<{ id: string }>).some((s) => s.id === redeemedSessionId));

      const revokeRes = await rawHttpRequest({
        port: addr.port,
        method: 'DELETE',
        path: `/api/auth/sessions/${encodeURIComponent(redeemedSessionId)}`,
      });
      assert.equal(revokeRes.status, 200);

      const afterRevoke = await rawHttpRequest({
        port: addr.port,
        path: '/api/partners',
        headers: { Host: 'mbot.example.com', Cookie: redeemCookie },
      });
      assert.equal(afterRevoke.status, 401);
    } finally {
      await server.stop();
    }
  });
});
