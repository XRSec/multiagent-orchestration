/**
 * Purpose: Unit tests for Track T161 (A-112) backend private MBot path filtering across group-workspace-dir, workspace-dir-routes, and worktree-path-folding.
 * Context: Verifies isPrivateMbotManagedPath, recentDirs sanitization in GET /api/workspace/directories, and project-root recovery/rejection.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t161-private-mbot-path-filter.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:os, node:path, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConversationRecord, DaemonServiceFacade } from '../src/contracts.ts';
import {
  isGroupDedicatedWorkspacePath,
  isPrivateMbotManagedPath,
} from '../src/orchestrator/group-workspace-dir.ts';
import {
  buildWorkspaceDirectoryRoutes,
  type WorkspaceDirectoriesResponseData,
} from '../src/http/workspace-dir-routes.ts';
import type { HttpRouteHelpers, RouteDef, RouteHandler } from '../src/http/settings-partner-routes.ts';
import {
  inspectProjectCandidatePath,
  resolveProjectRootForConversation,
} from '../src/projects/worktree-path-folding.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mbot-t161-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConv(id: string, cwd: string, kind: 'dm' | 'group' = 'dm', meta?: Record<string, unknown>): ConversationRecord {
  const now = '2026-12-13T00:00:00.000Z';
  return {
    id,
    kind,
    title: id,
    cwd,
    replyMode: kind === 'group' ? 'lead' : 'all',
    keepAlive: true,
    members: [],
    archivedAt: null,
    trashedAt: null,
    createdAt: now,
    updatedAt: now,
    ...(meta ? { meta } : {}),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T161: Backend isPrivateMbotManagedPath, workspace-dir-routes, and worktree-path-folding', () => {
  it('detects stateDir subdirs, cross-platform MBot state dirs, and .mbot internal paths while preserving normal repos', () => {
    const stateDir = makeTempDir('mbot-t161-state-');
    const subdirs = ['workspaces', 'groups', 'partners', 'runtime', 'bot-skills', 'skills', 'engines', 'media', 'logs'];
    assert.equal(isPrivateMbotManagedPath(stateDir, stateDir), true);
    for (const sub of subdirs) {
      const p = path.join(stateDir, sub, 'entry-1');
      assert.equal(isPrivateMbotManagedPath(p, stateDir), true, `Expected managed path: ${p}`);
    }

    // Legacy group export preserved
    assert.equal(isGroupDedicatedWorkspacePath(path.join(stateDir, 'workspaces', 'groups', 'g1'), stateDir), true);
    assert.equal(isGroupDedicatedWorkspacePath(path.join(stateDir, 'other'), stateDir), false);

    // Cross-platform patterns even without stateDir
    const privateSamples = [
      '/mock-mac/Library/Application Support/MBot/partners/rea',
      '/mock-mac/Library/Application Support/MBot/workspaces/groups/conv_123',
      '/mock-mac/Library/Application Support/MBot/runtime/agy/partners/lead-code',
      '/mock-mac/Library/Application Support/MBot/runtime/agy-distiller',
      '/mock-linux/.local/share/MBot/partners/cindy',
      'D:\\mock-win\\AppData\\Roaming\\MBot\\workspaces\\groups\\conv_win',
      'D:\\mock-win\\AppData\\Roaming\\MBot\\partners\\scout',
      '/workspace/multiagent-orchestration/.mbot/partners/lead-orchestrator',
      '/workspace/multiagent-orchestration/.mbot/dev-blackboard',
      '/workspace/multiagent-orchestration/.mbot/bot-skills/skill-1',
    ];
    for (const sample of privateSamples) {
      assert.equal(isPrivateMbotManagedPath(sample), true, `Expected managed path without stateDir: ${sample}`);
    }

    // Normal user repos & bundled-partners inside source repo must NEVER be rejected
    assert.equal(isPrivateMbotManagedPath('/workspace/multiagent-orchestration', stateDir), false);
    assert.equal(isPrivateMbotManagedPath('/workspace/multiagent-orchestration/packages/daemon-server/bundled-partners', stateDir), false);
    assert.equal(isPrivateMbotManagedPath('/workspace/.mbot-worktrees/multiagent-orchestration/feat-x', stateDir), false);
  });

  it('filters private MBot paths out of GET /api/workspace/directories recentDirs while recovering bound project dirs', async () => {
    const root = makeTempDir('mbot-t161-routes-');
    const stateDir = path.join(root, 'state');
    const groupWs = path.join(stateDir, 'workspaces', 'groups', 'conv_grp');
    const partnerWs = path.join(stateDir, 'partners', 'rea');
    const runtimePartnerWs = path.join(stateDir, 'runtime', 'agy', 'partners', 'lead-code');
    const realRepoA = path.join(root, 'real-repo-a');
    const realRepoB = path.join(root, 'real-repo-b');
    const browseDir = path.join(root, 'browse');
    for (const d of [groupWs, partnerWs, runtimePartnerWs, realRepoA, realRepoB, browseDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const conversations: ConversationRecord[] = [
      makeConv('c-partner', partnerWs, 'dm'),
      makeConv('c-runtime', runtimePartnerWs, 'dm'),
      makeConv('c-group', groupWs, 'group', { extraDirs: [partnerWs, realRepoA] }),
      makeConv('c-proj', realRepoB, 'dm', { projectDir: realRepoB }),
    ];

    const facade = {
      getHealth: () => ({ stateDir }),
      listConversations: () => conversations,
    } as unknown as DaemonServiceFacade;

    let capturedStatus = 0;
    let capturedBody: { ok: boolean; data: WorkspaceDirectoriesResponseData } | null = null;
    const routes: Array<{ method: string; pathSpec: string; handler: RouteHandler }> = [];
    const helpers: HttpRouteHelpers = {
      route(method, pathSpec, handler) {
        routes.push({ method, pathSpec, handler });
        return { method, pattern: /^$/, paramNames: [], handler } as RouteDef;
      },
      sendJson(_res, status, body) {
        capturedStatus = status;
        capturedBody = body as { ok: boolean; data: WorkspaceDirectoriesResponseData };
      },
      readJsonBody: async () => ({}),
      parseSchema: (_schema, raw) => raw as never,
    };

    buildWorkspaceDirectoryRoutes(facade, helpers);
    const dirRoute = routes.find((r) => r.method === 'GET' && r.pathSpec === '/api/workspace/directories');
    assert.ok(dirRoute);

    await dirRoute.handler(
      {
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL(`http://127.0.0.1/api/workspace/directories?path=${encodeURIComponent(browseDir)}`),
      },
      {},
    );

    assert.equal(capturedStatus, 200);
    const body = capturedBody as { ok: boolean; data: WorkspaceDirectoriesResponseData } | null;
    assert.ok(body?.ok);
    assert.deepEqual(
      body.data.recentDirs,
      [path.resolve(realRepoA), path.resolve(realRepoB)],
    );
  });

  it('rejects private MBot paths in inspectProjectCandidatePath and resolveProjectRootForConversation while extracting non-private extraDir', async () => {
    const root = makeTempDir('mbot-t161-folding-');
    const stateDir = path.join(root, 'state');
    const partnerDir = path.join(stateDir, 'partners', 'rea');
    const runtimePartnerDir = path.join(stateDir, 'runtime', 'agy', 'partners', 'lead-code');
    const groupDir = path.join(stateDir, 'workspaces', 'groups', 'conv_1');
    const realRepo = path.join(root, 'user-repo');
    const worktreeRepo = path.join(realRepo, '.mbot-worktrees', 'feat-t161');
    for (const d of [partnerDir, runtimePartnerDir, groupDir, worktreeRepo]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const partnerInspection = await inspectProjectCandidatePath(partnerDir, { stateDir });
    assert.equal(partnerInspection.isGroupWorkspace, true);

    const runtimeInspection = await inspectProjectCandidatePath(runtimePartnerDir, { stateDir });
    assert.equal(runtimeInspection.isGroupWorkspace, true);

    const repoInspection = await inspectProjectCandidatePath(realRepo, { stateDir });
    assert.equal(repoInspection.isGroupWorkspace, false);

    assert.deepEqual(
      resolveProjectRootForConversation({ cwd: runtimePartnerDir }, stateDir),
      { projectRootPath: null, executionPath: null },
    );
    assert.deepEqual(
      resolveProjectRootForConversation({
        cwd: groupDir,
        meta: { extraDirs: [partnerDir, worktreeRepo] },
      }, stateDir),
      {
        projectRootPath: fs.realpathSync(realRepo),
        executionPath: fs.realpathSync(realRepo),
      },
    );
  });
});
