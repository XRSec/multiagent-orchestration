/**
 * Purpose: Unit and integration tests for Track T96 (group roster live direct-turn status, Beat-2 taint guard, and hidden Git-ref checkpoints).
 * Context: Verifies Pillars 1, 2, and 3 across group-roster-formatter, blackboard-taint-guard, BlackboardCoordinator, git-ref-checkpoint, TurnSnapshotStore, and WorkspaceSnapshotService.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t96-roster-taint-and-git-checkpoints.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:assert/strict, node:sqlite, and git CLI.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import type { CompanionDistillerService } from '../src/blackboard/companion-distiller.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { formatGroupRoster, resolveGatedRosterBlock } from '../src/blackboard/group-roster-formatter.ts';
import type { DigestPatch } from '../src/blackboard/types.ts';
import type { DispatchJobRecord } from '../src/contracts-dispatch.ts';
import type { RegisteredPartnerRecord } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import { detectExternalTaintFromTurn, filterTaintedDigestPatches } from '../src/orchestrator/blackboard-taint-guard.ts';
import {
  MAX_CHECKPOINT_REFS_PER_CONV,
  buildHiddenCheckpointRef,
  captureHiddenGitCheckpoint,
  diffHiddenGitCheckpoint,
  pruneHiddenGitCheckpoints,
  restoreFilesFromHiddenGitCheckpoint,
  sanitizeCheckpointSegment,
} from '../src/orchestrator/git-ref-checkpoint.ts';
import { createActiveTurnTracker } from '../src/orchestrator/turn-trajectory.ts';
import { WorkspaceSnapshotService } from '../src/orchestrator/workspace-snapshot-service.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function makeTempDir(prefix = 'mbot-t96-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePartner(id: string): RegisteredPartnerRecord {
  return {
    partnerId: id,
    name: `Partner ${id}`,
    description: `Role for ${id}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: ['read_file'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${id}`,
    updatedAt: new Date().toISOString(),
  };
}

function makeJob(id: string, targetPartnerId: string, status: DispatchJobRecord['status']): DispatchJobRecord {
  const now = new Date().toISOString();
  return {
    conversationId: 'conv-1', threadId: null, cwd: '/tmp', parentPartnerId: 'lead', targetKind: 'partner',
    runId: null, mode: 'read_only', writePaths: [], delivery: 'new', title: 't', brief: 'b',
    affairKey: null, waveId: null, wakePolicy: 'each', blockedByJobIds: [], priority: 0,
    resultSummary: null, errorMessage: null, createdAt: now, updatedAt: now, completedAt: null,
    id, targetPartnerId, status,
  };
}

function initGitRepo(repoDir: string, initialFiles: Record<string, string> = { 'README.md': 'hello\n' }): void {
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 't96@mbot.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'MBot T96'], { cwd: repoDir });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

describe('Track T96 Pillar 1: <group_roster> Live Direct-Turn Visibility', () => {
  it('renders replying for active direct turns, reverts to idle, and invalidates fingerprint only on change', () => {
    const members = [
      { partnerId: 'lead', role: 'lead' as const, name: 'Lead' },
      { partnerId: 'coder', role: 'specialist' as const, name: 'Coder' },
      { partnerId: 'reviewer', role: 'specialist' as const, name: 'Reviewer' },
    ];
    const fingerprints = new Map<string, string>();

    const idleRoster = formatGroupRoster({ conversationKind: 'group', members, activeTurns: [] });
    assert.ok(idleRoster);
    assert.match(idleRoster.block, /coder .* status=idle/);
    assert.ok(resolveGatedRosterBlock({ fingerprints, conversationId: 'c1', partnerId: 'lead', mode: 'delta', formatted: idleRoster }));

    // Unchanged idle turn -> gated out
    assert.equal(resolveGatedRosterBlock({ fingerprints, conversationId: 'c1', partnerId: 'lead', mode: 'delta', formatted: idleRoster }), undefined);

    // Coder starts direct turn -> replying emits new delta
    const replyingRoster = formatGroupRoster({
      conversationKind: 'group',
      members,
      activeTurns: [{ partnerId: 'coder', status: 'running', turnId: 'turn-1' }],
      jobs: [makeJob('job-rev', 'reviewer', 'running')],
    });
    assert.ok(replyingRoster);
    assert.match(replyingRoster.block, /coder .* status=replying$/m);
    assert.match(replyingRoster.block, /reviewer .* status=running\(job-rev\)$/m);
    assert.notEqual(replyingRoster.fingerprint, idleRoster.fingerprint);
    assert.equal(
      resolveGatedRosterBlock({ fingerprints, conversationId: 'c1', partnerId: 'lead', mode: 'delta', formatted: replyingRoster }),
      replyingRoster.block,
    );

    // Coder still replying -> gated out
    assert.equal(resolveGatedRosterBlock({ fingerprints, conversationId: 'c1', partnerId: 'lead', mode: 'delta', formatted: replyingRoster }), undefined);

    // Settled -> reverts to idle and re-emits
    const settledRoster = formatGroupRoster({ conversationKind: 'group', members, activeTurns: [] });
    assert.ok(settledRoster);
    assert.equal(settledRoster.fingerprint, idleRoster.fingerprint);
    assert.equal(
      resolveGatedRosterBlock({ fingerprints, conversationId: 'c1', partnerId: 'lead', mode: 'delta', formatted: settledRoster }),
      settledRoster.block,
    );
  });

  it('wires getActiveTurns through BlackboardCoordinator.assembleOutboundPrompt', () => {
    const dir = makeTempDir('mbot-t96-bb-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.db'));
    cleanups.push(() => store.close());
    store.upsertPartner(makePartner('lead'));
    store.upsertPartner(makePartner('coder'));
    let seq = 0;
    const now = new Date().toISOString();
    const conv = store.createConversation({
      id: 'conv-t96-roster', kind: 'group', title: 'T96', cwd: dir, replyMode: 'lead', keepAlive: false, createdAt: now, updatedAt: now,
      members: [
        { conversationId: 'conv-t96-roster', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv-t96-roster', partnerId: 'coder', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
    });
    const bb = new GroupBlackboardStore(store.db);
    let activeTurns: Array<{ partnerId: string; status: string; turnId?: string }> = [
      { partnerId: 'coder', status: 'running', turnId: 't-live' },
    ];
    const coordinator = new BlackboardCoordinator({
      store, blackboardStore: bb, orchestration: new PartnerOrchestrationHub(),
      getActiveTurns: () => activeTurns,
      appendChatMessage: (i) => store.appendMessage({ ...i, streamSeq: ++seq, mentions: i.mentions ?? [] }),
    });

    const prompt1 = coordinator.assembleOutboundPrompt({
      conversationId: conv.id, partnerId: 'lead', userText: 'status?', hasActiveEngineSession: true,
    });
    assert.match(prompt1, /coder .* status=replying/);

    const prompt2 = coordinator.assembleOutboundPrompt({
      conversationId: conv.id, partnerId: 'lead', userText: 'still?', hasActiveEngineSession: true,
    });
    assert.doesNotMatch(prompt2, /<group_roster>/);

    activeTurns = [];
    const prompt3 = coordinator.assembleOutboundPrompt({
      conversationId: conv.id, partnerId: 'lead', userText: 'now?', hasActiveEngineSession: true,
    });
    assert.match(prompt3, /coder .* status=idle/);
  });
});

describe('Track T96 Pillar 2: Deterministic Beat-2 Taint Guard', () => {
  function buildTurnWithTool(tool: {
    toolName: string;
    canonicalName: string;
    kind: 'mcp' | 'native';
    serverName?: string;
    args?: Record<string, unknown>;
    nested?: Array<{ toolName: string; canonicalName: string; kind: 'mcp' | 'native'; serverName?: string }>;
  }) {
    const tracker = createActiveTurnTracker({ turnId: 'turn-taint' });
    tracker.trajectory.applyEvent({
      seq: 1,
      sessionId: 'sess-taint',
      partnerId: 'scout',
      kind: 'tool_call',
      turnId: 'turn-taint',
      timestamp: new Date().toISOString(),
      call: {
        toolCallId: 'tc-1',
        toolName: tool.toolName,
        canonicalName: tool.canonicalName,
        kind: tool.kind,
        ...(tool.serverName ? { serverName: tool.serverName } : {}),
        arguments: tool.args ?? {},
        status: 'completed',
        ...(tool.nested ? {
          subagent: {
            toolCalls: tool.nested.map((n, idx) => ({
              toolCallId: `sub-${idx}`,
              toolName: n.toolName,
              canonicalName: n.canonicalName,
              kind: n.kind,
              ...(n.serverName ? { serverName: n.serverName } : {}),
              arguments: {},
              status: 'completed' as const,
            })),
          },
        } : {}),
      },
    });
    return tracker;
  }

  it('detects web, browser, and third-party MCP tools while allowing local & internal tools', () => {
    assert.equal(detectExternalTaintFromTurn(null).tainted, false);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'read_file', canonicalName: 'read_file', kind: 'native' })).tainted, false);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'board_read', canonicalName: 'mcp__mbot-runtime__board_read', kind: 'mcp', serverName: 'mbot-runtime' })).tainted, false);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'call_mcp', canonicalName: 'call_mcp', kind: 'mcp', args: { server: 'aura', tool: 'read' } })).tainted, false);

    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'WebFetch', canonicalName: 'WebFetch', kind: 'native' })).tainted, true);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'read_url_content', canonicalName: 'read_url_content', kind: 'native' })).tainted, true);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'browser_navigate', canonicalName: 'ego-browser', kind: 'mcp', serverName: 'ego-browser' })).tainted, true);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'get_issue', canonicalName: 'mcp__github__get_issue', kind: 'mcp', serverName: 'github' })).tainted, true);
    assert.equal(detectExternalTaintFromTurn(buildTurnWithTool({ toolName: 'call_mcp', canonicalName: 'call_mcp', kind: 'mcp', args: { server: 'brave-search', tool: 'search' } })).tainted, true);
    assert.equal(
      detectExternalTaintFromTurn(buildTurnWithTool({
        toolName: 'invoke_subagent', canonicalName: 'invoke_subagent', kind: 'native',
        nested: [{ toolName: 'playwright_open', canonicalName: 'playwright_open', kind: 'mcp', serverName: 'playwright' }],
      })).tainted,
      true,
    );
  });

  it('strips G-* and U-* patches on tainted turns while preserving S-*, W-*, E-seq, and A-*', () => {
    const patches: DigestPatch[] = [
      { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'untrusted global' },
      { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'untrusted user pref' },
      { op: 'SUPERSEDE', scopeType: 'global', targetKeyId: 'G-1', content: 'overwrite G-1' },
      { op: 'REVOKE', scopeType: 'group', targetKeyId: 'U-2' },
      { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'valid group state' },
      { op: 'ADD', scopeType: 'workspace', prefix: 'W', content: 'valid workspace fact' },
      { op: 'SUPERSEDE', scopeType: 'group', targetKeyId: 'S-1', content: 'updated state' },
    ];

    const cleanRes = filterTaintedDigestPatches(patches, { tainted: false, matchedTools: [] });
    assert.equal(cleanRes.allowed.length, patches.length);
    assert.equal(cleanRes.stripped.length, 0);

    const taintedRes = filterTaintedDigestPatches(patches, { tainted: true, matchedTools: ['web_fetch'] });
    assert.equal(taintedRes.stripped.length, 4);
    assert.equal(taintedRes.allowed.length, 3);
    assert.deepEqual(taintedRes.allowed.map((p) => (p.op === 'ADD' ? p.prefix : p.targetKeyId)), ['S', 'W', 'S-1']);
  });

  it('enforces taint guard inside BlackboardCoordinator.recordTurnCompletion Beat-2 persistence', () => {
    const dir = makeTempDir('mbot-t96-beat2-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.db'));
    cleanups.push(() => store.close());
    store.upsertPartner(makePartner('scout'));
    let seq = 0;
    const now = new Date().toISOString();
    const conv = store.createConversation({
      id: 'conv-t96-taint', kind: 'group', title: 'Intel', cwd: dir, replyMode: 'lead', keepAlive: false, createdAt: now, updatedAt: now,
      members: [{ conversationId: 'conv-t96-taint', partnerId: 'scout', harness: 'agy', role: 'specialist', position: 0, lastSeenSeq: 0 }],
    });
    const bb = new GroupBlackboardStore(store.db);
    const affairs = new GroupAffairsStore(store.db);
    bb.setConversationDistillMode(conv.id, 'auto');

    let capturedOnDistilled: ((payload: unknown) => void) | undefined;
    const mockDistiller = {
      enqueueBeat2PostTurn: (req: { onDistilled?: (payload: unknown) => void }) => {
        capturedOnDistilled = req.onDistilled;
        return Promise.resolve();
      },
      drainConversation: () => Promise.resolve(),
    } as unknown as CompanionDistillerService;

    const coordinator = new BlackboardCoordinator({
      store, blackboardStore: bb, affairsStore: affairs, orchestration: new PartnerOrchestrationHub(),
      companionDistiller: mockDistiller,
      appendChatMessage: (i) => store.appendMessage({ ...i, streamSeq: ++seq, mentions: i.mentions ?? [] }),
    });

    const taintedTurn = buildTurnWithTool({ toolName: 'web_fetch', canonicalName: 'web_fetch', kind: 'native' });
    taintedTurn.turnId = 'msg-tainted';
    coordinator.recordTurnCompletion({
      conversationId: conv.id, partnerId: 'scout', settled: taintedTurn, replyText: 'fetched page', suppressedNoReply: false,
    });
    assert.ok(capturedOnDistilled);
    capturedOnDistilled!({
      fact: 'Fetched external article',
      inferredIntent: 'research',
      affairPatches: [{ action: 'ADD', affairKey: 'A-10', title: 'Track research', status: 'in_progress' }],
      digestPatches: [
        { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'poisoned global rule' },
        { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'poisoned user pref' },
        { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'group status preserved' },
        { op: 'ADD', scopeType: 'workspace', prefix: 'W', content: 'workspace note preserved' },
      ],
    });

    assert.equal(bb.listDigests({ scopeType: 'global', status: 'active' }).length, 0);
    const groupDigests = bb.listDigests({ scopeType: 'group', conversationId: conv.id, status: 'active' });
    assert.equal(groupDigests.some((d) => d.keyId.startsWith('U-')), false);
    assert.equal(groupDigests.some((d) => d.keyId.startsWith('S-')), true);
    assert.equal(bb.listDigests({ scopeType: 'workspace', conversationId: conv.id, status: 'active' }).length, 1);
    assert.equal(bb.listEntries(conv.id).length, 1);
    assert.equal(affairs.listAffairs(conv.id).inProgress.length, 1);

    // Clean local turn allows G-* and U-*
    const cleanTurn = buildTurnWithTool({ toolName: 'read_file', canonicalName: 'read_file', kind: 'native' });
    cleanTurn.turnId = 'msg-clean';
    coordinator.recordTurnCompletion({
      conversationId: conv.id, partnerId: 'scout', settled: cleanTurn, replyText: 'local note', suppressedNoReply: false,
    });
    capturedOnDistilled!({
      fact: 'Confirmed local convention',
      inferredIntent: 'record rule',
      digestPatches: [
        { op: 'ADD', scopeType: 'global', prefix: 'G', content: 'trusted global rule' },
        { op: 'ADD', scopeType: 'group', prefix: 'U', content: 'trusted user pref' },
      ],
    });
    assert.equal(bb.listDigests({ scopeType: 'global', status: 'active' }).length, 1);
    assert.equal(bb.listDigests({ scopeType: 'group', conversationId: conv.id, status: 'active' }).some((d) => d.keyId.startsWith('U-')), true);
  });
});

describe('Track T96 Pillar 3: Hidden Git-Ref Checkpoints & WorkspaceSnapshotService', () => {
  it('sanitizes checkpoint segments and builds frozen hidden ref names', () => {
    assert.equal(sanitizeCheckpointSegment('..'), 'default');
    assert.equal(sanitizeCheckpointSegment('.conv/1 2..'), 'conv_1_2');
    assert.equal(
      buildHiddenCheckpointRef('conv:abc/1', 'msg@123', 'pre'),
      'refs/mbot/checkpoints/conv_abc_1/msg_123-pre',
    );
    assert.equal(
      buildHiddenCheckpointRef('conv_1', 'msg_1', 'post'),
      'refs/mbot/checkpoints/conv_1/msg_1-post',
    );
    assert.equal(MAX_CHECKPOINT_REFS_PER_CONV, 40);
  });

  it('captures, diffs, restores (>512KB), and prunes refs without touching .git/index or HEAD', async () => {
    const repoDir = makeTempDir('mbot-t96-git-');
    initGitRepo(repoDir, { 'tracked.txt': 'v1\n', '.gitignore': 'ignored.log\n' });
    const bigPre = 'A'.repeat(650 * 1024);
    const bigPost = 'B'.repeat(650 * 1024);
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1-dirty\n');
    fs.writeFileSync(path.join(repoDir, 'big-untracked.bin'), bigPre);
    fs.writeFileSync(path.join(repoDir, 'ignored.log'), 'skip-me\n');

    const indexPath = path.join(repoDir, '.git', 'index');
    const indexBefore = fs.readFileSync(indexPath);
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const pre = await captureHiddenGitCheckpoint({
      repoRoot: repoDir, conversationId: 'conv-git', userMessageId: 'm-1', phase: 'pre',
    });
    assert.equal(pre.ok, true);
    assert.ok(pre.treeSha);

    // Mutate worktree
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2-turn\n');
    fs.writeFileSync(path.join(repoDir, 'big-untracked.bin'), bigPost);
    fs.writeFileSync(path.join(repoDir, 'created.txt'), 'new-file\n');

    const worktreeDiff = await diffHiddenGitCheckpoint(repoDir, pre.refName);
    assert.match(worktreeDiff, /-v1-dirty/);
    assert.match(worktreeDiff, /\+v2-turn/);
    assert.match(worktreeDiff, /created\.txt/);

    const post = await captureHiddenGitCheckpoint({
      repoRoot: repoDir, conversationId: 'conv-git', userMessageId: 'm-1', phase: 'post',
    });
    assert.equal(post.ok, true);
    const refDiff = await diffHiddenGitCheckpoint(repoDir, pre.refName, post.refName);
    assert.match(refDiff, /tracked\.txt/);
    assert.doesNotMatch(refDiff, /ignored\.log/);

    const restoreRes = await restoreFilesFromHiddenGitCheckpoint(repoDir, pre.refName, [
      'tracked.txt',
      'big-untracked.bin',
      'created.txt',
    ]);
    assert.equal(restoreRes.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1-dirty\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'big-untracked.bin'), 'utf8'), bigPre);
    assert.equal(fs.existsSync(path.join(repoDir, 'created.txt')), false);

    // Verify .git/index and HEAD are 100% untouched
    assert.equal(Buffer.compare(indexBefore, fs.readFileSync(indexPath)), 0);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), headBefore);

    // Verify pruning retains newest maxRefs
    for (let i = 2; i <= 6; i += 1) {
      await captureHiddenGitCheckpoint({ repoRoot: repoDir, conversationId: 'conv-prune', userMessageId: `m-${i}`, phase: 'pre' });
    }
    const deleted = await pruneHiddenGitCheckpoints(repoDir, 'conv-prune', 3);
    assert.equal(deleted, 2);
    const remaining = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/mbot/checkpoints/conv-prune'], {
      cwd: repoDir, encoding: 'utf8',
    }).trim().split('\n').filter(Boolean);
    assert.equal(remaining.length, 3);
    assert.equal(Buffer.compare(indexBefore, fs.readFileSync(indexPath)), 0);
  });

  it('migrates TurnSnapshotStore idempotently, supports extraDirs isolated group repos, and falls back on non-Git dirs', async () => {
    const root = makeTempDir('mbot-t96-svc-');
    const db = new DatabaseSync(path.join(root, 'snap.db'));
    cleanups.push(() => db.close());

    // Simulate legacy turn_file_snapshots table without git_ref / git_repo_root
    db.exec(`
      CREATE TABLE turn_file_snapshots (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        thread_id TEXT,
        user_message_id TEXT NOT NULL,
        message_row_id INTEGER NOT NULL,
        cwd TEXT NOT NULL,
        repo_root TEXT,
        is_git INTEGER NOT NULL DEFAULT 0,
        git_head_sha TEXT,
        dirty_files_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(conversation_id, user_message_id)
      );
    `);
    const snapStore = new TurnSnapshotStore(db);
    const svc = new WorkspaceSnapshotService(snapStore);

    // Isolated group workspace pointing to bound code repo via extraDirs[0]
    const isolatedGroupCwd = path.join(root, '.mbot', 'workspaces', 'groups', 'conv_grp');
    fs.mkdirSync(isolatedGroupCwd, { recursive: true });
    const boundRepo = path.join(root, 'bound-repo');
    fs.mkdirSync(boundRepo, { recursive: true });
    const largeContent = 'Z'.repeat(600 * 1024);
    initGitRepo(boundRepo, { 'app.ts': 'export const v = 1;\n', 'large.dat': largeContent });

    const snap = await svc.capturePreTurnSnapshot({
      conversationId: 'conv_grp',
      threadId: null,
      userMessageId: 'u-1',
      messageRowId: 1,
      cwd: isolatedGroupCwd,
      extraDirs: [boundRepo],
    });
    assert.equal(snap.isGit, true);
    assert.equal(snap.gitRef, 'refs/mbot/checkpoints/conv_grp/u-1-pre');
    assert.equal(snap.gitRepoRoot, fs.realpathSync(boundRepo));

    fs.writeFileSync(path.join(boundRepo, 'app.ts'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(boundRepo, 'large.dat'), 'corrupted');
    fs.writeFileSync(path.join(boundRepo, 'extra-new.ts'), 'temp\n');

    const plan = await svc.computeRestorePlan(isolatedGroupCwd, snap);
    assert.deepEqual(plan.affectedFiles, [
      { path: 'app.ts', status: 'modified' },
      { path: 'extra-new.ts', status: 'added' },
      { path: 'large.dat', status: 'modified' },
    ]);
    const restored = await svc.restoreFromSnapshot(isolatedGroupCwd, snap);
    assert.deepEqual(restored, ['app.ts', 'extra-new.ts', 'large.dat']);
    assert.equal(fs.readFileSync(path.join(boundRepo, 'app.ts'), 'utf8'), 'export const v = 1;\n');
    assert.equal(fs.readFileSync(path.join(boundRepo, 'large.dat'), 'utf8'), largeContent);
    assert.equal(fs.existsSync(path.join(boundRepo, 'extra-new.ts')), false);

    // Non-Git directory degrades gracefully
    const nonGitDir = path.join(root, 'plain-dir');
    fs.mkdirSync(nonGitDir, { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, 'notes.txt'), 'hi\n');
    const nonGitSnap = await svc.capturePreTurnSnapshot({
      conversationId: 'conv_plain', threadId: null, userMessageId: 'u-2', messageRowId: 2, cwd: nonGitDir,
    });
    assert.equal(nonGitSnap.isGit, false);
    assert.equal(nonGitSnap.gitRef, null);
    assert.equal((await svc.computeRestorePlan(nonGitDir, nonGitSnap)).affectedFiles.length, 0);
  });
});
