/**
 * Purpose: Track T151 (A-103) unit and integration tests for project runtime inheritance, .worktreeinclude/.worktree-keep, auto icon discovery, and worktree restore APIs.
 * Context: Tests project-runtime-context, project-auto-icon, worktree-include-and-restore, git-worktree-manager, post-message-pipeline, scope-session-lifecycle, and project-routes.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t151-project-runtime-worktreeinclude-and-restore.test.ts`.
 * Prerequisites: Node >= 22.18.0, git CLI, ../src/projects/*, ../src/orchestrator/*, ../src/http/daemon-http-server.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { PROMPT_CACHE_BOUNDARY, splitAtPromptCacheBoundary } from '@multiagent/agent-bridge';
import type { CompiledPartnerArtifact, HarnessSessionHandle, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import type { GroupBlackboardStore } from '../src/blackboard/index.ts';
import type { ConversationRecord, DaemonServiceFacade, WorkbenchSettings } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer, type DaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { MediaService } from '../src/media/index.ts';
import {
  createIsolatedWorktree,
  removeManagedWorktree,
} from '../src/orchestrator/git-worktree-manager.ts';
import { executePostMessagePipeline } from '../src/orchestrator/post-message-pipeline.ts';
import { openAndPersistScopeSession } from '../src/orchestrator/scope-session-lifecycle.ts';
import {
  AUTO_ICON_TTL_MS,
  ProjectAutoIconCache,
  ProjectService,
  ProjectStore,
  applyProjectRuntimeToSessionBuild,
  copyWorktreeIncludeFiles,
  hasWorktreeKeepMarker,
  injectProjectInstructionsAfterCacheBoundary,
  mergeRuntimeExtraDirs,
  resolveProjectAutoIcon,
  resolveProjectForConversationRuntime,
  type ConversationWorktreeStatusResult,
  type ListProjectsResult,
  type ProjectGitStatusResult,
  type ProjectSummary,
  type RestoreConversationWorktreeResult,
} from '../src/projects/index.ts';

const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const PNG_1X1_ALT_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];
const dbs: DatabaseSync[] = [];
const daemonStores: DaemonSqliteStore[] = [];
const projectStores: ProjectStore[] = [];
const servers: DaemonHttpServer[] = [];

function makeTempDir(prefix = 'mbot-t151-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't151@example.com');
  git(dir, 'config', 'user.name', 'T151 Runner');
  fs.writeFileSync(path.join(dir, 'README.md'), '# T151 Repo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return fs.realpathSync(dir);
}

function makeArtifact(systemPrompt: string): CompiledPartnerArtifact {
  return {
    partnerId: 'lead',
    harness: 'claude-code',
    harnessModel: 'sonnet',
    useDefaultAgent: false,
    compiledFilePath: '/tmp/lead.md',
    compiledSkillsDir: '/tmp/skills',
    subagentSpec: {
      typeName: 'lead',
      description: 'Lead partner',
      model: 'pro',
      systemPrompt,
      enableWriteTools: true,
      enableMcpTools: true,
    },
    snapshot: {
      partnerId: 'lead',
      harness: 'claude-code',
      soulSha256: 'soul-1',
      allowedNativeTools: ['Read'],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'epoch-1',
      createdAt: '2026-12-13T00:00:00.000Z',
    },
  };
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string; cwd: string }): ConversationRecord {
  const now = '2026-12-13T00:00:00.000Z';
  return {
    kind: 'dm',
    title: overrides.title ?? overrides.id,
    replyMode: 'lead',
    keepAlive: true,
    members: [],
    archivedAt: null,
    trashedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function requestJson<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  const body = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
  return { status: res.status, body };
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
  while (projectStores.length > 0) projectStores.pop()!.close();
  while (daemonStores.length > 0) daemonStores.pop()!.close();
  while (dbs.length > 0) {
    const db = dbs.pop()!;
    if (db.isOpen) db.close();
  }
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('T151 Dynamic Project Runtime Context Inheritance', () => {
  it('resolves project via meta.projectDir or folded worktree cwd, honors dialogue opt-out, and fails safe on missing/closed DB', () => {
    const root = makeTempDir();
    const repo = initGitRepo(path.join(root, 'alpha'));
    const extraA = makeTempDir('mbot-extra-a-');
    const extraB = makeTempDir('mbot-extra-b-');

    const emptyDb = new DatabaseSync(':memory:');
    dbs.push(emptyDb);
    assert.equal(resolveProjectForConversationRuntime(emptyDb, makeConv({ id: 'c0', cwd: repo })), null);

    const store = new ProjectStore({ db: emptyDb });
    projectStores.push(store);
    const project = store.createProject({
      name: 'Alpha "Core" <Team>',
      rootPath: repo,
      extraDirs: [extraA],
      instructions: 'Always run tests before replying.',
    });

    const viaProjectDir = resolveProjectForConversationRuntime(emptyDb, makeConv({
      id: 'c1', cwd: path.join(root, 'unrelated'), meta: { projectDir: repo },
    }));
    assert.equal(viaProjectDir?.id, project.id);

    const viaFoldedWt = resolveProjectForConversationRuntime(emptyDb, makeConv({
      id: 'c2', cwd: path.join(root, '.mbot-worktrees', 'alpha', 'feat-1'),
    }));
    assert.equal(viaFoldedWt?.id, project.id);

    const dialogueOptOut = resolveProjectForConversationRuntime(emptyDb, makeConv({
      id: 'c3', cwd: repo, meta: { workspaceKind: 'dialogue', projectDir: repo },
    }));
    assert.equal(dialogueOptOut, null);

    const originalMeta: Record<string, unknown> = { extraDirs: [extraB, extraA] };
    const merged = mergeRuntimeExtraDirs(originalMeta, project);
    assert.deepEqual(merged, [extraA, extraB]);
    assert.deepEqual(originalMeta.extraDirs, [extraB, extraA]);

    emptyDb.close();
    assert.equal(resolveProjectForConversationRuntime(emptyDb, makeConv({ id: 'c4', cwd: repo })), null);
  });

  it('injects <project_instructions> strictly after PROMPT_CACHE_BOUNDARY, keeps static prefix byte-identical, and strips boundary on wire', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const repo = initGitRepo(path.join(root, 'beta'));
    const extraDir = makeTempDir('mbot-extra-');
    const convExtraDir = makeTempDir('mbot-conv-extra-');
    const daemonStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    daemonStores.push(daemonStore);
    const pStore = new ProjectStore({ db: daemonStore.db });
    projectStores.push(pStore);

    const proj = pStore.createProject({
      name: 'Beta "App" <v1>',
      rootPath: repo,
      extraDirs: [extraDir],
      instructions: 'Use strict TypeScript.',
    });

    const staticPrefix = '# Partner Identity\nYou are Lead.';
    const partitioned = `${staticPrefix}\n\n${PROMPT_CACHE_BOUNDARY}\n\n# Volatile Turn\nTurn 1`;
    const withProject = injectProjectInstructionsAfterCacheBoundary(partitioned, proj);

    const splitOrig = splitAtPromptCacheBoundary(partitioned);
    const splitInjected = splitAtPromptCacheBoundary(withProject);
    assert.equal(splitInjected.hasBoundary, true);
    assert.equal(splitInjected.staticPrefix, splitOrig.staticPrefix);
    assert.equal(splitInjected.staticPrefixSha256, splitOrig.staticPrefixSha256);
    assert.equal(
      splitInjected.volatileTail.includes('<project_instructions project="Beta &quot;App&quot; &lt;v1&gt;">\nUse strict TypeScript.\n</project_instructions>'),
      true,
    );

    const conv = daemonStore.createConversation({
      id: 'conv-runtime-1',
      kind: 'dm',
      title: 'Beta Work',
      replyMode: 'lead',
      cwd: path.join(root, '.mbot-worktrees', 'beta', 'feat-runtime'),
      keepAlive: true,
      members: [{ conversationId: 'conv-runtime-1', partnerId: 'lead', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      meta: { extraDirs: [convExtraDir] },
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    });

    const built = applyProjectRuntimeToSessionBuild({
      store: daemonStore,
      conv,
      artifact: makeArtifact(partitioned),
      stateDir,
    });
    assert.equal(built.artifact.subagentSpec.systemPrompt.includes(PROMPT_CACHE_BOUNDARY), false);
    assert.equal(built.artifact.subagentSpec.systemPrompt.startsWith(staticPrefix), true);
    assert.equal(built.artifact.subagentSpec.systemPrompt.includes('<project_instructions'), true);
    assert.deepEqual(built.conversationMeta?.extraDirs, [extraDir, convExtraDir]);

    // DB conversation row must remain unmutated.
    const reloaded = daemonStore.getConversation('conv-runtime-1')!;
    assert.deepEqual(reloaded.meta?.extraDirs, [convExtraDir]);

    // Verify scope-session-lifecycle and post-message-pipeline wiring end-to-end.
    let capturedRequest: OpenPartnerSessionRequest | undefined;
    await openAndPersistScopeSession({
      input: { conversationId: conv.id, threadId: null, partnerId: 'lead', harness: 'claude-code', cwd: conv.cwd },
      scopeKey: `${conv.id}::main::lead`,
      effectiveCwd: conv.cwd,
      syncedArtifact: makeArtifact(partitioned),
      launchSpec: undefined,
      persisted: undefined,
      lease: { action: 'reuse_hot_lease' },
      forceFreshInput: false,
      permissionPolicy: 'auto-allow',
      effectiveConvConfig: undefined,
      routeEffortLevel: undefined,
      partnerRecord: undefined,
      binaryPathOverride: undefined,
      extraEnv: undefined,
      registry: { partnersRootDir: path.join(stateDir, 'partners'), statePartnersDir: path.join(stateDir, 'partners') } as never,
      runtimeMcpHost: { bindSession: async () => ({ token: 'tok', grant: { name: 'mbot-runtime', transport: 'http', url: 'http://127.0.0.1:0' } }) } as never,
      blackboardStore: { upsertCursor: () => undefined } as unknown as GroupBlackboardStore,
      store: daemonStore,
      openHandle: async (_harness, req) => {
        capturedRequest = req;
        return {
          sessionId: req.daemonSessionId,
          externalSessionId: 'ext-1',
          launchCommand: { command: 'claude', args: [], cwd: req.cwd },
          snapshot: req.artifact.snapshot,
          getState: () => ({ state: 'idle' }),
        } as unknown as HarnessSessionHandle;
      },
    });
    assert.ok(capturedRequest);
    assert.equal(capturedRequest.artifact.subagentSpec.systemPrompt.includes(PROMPT_CACHE_BOUNDARY), false);
    assert.equal(capturedRequest.artifact.subagentSpec.systemPrompt.includes('Use strict TypeScript.'), true);
    assert.deepEqual(capturedRequest.artifact.addDirs, [extraDir, convExtraDir]);

    let capturedExtraDirs: readonly string[] | undefined;
    const msgRes = await executePostMessagePipeline(
      {
        baseConversation: conv,
        threadId: null,
        parsed: { conversationId: conv.id, content: 'hello', mentions: [], attachments: [] } as never,
      },
      {
        store: daemonStore,
        blackboardStore: {} as GroupBlackboardStore,
        blackboard: {
          isCompactOrLearnCommand: () => false,
          awaitPendingRollovers: async () => undefined,
          runPreTurnPerception: async () => ({ targetPartnerIds: [] }),
          handleCompactOrLearnCommand: async () => undefined,
        } as never,
        snapshotService: {
          capturePreTurnSnapshot: async (snapIn: { extraDirs?: readonly string[] }) => {
            capturedExtraDirs = snapIn.extraDirs;
            return {} as never;
          },
        } as never,
        historyService: { emitQueueUpdated: () => undefined } as never,
        appendChatMessage: (input) => ({
          message: {
            rowId: 1, id: 'm1', streamSeq: 1, conversationId: input.conversationId, threadId: null,
            senderKind: 'user', senderId: 'user', content: input.content, mentions: [], createdAt: new Date().toISOString(),
          },
          deduplicated: false,
        }),
        broadcastMessageCreated: () => ({}) as never,
        emitConversationUpserted: () => undefined,
        emitStreamEvent: () => ({}) as never,
        dispatchMemberPrompt: async () => ({ partnerId: 'lead', action: 'woken' }),
      },
    );
    assert.equal(msgRes.dispatches.length, 1);
    assert.deepEqual(capturedExtraDirs, [extraDir, convExtraDir]);
    assert.deepEqual(daemonStore.getConversation(conv.id)?.meta?.extraDirs, [convExtraDir]);
  });
});

describe('T151 .worktreeinclude Propagation & .worktree-keep Guard', () => {
  it('copies matching untracked files with globs/negation/anchoring, skips tracked/oversized/escaping symlinks, and enforces .worktree-keep', async () => {
    const root = makeTempDir();
    const repo = initGitRepo(path.join(root, 'repo'));
    const outsideFile = path.join(root, 'secret-outside.txt');
    fs.writeFileSync(outsideFile, 'outside-secret\n');

    fs.writeFileSync(path.join(repo, '.gitignore'), '.env*\nconfig/local/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-m', 'add gitignore');

    fs.writeFileSync(
      path.join(repo, '.worktreeinclude'),
      [
        '# Local config includes',
        '.env*',
        '!.env.example',
        'config/local/',
        '**/*.override.json',
        '/root-only.txt',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=123\n');
    fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
    fs.writeFileSync(path.join(repo, '.env.example'), 'EXAMPLE=1\n');
    fs.mkdirSync(path.join(repo, 'config', 'local'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'config', 'local', 'db.json'), '{"host":"localhost"}\n');
    fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'packages', 'app', 'dev.override.json'), '{"debug":true}\n');
    fs.writeFileSync(path.join(repo, 'root-only.txt'), 'at-root\n');
    fs.writeFileSync(path.join(repo, 'packages', 'root-only.txt'), 'nested-should-not-match\n');
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'a.override.json'), '{}');

    // Oversized > 5 MiB file must be skipped
    fs.writeFileSync(path.join(repo, '.env.huge'), Buffer.alloc(5 * 1024 * 1024 + 10, 65));
    // Escaping symlink must be skipped
    fs.symlinkSync(outsideFile, path.join(repo, '.env.symlink'));

    const created = await createIsolatedWorktree({
      repoRoot: repo,
      branchName: 'feat/include-test',
      taskLabel: 'include-test',
    });

    assert.equal(fs.readFileSync(path.join(created.path, '.env'), 'utf8'), 'API_KEY=123\n');
    assert.equal(fs.readFileSync(path.join(created.path, '.env.local'), 'utf8'), 'LOCAL=1\n');
    assert.equal(fs.existsSync(path.join(created.path, '.env.example')), false);
    assert.equal(fs.readFileSync(path.join(created.path, 'config', 'local', 'db.json'), 'utf8'), '{"host":"localhost"}\n');
    assert.equal(fs.readFileSync(path.join(created.path, 'packages', 'app', 'dev.override.json'), 'utf8'), '{"debug":true}\n');
    assert.equal(fs.existsSync(path.join(created.path, 'root-only.txt')), true);
    assert.equal(fs.existsSync(path.join(created.path, 'packages', 'root-only.txt')), false);
    assert.equal(fs.existsSync(path.join(created.path, '.env.huge')), false);
    assert.equal(fs.existsSync(path.join(created.path, '.env.symlink')), false);
    assert.equal(fs.existsSync(path.join(created.path, 'node_modules')), false);

    // Must not overwrite existing files on re-apply
    fs.writeFileSync(path.join(created.path, '.env'), 'CUSTOM_MODIFIED=1\n');
    const reapplied = await copyWorktreeIncludeFiles(repo, created.path);
    assert.equal(reapplied.length, 0);
    assert.equal(fs.readFileSync(path.join(created.path, '.env'), 'utf8'), 'CUSTOM_MODIFIED=1\n');

    // .worktree-keep blocks non-forced removal, force=true removes it
    fs.writeFileSync(path.join(created.path, '.worktree-keep'), 'keep\n');
    assert.equal(hasWorktreeKeepMarker(created.path), true);
    const blocked = await removeManagedWorktree({ repoRoot: repo, worktreePath: created.path });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'kept_by_marker');
    assert.equal(fs.existsSync(created.path), true);

    const forced = await removeManagedWorktree({ repoRoot: repo, worktreePath: created.path, force: true });
    assert.equal(forced.ok, true);
    assert.equal(fs.existsSync(created.path), false);
  });
});

