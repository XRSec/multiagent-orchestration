/**
 * Purpose: Unit and HTTP integration tests for Open With app detection, loopback guards, system launch args, and download headers.
 * Context: Verifies workspace-files-open-apps.ts, workspace-files-open-routes.ts, and ?download=1 in workspace-files-routes.ts.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/workspace-files-open-with.test.ts`.
 * Prerequisites: Node >= 22.18.0, ../src/http/daemon-http-server.ts, ../src/http/workspace-files-open-{apps,routes}.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DEFAULT_REMOTE_ACCESS_SETTINGS, type DaemonServiceFacade, type WorkbenchSettings } from '../src/contracts.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { clearWorkspaceFileIndexCache } from '../src/http/workspace-files-index.ts';
import {
  clearOpenAppsCache,
  detectInstalledOpenApps,
  launchFileWithSystem,
} from '../src/http/workspace-files-open-apps.ts';
import { buildWorkspaceOpenWithRoutes } from '../src/http/workspace-files-open-routes.ts';

const tempDirs: string[] = [];
const servers: DaemonHttpServer[] = [];

function createSandbox(): { root: string; mdFile: string; cjkFile: string; dirPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-open-with-test-'));
  tempDirs.push(root);
  const workspace = path.join(root, 'workspace');
  const dirPath = path.join(workspace, 'docs');
  fs.mkdirSync(dirPath, { recursive: true });
  const mdFile = path.join(workspace, 'README.md');
  const cjkFile = path.join(dirPath, '测试报告 (v1).md');
  fs.writeFileSync(mdFile, '# Open With Test\n');
  fs.writeFileSync(cjkFile, '# 报告内容\n');
  return { root: workspace, mdFile, cjkFile, dirPath };
}

async function startTestServer(defaultCwd: string): Promise<string> {
  const fakeFacade = {
    getSettings: () => ({
      defaultCwd,
      remoteAccess: { ...DEFAULT_REMOTE_ACCESS_SETTINGS, password: 'test-remote-secret' },
    }) as WorkbenchSettings,
  } as unknown as DaemonServiceFacade;
  const server = createDaemonHttpServer(fakeFacade, {
    host: '127.0.0.1',
    port: 0,
    webUiDistDir: false,
    keepaliveMs: 0,
  });
  servers.push(server);
  return (await server.start()).baseUrl;
}

afterEach(async () => {
  clearOpenAppsCache();
  clearWorkspaceFileIndexCache();
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Open With app catalog, ranking, and shell-free launch commands', () => {
  it('ranks installed apps by file extension across markdown, code, web, media, and spreadsheet files', async () => {
    const installed = new Set([
      '/Applications/Typora.app',
      '/Applications/Cursor.app',
      '/Applications/Google Chrome.app',
      '/System/Applications/Preview.app',
      '/Applications/Numbers.app',
    ]);
    const probe = async (target: string) => installed.has(target);

    const mdApps = await detectInstalledOpenApps({ filePath: 'notes/plan.md', platform: 'darwin', probe });
    assert.equal(mdApps[0]?.id, 'typora');
    assert.equal(mdApps[0]?.recommended, true);
    assert.equal(mdApps.find((a) => a.id === 'cursor')?.recommended, true);
    assert.equal(mdApps.find((a) => a.id === 'preview')?.recommended, undefined);

    const codeApps = await detectInstalledOpenApps({ filePath: 'src/app.ts', platform: 'darwin', probe });
    assert.equal(codeApps[0]?.id, 'cursor');
    assert.equal(codeApps[0]?.recommended, true);
    assert.equal(codeApps.find((a) => a.id === 'typora')?.recommended, undefined);

    const htmlApps = await detectInstalledOpenApps({ filePath: 'index.html', platform: 'darwin', probe });
    assert.equal(htmlApps[0]?.id, 'google-chrome');
    assert.equal(htmlApps[0]?.recommended, true);

    const pngApps = await detectInstalledOpenApps({ filePath: 'diagram.png', platform: 'darwin', probe });
    assert.equal(pngApps[0]?.id, 'preview');
    assert.equal(pngApps[0]?.recommended, true);
    assert.equal(pngApps.find((a) => a.id === 'google-chrome')?.recommended, true);

    const csvApps = await detectInstalledOpenApps({ filePath: 'metrics.csv', platform: 'darwin', probe });
    assert.equal(csvApps[0]?.id, 'cursor');
    assert.equal(csvApps.find((a) => a.id === 'numbers')?.recommended, true);
  });

  it('generates safe darwin, win32, and linux args with -- delimiter on darwin and rejects unknown appId', async () => {
    const calls: Array<{ command: string; args: readonly string[]; timeoutMs: number }> = [];
    const executor = async (command: string, args: readonly string[], opts: { timeoutMs: number }) => {
      calls.push({ command, args, timeoutMs: opts.timeoutMs });
    };
    const darwinProbe = async (p: string) => p === '/Applications/Cursor.app';
    const winProbe = async (p: string) => p.endsWith('\\Code.exe');
    const linuxProbe = async (p: string) => p === '/usr/bin/code';

    await launchFileWithSystem({ targetPath: '/tmp/-leading-dash.md', mode: 'default', platform: 'darwin', executor });
    await launchFileWithSystem({ targetPath: '/tmp/-leading-dash.md', mode: 'reveal', platform: 'darwin', executor });
    await launchFileWithSystem({ targetPath: '/tmp/a.md', mode: 'app', appId: 'cursor', platform: 'darwin', probe: darwinProbe, executor });

    assert.deepEqual(calls[0], { command: '/usr/bin/open', args: ['--', '/tmp/-leading-dash.md'], timeoutMs: 5000 });
    assert.deepEqual(calls[1], { command: '/usr/bin/open', args: ['-R', '--', '/tmp/-leading-dash.md'], timeoutMs: 5000 });
    assert.deepEqual(calls[2], { command: '/usr/bin/open', args: ['-a', '/Applications/Cursor.app', '--', '/tmp/a.md'], timeoutMs: 5000 });

    await launchFileWithSystem({ targetPath: 'C:\\repo\\a.ts', mode: 'default', platform: 'win32', executor });
    await launchFileWithSystem({ targetPath: 'C:\\repo\\a.ts', mode: 'reveal', platform: 'win32', executor });
    await launchFileWithSystem({ targetPath: 'C:\\repo\\a.ts', mode: 'app', appId: 'vscode', platform: 'win32', probe: winProbe, executor });

    assert.deepEqual(calls[3], { command: 'cmd.exe', args: ['/c', 'start', '', 'C:\\repo\\a.ts'], timeoutMs: 5000 });
    assert.deepEqual(calls[4], { command: 'explorer.exe', args: ['/select,C:\\repo\\a.ts'], timeoutMs: 5000 });
    assert.equal(calls[5]?.args[0], 'C:\\repo\\a.ts');
    assert.ok(calls[5]?.command.endsWith('\\Code.exe'));

    await launchFileWithSystem({ targetPath: '/repo/dir/a.ts', mode: 'default', platform: 'linux', executor });
    await launchFileWithSystem({ targetPath: '/repo/dir/a.ts', mode: 'reveal', platform: 'linux', executor });
    await launchFileWithSystem({ targetPath: '/repo/dir/a.ts', mode: 'app', appId: 'vscode', platform: 'linux', probe: linuxProbe, executor });

    assert.deepEqual(calls[6], { command: 'xdg-open', args: ['/repo/dir/a.ts'], timeoutMs: 5000 });
    assert.deepEqual(calls[7], { command: 'xdg-open', args: ['/repo/dir'], timeoutMs: 5000 });
    assert.deepEqual(calls[8], { command: '/usr/bin/code', args: ['/repo/dir/a.ts'], timeoutMs: 5000 });

    await assert.rejects(
      () => launchFileWithSystem({ targetPath: '/tmp/a.md', mode: 'app', appId: 'not-allowlisted', platform: 'darwin', probe: darwinProbe, executor }),
      (err: Error & { status?: number; code?: string }) => err.status === 400 && err.code === 'INVALID_APP_ID',
    );
  });
});

describe('HTTP /api/files/open-apps, /api/files/open, and /api/files/raw?download=1', () => {
  it('enforces loopback guards on GET /api/files/open-apps and POST /api/files/open', async () => {
    const { root } = createSandbox();
    const baseUrl = await startTestServer(root);

    const localAppsRes = await fetch(`${baseUrl}/api/files/open-apps?path=README.md`);
    assert.equal(localAppsRes.status, 200);
    const localBody = (await localAppsRes.json()) as { ok: boolean; data: { localOpenAvailable: boolean; apps: unknown[] } };
    assert.equal(localBody.ok, true);
    assert.equal(localBody.data.localOpenAvailable, true);
    assert.ok(Array.isArray(localBody.data.apps));

    const remoteAppsRes = await fetch(`${baseUrl}/api/files/open-apps?path=README.md`, {
      headers: {
        'x-forwarded-for': '203.0.113.10',
        authorization: 'Bearer test-remote-secret',
      },
    });
    assert.equal(remoteAppsRes.status, 200);
    const remoteBody = (await remoteAppsRes.json()) as { ok: boolean; data: { localOpenAvailable: boolean; apps: unknown[] } };
    assert.equal(remoteBody.data.localOpenAvailable, false);
    assert.deepEqual(remoteBody.data.apps, []);

    const remoteOpenRes = await fetch(`${baseUrl}/api/files/open`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.10',
        authorization: 'Bearer test-remote-secret',
      },
      body: JSON.stringify({ path: 'README.md', mode: 'default' }),
    });
    assert.equal(remoteOpenRes.status, 403);
    const remoteOpenBody = (await remoteOpenRes.json()) as { ok: boolean; error: { code: string } };
    assert.equal(remoteOpenBody.ok, false);
    assert.equal(remoteOpenBody.error.code, 'LOCAL_ONLY');
  });

  it('validates missing files, directories, and invalid appId on POST /api/files/open', async () => {
    const { root } = createSandbox();
    const baseUrl = await startTestServer(root);

    const missingRes = await fetch(`${baseUrl}/api/files/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'missing.md', mode: 'default' }),
    });
    assert.equal(missingRes.status, 404);
    assert.equal(((await missingRes.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');

    const dirRes = await fetch(`${baseUrl}/api/files/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'docs', mode: 'reveal' }),
    });
    assert.equal(dirRes.status, 400);
    assert.equal(((await dirRes.json()) as { error: { code: string } }).error.code, 'IS_DIRECTORY');

    const badAppRes = await fetch(`${baseUrl}/api/files/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'README.md', mode: 'app', appId: 'evil-shell-cmd' }),
    });
    assert.equal(badAppRes.status, 400);
    assert.equal(((await badAppRes.json()) as { error: { code: string } }).error.code, 'INVALID_APP_ID');
  });

  it('returns opened metadata when launchFile dependency succeeds via buildWorkspaceOpenWithRoutes', async () => {
    const { root, mdFile } = createSandbox();
    const fakeFacade = { getSettings: () => ({ defaultCwd: root }) as WorkbenchSettings } as unknown as DaemonServiceFacade;
    const routes = buildWorkspaceOpenWithRoutes(
      fakeFacade,
      {
        route: (method, pathSpec, handler) => ({ method, pattern: new RegExp(`^${pathSpec}$`), paramNames: [], handler }),
        sendJson: (res, status, body) => { res.statusCode = status; (res as unknown as { body: unknown }).body = body; },
        readJsonBody: async (req) => (req as unknown as { body: unknown }).body,
        parseSchema: (schema, raw) => schema.parse(raw),
      },
      {
        isLoopback: () => true,
        launchFile: async ({ targetPath, mode, appId }) => {
          assert.equal(targetPath, mdFile);
          assert.equal(mode, 'app');
          assert.equal(appId, 'typora');
          return { appId: 'typora', appName: 'Typora' };
        },
      },
    );
    const postRoute = routes.find((r) => r.method === 'POST');
    assert.ok(postRoute);
    const fakeRes = { statusCode: 0, body: null as unknown };
    await postRoute.handler(
      {
        req: { body: { path: 'README.md', mode: 'app', appId: 'typora' } } as never,
        res: fakeRes as never,
        url: new URL('http://127.0.0.1/api/files/open'),
      },
      {},
    );
    assert.equal(fakeRes.statusCode, 200);
    assert.deepEqual(fakeRes.body, {
      ok: true,
      data: { opened: true, mode: 'app', appId: 'typora', appName: 'Typora', path: mdFile },
    });
  });

  it('sets RFC 5987 Content-Disposition attachment header when GET /api/files/raw?download=1 is requested', async () => {
    const { root } = createSandbox();
    const baseUrl = await startTestServer(root);

    const inlineRes = await fetch(`${baseUrl}/api/files/raw?path=README.md`);
    assert.equal(inlineRes.status, 200);
    assert.equal(inlineRes.headers.get('content-disposition'), null);

    const dlRes = await fetch(`${baseUrl}/api/files/raw?path=${encodeURIComponent('docs/测试报告 (v1).md')}&download=1`);
    assert.equal(dlRes.status, 200);
    const disposition = dlRes.headers.get('content-disposition') ?? '';
    assert.ok(disposition.startsWith('attachment; filename="'));
    assert.ok(disposition.includes("filename*=UTF-8''%E6%B5%8B%E8%AF%95%E6%8A%A5%E5%91%8A%20%28v1%29.md"));
  });
});
