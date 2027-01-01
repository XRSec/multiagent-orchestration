/**
 * Purpose: Unit and lifecycle integration tests for Track T22 Pillar C scoped lo-scout read-only mbot-runtime binding.
 * Context: Verifies run_readonly_cmd & read-only blackboard access, [SCOUT_READONLY_FORBIDDEN] enforcement, claude-code/agy injection, and auto-unbind.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/scout-readonly-binding.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, ../src/orchestrator/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  executeCodemode,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { RuntimeMcpHost, createBlackboardReader } from '../src/orchestrator/runtime-mcp-host.ts';
import {
  SCOUT_READONLY_RUNTIME_NOTE,
  buildScoutReadonlyToolsApi,
  isReadonlyScoutRun,
} from '../src/orchestrator/scout-readonly-binding.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionControl {
  readonly request: OpenPartnerSessionRequest;
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(): void;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeAdapter(
  harness: HarnessId,
  controls: FakeSessionControl[],
  options?: { holdTurn?: boolean; failOpen?: boolean },
): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      if (options?.failOpen) {
        throw new Error('simulated openSession failure');
      }
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${harness}`;
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      let pendingResolve: ((res: { turnId: string }) => void) | undefined;
      const ctrl: FakeSessionControl = {
        request,
        emit(partial) {
          seq += 1;
          const ev = {
            ...partial,
            seq,
            sessionId,
            partnerId: request.artifact.partnerId,
            timestamp: new Date().toISOString(),
          } as NormalizedTurnEvent;
          for (const l of listeners) l(ev);
        },
        finishTurn() {
          const turnId = activeTurnId ?? 'turn-1';
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 120 } });
          pendingResolve?.({ turnId });
          pendingResolve = undefined;
        },
      };
      controls.push(ctrl);
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? 'turn-1';
          state = 'running';
          activeTurnId = turnId;
          ctrl.emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (!options?.holdTurn) {
            ctrl.emit({ kind: 'text_delta', turnId, delta: 'scout-done' });
            ctrl.finishTurn();
          }
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'closed'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function callMcpCodemode(url: string, code: string): Promise<{
  status: number;
  isError?: boolean;
  text: string;
}> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mbot_codemode', arguments: { code } },
    }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  return {
    status: res.status,
    isError: body.result?.isError,
    text: body.result?.content?.[0]?.text ?? body.error?.message ?? '',
  };
}

function setupRuntimeFixture() {
  const root = mkTempDir('mbot-scout-binding-');
  const ws = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(ws, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'sample.txt'), 'a\nb\nc\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'tools', 'inspect.mjs'), 'console.log("inspect-ok");\n', 'utf8');

  const sqliteStore = new DaemonSqliteStore(':memory:');
  cleanups.push(() => sqliteStore.close());
  const now = new Date().toISOString();
  sqliteStore.upsertPartner({
    partnerId: 'mtcode',
    name: 'mtcode',
    description: 'Lead',
    defaultHarness: 'claude-code',
    modelTier: 'pro',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha_mtcode',
    updatedAt: now,
  });
  sqliteStore.createConversation({
    id: 'conv-1',
    kind: 'group',
    title: 'Scout Test',
    replyMode: 'all',
    cwd: ws,
    keepAlive: true,
    members: [{ conversationId: 'conv-1', partnerId: 'mtcode', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });
  const blackboardStore = new GroupBlackboardStore(sqliteStore.db);
  blackboardStore.appendEntry({
    conversationId: 'conv-1',
    actorId: 'lead',
    summary: 'Initial architecture fact',
    fact: 'Use erasableSyntaxOnly in TypeScript.',
  });
  blackboardStore.applyDigestPatches('conv-1', [
    { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Repo law S-1' },
  ]);

  const capabilityRegistry = new CapabilityRegistryService(stateDir);
  const runtimeMcpHost = new RuntimeMcpHost({ capabilityRegistry, blackboardStore });
  cleanups.push(() => runtimeMcpHost.close());

  return { root, ws, stateDir, sqliteStore, blackboardStore, runtimeMcpHost };
}

async function startTestBroker(
  stateDir: string,
  adapters: Partial<Record<HarnessId, HarnessAdapter>>,
): Promise<SessionRunnerBrokerClient> {
  const server = new SessionRunnerBrokerServer({ stateDir, adapters });
  await server.start();
  cleanups.push(() => server.shutdown({ killSessions: true }));
  const discovery = readBrokerDiscoveryRecord(stateDir);
  assert.ok(discovery, 'Expected broker.json discovery file');
  const client = await SessionRunnerBrokerClient.connect(discovery);
  cleanups.push(() => client.closeClientOnly());
  return client;
}

describe('scout-readonly-binding', () => {
  it('detects lo-scout runs and enforces strict read-only toolsApi boundaries', async () => {
    assert.equal(isReadonlyScoutRun('lo-scout', undefined), true);
    assert.equal(isReadonlyScoutRun('worker', 'lo-scout'), true);
    assert.equal(isReadonlyScoutRun('lo-worker', 'lo-worker'), false);

    const { ws, blackboardStore } = setupRuntimeFixture();
    const toolsApi = buildScoutReadonlyToolsApi({
      workspaceRoot: ws,
      cwd: ws,
      conversationId: 'conv-1',
      blackboard: createBlackboardReader(blackboardStore),
    });

    const cliExec = await executeCodemode({
      code: 'return await tools.run_readonly_cmd({ command: "node", args: ["tools/inspect.mjs"] });',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(cliExec.ok, true);
    assert.equal((cliExec.result as { stdout: string }).stdout.trim(), 'inspect-ok');

    const digestsExec = await executeCodemode({
      code: 'return await tools.board_digests();',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(digestsExec.ok, true);
    assert.equal((digestsExec.result as { digests: unknown[] }).digests.length, 1);

    const pageExec = await executeCodemode({
      code: 'return await tools.board_page();',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(pageExec.ok, true);
    assert.equal((pageExec.result as { entries: unknown[] }).entries.length, 1);

    const forbiddenSnippets = [
      'return await tools.spawn_harness({ prompt: "x" });',
      'return await tools.wait_harness({ runIds: ["r1"] });',
      'return await tools.list_harnesses();',
      'return await tools.read_harness({ runId: "r1" });',
      'return await tools.steer_harness({ runId: "r1", text: "hi" });',
      'return await tools.abort_harness({ runId: "r1" });',
      'return await tools.call_mcp({ server: "x", tool: "y" });',
      'return await tools.search_tools();',
      'return await tools.describe_namespace({ namespace: "x" });',
      'return await tools.list_skills();',
      'return await tools.load_skill({ id: "s1" });',
      'return await tools.board_digest_upsert({ content: "mut" });',
      'return await tools.board_digest_patch({ patches: [{ op: "REVOKE", targetKeyId: "S-1" }] });',
      'return await tools.board_compact({ force: true });',
    ];
    for (const code of forbiddenSnippets) {
      const res = await executeCodemode({ code, tools: toolsApi as unknown as Record<string, unknown> });
      assert.equal(res.ok, false, `Expected failure for: ${code}`);
      assert.match(res.error ?? '', /\[SCOUT_READONLY_FORBIDDEN\]/, `Expected [SCOUT_READONLY_FORBIDDEN] for: ${code}`);
    }
  });

  it('binds scoped mbot-runtime for claude-code and agy lo-scout runs while warmIdle and unbinds on eviction', async () => {
    const { stateDir, ws, sqliteStore, runtimeMcpHost } = setupRuntimeFixture();
    const controls: FakeSessionControl[] = [];
    const brokerClient = await startTestBroker(stateDir, {
      'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
      agy: createFakeAdapter('agy', controls, { holdTurn: true }),
    });

    const manager = new ManagedHarnessManager({
      managedStore: new ManagedHarnessStore(sqliteStore.db),
      sqliteStore,
      workspaceRoot: ws,
      getBrokerClient: async () => brokerClient,
      emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
      runtimeMcpHost,
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    for (const spec of [
      { harness: 'claude-code' as const, role: 'lo-scout', agentName: 'lo-scout' },
      { harness: 'agy' as const, role: 'lo-scout', agentName: undefined },
    ]) {
      const beforeCount = controls.length;
      const run = await manager.spawnManagedHarness({
        parentConversationId: 'conv-1',
        parentPartnerId: 'mtcode',
        harness: spec.harness,
        role: spec.role,
        agentName: spec.agentName,
        model: spec.harness === 'claude-code' ? 'sonnet' : 'gemini-2.5-pro',
        prompt: 'Inspect repo status',
        wait: false,
      });
      assert.equal(controls.length, beforeCount + 1);
      const ctrl = controls[controls.length - 1]!;
      assert.match(ctrl.request.artifact.subagentSpec.systemPrompt, new RegExp(SCOUT_READONLY_RUNTIME_NOTE.slice(0, 32)));
      const grant = ctrl.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
      assert.ok(grant, `Expected mbot-runtime grant for ${spec.harness} lo-scout`);
      assert.equal(grant.spec.type, 'http');
      const url = grant.spec.url;
      assert.match(url, /\/mcp\/rs_/);

      const cliRes = await callMcpCodemode(url, 'return await tools.run_readonly_cmd({ command: "wc", args: ["-l", "sample.txt"] });');
      assert.equal(cliRes.status, 200);
      assert.equal(cliRes.isError, false);
      assert.match(cliRes.text, /"ok":\s*true/);

      const boardRes = await callMcpCodemode(url, 'return await tools.board_digests();');
      assert.equal(boardRes.status, 200);
      assert.equal(boardRes.isError, false);
      assert.match(boardRes.text, /Repo law S-1/);

      for (const badCode of [
        'return await tools.spawn_harness({ prompt: "nested" });',
        'return await tools.board_digest_upsert({ content: "write" });',
        'return await tools.call_mcp({ server: "x", tool: "y" });',
      ]) {
        const denied = await callMcpCodemode(url, badCode);
        assert.equal(denied.status, 200);
        assert.equal(denied.isError, true);
        assert.match(denied.text, /\[SCOUT_READONLY_FORBIDDEN\]/);
      }

      ctrl.finishTurn();
      await manager.waitManagedHarnesses([run.runId], 2_000);

      // Parked in warm-idle pool: token remains bound for 0ms follow-ups
      assert.equal(manager.getManagedHarness(run.runId)?.warmIdle, true);
      const whileIdle = await callMcpCodemode(url, 'return await tools.board_digests();');
      assert.equal(whileIdle.status, 200);
      assert.equal(whileIdle.isError, false);
      assert.match(whileIdle.text, /Repo law S-1/);

      // Explicit eviction via abortManagedHarness unbinds token cleanly with zero leak
      await manager.abortManagedHarness(run.runId);
      assert.equal(manager.getManagedHarness(run.runId)?.warmIdle, undefined);
      const afterUnbind = await callMcpCodemode(url, 'return await tools.board_digests();');
      assert.equal(afterUnbind.status, 404);
      assert.match(afterUnbind.text, /Unknown or expired session token/);
    }

    // Non-scout worker must NOT receive scout readonly mbot-runtime grant
    const workerRun = await manager.spawnManagedHarness({
      parentConversationId: 'conv-1',
      parentPartnerId: 'mtcode',
      harness: 'claude-code',
      role: 'lo-worker',
      agentName: 'lo-worker',
      model: 'sonnet',
      prompt: 'Regular worker run',
      wait: false,
    });
    const workerCtrl = controls[controls.length - 1]!;
    assert.equal(
      workerCtrl.request.artifact.snapshot.resolvedMcpServers.some((g) => g.name === 'mbot-runtime'),
      false,
    );
    workerCtrl.finishTurn();
    await manager.waitManagedHarnesses([workerRun.runId], 2_000);
  });

  it('unbinds scoped lo-scout mbot-runtime automatically on idle TTL expiry and closeAll()', async () => {
    const { stateDir, ws, sqliteStore, runtimeMcpHost } = setupRuntimeFixture();
    const controls: FakeSessionControl[] = [];
    const brokerClient = await startTestBroker(stateDir, {
      'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
    });

    const ttlManager = new ManagedHarnessManager({
      managedStore: new ManagedHarnessStore(sqliteStore.db),
      sqliteStore,
      workspaceRoot: ws,
      getBrokerClient: async () => brokerClient,
      emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
      runtimeMcpHost,
      idleTtlMs: 40,
    });
    cleanups.push(() => ttlManager.closeAll({ killSessions: true }));

    const ttlRun = await ttlManager.spawnManagedHarness({
      parentConversationId: 'conv-1',
      parentPartnerId: 'mtcode',
      harness: 'claude-code',
      role: 'lo-scout',
      agentName: 'lo-scout',
      model: 'sonnet',
      prompt: 'TTL check',
      wait: false,
    });
    const ttlGrant = controls[0]!.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
    assert.ok(ttlGrant && ttlGrant.spec.type === 'http');
    controls[0]!.finishTurn();
    await ttlManager.waitManagedHarnesses([ttlRun.runId], 2_000);
    assert.equal(ttlManager.getManagedHarness(ttlRun.runId)?.warmIdle, true);

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ttlManager.getManagedHarness(ttlRun.runId)?.warmIdle, undefined);
    const afterTtl = await callMcpCodemode(ttlGrant.spec.url, 'return await tools.board_digests();');
    assert.equal(afterTtl.status, 404);
    assert.match(afterTtl.text, /Unknown or expired session token/);

    const closeManager = new ManagedHarnessManager({
      managedStore: new ManagedHarnessStore(sqliteStore.db),
      sqliteStore,
      workspaceRoot: ws,
      getBrokerClient: async () => brokerClient,
      emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
      runtimeMcpHost,
    });
    cleanups.push(() => closeManager.closeAll({ killSessions: true }));

    const closeRun = await closeManager.spawnManagedHarness({
      parentConversationId: 'conv-1',
      parentPartnerId: 'mtcode',
      harness: 'claude-code',
      role: 'lo-scout',
      agentName: 'lo-scout',
      model: 'sonnet',
      prompt: 'closeAll check',
      wait: false,
    });
    const closeGrant = controls[1]!.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
    assert.ok(closeGrant && closeGrant.spec.type === 'http');
    controls[1]!.finishTurn();
    await closeManager.waitManagedHarnesses([closeRun.runId], 2_000);
    assert.equal(closeManager.getManagedHarness(closeRun.runId)?.warmIdle, true);

    await closeManager.closeAll({ killSessions: true });
    assert.equal(closeManager.getManagedHarness(closeRun.runId)?.warmIdle, undefined);
    const afterCloseAll = await callMcpCodemode(closeGrant.spec.url, 'return await tools.board_digests();');
    assert.equal(afterCloseAll.status, 404);
    assert.match(afterCloseAll.text, /Unknown or expired session token/);
  });

  it('unbinds scoped lo-scout session cleanly when openSession fails', async () => {
    const { stateDir, ws, sqliteStore, runtimeMcpHost } = setupRuntimeFixture();
    const controls: FakeSessionControl[] = [];
    const brokerClient = await startTestBroker(stateDir, {
      'claude-code': createFakeAdapter('claude-code', controls, { failOpen: true }),
    });

    const manager = new ManagedHarnessManager({
      managedStore: new ManagedHarnessStore(sqliteStore.db),
      sqliteStore,
      workspaceRoot: ws,
      getBrokerClient: async () => brokerClient,
      emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
      runtimeMcpHost,
    });

    await assert.rejects(
      () =>
        manager.spawnManagedHarness({
          parentConversationId: 'conv-1',
          parentPartnerId: 'mtcode',
          harness: 'claude-code',
          role: 'lo-scout',
          agentName: 'lo-scout',
          model: 'sonnet',
          prompt: 'Fails openSession',
          wait: false,
        }),
      /simulated openSession failure/,
    );

    const baseUrl = await runtimeMcpHost.ensureStarted();
    const [failedRun] = manager.listManagedHarnesses('conv-1');
    assert.ok(failedRun);
    assert.equal(failedRun.status, 'failed');
    const leaked = await callMcpCodemode(`${baseUrl}/rs_000000000000000000000000`, 'return 1;');
    assert.equal(leaked.status, 404);
  });

  it('honors extraDirs in buildScoutReadonlyToolsApi and lo-scout managed runs while denying out-of-bounds escapes', async () => {
    const { root, stateDir, ws, sqliteStore, blackboardStore, runtimeMcpHost } = setupRuntimeFixture();
    const linkedRepo = path.join(root, 'linked-repo');
    const unlinkedSibling = path.join(root, 'unlinked-sibling');
    fs.mkdirSync(linkedRepo, { recursive: true });
    fs.mkdirSync(unlinkedSibling, { recursive: true });
    fs.writeFileSync(path.join(linkedRepo, 'linked.txt'), 'linked-repo-line\n', 'utf8');
    fs.writeFileSync(path.join(unlinkedSibling, 'secret.txt'), 'outside-secret\n', 'utf8');
    fs.symlinkSync(path.join(unlinkedSibling, 'secret.txt'), path.join(linkedRepo, 'escape-link.txt'));

    const directScoutTools = buildScoutReadonlyToolsApi({
      workspaceRoot: ws,
      cwd: ws,
      extraDirs: [linkedRepo, '', `${linkedRepo}/`],
      conversationId: 'conv-1',
      blackboard: createBlackboardReader(blackboardStore),
    });
    const allowedExec = await executeCodemode({
      code: `return await tools.run_readonly_cmd({ command: "cat", args: ["linked.txt"], cwd: ${JSON.stringify(linkedRepo)} });`,
      tools: directScoutTools as unknown as Record<string, unknown>,
    });
    assert.equal(allowedExec.ok, true);
    assert.match((allowedExec.result as { stdout: string }).stdout, /linked-repo-line/);

    for (const deniedCode of [
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(unlinkedSibling)}] });`,
      `return await tools.run_readonly_cmd({ command: "cat", args: ["escape-link.txt"], cwd: ${JSON.stringify(linkedRepo)} });`,
    ]) {
      const denied = await executeCodemode({
        code: deniedCode,
        tools: directScoutTools as unknown as Record<string, unknown>,
      });
      assert.equal(denied.ok, false);
      assert.match(denied.error ?? '', /\[READONLY_CLI_DENIED\]/);
    }

    const now = new Date().toISOString();
    sqliteStore.createConversation({
      id: 'conv-group-extra',
      kind: 'group',
      title: 'Group With ExtraDirs',
      replyMode: 'all',
      cwd: ws,
      keepAlive: true,
      meta: { extraDirs: [linkedRepo] },
      members: [{ conversationId: 'conv-group-extra', partnerId: 'mtcode', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    const controls: FakeSessionControl[] = [];
    const brokerClient = await startTestBroker(stateDir, {
      'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
    });
    const manager = new ManagedHarnessManager({
      managedStore: new ManagedHarnessStore(sqliteStore.db),
      sqliteStore,
      workspaceRoot: ws,
      getBrokerClient: async () => brokerClient,
      emitStreamEvent: () => ({ seq: 1, timestamp: new Date().toISOString(), payload: { type: 'daemon_ready' } } as never),
      runtimeMcpHost,
    });
    cleanups.push(() => manager.closeAll({ killSessions: true }));

    const run = await manager.spawnManagedHarness({
      parentConversationId: 'conv-group-extra',
      parentPartnerId: 'mtcode',
      harness: 'claude-code',
      role: 'lo-scout',
      agentName: 'lo-scout',
      model: 'sonnet',
      prompt: 'Inspect linked repo',
      wait: false,
    });
    const ctrl = controls[controls.length - 1]!;
    const grant = ctrl.request.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
    assert.ok(grant && grant.spec.type === 'http');

    const okRes = await callMcpCodemode(
      grant.spec.url,
      `return await tools.run_readonly_cmd({ command: "cat", args: ["linked.txt"], cwd: ${JSON.stringify(linkedRepo)} });`,
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.isError, false);
    assert.match(okRes.text, /linked-repo-line/);

    const outRes = await callMcpCodemode(
      grant.spec.url,
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(unlinkedSibling)}] });`,
    );
    assert.equal(outRes.status, 200);
    assert.equal(outRes.isError, true);
    assert.match(outRes.text, /\[READONLY_CLI_DENIED\]/);

    ctrl.finishTurn();
    await manager.waitManagedHarnesses([run.runId], 2_000);
  });
});