describe('T151 Auto Icon Discovery, Git Status & Missing-Worktree Restore APIs', () => {
  it('discovers bounded local PNG icons into mbot-media:// with 24h TTL cache, mtime invalidation, and manual override precedence', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const repo = initGitRepo(path.join(root, 'icon-repo'));
    const outsidePng = path.join(root, 'outside.png');
    fs.writeFileSync(outsidePng, PNG_1X1_BYTES);

    // Fake script pretending to be PNG at icon.png and escaping symlink at public/favicon.png must both be skipped
    fs.writeFileSync(path.join(repo, 'icon.png'), '<svg><script>alert(1)</script></svg>');
    fs.mkdirSync(path.join(repo, 'public'), { recursive: true });
    fs.symlinkSync(outsidePng, path.join(repo, 'public', 'favicon.png'));
    const validIconPath = path.join(repo, 'assets', 'icon.png');
    fs.mkdirSync(path.dirname(validIconPath), { recursive: true });
    fs.writeFileSync(validIconPath, PNG_1X1_BYTES);

    const daemonStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
    daemonStores.push(daemonStore);
    const mediaService = new MediaService({ db: daemonStore.db, stateDir });
    let uploadCalls = 0;
    const countingMedia = {
      uploadMediaImage: async (input: { dataBase64: string; label?: string }) => {
        uploadCalls += 1;
        return mediaService.uploadMediaImage(input);
      },
    };
    let nowMs = 1_000_000;
    const cache = new ProjectAutoIconCache();

    const first = await resolveProjectAutoIcon({ rootPath: repo, media: countingMedia, cache, now: () => nowMs });
    assert.match(first ?? '', /^mbot-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
    assert.equal(uploadCalls, 1);

    // Cache hit within 24h TTL must not re-upload
    nowMs += 60_000;
    const second = await resolveProjectAutoIcon({ rootPath: repo, media: countingMedia, cache, now: () => nowMs });
    assert.equal(second, first);
    assert.equal(uploadCalls, 1);

    // Mtime change invalidates cache
    fs.writeFileSync(validIconPath, PNG_1X1_ALT_BYTES);
    const newMtime = new Date(Date.now() + 10_000);
    fs.utimesSync(validIconPath, newMtime, newMtime);
    const afterMtime = await resolveProjectAutoIcon({ rootPath: repo, media: countingMedia, cache, now: () => nowMs });
    assert.match(afterMtime ?? '', /^mbot-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
    assert.notEqual(afterMtime, first);
    assert.equal(uploadCalls, 2);

    // TTL expiry invalidates cache
    nowMs += AUTO_ICON_TTL_MS + 1;
    await resolveProjectAutoIcon({ rootPath: repo, media: countingMedia, cache, now: () => nowMs });
    assert.equal(uploadCalls, 3);

    // Manual icon always takes precedence via ProjectService, and clearing it falls back to autoIcon
    const pStore = new ProjectStore({ db: daemonStore.db });
    projectStores.push(pStore);
    const fakeFacade = {
      getHealth: () => ({ stateDir }),
      getSettings: () => ({ defaultCwd: root }) as WorkbenchSettings,
      listConversations: () => [],
      media: mediaService,
    } as unknown as DaemonServiceFacade;
    const svc = new ProjectService({ facade: fakeFacade, store: pStore, stateDir });
    const created = await svc.createProject({ rootPath: repo, icon: 'emoji:🚀' });
    assert.equal(created.icon, 'emoji:🚀');
    assert.equal(created.autoIcon, null);

    const cleared = await svc.updateProject(created.id, { icon: null });
    assert.equal(cleared.icon, null);
    assert.equal(cleared.autoIcon, afterMtime);
  });

  it('serves GET /api/projects/git-status, GET /api/conversations/:id/worktree-status, and POST /api/conversations/:id/worktree-restore', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, 'state');
    const repo = initGitRepo(path.join(root, 'restorable-repo'));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-m', 'gitignore');
    fs.writeFileSync(path.join(repo, '.worktreeinclude'), '.env\n');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=restored\n');

    const wtKept = await createIsolatedWorktree({ repoRoot: repo, branchName: 'feat/kept-branch', taskLabel: 'kept-branch' });
    const wtDeletedBranch = await createIsolatedWorktree({ repoRoot: repo, branchName: 'feat/deleted-branch', taskLabel: 'deleted-branch' });
    fs.writeFileSync(path.join(wtKept.path, 'DIRTY.txt'), 'dirty\n');

    const convs = new Map<string, ConversationRecord>([
      ['conv-main', makeConv({ id: 'conv-main', cwd: repo })],
      ['conv-wt-kept', makeConv({ id: 'conv-wt-kept', cwd: wtKept.path, meta: { projectDir: repo, worktreeBranch: 'feat/kept-branch' } })],
      ['conv-wt-missing-branch', makeConv({ id: 'conv-wt-missing-branch', cwd: wtDeletedBranch.path, meta: { projectDir: repo, worktreeBranch: 'feat/deleted-branch' } })],
    ]);

    const fakeFacade = {
      getHealth: () => ({ ok: true, keepDaemonAlive: true, daemonPid: process.pid, activeSessions: 0, latestSeq: 0, partnerCount: 0, stateDir, broker: { enabled: false, healthy: true, status: 'in-process', pid: null, url: null, activeSessions: 0 } }),
      getSettings: () => ({ defaultCwd: root }) as WorkbenchSettings,
      listConversations: () => Array.from(convs.values()),
      getConversation: (id: string) => convs.get(id),
      listActiveTurns: () => [{ conversationId: 'conv-wt-kept', turnId: 't1', daemonSessionId: 's1', partnerId: 'lead', threadId: null, status: 'running', textBuffer: '', thinkingBuffer: '', toolCalls: {}, toolCallOrder: [], startedAt: '', updatedAt: '' }],
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(fakeFacade, { host: '127.0.0.1', port: 0, stateDir, webUiDistDir: false, keepaliveMs: 0 });
    servers.push(server);
    const { baseUrl } = await server.start();

    // Register project with defaultBaseBranch
    await requestJson<ProjectSummary>(`${baseUrl}/api/projects`, {
      method: 'POST',
      body: JSON.stringify({ rootPath: repo, defaultBaseBranch: 'main' }),
    });

    // 1. git-status validation & non-git fallback & git worktree status
    const badGitStatus = await requestJson<ProjectGitStatusResult>(`${baseUrl}/api/projects/git-status`);
    assert.equal(badGitStatus.status, 400);

    const nonGitDir = makeTempDir('mbot-nongit-');
    const nonGitRes = await requestJson<ProjectGitStatusResult>(`${baseUrl}/api/projects/git-status?cwd=${encodeURIComponent(nonGitDir)}`);
    assert.equal(nonGitRes.status, 200);
    assert.equal(nonGitRes.body.data?.isGitRepo, false);

    const wtGitRes = await requestJson<ProjectGitStatusResult>(`${baseUrl}/api/projects/git-status?cwd=${encodeURIComponent(wtKept.path)}`);
    assert.equal(wtGitRes.status, 200);
    assert.equal(wtGitRes.body.data?.isGitRepo, true);
    assert.equal(wtGitRes.body.data?.isInsideWorktree, true);
    assert.equal(wtGitRes.body.data?.repoRoot, repo);
    assert.equal(wtGitRes.body.data?.currentBranch, 'feat/kept-branch');
    assert.equal(wtGitRes.body.data?.dirtyFileCount, 1);
    const keptTree = wtGitRes.body.data?.linkedWorktrees.find((w) => w.path === wtKept.path);
    assert.equal(keptTree?.sessionCount, 1);
    assert.equal(keptTree?.activeSessionCount, 1);
    assert.equal(keptTree?.isDirty, true);

    // 2. worktree-status on normal conv & existing worktree & idempotent restore
    const notWt = await requestJson<ConversationWorktreeStatusResult>(`${baseUrl}/api/conversations/conv-main/worktree-status`);
    assert.equal(notWt.status, 200);
    assert.equal(notWt.body.data?.reason, 'not_worktree');

    const badRestore = await requestJson(`${baseUrl}/api/conversations/conv-main/worktree-restore`, { method: 'POST' });
    assert.equal(badRestore.status, 400);

    const idempotentRestore = await requestJson<RestoreConversationWorktreeResult>(`${baseUrl}/api/conversations/conv-wt-kept/worktree-restore`, { method: 'POST' });
    assert.equal(idempotentRestore.status, 200);
    assert.equal(idempotentRestore.body.data?.restoredFromExistingBranch, true);
    assert.deepEqual(idempotentRestore.body.data?.copiedIncludeFiles, []);

    // 3. Delete worktree directory (keeping branch) -> missing_dir_branch_present -> restore re-creates dir & applies .worktreeinclude
    fs.rmSync(wtKept.path, { recursive: true, force: true });
    const missingKeptStatus = await requestJson<ConversationWorktreeStatusResult>(`${baseUrl}/api/conversations/conv-wt-kept/worktree-status`);
    assert.equal(missingKeptStatus.status, 200);
    assert.equal(missingKeptStatus.body.data?.exists, false);
    assert.equal(missingKeptStatus.body.data?.canRestore, true);
    assert.equal(missingKeptStatus.body.data?.branchExists, true);
    assert.equal(missingKeptStatus.body.data?.reason, 'missing_dir_branch_present');

    const restoredFromBranch = await requestJson<RestoreConversationWorktreeResult>(`${baseUrl}/api/conversations/conv-wt-kept/worktree-restore`, { method: 'POST' });
    assert.equal(restoredFromBranch.status, 200);
    assert.equal(restoredFromBranch.body.data?.restoredFromExistingBranch, true);
    assert.deepEqual(restoredFromBranch.body.data?.copiedIncludeFiles, ['.env']);
    assert.equal(fs.readFileSync(path.join(wtKept.path, '.env'), 'utf8'), 'SECRET=restored\n');

    // 4. Delete worktree directory AND branch -> missing_dir_branch_absent -> restore creates branch from defaultBaseBranch
    await removeManagedWorktree({ repoRoot: repo, worktreePath: wtDeletedBranch.path, force: true });
    git(repo, 'branch', '-D', 'feat/deleted-branch');
    const missingBranchStatus = await requestJson<ConversationWorktreeStatusResult>(`${baseUrl}/api/conversations/conv-wt-missing-branch/worktree-status`);
    assert.equal(missingBranchStatus.status, 200);
    assert.equal(missingBranchStatus.body.data?.reason, 'missing_dir_branch_absent');
    assert.equal(missingBranchStatus.body.data?.canRestore, true);

    const restoredNewBranch = await requestJson<RestoreConversationWorktreeResult>(`${baseUrl}/api/conversations/conv-wt-missing-branch/worktree-restore`, { method: 'POST' });
    assert.equal(restoredNewBranch.status, 200);
    assert.equal(restoredNewBranch.body.data?.restoredFromExistingBranch, false);
    assert.equal(fs.existsSync(wtDeletedBranch.path), true);
    assert.equal(fs.readFileSync(path.join(wtDeletedBranch.path, '.env'), 'utf8'), 'SECRET=restored\n');

    // 5. Missing base repo -> missing_repo & 404 on restore
    const missingRepoRoot = path.join(root, 'deleted-repo');
    convs.set('conv-missing-repo', makeConv({
      id: 'conv-missing-repo',
      cwd: path.join(root, '.mbot-worktrees', 'deleted-repo', 'wt-x'),
      meta: { projectDir: missingRepoRoot, worktreeBranch: 'wt-x' },
    }));
    const missingRepoStatus = await requestJson<ConversationWorktreeStatusResult>(`${baseUrl}/api/conversations/conv-missing-repo/worktree-status`);
    assert.equal(missingRepoStatus.status, 200);
    assert.equal(missingRepoStatus.body.data?.reason, 'missing_repo');
    assert.equal(missingRepoStatus.body.data?.canRestore, false);

    const missingRepoRestore = await requestJson(`${baseUrl}/api/conversations/conv-missing-repo/worktree-restore`, { method: 'POST' });
    assert.equal(missingRepoRestore.status, 404);
  });
});
