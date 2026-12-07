/**
 * Purpose: HTTP integration tests for workspace file read, raw streaming, and bounded search endpoints.
 * Context: Verifies GET /api/files/read, GET /api/files/raw, and GET /api/files/search mounted on daemon-http-server.ts.
 * Exports/Usage: Executed via `node --test tests/workspace-files-routes.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, ../src/contracts.ts, and ../src/http/daemon-http-server.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { DaemonServiceFacade, WorkbenchSettings } from '../src/contracts.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { clearWorkspaceFileIndexCache } from '../src/http/workspace-files-index.ts';

const tempDirs: string[] = [];
const servers: DaemonHttpServer[] = [];

function createSandbox(): { root: string; sub: string; outsideFile: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-files-route-test-'));
  tempDirs.push(root);
  const workspace = path.join(root, 'workspace');
  const sub = path.join(workspace, 'src', 'components');
  fs.mkdirSync(sub, { recursive: true });
  const outsideFile = path.join(root, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside workspace\n');
  return { root: workspace, sub, outsideFile };
}

async function startTestServer(defaultCwd: string): Promise<string> {
  const fakeFacade = {
    getSettings: () => ({ defaultCwd }) as WorkbenchSettings,
  } as unknown as DaemonServiceFacade;
  const server = createDaemonHttpServer(fakeFacade, {
    host: '127.0.0.1',
    port: 0,
    webUiDistDir: false,
    keepaliveMs: 0,
  });
  servers.push(server);
  const addr = await server.start();
  return addr.baseUrl;
}

afterEach(async () => {
  clearWorkspaceFileIndexCache();
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Workspace file routes (/api/files/read, /raw, /search)', () => {
  it('reads markdown, code, json, csv, html, image, pdf, binary NUL, and >2MiB truncated files', async () => {
    const { root, sub, outsideFile } = createSandbox();
    fs.writeFileSync(path.join(root, 'README.md'), '# Title\nHello\n');
    fs.writeFileSync(path.join(sub, 'App.tsx'), 'export const App = () => null;\n');
    fs.writeFileSync(path.join(root, 'data.json'), '{"ok":true}\n');
    fs.writeFileSync(path.join(root, 'table.csv'), 'a,b\n1,2\n');
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Hi</h1>\n');
    fs.writeFileSync(path.join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(root, 'doc.pdf'), Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'));
    fs.writeFileSync(path.join(root, 'blob.dat'), Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));

    const twoMiB = 2 * 1024 * 1024;
    fs.writeFileSync(path.join(root, 'large.log'), 'a'.repeat(twoMiB + 128), 'utf8');

    const baseUrl = await startTestServer(root);

    const readJson = async (query: string) => {
      const res = await fetch(`${baseUrl}/api/files/read?${query}`);
      return { status: res.status, body: (await res.json()) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } } };
    };

    const md = await readJson('path=README.md');
    assert.equal(md.status, 200);
    assert.equal(md.body.data?.kind, 'markdown');
    assert.equal(md.body.data?.language, 'markdown');
    assert.equal(md.body.data?.relativePath, 'README.md');
    assert.equal(md.body.data?.truncated, false);
    assert.equal(md.body.data?.content, '# Title\nHello\n');

    const tsx = await readJson('path=src/components/App.tsx');
    assert.equal(tsx.status, 200);
    assert.equal(tsx.body.data?.kind, 'code');
    assert.equal(tsx.body.data?.language, 'tsx');
    assert.equal(tsx.body.data?.relativePath, 'src/components/App.tsx');

    const jsonRes = await readJson('path=data.json');
    assert.equal(jsonRes.body.data?.kind, 'json');
    assert.equal(jsonRes.body.data?.language, 'json');

    const csvRes = await readJson('path=table.csv');
    assert.equal(csvRes.body.data?.kind, 'csv');

    const htmlRes = await readJson('path=index.html');
    assert.equal(htmlRes.body.data?.kind, 'html');
    assert.equal(htmlRes.body.data?.language, 'html');

    const pngRes = await readJson('path=logo.png');
    assert.equal(pngRes.body.data?.kind, 'image');
    assert.equal(pngRes.body.data?.mimeType, 'image/png');
    assert.equal(pngRes.body.data?.truncated, false);
    assert.equal('content' in (pngRes.body.data ?? {}), false);

    const pdfRes = await readJson('path=doc.pdf');
    assert.equal(pdfRes.body.data?.kind, 'pdf');
    assert.equal(pdfRes.body.data?.mimeType, 'application/pdf');
    assert.equal('content' in (pdfRes.body.data ?? {}), false);

    const binRes = await readJson('path=blob.dat');
    assert.equal(binRes.body.data?.kind, 'binary');
    assert.equal(binRes.body.data?.truncated, false);
    assert.equal('content' in (binRes.body.data ?? {}), false);

    const largeRes = await readJson('path=large.log');
    assert.equal(largeRes.status, 200);
    assert.equal(largeRes.body.data?.truncated, true);
    assert.equal(largeRes.body.data?.sizeBytes, twoMiB + 128);
    assert.equal((largeRes.body.data?.content as string).length, twoMiB);

    const explicitCwdRes = await readJson(`path=App.tsx&cwd=${encodeURIComponent(sub)}`);
    assert.equal(explicitCwdRes.status, 200);
    assert.equal(explicitCwdRes.body.data?.relativePath, 'App.tsx');

    const outsideRes = await readJson(`path=${encodeURIComponent(outsideFile)}`);
    assert.equal(outsideRes.status, 200);
    assert.equal(outsideRes.body.data?.relativePath, outsideFile);
    assert.equal(outsideRes.body.data?.content, 'outside workspace\n');
  });

  it('validates /api/files/read error codes (400 INVALID_PATH, 400 IS_DIRECTORY, 404 NOT_FOUND)', async () => {
    const { root } = createSandbox();
    const baseUrl = await startTestServer(root);

    const missingParam = await fetch(`${baseUrl}/api/files/read`);
    assert.equal(missingParam.status, 400);
    assert.equal(((await missingParam.json()) as { error: { code: string } }).error.code, 'INVALID_PATH');

    const nullByte = await fetch(`${baseUrl}/api/files/read?path=foo%00bar.txt`);
    assert.equal(nullByte.status, 400);
    assert.equal(((await nullByte.json()) as { error: { code: string } }).error.code, 'INVALID_PATH');

    const isDir = await fetch(`${baseUrl}/api/files/read?path=src`);
    assert.equal(isDir.status, 400);
    assert.equal(((await isDir.json()) as { error: { code: string } }).error.code, 'IS_DIRECTORY');

    const notFound = await fetch(`${baseUrl}/api/files/read?path=does-not-exist.ts`);
    assert.equal(notFound.status, 404);
    assert.equal(((await notFound.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');
  });

  it('streams /api/files/raw with exact bytes, MIME, security headers, and error guards', async () => {
    const { root } = createSandbox();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x7f, 0x10]);
    fs.writeFileSync(path.join(root, 'icon.png'), pngBytes);
    fs.writeFileSync(path.join(root, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    fs.writeFileSync(path.join(root, 'page.html'), '<p>Hello</p>');
    const hugePath = path.join(root, 'huge.bin');
    fs.writeFileSync(hugePath, '');
    fs.truncateSync(hugePath, 25 * 1024 * 1024 + 1);

    const baseUrl = await startTestServer(root);

    const pngRes = await fetch(`${baseUrl}/api/files/raw?path=icon.png`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    assert.equal(pngRes.headers.get('cache-control'), 'no-store');
    assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes);

    const svgRes = await fetch(`${baseUrl}/api/files/raw?path=vector.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');

    const htmlRes = await fetch(`${baseUrl}/api/files/raw?path=page.html`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');

    const missing = await fetch(`${baseUrl}/api/files/raw?path=missing.png`);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');

    const dirRes = await fetch(`${baseUrl}/api/files/raw?path=src`);
    assert.equal(dirRes.status, 400);
    assert.equal(((await dirRes.json()) as { error: { code: string } }).error.code, 'IS_DIRECTORY');

    const tooLarge = await fetch(`${baseUrl}/api/files/raw?path=huge.bin`);
    assert.equal(tooLarge.status, 413);
    assert.equal(((await tooLarge.json()) as { error: { code: string } }).error.code, 'FILE_TOO_LARGE');
  });

  it('searches workspace files with mtime sorting, query matching, ignored dirs, and limit clamping', async () => {
    const { root, sub } = createSandbox();
    const older = path.join(root, 'older.md');
    const newer = path.join(sub, 'workspace-panel.tsx');
    const middle = path.join(root, 'notes.txt');
    fs.writeFileSync(older, 'old');
    fs.writeFileSync(middle, 'mid');
    fs.writeFileSync(newer, 'new');
    fs.utimesSync(older, 1_700_000_000, 1_700_000_000);
    fs.utimesSync(middle, 1_700_000_100, 1_700_000_100);
    fs.utimesSync(newer, 1_700_000_200, 1_700_000_200);

    for (const ignored of ['.git', 'node_modules', '.mbot', 'archive', 'extensions', 'dist']) {
      const dir = path.join(root, ignored);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'secret-ignored.ts'), 'ignored');
    }

    const baseUrl = await startTestServer(root);

    const recentRes = await fetch(`${baseUrl}/api/files/search`);
    assert.equal(recentRes.status, 200);
    const recentBody = (await recentRes.json()) as {
      ok: boolean;
      data: { cwd: string; files: { relativePath: string; name: string }[] };
    };
    assert.equal(recentBody.data.cwd, root);
    assert.deepEqual(
      recentBody.data.files.map((f) => f.relativePath),
      ['src/components/workspace-panel.tsx', 'notes.txt', 'older.md'],
    );

    const queryRes = await fetch(`${baseUrl}/api/files/search?q=components%20panel`);
    assert.equal(queryRes.status, 200);
    const queryBody = (await queryRes.json()) as { data: { files: { relativePath: string }[] } };
    assert.deepEqual(
      queryBody.data.files.map((f) => f.relativePath),
      ['src/components/workspace-panel.tsx'],
    );

    const ignoredRes = await fetch(`${baseUrl}/api/files/search?q=secret-ignored`);
    const ignoredBody = (await ignoredRes.json()) as { data: { files: unknown[] } };
    assert.equal(ignoredBody.data.files.length, 0);

    const limitedRes = await fetch(`${baseUrl}/api/files/search?limit=1`);
    const limitedBody = (await limitedRes.json()) as { data: { files: { relativePath: string }[] } };
    assert.equal(limitedBody.data.files.length, 1);
    assert.equal(limitedBody.data.files[0].relativePath, 'src/components/workspace-panel.tsx');

    const badCwd = await fetch(`${baseUrl}/api/files/search?cwd=${encodeURIComponent(older)}`);
    assert.equal(badCwd.status, 400);
    assert.equal(((await badCwd.json()) as { error: { code: string } }).error.code, 'NOT_A_DIRECTORY');
  });

  it('resolves ENOENT paths via lazy index (basename, case-insensitive, suffix, ambiguous, .mbot allowance, /raw)', async () => {
    const { root, sub } = createSandbox();
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n');
    fs.writeFileSync(path.join(sub, 'unique-file.ts'), 'export const unique = 1;\n');
    fs.mkdirSync(path.join(root, 'a', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(root, 'b'), { recursive: true });
    fs.mkdirSync(path.join(root, 'z'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a', 'deep', 'dup.ts'), 'export const dup = "a-deep";\n');
    fs.writeFileSync(path.join(root, 'z', 'dup.ts'), 'export const dup = "z";\n');
    fs.writeFileSync(path.join(root, 'b', 'dup.ts'), 'export const dup = "b";\n');

    fs.mkdirSync(path.join(root, '.mbot', 'dev-blackboard', 'tracks'), { recursive: true });
    fs.mkdirSync(path.join(root, '.mbot', 'partners'), { recursive: true });
    fs.mkdirSync(path.join(root, '.mbot', 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(root, '.mbot', 'engines'), { recursive: true });
    fs.writeFileSync(path.join(root, '.mbot', 'dev-blackboard', 'tracks', 'T8-track.md'), '# T8\n');
    fs.writeFileSync(path.join(root, '.mbot', 'partners', 'cindy.md'), '# Cindy\n');
    fs.writeFileSync(path.join(root, '.mbot', 'runtime', 'hidden-runtime.log'), 'secret');
    fs.writeFileSync(path.join(root, '.mbot', 'engines', 'hidden-engine.json'), '{}');

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(sub, 'nested-badge.png'), pngBytes);

    const baseUrl = await startTestServer(root);
    const readJson = async (rawPath: string) => {
      const res = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(rawPath)}`);
      return {
        status: res.status,
        body: (await res.json()) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } },
      };
    };

    // 1. Exact hit stays fast path without resolvedFrom/matchedBy
    const exactRes = await readJson('AGENTS.md');
    assert.equal(exactRes.status, 200);
    assert.equal(exactRes.body.data?.relativePath, 'AGENTS.md');
    assert.equal(exactRes.body.data?.resolvedFrom, undefined);
    assert.equal(exactRes.body.data?.matchedBy, undefined);

    // 2. Unique bare-filename hit (case-insensitive & nested)
    const bareNested = await readJson('unique-file.ts');
    assert.equal(bareNested.status, 200);
    assert.equal(bareNested.body.data?.relativePath, 'src/components/unique-file.ts');
    assert.equal(bareNested.body.data?.resolvedFrom, 'unique-file.ts');
    assert.equal(bareNested.body.data?.matchedBy, 'basename');

    const caseInsensitive = await readJson('UNIQUE-FILE.TS');
    assert.equal(caseInsensitive.status, 200);
    assert.equal(caseInsensitive.body.data?.relativePath, 'src/components/unique-file.ts');
    assert.equal(caseInsensitive.body.data?.resolvedFrom, 'UNIQUE-FILE.TS');
    assert.equal(caseInsensitive.body.data?.matchedBy, 'basename');

    // 3. Suffix hit
    const suffixHit = await readJson('deep/dup.ts');
    assert.equal(suffixHit.status, 200);
    assert.equal(suffixHit.body.data?.relativePath, 'a/deep/dup.ts');
    assert.equal(suffixHit.body.data?.resolvedFrom, 'deep/dup.ts');
    assert.equal(suffixHit.body.data?.matchedBy, 'suffix');

    // 4. Ambiguous multi-hit ordered shallower-first then lexicographically
    const ambiguous = await readJson('dup.ts');
    assert.equal(ambiguous.status, 200);
    assert.equal(ambiguous.body.data?.ambiguous, true);
    assert.equal(ambiguous.body.data?.requestedPath, 'dup.ts');
    const candidates = ambiguous.body.data?.candidates as { relativePath: string }[];
    assert.deepEqual(
      candidates.map((c) => c.relativePath),
      ['b/dup.ts', 'z/dup.ts', 'a/deep/dup.ts'],
    );

    // 5. .mbot/dev-blackboard and .mbot/partners are resolvable; .mbot/runtime and .mbot/engines remain 404
    const bbHit = await readJson('T8-track.md');
    assert.equal(bbHit.status, 200);
    assert.equal(bbHit.body.data?.relativePath, '.mbot/dev-blackboard/tracks/T8-track.md');
    assert.equal(bbHit.body.data?.matchedBy, 'basename');

    const partnerHit = await readJson('cindy.md');
    assert.equal(partnerHit.status, 200);
    assert.equal(partnerHit.body.data?.relativePath, '.mbot/partners/cindy.md');

    const runtimeMiss = await readJson('hidden-runtime.log');
    assert.equal(runtimeMiss.status, 404);
    assert.equal(runtimeMiss.body.error?.code, 'NOT_FOUND');

    const enginesMiss = await readJson('hidden-engine.json');
    assert.equal(enginesMiss.status, 404);
    assert.equal(enginesMiss.body.error?.code, 'NOT_FOUND');

    // 6. 0-hit miss preserves 404 NOT_FOUND
    const miss = await readJson('completely-missing.ts');
    assert.equal(miss.status, 404);
    assert.equal(miss.body.error?.code, 'NOT_FOUND');

    // 7. GET /api/files/raw unique bare-filename fallback works, ambiguous stays 404
    const rawUnique = await fetch(`${baseUrl}/api/files/raw?path=nested-badge.png`);
    assert.equal(rawUnique.status, 200);
    assert.equal(rawUnique.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await rawUnique.arrayBuffer()), pngBytes);

    const rawAmbiguous = await fetch(`${baseUrl}/api/files/raw?path=dup.ts`);
    assert.equal(rawAmbiguous.status, 404);

    // 8. Short-TTL index cache is active until cleared
    fs.writeFileSync(path.join(sub, 'late-added.ts'), 'export const late = 1;\n');
    const cachedMiss = await readJson('late-added.ts');
    assert.equal(cachedMiss.status, 404);
    clearWorkspaceFileIndexCache();
    const freshHit = await readJson('late-added.ts');
    assert.equal(freshHit.status, 200);
    assert.equal(freshHit.body.data?.relativePath, 'src/components/late-added.ts');
  });
});
