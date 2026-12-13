/**
 * Purpose: Automated verification for Track T106 (daemon static UI cache headers, SPA fallback, and release Cargo profile hygiene; Android APK retired in T160).
 * Context: Tests static-ui-handler.ts headers/fallback and verifies T106 source file line/D7 budgets without retired Android APK artifacts.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t106-static-ui-cache-and-android-slim.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`, `node:fs`, `node:http`, `node:os`, `node:path`, `node:url`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStaticUiHandler } from '../src/http/static-ui-handler.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function countLines(content: string): number {
  return content.split(/\r?\n/).length - (content.endsWith('\n') ? 1 : 0);
}

function invokeStaticHandler(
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

describe('Track T106: static-ui-handler cache tightening & SPA fallback', () => {
  it('serves no-cache/no-store for HTML & SPA routes, immutable for Vite hashed assets, and preserves /api/* 404', (t) => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 't106-ui-dist-'));
    fs.mkdirSync(path.join(tmpDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><html><body>MBot</body></html>');
    fs.writeFileSync(path.join(tmpDist, 'assets', 'index-AbCd1234.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(tmpDist, 'assets', 'app-1234_xyZ.css'), 'body{}');
    fs.writeFileSync(path.join(tmpDist, 'assets', 'hero-9876abcd.webp'), 'webp');
    fs.writeFileSync(path.join(tmpDist, 'favicon.svg'), '<svg/>');
    t.after(() => fs.rmSync(tmpDist, { recursive: true, force: true }));

    const staticHandler = createStaticUiHandler(tmpDist);

    for (const htmlRoute of ['/', '/index.html', '/settings/remote']) {
      const res = invokeStaticHandler(staticHandler, htmlRoute);
      assert.equal(res.handled, true, htmlRoute);
      assert.equal(res.statusCode, 200, htmlRoute);
      assert.equal(res.headers['cache-control'], 'no-cache, no-store, must-revalidate');
      assert.equal(res.headers.pragma, 'no-cache');
      assert.match(res.headers['content-type'] ?? '', /^text\/html/);
    }

    for (const assetRoute of ['/assets/index-AbCd1234.js', '/assets/app-1234_xyZ.css', '/assets/hero-9876abcd.webp']) {
      const res = invokeStaticHandler(staticHandler, assetRoute);
      assert.equal(res.handled, true, assetRoute);
      assert.equal(res.statusCode, 200, assetRoute);
      assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
    }

    const faviconRes = invokeStaticHandler(staticHandler, '/favicon.svg');
    assert.equal(faviconRes.handled, true);
    assert.equal(faviconRes.statusCode, 200);
    assert.equal(faviconRes.headers['cache-control'], 'public, max-age=3600');

    const apiRes = invokeStaticHandler(staticHandler, '/api/health');
    assert.equal(apiRes.handled, false);
  });
});

describe('Track T106: Cargo release profile & static-ui-handler hygiene', () => {
  it('preserves Cargo.toml release optimizations and static-ui-handler.ts line/D7 budgets', () => {
    const cargo = readRepoFile('packages/desktop/src-tauri/Cargo.toml');
    assert.match(cargo, /\[profile\.release\][\s\S]*opt-level\s*=\s*3/);
    assert.match(cargo, /\[profile\.release\][\s\S]*lto\s*=\s*true/);
    assert.match(cargo, /\[profile\.release\][\s\S]*codegen-units\s*=\s*1/);
    assert.match(cargo, /\[profile\.release\][\s\S]*strip\s*=\s*true/);
    assert.match(cargo, /\[profile\.release\][\s\S]*panic\s*=\s*"abort"/);

    const d7Needle = ['', 'Users', ''].join('/');
    const staticUiContent = readRepoFile('packages/daemon-server/src/http/static-ui-handler.ts');
    assert.ok(countLines(staticUiContent) <= 500, 'packages/daemon-server/src/http/static-ui-handler.ts exceeded 500L');
    assert.equal(staticUiContent.includes(d7Needle), false, 'static-ui-handler.ts must not contain D7 paths');
  });
});
