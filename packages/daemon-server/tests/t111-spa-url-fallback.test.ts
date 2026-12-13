/**
 * Purpose: Automated verification for Track T111 Pillar 3 (Daemon static UI SPA URL fallback guard).
 * Context: Verifies /settings/* and /chat/* SPA routes serve index.html with no-store headers while /api/*, /mcp, /mcp/*, and unknown asset extensions are strictly excluded.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t111-spa-url-fallback.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`, `node:fs`, `node:http`, `node:os`, `node:path`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createStaticUiHandler } from '../src/http/static-ui-handler.ts';

function invokeHandler(
  handler: ReturnType<typeof createStaticUiHandler>,
  pathname: string,
  method = 'GET',
): { handled: boolean; statusCode: number; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {};
  let body = '';
  const res = {
    statusCode: 0,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
  } as unknown as http.ServerResponse;
  const req = { method, url: pathname } as http.IncomingMessage;
  const handled = handler(req, res, pathname);
  return { handled, statusCode: res.statusCode, headers, body };
}

describe('Track T111 Pillar 3: Static UI SPA URL fallback guard', () => {
  it('serves index.html with no-store for /, /chat/:convId, and all /settings/:tab routes while rejecting /api, /mcp, and missing assets', (t) => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 't111-spa-dist-'));
    const htmlFixture = '<!doctype html><html><body><div id="root">MBot SPA</div></body></html>';
    fs.writeFileSync(path.join(tmpDist, 'index.html'), htmlFixture);
    t.after(() => fs.rmSync(tmpDist, { recursive: true, force: true }));

    const handler = createStaticUiHandler(tmpDist);
    const spaRoutes = [
      '/',
      '/chat/conv_abc123',
      '/chat/conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f',
      '/settings',
      '/settings/general',
      '/settings/engines',
      '/settings/partners',
      '/settings/capabilities',
      '/settings/imports',
      '/settings/routines',
      '/settings/usage',
      '/settings/callbacks',
      '/settings/remote',
      '/settings/daemon',
    ];

    for (const route of spaRoutes) {
      const res = invokeHandler(handler, route);
      assert.equal(res.handled, true, `expected SPA fallback for ${route}`);
      assert.equal(res.statusCode, 200, `expected 200 for ${route}`);
      assert.match(res.headers['content-type'] ?? '', /^text\/html/, `expected text/html for ${route}`);
      assert.equal(res.headers['cache-control'], 'no-cache, no-store, must-revalidate', `expected no-store for ${route}`);
      assert.equal(res.headers.pragma, 'no-cache', `expected Pragma no-cache for ${route}`);
      assert.equal(res.body, htmlFixture, `expected index.html body for ${route}`);
    }

    const headRes = invokeHandler(handler, '/settings/callbacks', 'HEAD');
    assert.equal(headRes.handled, true);
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.body, '');

    const excludedRoutes = [
      '/api',
      '/api/health',
      '/api/settings',
      '/mcp',
      '/mcp/sse',
      '/mcp/messages',
      '/missing.js',
      '/assets/does-not-exist.css',
    ];
    for (const excluded of excludedRoutes) {
      const res = invokeHandler(handler, excluded);
      assert.equal(res.handled, false, `expected static UI handler to reject ${excluded}`);
    }
  });
});
