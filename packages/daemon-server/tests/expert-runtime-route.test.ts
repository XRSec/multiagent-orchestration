/**
 * Purpose: Integration tests for GET /api/conversations/:id/expert-runtime, SQLite launch_command_json migrations, and runtime capture.
 * Context: Verifies 404 CONVERSATION_NOT_FOUND, not_started defaults (never fabricated), COALESCE non-clobbering, and full snapshot shape.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/expert-runtime-route.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test, @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  buildHarnessLaunchCommand,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessLaunchCommand,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { CompanionSessionStore } from '../src/blackboard/index.ts';
import type { ConversationExpertRuntimeSnapshot } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupPartnerWorkspace(): { workspaceRoot: string; partnersRootDir: string; stateDir: string } {
  const workspaceRoot = mkTempDir('mbot-expert-runtime-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  for (const [id, name, harness] of [
    ['alpha', 'Alpha Lead', 'claude-code'],
    ['beta', 'Beta Specialist', 'agy'],
  ] as const) {
    const dir = path.join(partnersRootDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id,
        name,
        description: `${name} partner`,
        defaultHarness: harness,
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${name}.\n`);
  }
  return { workspaceRoot, partnersRootDir, stateDir };
}

function createLaunchCapturingBrokerRig() {
  let seq = 0;
  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = request.daemonSessionId ?? `sess_${harness}_${seq}`;
      const role = request.sessionRole ?? 'primary';
      const model = request.modelOverride ?? request.artifact.harnessModel ?? 'claude-haiku-4-5';
      const command = harness === 'claude-code' ? 'claude' : 'agy';
      const args =
        role === 'companion_distiller'
          ? ['-p', '--tools', '', '--model', model, '--system-prompt', 'companion-system']
          : ['-p', '--model', model, '--agent', request.artifact.partnerId];
      const launchCommand: HarnessLaunchCommand = buildHarnessLaunchCommand({
        command,
        args,
        cwd: request.cwd,
        pid: 40_000 + seq,
        env: { ANTHROPIC_BASE_URL: 'https://api.example.test', ANTHROPIC_API_KEY: 'sk-secret-key' },
        capturedAt: '2026-12-05T12:00:00.000Z',
      });
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        launchCommand,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: '2026-12-05T12:00:01.000Z',
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
            const reply =
              role === 'companion_distiller'
                ? JSON.stringify({ fact: 'Distilled user fact', inferredIntent: 'Inspect expert runtime', digestPatches: [] })
                : `Reply from ${request.artifact.partnerId}`;
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: reply });
            state = 'idle';
            emit({
              kind: 'turn_completed',
              sessionId,
              turnId: tid,
              partnerId: request.artifact.partnerId,
              timestamp: ts,
              stopReason: 'end_turn',
              usage: { inputTokens: 320, outputTokens: 80, totalContextTokens: 400 },
            });
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  });
  return { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') };
}

describe('Track T13: Expert Runtime Route & LaunchCommand Persistence', () => {
  it('returns 404 CONVERSATION_NOT_FOUND for missing conversation and not_started with launchCommand: null for fresh conversation', async () => {
    const { workspaceRoot, partnersRootDir, stateDir } = setupPartnerWorkspace();
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.db'),
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      registerAgentsJson: 'none',
    });
    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();
    cleanups.push(async () => {
      await server.stop();
      await service.close({ killSessions: true });
    });

    const missingRes = await fetch(`${addr.baseUrl}/api/conversations/conv-does-not-exist/expert-runtime`);
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as { ok: boolean; error: { code: string; message: string } };
    assert.equal(missingBody.ok, false);
    assert.equal(missingBody.error.code, 'CONVERSATION_NOT_FOUND');

    const conv = await service.createConversation({
      id: 'conv-fresh-expert',
      kind: 'group',
      title: 'Fresh Group',
      cwd: workspaceRoot,
      members: [
        { partnerId: 'alpha', harness: 'claude-code', role: 'lead' },
        { partnerId: 'beta', harness: 'agy', role: 'specialist' },
      ],
    });

    const res = await fetch(`${addr.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/expert-runtime`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; data: ConversationExpertRuntimeSnapshot };
    assert.equal(body.ok, true);
    assert.equal(body.data.conversationId, conv.id);
    assert.equal(typeof body.data.capturedAt, 'string');
    assert.equal(body.data.primarySessions.length, 2);

    const [alpha, beta] = body.data.primarySessions;
    assert.equal(alpha?.partnerId, 'alpha');
    assert.equal(alpha?.partnerName, 'Alpha Lead');
    assert.equal(alpha?.harness, 'claude-code');
    assert.equal(alpha?.state, 'not_started');
    assert.equal(alpha?.daemonSessionId, null);
    assert.equal(alpha?.externalSessionId, null);
    assert.equal(alpha?.contextTokens, 0);
    assert.equal(alpha?.launchCommand, null);
    assert.equal(alpha?.updatedAt, null);

    assert.equal(beta?.partnerId, 'beta');
    assert.equal(beta?.partnerName, 'Beta Specialist');
    assert.equal(beta?.harness, 'agy');
    assert.equal(beta?.state, 'not_started');
    assert.equal(beta?.launchCommand, null);

    assert.equal(body.data.companion.active, false);
    assert.equal(body.data.companion.launchCommand, null);
    assert.deepEqual(body.data.managedHarnesses, []);
  });

  it('migrates legacy SQLite tables idempotently and preserves launchCommand via COALESCE on subsequent syncs', () => {
    const tmpDir = mkTempDir('mbot-expert-migrate-');
    const dbPath = path.join(tmpDir, 'legacy.db');
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        reply_mode TEXT NOT NULL,
        cwd TEXT NOT NULL,
        keep_alive INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        thread_root_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE partner_thread_sessions (
        scope_key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        thread_id TEXT,
        partner_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        daemon_session_id TEXT NOT NULL UNIQUE,
        external_session_id TEXT,
        runtime_epoch_sha256 TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE companion_sessions (
        conversation_id TEXT PRIMARY KEY,
        daemon_session_id TEXT NOT NULL,
        external_session_id TEXT,
        harness TEXT NOT NULL,
        model TEXT,
        cumulative_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE managed_harness_runs (
        run_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        parent_thread_id TEXT,
        parent_partner_id TEXT NOT NULL,
        daemon_session_id TEXT NOT NULL,
        external_session_id TEXT,
        harness TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        requested_model TEXT,
        resolved_model TEXT NOT NULL,
        model_source TEXT NOT NULL,
        effort_level TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        broker_managed INTEGER NOT NULL DEFAULT 1,
        prompt TEXT NOT NULL,
        thinking_buffer TEXT NOT NULL DEFAULT '',
        text_buffer TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        final_output TEXT,
        error_message TEXT,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER
      );
      INSERT INTO conversations (id, kind, title, reply_mode, cwd, keep_alive, created_at, updated_at)
      VALUES ('conv-legacy', 'dm', 'Legacy', 'all', '/tmp/ws', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      INSERT INTO partner_thread_sessions (scope_key, conversation_id, thread_id, partner_id, harness, daemon_session_id, external_session_id, runtime_epoch_sha256, updated_at)
      VALUES ('conv-legacy::main::alpha', 'conv-legacy', NULL, 'alpha', 'claude-code', 'ds_legacy_1', 'ext_legacy_1', 'sha_1', '2026-12-01T00:00:00Z');
      INSERT INTO companion_sessions (conversation_id, daemon_session_id, external_session_id, harness, model, cumulative_tokens, updated_at)
      VALUES ('conv-legacy', 'ds_comp_legacy', 'ext_comp_legacy', 'claude-code', 'claude-haiku-4-5', 500, '2026-12-01T00:00:00Z');
      INSERT INTO managed_harness_runs (run_id, parent_conversation_id, parent_thread_id, parent_partner_id, daemon_session_id, external_session_id, harness, role, title, cwd, requested_model, resolved_model, model_source, effort_level, permission_mode, status, broker_managed, prompt, started_at, updated_at)
      VALUES ('run_legacy_1', 'conv-legacy', NULL, 'alpha', 'ds_run_legacy', NULL, 'claude-code', 'lo-scout', 'Legacy Scout', '/tmp/ws', NULL, 'claude-haiku-4-5', 'explicit', 'high', 'bypass', 'completed', 1, 'scan', '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z');
    `);
    legacyDb.close();

    const store = new DaemonSqliteStore(dbPath);
    cleanups.push(() => store.close());
    const companionStore = new CompanionSessionStore(store.db);
    const managedStore = new ManagedHarnessStore(store.db);

    for (const table of ['partner_thread_sessions', 'companion_sessions', 'managed_harness_runs'] as const) {
      const cols = store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
      assert.ok(cols.some((c) => c.name === 'launch_command_json'), `${table} should have launch_command_json`);
    }

    assert.equal(store.getPartnerScopeSession('conv-legacy', null, 'alpha')?.launchCommand, undefined);
    assert.equal(companionStore.get('conv-legacy')?.launchCommand, undefined);
    assert.equal(managedStore.getRun('run_legacy_1')?.launchCommand, undefined);

    const primaryCmd = buildHarnessLaunchCommand({
      command: 'claude',
      args: ['-p', '--agent', 'alpha'],
      cwd: '/tmp/ws',
      pid: 1234,
      capturedAt: '2026-12-05T01:00:00.000Z',
    });
    const companionCmd = buildHarnessLaunchCommand({
      command: 'claude',
      args: ['-p', '--tools', ''],
      cwd: '/tmp/ws',
      pid: 1235,
      capturedAt: '2026-12-05T01:00:01.000Z',
    });
    const managedCmd = buildHarnessLaunchCommand({
      command: 'claude',
      args: ['-p', '--model', 'claude-haiku-4-5'],
      cwd: '/tmp/ws',
      pid: 1236,
      capturedAt: '2026-12-05T01:00:02.000Z',
    });

    // Save launch commands, then perform subsequent syncs WITHOUT launchCommand — must NOT clobber!
    store.upsertPartnerScopeSession({
      conversationId: 'conv-legacy',
      threadId: null,
      partnerId: 'alpha',
      harness: 'claude-code',
      daemonSessionId: 'ds_legacy_1',
      externalSessionId: 'ext_legacy_1',
      runtimeEpochSha256: 'sha_1',
      launchCommand: primaryCmd,
      updatedAt: '2026-12-05T01:00:00.000Z',
    });
    store.upsertPartnerScopeSession({
      conversationId: 'conv-legacy',
      threadId: null,
      partnerId: 'alpha',
      harness: 'claude-code',
      daemonSessionId: 'ds_legacy_1',
      externalSessionId: 'ext_legacy_2',
      runtimeEpochSha256: 'sha_1',
      updatedAt: '2026-12-05T01:05:00.000Z',
    });
    const persistedScope = store.getPartnerScopeSession('conv-legacy', null, 'alpha');
    assert.equal(persistedScope?.externalSessionId, 'ext_legacy_2');
    assert.deepEqual(persistedScope?.launchCommand, primaryCmd);

    companionStore.upsert({
      conversationId: 'conv-legacy',
      daemonSessionId: 'ds_comp_legacy',
      externalSessionId: 'ext_comp_legacy',
      harness: 'claude-code',
      model: 'claude-haiku-4-5',
      cumulativeTokens: 600,
      launchCommand: companionCmd,
      updatedAt: '2026-12-05T01:00:01.000Z',
    });
    companionStore.upsert({
      conversationId: 'conv-legacy',
      daemonSessionId: 'ds_comp_legacy',
      externalSessionId: 'ext_comp_legacy',
      harness: 'claude-code',
      model: 'claude-haiku-4-5',
      cumulativeTokens: 900,
      updatedAt: '2026-12-05T01:05:01.000Z',
    });
    const persistedComp = companionStore.get('conv-legacy');
    assert.equal(persistedComp?.cumulativeTokens, 900);
    assert.deepEqual(persistedComp?.launchCommand, companionCmd);

    const legacyRun = managedStore.getRun('run_legacy_1')!;
    managedStore.upsertRun({ ...legacyRun, launchCommand: managedCmd });
    managedStore.upsertRun({ ...legacyRun, contextTokens: 1200, updatedAt: '2026-12-05T01:05:02.000Z' });
    const persistedRun = managedStore.getRun('run_legacy_1');
    assert.equal(persistedRun?.contextTokens, 1200);
    assert.deepEqual(persistedRun?.launchCommand, managedCmd);
  });

  it('captures live launchCommand across primary sessions, 1:1 companion, and managed child harnesses via broker', async () => {
    const { workspaceRoot, partnersRootDir, stateDir } = setupPartnerWorkspace();
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const adapters = createLaunchCapturingBrokerRig();
      const brokerServer = new SessionRunnerBrokerServer({ stateDir, adapters });
      await brokerServer.start();
      localCleanups.push(() => brokerServer.shutdown({ killSessions: true }));
      const brokerClient = await SessionRunnerBrokerClient.connect(brokerServer.discovery!);
      localCleanups.push(() => brokerClient.closeClientOnly());

      const service = new MbotDaemonService({
        dbPath: path.join(stateDir, 'daemon.db'),
        partnersRootDir,
        workspaceRoot,
        stateDir,
        brokerClient,
        registerAgentsJson: 'none',
      });
      localCleanups.push(() => service.close({ killSessions: true }));
      await service.engineService.upsertClaudeProvider({ id: 'test-claude', name: 'Test Claude', providerKind: 'anthropic-official', activate: true });
      const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
      const addr = await server.start();
      localCleanups.push(() => server.stop());

      const conv = await service.createConversation({
        id: 'conv-live-expert',
        kind: 'dm',
        title: 'Live Expert DM',
        cwd: workspaceRoot,
        members: [{ partnerId: 'alpha', harness: 'claude-code', role: 'lead' }],
      });

      const turnDone = new Promise<void>((resolve) => {
        const unsub = service.subscribeStream(
          (env) => {
            if (env.payload.type === 'turn_event' && env.payload.event.kind === 'turn_completed') {
              unsub();
              resolve();
            }
          },
          { conversationId: conv.id },
        );
      });

      await service.postMessage({
        conversationId: conv.id,
        content: 'Run expert capture test',
      });
      await turnDone;

      await service.spawnManagedHarness({
        parentConversationId: conv.id,
        parentPartnerId: 'alpha',
        harness: 'claude-code',
        role: 'lo-scout',
        title: 'Scout launch command',
        prompt: 'Inspect repository structure',
        model: 'claude-haiku-4-5',
        wait: true,
      });

      await service.coordinator.blackboard.awaitPendingRollovers(conv.id);

      const res = await fetch(`${addr.baseUrl}/api/conversations/${encodeURIComponent(conv.id)}/expert-runtime`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; data: ConversationExpertRuntimeSnapshot };
      assert.equal(body.ok, true);
      const snap = body.data;

      assert.equal(snap.conversationId, conv.id);
      assert.equal(snap.primarySessions.length, 1);
      const primary = snap.primarySessions[0]!;
      assert.equal(primary.partnerId, 'alpha');
      assert.equal(primary.partnerName, 'Alpha Lead');
      assert.equal(primary.harness, 'claude-code');
      assert.equal(primary.state, 'idle');
      assert.ok(primary.daemonSessionId);
      assert.equal(primary.externalSessionId, `ext_${primary.daemonSessionId}`);
      assert.ok(primary.contextTokens >= 320);
      assert.ok(primary.launchCommand);
      assert.equal(primary.launchCommand.command, 'claude');
      assert.ok(primary.launchCommand.args.includes('--agent'));
      assert.ok(!primary.launchCommand.displayCommand.includes('sk-secret-key'));
      assert.ok(primary.launchCommand.envKeys?.includes('ANTHROPIC_API_KEY'));
      assert.ok(primary.launchCommand.envKeys?.includes('ANTHROPIC_BASE_URL=https://api.example.test'));

      assert.equal(snap.companion.active, true);
      assert.ok(snap.companion.launchCommand);
      assert.equal(snap.companion.launchCommand.command, 'claude');
      assert.ok(snap.companion.launchCommand.args.includes('--tools'));
      assert.ok(snap.companion.session.cumulativeTokens > 0);

      assert.equal(snap.managedHarnesses.length, 1);
      const managed = snap.managedHarnesses[0]!;
      assert.equal(managed.role, 'lo-scout');
      assert.equal(managed.status, 'completed');
      assert.equal(managed.resolvedModel, 'claude-haiku-4-5');
      assert.ok(managed.launchCommand);
      assert.equal(managed.launchCommand.command, 'claude');
      assert.ok(managed.launchCommand.args.includes('claude-haiku-4-5'));

      // Simulate daemon restart against the same SQLite DB: primary session becomes 'detached' while retaining launchCommand
      await server.stop();
      await service.close({ killSessions: false });
      const restarted = new MbotDaemonService({
        dbPath: path.join(stateDir, 'daemon.db'),
        partnersRootDir,
        workspaceRoot,
        stateDir,
        brokerMode: 'in-process',
        registerAgentsJson: 'none',
      });
      localCleanups.push(() => restarted.close({ killSessions: true }));
      const detachedSnap = restarted.getConversationExpertRuntime(conv.id);
      assert.equal(detachedSnap.primarySessions[0]?.state, 'detached');
      assert.deepEqual(detachedSnap.primarySessions[0]?.launchCommand, primary.launchCommand);
      assert.deepEqual(detachedSnap.companion.launchCommand, snap.companion.launchCommand);
      assert.deepEqual(detachedSnap.managedHarnesses[0]?.launchCommand, managed.launchCommand);
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });
});
