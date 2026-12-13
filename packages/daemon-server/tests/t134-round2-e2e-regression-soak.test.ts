/**
 * Purpose: Round 2 (Waves 5-7, T125-T133 + A-84) end-to-end multi-wave regression soak suite.
 * Context: Verifies cross-track composition across terminal-worker broker handover, Git worktree isolation + verify gate lock,
 *          Smart Route 3-tier priority + weights, FTS5 title-first search ranking, Phase 3 scoped group invites, and A-30 companion memory + /relay.
 * Exports/Usage: Executed via `node --test tests/t134-round2-e2e-regression-soak.test.ts` and `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:sqlite, node:test, erasableSyntaxOnly), git CLI.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MemoryScribeService,
  PartnerMemoryStore,
  RelayHandoffService,
  appendPartnerMemoryToUserPrompt,
  parseRelaySlashCommand,
} from '../src/blackboard/index.ts';
import type { SmartRouteRecord } from '../src/contracts-settings.ts';
import { searchDaemonDatabase } from '../src/db/fts-search-store.ts';
import { resolveSmartRouteTarget } from '../src/engines/smart-route-resolver.ts';
import { enforceScopedSessionRoute } from '../src/http/remote-access-guard.ts';
import { RemoteAuthSessionStore } from '../src/http/remote-auth-store.ts';
import {
  PREPARING_MARKER_SUFFIX,
  createIsolatedWorktree,
  reclaimOrphanPreparingWorktrees,
  removeManagedWorktree,
} from '../src/orchestrator/git-worktree-manager.ts';
import {
  TerminalBrokerClient,
  TerminalBrokerServer,
} from '../src/terminal/index.ts';

interface VerifyGateLockHandle {
  readonly lockPath: string;
  readonly token: string;
  release(): Promise<void> | void;
}

interface VerifyGateLockModule {
  acquireVerifyGateLock(options?: {
    repoRoot?: string;
    lockDir?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<VerifyGateLockHandle>;
}

async function loadVerifyGateLock(): Promise<VerifyGateLockModule> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const scriptPath = path.resolve(here, '../../../scripts/verify-gate-lock.mjs');
  return (await import(pathToFileURL(scriptPath).href)) as VerifyGateLockModule;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(): string {
  const dir = makeTempDir('mbot-t134-git-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mbot.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MBot Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Round 2 Soak Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('T134-1: Terminal-worker broker restart survival + Git worktree isolation & verify lock (T125 + T127)', () => {
  it('survives client reconnect with live PTY replay and isolates/reclaims worktrees under cross-worktree lock', async (t) => {
    const tmpState = makeTempDir('mbot-t134-term-');
    const repoDir = initTempGitRepo();
    const lockDir = makeTempDir('mbot-t134-lock-');
    t.after(() => {
      fs.rmSync(tmpState, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(lockDir, { recursive: true, force: true });
    });

    // T125: Start detached-style TerminalBrokerServer and verify live PTY handover across client restart
    const brokerServer = new TerminalBrokerServer({ stateDir: tmpState });
    const descriptor = await brokerServer.start();
    let brokerShutDown = false;
    t.after(async () => {
      if (brokerShutDown) return;
      try {
        const cleaner = await TerminalBrokerClient.connect(descriptor);
        await cleaner.shutdownBroker({ killSessions: true });
      } catch {
        // Broker already stopped.
      }
    });

    const clientA = await TerminalBrokerClient.connect(descriptor);
    const created = await clientA.spawnSession({ conversationId: 'conv_t134', cwd: repoDir, cols: 80, rows: 24 });
    await clientA.write(created.id, 'echo T134_BROKER_ALIVE\n');
    await new Promise((r) => setTimeout(r, 200));
    await clientA.closeClientOnly();

    // Simulate daemon restart with a brand new client adopting the surviving session
    const clientB = await TerminalBrokerClient.connect(descriptor);
    const adopted = await clientB.listSessions();
    assert.equal(adopted.some((s) => s.id === created.id), true);
    const attached = await clientB.attachSession(created.id);
    const replayText = attached.replay.toString('utf8');
    assert.ok(replayText.includes('T134_BROKER_ALIVE'), `Expected replay to include marker, got: ${replayText}`);
    attached.unsubscribe();
    await clientB.shutdownBroker({ killSessions: true });
    brokerShutDown = true;

    // T127: Worktree creation + orphan marker GC + cross-worktree verify gate lock
    const wtRoot = path.join(repoDir, '.worktrees');
    const wt = await createIsolatedWorktree({
      repoRoot: repoDir,
      taskLabel: 'round2-soak',
      worktreeRootDir: wtRoot,
    });
    assert.equal(fs.existsSync(wt.path), true);

    const orphanDir = path.join(wtRoot, 'orphan-crashed');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(
      `${orphanDir}${PREPARING_MARKER_SUFFIX}`,
      JSON.stringify({ pid: 999_999, createdAt: new Date().toISOString(), worktreePath: orphanDir }),
      'utf8',
    );
    const reclaimed = await reclaimOrphanPreparingWorktrees(repoDir, {
      worktreeRootDir: wtRoot,
      isPidAlive: () => false,
    });
    assert.equal(reclaimed.reclaimed.length >= 1, true);
    assert.equal(fs.existsSync(orphanDir), false);

    // Cross-worktree verify lock resolves to identical lockfile for main repo & isolated worktree
    const { acquireVerifyGateLock } = await loadVerifyGateLock();
    const leaseMain = await acquireVerifyGateLock({ repoRoot: repoDir, lockDir, timeoutMs: 2_000 });
    const leaseWtPromise = acquireVerifyGateLock({ repoRoot: wt.path, lockDir, timeoutMs: 3_000, pollIntervalMs: 30 });
    await new Promise((r) => setTimeout(r, 80));
    await leaseMain.release();
    const leaseWt = await leaseWtPromise;
    assert.equal(leaseWt.lockPath, leaseMain.lockPath);
    await leaseWt.release();

    const removed = await removeManagedWorktree({ repoRoot: repoDir, worktreePath: wt.path });
    assert.equal(removed.ok, true);
  });
});

describe('T134-2: Smart Route 3-tier priority/weights + FTS5 title-first search ranking (T129 + T130)', () => {
  it('selects speed vs quality candidates deterministically and ranks exact title hits ahead of body-only matches', () => {
    const baseSources = [
      { engine: 'agy' as const, modelId: 'gemini-3-flash', tier: 'primary' as const, weight: 80 },
      { engine: 'agy' as const, modelId: 'gemini-4-neon-pro', tier: 'primary' as const, weight: 60 },
    ];
    const speedRoute: SmartRouteRecord = {
      id: 'sr-speed',
      name: 'Speed Route',
      strategy: 'auto',
      priorityPreset: 'speed',
      sources: baseSources,
      updatedAt: '2026-12-12T12:00:00.000Z',
    };
    const qualityRoute: SmartRouteRecord = {
      id: 'sr-quality',
      name: 'Quality Route',
      strategy: 'auto',
      priorityPreset: 'quality',
      sources: baseSources,
      updatedAt: '2026-12-12T12:00:00.000Z',
    };
    const speedPick = resolveSmartRouteTarget('route:sr-speed', [speedRoute]);
    const qualityPick = resolveSmartRouteTarget('route:sr-quality', [qualityRoute]);
    assert.equal(speedPick?.modelId, 'gemini-3-flash');
    assert.equal(qualityPick?.modelId, 'gemini-4-neon-pro');
    assert.ok((speedPick?.selectionReason ?? '').length > 0);
    assert.ok((qualityPick?.selectionReason ?? '').length > 0);

    // T130: Title-first FTS5 ranking boost
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, trashed_at TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    db.prepare(`INSERT INTO conversations VALUES (?, ?, ?, ?, NULL, NULL)`).run(
      'conv_title_hit',
      'Terminal Broker Architecture',
      '/repo',
      '2026-12-12T10:00:00.000Z',
    );
    db.prepare(`INSERT INTO conversations VALUES (?, ?, ?, ?, NULL, NULL)`).run(
      'conv_body_hit',
      'Random Notes',
      '/repo',
      '2026-12-12T12:00:00.000Z',
    );
    db.prepare(`INSERT INTO messages VALUES (?, ?, ?, ?)`).run(
      'msg_body_1',
      'conv_body_hit',
      'Discussing terminal broker architecture and PTY streaming in detail.',
      '2026-12-12T12:00:00.000Z',
    );

    const hits = searchDaemonDatabase(db, { query: 'terminal broker', scope: 'all', limit: 10 });
    assert.ok(hits.length >= 2);
    assert.equal(hits[0].conversationId, 'conv_title_hit');
    assert.equal(hits[0].kind, 'conversation');
    db.close();
  });
});

describe('T134-3: Phase 3 scoped group invites + A-30 companion memory & /relay transfer (T131 + T132)', () => {
  it('enforces scoped read_only/collaborator route guards and executes Byte-0 safe memory-scribe -> /relay handoff', async (t) => {
    const tmpAuth = makeTempDir('mbot-t134-auth-');
    t.after(() => fs.rmSync(tmpAuth, { recursive: true, force: true }));

    // T131: Scoped single-group invite issuance, redemption, route guard & bulk revoke
    const authStore = new RemoteAuthSessionStore({ stateDir: tmpAuth });
    const issued = authStore.invites.createInvite({
      conversationId: 'conv_alpha_group',
      role: 'read_only',
      ttlMinutes: 60,
      maxUses: 1,
      label: 'Guest Reviewer',
    });
    const redeemed = authStore.invites.redeemInvite(issued.token);
    assert.equal(redeemed.ok, true);
    const secondRedeem = authStore.invites.redeemInvite(issued.token);
    assert.equal(secondRedeem.ok, false);

    const guestSession = authStore.createSession({
      userAgent: 'Safari Mobile',
      remoteIp: '198.51.100.12',
      scope: { conversationId: 'conv_alpha_group', role: 'read_only', inviteId: issued.invite.id },
    });
    const ownerSession = authStore.createSession({ userAgent: 'Desktop', remoteIp: '127.0.0.1' });

    assert.equal(
      enforceScopedSessionRoute('GET', '/api/conversations/conv_alpha_group/messages', guestSession.scope!).allowed,
      true,
    );
    const postBlocked = enforceScopedSessionRoute('POST', '/api/conversations/conv_alpha_group/messages', guestSession.scope!);
    assert.equal(postBlocked.allowed, false);
    assert.equal(postBlocked.code, 'SCOPED_INVITE_READ_ONLY');

    const crossGroupBlocked = enforceScopedSessionRoute('GET', '/api/conversations/conv_other_group', guestSession.scope!);
    assert.equal(crossGroupBlocked.allowed, false);
    assert.equal(crossGroupBlocked.code, 'SCOPED_INVITE_FORBIDDEN');

    const revokedCount = authStore.revokeOtherSessions(ownerSession.id);
    assert.equal(revokedCount, 1);
    assert.equal(authStore.validateSessionToken(guestSession.token), null);

    // T132 (A-30): Companion memory distillation + Byte-0 cache-safe injection + /relay
    const db = new DatabaseSync(':memory:');
    const memStore = new PartnerMemoryStore(db);
    const scribe = new MemoryScribeService({ store: memStore });
    const scribed = await scribe.distillAndPersistTurn({
      partnerId: 'research-auditor',
      conversationId: 'conv_dm_1',
      workspaceRoot: '/workspace/mbot',
      userMessage: 'Always keep production files under 500 lines and prefer concise zh-CN summaries.',
      assistantReply: 'Understood, I will enforce <=500L file caps and respond in concise zh-CN.',
    });
    assert.ok(scribed.written.length >= 1);

    const activeMemories = memStore.listActiveMemories({
      partnerId: 'research-auditor',
      workspaceRoot: '/workspace/mbot',
    });
    const promptWithMemory = appendPartnerMemoryToUserPrompt('Check deployment status', activeMemories);
    assert.equal(promptWithMemory.startsWith('Check deployment status'), true);
    assert.equal(promptWithMemory.includes('<partner_companion_memory'), true);

    const parsedRelay = parseRelaySlashCommand('/relay @research-auditor verify Wave 7 security boundaries');
    assert.equal(parsedRelay?.targetPartnerId, 'research-auditor');
    assert.equal(parsedRelay?.note, 'verify Wave 7 security boundaries');

    const relayService = new RelayHandoffService({ memoryStore: memStore });
    const relayRes = await relayService.executeRelay<{ deliveredTo: string | undefined; promptLen: number }>(
      {
        sourceConversationId: 'conv_dm_1',
        sourceTitle: 'Architecture DM',
        sourceWorkspaceRoot: '/workspace/mbot',
        sourcePartnerId: 'lead-orchestrator',
        targetPartnerId: parsedRelay!.targetPartnerId,
        userNote: parsedRelay!.note,
        recentTurns: [{ role: 'user', actor: 'user', content: 'Audit scoped invite routes' }],
      },
      async (packet, inboundPrompt) => ({ deliveredTo: packet.targetPartnerId, promptLen: inboundPrompt.length }),
    );
    assert.equal(relayRes.delivery.deliveredTo, 'research-auditor');
    assert.ok(relayRes.inboundPrompt.includes('<relay_handoff'));
    assert.ok(relayRes.packet.carriedMemories.length >= 1);
    db.close();
  });
});
