/**
 * Purpose: Integration tests for T92 multi-root (cwd + conv.meta.extraDirs) resolution on /api/files/{read,raw,search}.
 * Context: Verifies bare/relative/raw/search resolution across isolated group cwd and extraDirs, deduplication, and backwards compatibility.
 * Exports/Usage: Executed via `node --test tests/t92-file-viewer-extra-dirs.test.ts` inside packages/daemon-server.
 * Prerequisites: Node >= 22.18.0, ../src/contracts.ts, ../src/http/daemon-http-server.ts, and ../src/http/workspace-files-index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ConversationRecord, DaemonServiceFacade, WorkbenchSettings } from '../src/contracts.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { clearWorkspaceFileIndexCache } from '../src/http/workspace-files-index.ts';

const tempDirs: string[] = [];
const servers: DaemonHttpServer[] = [];

function createMultiRootSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t92-files-'));
  tempDirs.push(root);

  const groupCwd = path.join(root, 'group-cwd');
  const repoRoot = path.join(root, 'repo-main');
  const extraTools = path.join(root, 'extra-tools');
  const harnessDir = path.join(repoRoot, 'packages', 'agent-bridge', 'src', 'harness');
  const assetsDir = path.join(repoRoot, 'assets');

  fs.mkdirSync(groupCwd, { recursive: true });
  fs.mkdirSync(harnessDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(path.join(extraTools, 'scripts'), { recursive: true });

  return { root, groupCwd, repoRoot, extraTools, harnessDir, assetsDir };
}

async function startMultiRootServer(
  defaultCwd: string,
  conversations: ReadonlyMap<string, ConversationRecord>,
): Promise<string> {
  const fakeFacade = {
    getSettings: () => ({ defaultCwd }) as WorkbenchSettings,
    getConversation: (id: string) => conversations.get(id),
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

function makeConv(id: string, cwd: string, extraDirs?: string[]): ConversationRecord {
  return {
    id,
    kind: 'group',
    title: 'Test Group',
    replyMode: 'lead',
    cwd,
    keepAlive: true,
    members: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    archivedAt: null,
    trashedAt: null,
    meta: extraDirs ? { extraDirs } : undefined,
  };
}

afterEach(async () => {
  clearWorkspaceFileIndexCache();
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T92 Multi-root workspace file routes (cwd + meta.extraDirs)', () => {
  it('resolves bare filenames and repo-relative paths in conv.meta.extraDirs when absent from isolated group cwd', async () => {
    const { groupCwd, repoRoot, extraTools, harnessDir } = createMultiRootSandbox();
    fs.writeFileSync(path.join(groupCwd, 'GROUP_NOTES.md'), '# Group Workspace\n');
    const adapterPath = path.join(harnessDir, 'agy-adapter.ts');
    const loginPath = path.join(harnessDir, 'agy-cli-login.ts');
    fs.writeFileSync(adapterPath, 'export const adapter = true;\n');
    fs.writeFileSync(loginPath, 'export const login = true;\n');
    fs.writeFileSync(path.join(extraTools, 'scripts', 'helper.ts'), 'export const helper = 1;\n');

    const convs = new Map<string, ConversationRecord>([
      ['conv-t92', makeConv('conv-t92', groupCwd, [repoRoot, extraTools])],
    ]);
    const baseUrl = await startMultiRootServer(groupCwd, convs);

    const bareAdapter = await fetch(
      `${baseUrl}/api/files/read?path=agy-adapter.ts&cwd=${encodeURIComponent(groupCwd)}&conversationId=conv-t92`,
    );
    assert.equal(bareAdapter.status, 200);
    const bareBody = (await bareAdapter.json()) as { data: Record<string, unknown> };
    assert.equal(bareBody.data.path, adapterPath);
    assert.equal(bareBody.data.relativePath, 'packages/agent-bridge/src/harness/agy-adapter.ts');
    assert.equal(bareBody.data.resolvedFrom, 'agy-adapter.ts');
    assert.equal(bareBody.data.matchedBy, 'basename');

    const relAdapter = await fetch(
      `${baseUrl}/api/files/read?path=${encodeURIComponent('packages/agent-bridge/src/harness/agy-cli-login.ts')}&conversationId=conv-t92`,
    );
    assert.equal(relAdapter.status, 200);
    const relBody = (await relAdapter.json()) as { data: Record<string, unknown> };
    assert.equal(relBody.data.path, loginPath);
    assert.equal(relBody.data.relativePath, 'packages/agent-bridge/src/harness/agy-cli-login.ts');
    assert.equal(relBody.data.resolvedFrom, undefined);

    const extraToolRes = await fetch(
      `${baseUrl}/api/files/read?path=helper.ts&conversationId=conv-t92`,
    );
    assert.equal(extraToolRes.status, 200);
    const toolBody = (await extraToolRes.json()) as { data: Record<string, unknown> };
    assert.equal(toolBody.data.relativePath, 'scripts/helper.ts');
    assert.equal(toolBody.data.matchedBy, 'basename');

    // Backwards compatibility: omitting conversationId still returns 404 for files only in extraDirs
    const withoutConv = await fetch(`${baseUrl}/api/files/read?path=agy-adapter.ts&cwd=${encodeURIComponent(groupCwd)}`);
    assert.equal(withoutConv.status, 404);
  });

  it('returns ambiguous candidates across roots, disambiguates colliding relativePaths, and deduplicates overlapping roots', async () => {
    const { groupCwd, repoRoot, harnessDir } = createMultiRootSandbox();
    const cwdShared = path.join(groupCwd, 'shared.ts');
    const repoShared = path.join(repoRoot, 'shared.ts');
    const nestedUnique = path.join(harnessDir, 'unique-nested.ts');
    fs.writeFileSync(cwdShared, 'export const side = "cwd";\n');
    fs.writeFileSync(repoShared, 'export const side = "repo";\n');
    fs.writeFileSync(nestedUnique, 'export const uniqueNested = true;\n');

    // Overlapping extraDirs: repoRoot AND packagesDir both cover nestedUnique
    const packagesDir = path.join(repoRoot, 'packages');
    const convs = new Map<string, ConversationRecord>([
      ['conv-ambig', makeConv('conv-ambig', groupCwd, [repoRoot, packagesDir, repoRoot])],
    ]);
    const baseUrl = await startMultiRootServer(groupCwd, convs);

    // 1. Overlapping roots must deduplicate by resolved path -> still unique!
    const uniqueRes = await fetch(`${baseUrl}/api/files/read?path=unique-nested.ts&conversationId=conv-ambig`);
    assert.equal(uniqueRes.status, 200);
    const uniqueBody = (await uniqueRes.json()) as { data: Record<string, unknown> };
    assert.equal(uniqueBody.data.ambiguous, undefined);
    assert.equal(uniqueBody.data.path, nestedUnique);
    assert.equal(uniqueBody.data.relativePath, 'packages/agent-bridge/src/harness/unique-nested.ts');

    // 2. Exact match in primary cwd takes priority over extraDirs
    const exactShared = await fetch(`${baseUrl}/api/files/read?path=shared.ts&conversationId=conv-ambig`);
    assert.equal(exactShared.status, 200);
    const exactSharedBody = (await exactShared.json()) as { data: { path: string; content: string } };
    assert.equal(exactSharedBody.data.path, cwdShared);
    assert.match(exactSharedBody.data.content, /"cwd"/);

    // 3. Lazy ambiguous hit across roots (dup.ts in cwd and repo) disambiguates labels while keeping distinct paths
    fs.mkdirSync(path.join(groupCwd, 'a'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'b'), { recursive: true });
    const dupA = path.join(groupCwd, 'dup.ts');
    const dupB = path.join(repoRoot, 'dup.ts');
    fs.writeFileSync(dupA, 'export const d = "a";\n');
    fs.writeFileSync(dupB, 'export const d = "b";\n');
    clearWorkspaceFileIndexCache();

    // Exact match on dup.ts hits groupCwd/dup.ts; test lazy via subfolder or missing exact path:
    fs.unlinkSync(dupA);
    fs.unlinkSync(dupB);
    const nestedDupA = path.join(groupCwd, 'a', 'dup-multi.ts');
    const nestedDupB = path.join(repoRoot, 'b', 'dup-multi.ts');
    fs.writeFileSync(nestedDupA, 'a');
    fs.writeFileSync(nestedDupB, 'b');

    const rootDupA = path.join(groupCwd, 'sub', 'same-rel.ts');
    const rootDupB = path.join(repoRoot, 'sub', 'same-rel.ts');
    fs.mkdirSync(path.dirname(rootDupA), { recursive: true });
    fs.mkdirSync(path.dirname(rootDupB), { recursive: true });
    fs.writeFileSync(rootDupA, '1');
    fs.writeFileSync(rootDupB, '2');
    clearWorkspaceFileIndexCache();

    const ambigMulti = await fetch(`${baseUrl}/api/files/read?path=dup-multi.ts&conversationId=conv-ambig`);
    assert.equal(ambigMulti.status, 200);
    const ambigBody = (await ambigMulti.json()) as {
      data: { ambiguous: boolean; requestedPath: string; candidates: { path: string; relativePath: string }[] };
    };
    assert.equal(ambigBody.data.ambiguous, true);
    assert.equal(ambigBody.data.requestedPath, 'dup-multi.ts');
    assert.deepEqual(ambigBody.data.candidates.map((c) => c.path).sort(), [nestedDupA, nestedDupB].sort());

    const collidingRel = await fetch(`${baseUrl}/api/files/read?path=same-rel.ts&conversationId=conv-ambig`);
    assert.equal(collidingRel.status, 200);
    const collidingBody = (await collidingRel.json()) as {
      data: { ambiguous: boolean; candidates: { path: string; relativePath: string }[] };
    };
    assert.equal(collidingBody.data.ambiguous, true);
    assert.equal(collidingBody.data.candidates.length, 2);
    assert.notEqual(collidingBody.data.candidates[0].relativePath, collidingBody.data.candidates[1].relativePath);
  });

  it('streams /api/files/raw from conv.meta.extraDirs and preserves 404 on ambiguous/omitted conversationId', async () => {
    const { groupCwd, repoRoot, assetsDir } = createMultiRootSandbox();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    fs.writeFileSync(path.join(assetsDir, 'preview-badge.png'), pngBytes);

    const convs = new Map<string, ConversationRecord>([
      ['conv-raw', makeConv('conv-raw', groupCwd, [repoRoot])],
    ]);
    const baseUrl = await startMultiRootServer(groupCwd, convs);

    const rawByBare = await fetch(`${baseUrl}/api/files/raw?path=preview-badge.png&conversationId=conv-raw`);
    assert.equal(rawByBare.status, 200);
    assert.equal(rawByBare.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await rawByBare.arrayBuffer()), pngBytes);

    const rawByRel = await fetch(`${baseUrl}/api/files/raw?path=assets/preview-badge.png&conversationId=conv-raw`);
    assert.equal(rawByRel.status, 200);
    assert.deepEqual(Buffer.from(await rawByRel.arrayBuffer()), pngBytes);

    const rawWithoutConv = await fetch(`${baseUrl}/api/files/raw?path=preview-badge.png`);
    assert.equal(rawWithoutConv.status, 404);
  });

  it('aggregates /api/files/search across cwd + extraDirs, skips missing extraDirs, and preserves single-cwd compatibility', async () => {
    const { root, groupCwd, repoRoot, harnessDir } = createMultiRootSandbox();
    const groupFile = path.join(groupCwd, 'group-note.md');
    const repoFile = path.join(harnessDir, 'agy-silent-stop-guard.ts');
    const missingDir = path.join(root, 'does-not-exist-extra');
    const notADirFile = path.join(root, 'regular-file.txt');
    fs.writeFileSync(notADirFile, 'not a dir');
    fs.writeFileSync(groupFile, '# group');
    fs.writeFileSync(repoFile, 'export const guard = 1;');

    const convs = new Map<string, ConversationRecord>([
      ['conv-search', makeConv('conv-search', groupCwd, [missingDir, notADirFile, repoRoot, harnessDir])],
    ]);
    const baseUrl = await startMultiRootServer(groupCwd, convs);

    const searchAll = await fetch(`${baseUrl}/api/files/search?conversationId=conv-search`);
    assert.equal(searchAll.status, 200);
    const allBody = (await searchAll.json()) as {
      data: { cwd: string; files: { path: string; relativePath: string }[] };
    };
    assert.equal(allBody.data.cwd, groupCwd);
    assert.deepEqual(
      allBody.data.files.map((f) => f.path).sort(),
      [groupFile, repoFile].sort(),
    );

    const searchQuery = await fetch(`${baseUrl}/api/files/search?conversationId=conv-search&q=silent-stop`);
    assert.equal(searchQuery.status, 200);
    const queryBody = (await searchQuery.json()) as { data: { files: { path: string; relativePath: string }[] } };
    assert.equal(queryBody.data.files.length, 1);
    assert.equal(queryBody.data.files[0].path, repoFile);
    assert.equal(queryBody.data.files[0].relativePath, 'packages/agent-bridge/src/harness/agy-silent-stop-guard.ts');

    // Without conversationId, only groupCwd is searched
    const compatSearch = await fetch(`${baseUrl}/api/files/search?q=silent-stop`);
    assert.equal(compatSearch.status, 200);
    const compatBody = (await compatSearch.json()) as { data: { files: unknown[] } };
    assert.equal(compatBody.data.files.length, 0);
  });
});
