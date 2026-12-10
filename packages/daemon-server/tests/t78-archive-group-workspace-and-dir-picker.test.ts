/**
 * Purpose: Track T78 integration, unit, and static budget tests for archive guard, dedicated group workspace, and directory browser.
 * Context: Verifies Part A (409 CONVERSATION_ARCHIVED/TRASHED + session close), Part B (group cwd isolation + extraDirs), and Part C (/api/workspace/directories + remote auth).
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t78-archive-group-workspace-and-dir-picker.test.ts`.
 * Prerequisites: Node >= 22.18.0, typescript, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  expandTildeDir,
  isGroupDedicatedWorkspacePath,
  isHomeDirPath,
  resolveGroupCreationDirectories,
  resolveGroupDedicatedWorkspaceDir,
  sanitizeGroupDirId,
  type ConversationRecord,
  type WorkspaceDirectoriesResponseData,
} from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'mbot-t78-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePartner(partnersRootDir: string, id: string, defaultHarness: HarnessId = 'agy'): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Partner ${id}`,
      defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createStubHarness(
  harness: HarnessId,
  closedSessions: string[],
): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t78_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let state: 'idle' | 'closed' = 'idle';
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const id = turnId ?? `turn_${seq}`;
          const ts = new Date().toISOString();
          for (const listener of listeners) {
            listener({ seq: 1, kind: 'turn_started', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            listener({ seq: 2, kind: 'text_delta', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'ok' } as NormalizedTurnEvent);
            listener({ seq: 3, kind: 'turn_completed', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          }
          return { turnId: id };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() {
          state = 'closed';
          closedSessions.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function httpRequest<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const reqHeaders: Record<string, string | number> = { ...(headers ?? {}) };
    if (payload !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          json: JSON.parse(raw) as { ok: boolean; data?: T; error?: { code: string; message: string } },
        });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('Track T78 Part A: Archived and trashed conversation write guard', () => {
  it('blocks postMessage on archived/trashed conversations with 409, writes zero messages, closes sessions on archive, and allows after unarchive', async () => {
    const root = makeTempDir('mbot-t78-parta-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartner(partnersRootDir, 'alpha', 'agy');
    const closedSessions: string[] = [];

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      seedOptionalBundled: false,
      adapters: { agy: createStubHarness('agy', closedSessions) },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    const createdRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'dm',
      title: 'Archive Guard DM',
      cwd: root,
      harness: 'agy',
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    assert.equal(createdRes.status, 201);
    const convId = createdRes.json.data!.id;

    // First message opens an active session
    const firstTurn = await httpRequest(addr.baseUrl, 'POST', `/api/conversations/${convId}/messages`, {
      content: 'initial hello',
    });
    assert.equal(firstTurn.status, 200);
    assert.equal(daemon.service.sessionPool.listConversationSessions(convId).length, 1);
    const baselineMessages = daemon.service.listMessages({ conversationId: convId }).length;

    // Archiving closes active sessions
    const archiveRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'PATCH', `/api/conversations/${convId}`, {
      archived: true,
    });
    assert.equal(archiveRes.status, 200);
    assert.notEqual(archiveRes.json.data!.archivedAt, null);
    assert.equal(closedSessions.length, 1);
    assert.equal(daemon.service.sessionPool.listConversationSessions(convId).length, 0);

    // Sending message while archived fails with 409 CONVERSATION_ARCHIVED and writes zero messages or runtime mutations
    const archivedPost = await httpRequest(addr.baseUrl, 'POST', `/api/conversations/${convId}/messages`, {
      content: 'should be blocked',
      harness: 'claude-code',
    });
    assert.equal(archivedPost.status, 409);
    assert.equal(archivedPost.json.error?.code, 'CONVERSATION_ARCHIVED');
    assert.equal(daemon.service.listMessages({ conversationId: convId }).length, baselineMessages);
    assert.equal(daemon.service.getConversation(convId)?.runtimeConfig?.harness, 'agy');

    // Unarchiving restores sending
    const unarchiveRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'PATCH', `/api/conversations/${convId}`, {
      archived: false,
    });
    assert.equal(unarchiveRes.status, 200);
    assert.equal(unarchiveRes.json.data!.archivedAt, null);

    const resumedTurn = await httpRequest(addr.baseUrl, 'POST', `/api/conversations/${convId}/messages`, {
      content: 'after unarchive',
    });
    assert.equal(resumedTurn.status, 200);
    assert.equal(daemon.service.listMessages({ conversationId: convId }).length > baselineMessages, true);
    const beforeTrashCount = daemon.service.listMessages({ conversationId: convId }).length;

    // Trashing closes sessions and blocks postMessage with 409 CONVERSATION_TRASHED
    const trashRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'PATCH', `/api/conversations/${convId}`, {
      trashed: true,
    });
    assert.equal(trashRes.status, 200);
    const trashedPost = await httpRequest(addr.baseUrl, 'POST', `/api/conversations/${convId}/messages`, {
      content: 'blocked in trash',
    });
    assert.equal(trashedPost.status, 409);
    assert.equal(trashedPost.json.error?.code, 'CONVERSATION_TRASHED');
    assert.equal(daemon.service.listMessages({ conversationId: convId }).length, beforeTrashCount);
  });
});

describe('Track T78 Part B: Dedicated group workspace & extraDirs routing', () => {
  it('unit-tests sanitizeGroupDirId, expandTildeDir, isHomeDirPath, isGroupDedicatedWorkspacePath, and resolveGroupCreationDirectories', () => {
    const stateDir = makeTempDir('mbot-t78-state-');
    assert.equal(sanitizeGroupDirId('conv_abc-1.2'), 'conv_abc-1.2');
    assert.equal(sanitizeGroupDirId('..'), 'group');
    assert.equal(sanitizeGroupDirId('../evil/id'), '_evil_id');

    const expectedWs = path.resolve(stateDir, 'workspaces', 'groups', 'conv_1');
    assert.equal(resolveGroupDedicatedWorkspaceDir(stateDir, 'conv_1'), expectedWs);

    assert.equal(expandTildeDir('~'), os.homedir());
    assert.equal(expandTildeDir('~/repo'), path.join(os.homedir(), 'repo'));
    assert.equal(isHomeDirPath('~'), true);
    assert.equal(isHomeDirPath(os.homedir()), true);
    assert.equal(isHomeDirPath('~/repo'), false);

    assert.equal(isGroupDedicatedWorkspacePath(expectedWs, stateDir), true);
    assert.equal(isGroupDedicatedWorkspacePath('/tmp/some/.mbot/workspaces/groups/conv_2'), true);
    assert.equal(isGroupDedicatedWorkspacePath(path.join(stateDir, 'other'), stateDir), false);

    const projA = makeTempDir('mbot-t78-projA-');
    const projB = makeTempDir('mbot-t78-projB-');
    const resolved = resolveGroupCreationDirectories({
      stateDir,
      conversationId: 'conv_1',
      requestedCwd: projA,
      requestedExtraDirs: ['~', os.homedir(), expectedWs, projB, projA],
    });
    assert.equal(resolved.cwd, expectedWs);
    assert.equal(fs.existsSync(resolved.cwd), true);
    assert.deepEqual(resolved.extraDirs, [projA, projB]);
  });

  it('assigns dedicated workspace cwd on POST /api/conversations for regular groups while keeping DM and dedicated partner chats intact', async () => {
    const root = makeTempDir('mbot-t78-partb-');
    const repoA = makeTempDir('mbot-t78-repoA-');
    const repoB = makeTempDir('mbot-t78-repoB-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartner(partnersRootDir, 'alpha', 'agy');
    writePartner(partnersRootDir, 'beta', 'agy');

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      seedOptionalBundled: false,
      adapters: { agy: createStubHarness('agy', []) },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    // Group with cwd: '~' -> dedicated cwd, no extraDirs
    const homeGroupRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'Home Group',
      cwd: '~',
      members: [
        { partnerId: 'alpha', role: 'lead' },
        { partnerId: 'beta', role: 'specialist' },
      ],
    });
    assert.equal(homeGroupRes.status, 201);
    const homeGroup = homeGroupRes.json.data!;
    assert.equal(homeGroup.cwd, resolveGroupDedicatedWorkspaceDir(stateDir, homeGroup.id));
    assert.equal(fs.existsSync(homeGroup.cwd), true);
    assert.equal(homeGroup.meta?.extraDirs, undefined);

    // Group with real repo cwd + extraDirs -> dedicated cwd, repos in meta.extraDirs, ~ excluded
    const projGroupRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'Project Group',
      cwd: repoA,
      extraDirs: ['~', repoB, repoA],
      members: [
        { partnerId: 'alpha', role: 'lead' },
        { partnerId: 'beta', role: 'specialist' },
      ],
    });
    assert.equal(projGroupRes.status, 201);
    const projGroup = projGroupRes.json.data!;
    assert.equal(projGroup.cwd, resolveGroupDedicatedWorkspaceDir(stateDir, projGroup.id));
    assert.equal(fs.existsSync(projGroup.cwd), true);
    assert.deepEqual(projGroup.meta?.extraDirs, [repoA, repoB]);

    // DM keeps requested cwd untouched
    const dmRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'dm',
      title: 'Direct Chat',
      cwd: repoA,
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    assert.equal(dmRes.status, 201);
    assert.equal(dmRes.json.data!.cwd, repoA);

    // Dedicated partner chat keeps requested cwd untouched
    const dedicatedRes = await httpRequest<ConversationRecord>(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'Dedicated Alpha',
      cwd: repoA,
      dedicatedPartnerId: 'alpha',
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    assert.equal(dedicatedRes.status, 201);
    assert.equal(dedicatedRes.json.data!.cwd, repoA);
  });

  it('seeds bundled groups into dedicated workspace cwds with existing bound project dirs in meta.extraDirs', async () => {
    const root = makeTempDir('mbot-t78-bundled-');
    const customGroupsDir = makeTempDir('mbot-t78-bundled-defs-');
    const projOne = makeTempDir('mbot-t78-proj1-');
    const projTwo = makeTempDir('mbot-t78-proj2-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartner(partnersRootDir, 'alpha', 'agy');
    writePartner(partnersRootDir, 'beta', 'agy');

    fs.writeFileSync(
      path.join(customGroupsDir, 'squad.json'),
      JSON.stringify({
        id: 'squad',
        title: 'Squad Room',
        description: 'Bundled workspace isolation test',
        replyMode: 'lead',
        cwdTemplate: projOne,
        extraDirTemplates: ['~', projTwo, path.join(root, 'does-not-exist')],
        members: [
          { partnerId: 'alpha', role: 'lead' },
          { partnerId: 'beta', role: 'specialist' },
        ],
      }),
    );

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      bundledGroupsDir: customGroupsDir,
      seedOptionalBundled: true,
      brokerMode: 'in-process',
      adapters: { agy: createStubHarness('agy', []) },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const conv = daemon.service.getConversation('conv_bundled_squad');
    assert.ok(conv);
    assert.equal(conv.cwd, resolveGroupDedicatedWorkspaceDir(stateDir, conv.id));
    assert.equal(fs.existsSync(conv.cwd), true);
    assert.deepEqual(conv.meta?.extraDirs, [projTwo, projOne]);
  });
});

describe('Track T78 Part C: GET /api/workspace/directories and remote auth', () => {
  it('lists sorted subdirectories, filters hidden entries, computes parentPath/homePath/recentDirs, handles errors, and enforces remote auth', async () => {
    const root = makeTempDir('mbot-t78-dirbrowser-');
    const browseRoot = makeTempDir('mbot-t78-browse-');
    const subA = path.join(browseRoot, 'alpha-dir');
    const subB = path.join(browseRoot, 'beta-dir');
    const hiddenDir = path.join(browseRoot, '.hidden-dir');
    const filePath = path.join(browseRoot, 'plain.txt');
    const recentProj1 = makeTempDir('mbot-t78-recent1-');
    const recentProj2 = makeTempDir('mbot-t78-recent2-');
    fs.mkdirSync(subB);
    fs.mkdirSync(subA);
    fs.mkdirSync(hiddenDir);
    fs.writeFileSync(filePath, 'not a dir');

    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartner(partnersRootDir, 'alpha', 'agy');
    writePartner(partnersRootDir, 'beta', 'agy');

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      seedOptionalBundled: false,
      adapters: { agy: createStubHarness('agy', []) },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    // Create conversations to populate recentDirs (group dedicated cwd and ~ must be excluded)
    await httpRequest(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'dm',
      title: 'Home DM',
      cwd: '~',
      members: [{ partnerId: 'alpha', role: 'lead' }],
    });
    await httpRequest(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'Recent Group',
      cwd: recentProj1,
      extraDirs: [recentProj2],
      members: [
        { partnerId: 'alpha', role: 'lead' },
        { partnerId: 'beta', role: 'specialist' },
      ],
    });

    // Default visible directories (sorted, excludes .hidden-dir and plain.txt)
    const listRes = await httpRequest<WorkspaceDirectoriesResponseData>(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(browseRoot)}`,
    );
    assert.equal(listRes.status, 200);
    const data = listRes.json.data!;
    assert.equal(data.path, path.resolve(browseRoot));
    assert.equal(data.parentPath, path.dirname(path.resolve(browseRoot)));
    assert.equal(data.homePath, path.resolve(os.homedir()));
    assert.equal(data.truncated, false);
    assert.deepEqual(
      data.directories.map((d) => d.name),
      ['alpha-dir', 'beta-dir'],
    );
    assert.deepEqual(data.recentDirs, [recentProj1, recentProj2]);
    assert.equal(data.recentDirs.some((d) => isHomeDirPath(d) || isGroupDedicatedWorkspacePath(d, stateDir)), false);

    // includeHidden=1 reveals dot directories
    const hiddenRes = await httpRequest<WorkspaceDirectoriesResponseData>(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(browseRoot)}&includeHidden=1`,
    );
    assert.equal(hiddenRes.status, 200);
    assert.deepEqual(
      hiddenRes.json.data!.directories.map((d) => d.name),
      ['.hidden-dir', 'alpha-dir', 'beta-dir'],
    );

    // Truncation at 200 subdirectories
    const bulkRoot = makeTempDir('mbot-t78-bulk-');
    for (let i = 0; i < 205; i += 1) {
      fs.mkdirSync(path.join(bulkRoot, `sub-${String(i).padStart(3, '0')}`));
    }
    const bulkRes = await httpRequest<WorkspaceDirectoriesResponseData>(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(bulkRoot)}`,
    );
    assert.equal(bulkRes.status, 200);
    assert.equal(bulkRes.json.data!.directories.length, 200);
    assert.equal(bulkRes.json.data!.truncated, true);

    // Non-existent path -> 404 NOT_FOUND
    const notFoundRes = await httpRequest(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(path.join(browseRoot, 'missing-dir'))}`,
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.json.error?.code, 'NOT_FOUND');

    // File path -> 400 INVALID_PATH
    const fileRes = await httpRequest(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(filePath)}`,
    );
    assert.equal(fileRes.status, 400);
    assert.equal(fileRes.json.error?.code, 'INVALID_PATH');

    // Remote auth protection: remote Host without auth returns 401; authenticated returns 200
    daemon.service.updateSettings({
      remoteAccess: {
        bindHost: '127.0.0.1',
        allowedDomains: ['remote.example.test'],
        password: 'test-password-123',
      },
    });
    const remoteHeaders = { Host: 'remote.example.test', 'X-Forwarded-Host': 'remote.example.test' };
    const remoteUnauth = await httpRequest(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(browseRoot)}`,
      undefined,
      remoteHeaders,
    );
    assert.equal(remoteUnauth.status, 401);

    const loginRes = await httpRequest(
      addr.baseUrl,
      'POST',
      '/api/auth/login',
      { password: 'test-password-123' },
      remoteHeaders,
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie.map((c) => c.split(';')[0]).join('; ') : String(setCookie ?? '').split(';')[0];
    assert.ok(cookieHeader.length > 0);

    const remoteAuthed = await httpRequest<WorkspaceDirectoriesResponseData>(
      addr.baseUrl,
      'GET',
      `/api/workspace/directories?path=${encodeURIComponent(browseRoot)}`,
      undefined,
      { ...remoteHeaders, Cookie: cookieHeader },
    );
    assert.equal(remoteAuthed.status, 200);
    assert.equal(remoteAuthed.json.data!.path, path.resolve(browseRoot));
  });
});

describe('Track T78 Code Quality & Budget Guardrails', () => {
  const REPO_FILES = [
    'packages/daemon-server/src/orchestrator/post-message-pipeline.ts',
    'packages/daemon-server/src/orchestrator/conversation-coordinator.ts',
    'packages/daemon-server/src/orchestrator/group-workspace-dir.ts',
    'packages/daemon-server/src/orchestrator/bundled-group-seeder.ts',
    'packages/daemon-server/src/orchestrator/index.ts',
    'packages/daemon-server/src/contracts.ts',
    'packages/daemon-server/src/contracts-group-bundled.ts',
    'packages/daemon-server/src/http/workspace-dir-routes.ts',
    'packages/daemon-server/src/http/workspace-files-routes.ts',
    'packages/daemon-server/src/http/index.ts',
  ];

  function computeCyclomaticComplexity(node: ts.Node): number {
    let cc = 1;
    const visit = (n: ts.Node): void => {
      if (
        ts.isIfStatement(n) ||
        ts.isConditionalExpression(n) ||
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n) ||
        ts.isCatchClause(n) ||
        ts.isCaseClause(n)
      ) {
        cc += 1;
      } else if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      ) {
        cc += 1;
      }
      if (n !== node && ts.isFunctionLike(n)) return;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(node, visit);
    return cc;
  }

  const NEW_FILES = new Set([
    'packages/daemon-server/src/orchestrator/group-workspace-dir.ts',
    'packages/daemon-server/src/http/workspace-dir-routes.ts',
  ]);
  const T78_TOUCHED_FUNCTIONS = new Set([
    'assertConversationWritable',
    'executePostMessagePipeline',
    'createConversation',
    'updateConversation',
    'buildCreateRuntimeOptions',
    'resolveExistingDirCandidate',
    'resolveBundledGroupExtraDirs',
    '#createGroupFromTemplate',
    '#syncOverwriteGroup',
  ]);

  function getFnName(node: ts.Node, sf: ts.SourceFile): string {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
      return node.name.getText(sf);
    }
    return '<anonymous>';
  }

  it('enforces <= 500L/file, <= 50L/function, CC <= 10, erasableSyntaxOnly, and zero /Users/ paths', () => {
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
    for (const relPath of REPO_FILES) {
      const absPath = path.join(repoRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const lines = source.split('\n').length;
      assert.equal(lines <= 500, true, `${relPath} has ${lines} lines (> 500)`);
      assert.equal(/\/Users\//.test(source), false, `${relPath} contains /Users/ path`);

      const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
      const checkNode = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `${relPath} must not contain TS enum`);
        assert.equal(ts.isParameterPropertyDeclaration(node, node.parent), false, `${relPath} must not use parameter properties`);
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isConstructorDeclaration(node) ||
            ts.isArrowFunction(node) ||
            ts.isFunctionExpression(node)) &&
          node.body
        ) {
          const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const fnLines = endLine - startLine + 1;
          const fnName = getFnName(node, sf);
          assert.equal(fnLines <= 50, true, `${relPath}:${startLine} (${fnName}) is ${fnLines} lines (> 50)`);
          if (NEW_FILES.has(relPath) || T78_TOUCHED_FUNCTIONS.has(fnName)) {
            const cc = computeCyclomaticComplexity(node);
            assert.equal(cc <= 10, true, `${relPath}:${startLine} (${fnName}) CC is ${cc} (> 10)`);
          }
        }
        ts.forEachChild(node, checkNode);
      };
      ts.forEachChild(sf, checkNode);
    }
  });
});
