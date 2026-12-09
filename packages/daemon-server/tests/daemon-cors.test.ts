/**
 * Purpose: Unit tests for daemon HTTP server CORS origin validation covering Tauri desktop and loopback origins.
 * Context: Exercises createDaemonHttpServer over 127.0.0.1:0 with a minimal mock DaemonServiceFacade (zero subprocesses).
 * Exports/Usage: Executed via `node --test tests/daemon-cors.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, ../src/http/daemon-http-server.ts, ../src/contracts.ts.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { DaemonServiceFacade } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';

function createMinimalFacade(): DaemonServiceFacade {
  return {
    getHealth: () => ({
      ok: true,
      keepDaemonAlive: true,
      activeSessions: 0,
      latestSeq: 0,
      partnerCount: 0,
    }),
    close: async () => {},
  } as unknown as DaemonServiceFacade;
}

describe('daemon HTTP CORS origins', async () => {
  const server = createDaemonHttpServer(createMinimalFacade(), {
    host: '127.0.0.1',
    port: 0,
    webUiDistDir: false,
  });
  const { baseUrl } = await server.start();

  after(async () => {
    await server.stop();
  });

  const allowedOrigins = [
    'http://tauri.localhost',
    'https://tauri.localhost',
    'http://tauri.localhost:1420',
    'https://tauri.localhost:8443',
    'tauri://localhost',
    'tauri://localhost:1420',
    'http://localhost:5173',
    'http://127.0.0.1:4310',
    'http://[::1]:4310',
  ];

  const rejectedOrigins = [
    'https://evil.example',
    'http://tauri.localhost.evil.com',
    'https://localhost.evil.com',
    'https://localhost',
    'tauri://evil.example',
  ];

  for (const origin of allowedOrigins) {
    it(`allows OPTIONS preflight and GET /api/health for ${origin}`, async () => {
      const preflight = await fetch(`${baseUrl}/api/health`, {
        method: 'OPTIONS',
        headers: { Origin: origin },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.equal(preflight.headers.get('vary'), 'Origin');

      const health = await fetch(`${baseUrl}/api/health`, {
        method: 'GET',
        headers: { Origin: origin },
      });
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('access-control-allow-origin'), origin);
      const body = (await health.json()) as { ok: boolean };
      assert.equal(body.ok, true);
    });
  }

  for (const origin of rejectedOrigins) {
    it(`rejects untrusted CORS origin ${origin}`, async () => {
      const preflight = await fetch(`${baseUrl}/api/health`, {
        method: 'OPTIONS',
        headers: { Origin: origin },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), null);

      const health = await fetch(`${baseUrl}/api/health`, {
        method: 'GET',
        headers: { Origin: origin },
      });
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('access-control-allow-origin'), null);
    });
  }
});
