/**
 * Purpose: Unit and end-to-end tests for Broker-managed child harnesses (Track T7 Lane 2).
 * Context: Verifies model/env resolution, Claude subagent tool invariants, broker streaming, RuntimeMcpHost tools.*, HTTP/SSE, and restart reconciliation.
 * Exports/Usage: Executed via `node --test tests/managed-harness-manager.test.ts` or `npm --workspace=@multiagent/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  createDaemonHttpServer,
  type DaemonStreamEnvelope,
  type ManagedHarnessRunRecord,
} from '../src/index.ts';
import {
  buildManagedChildArtifact,
  extractTouchedFilesFromRun,
  isTransientBrokerDisconnectError,
  resolveManagedHarnessModelAndEnv,
} from '../src/orchestrator/managed-harness-helpers.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import { SmartRouteStore } from '../src/engines/smart-route-store.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface FakeSessionControl {
  readonly request: OpenPartnerSessionRequest;
  emit(partial: DistributiveOmit<NormalizedTurnEvent, 'seq' | 'sessionId' | 'partnerId' | 'timestamp'>): void;
  finishTurn(stopReason?: string, totalContextTokens?: number): void;
  failTurn(code: string, message: string): void;
  readonly steeredTexts: string[];
  aborted: boolean;
  closed: boolean;
}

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

function createFakeAdapter(harness: HarnessId, controls: FakeSessionControl[], options?: { holdTurn?: boolean }): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? 'sess-1';
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const listeners = new Set<(e: NormalizedTurnEvent) => void>();
      let pendingTurnResolve: ((res: { turnId: string }) => void) | undefined;
      const ctrl: FakeSessionControl = {
        request,
        steeredTexts: [],
        aborted: false,
        closed: false,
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
        finishTurn(stopReason = 'end_turn', totalContextTokens = 1234) {
          const turnId = activeTurnId ?? 'turn-1';
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_completed', turnId, stopReason, usage: { totalContextTokens } });
          pendingTurnResolve?.({ turnId });
          pendingTurnResolve = undefined;
        },
        failTurn(code: string, message: string) {
          const turnId = activeTurnId ?? 'turn-1';
          state = 'idle';
          activeTurnId = undefined;
          ctrl.emit({ kind: 'turn_error', turnId, code, message });
          pendingTurnResolve?.({ turnId });
          pendingTurnResolve = undefined;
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
            ctrl.emit({ kind: 'thinking_delta', turnId, delta: 'Analyzing... ' });
            ctrl.emit({ kind: 'text_delta', turnId, delta: `Echo: ${input.text}` });
            ctrl.finishTurn('end_turn', 420);
            return { turnId };
          }
          return { turnId };
        },
        async steer(input) {
          ctrl.steeredTexts.push(input.text);
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          ctrl.aborted = true;
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          ctrl.closed = true;
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
    },
  };
}

function writePartnerFixture(rootDir: string, partnerId: string, passiveClaude?: string): void {
  const dir = path.join(rootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    id: partnerId,
    name: partnerId,
    description: `Partner ${partnerId}`,
    defaultHarness: 'claude-code',
    modelTier: 'pro',
    ...(passiveClaude ? { passiveModels: { 'claude-code': passiveClaude } } : {}),
    nativeTools: ['Read', 'Write'],
    skills: [],
    mcpServers: [],
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.\n`, 'utf8');
}

async function startTestBroker(
  stateDir: string,
  adapters: Partial<Record<HarnessId, HarnessAdapter>>,
  tasks: Array<() => Promise<void> | void> = cleanups,
) {
  const server = new SessionRunnerBrokerServer({ stateDir, adapters });
  await server.start();
  tasks.push(() => server.shutdown({ killSessions: true }));
  const discovery = readBrokerDiscoveryRecord(stateDir);
  assert.ok(discovery, 'Expected broker.json discovery file');
  const client = await SessionRunnerBrokerClient.connect(discovery);
  tasks.push(() => client.closeClientOnly());
  return { server, client };
}

function readSseOnce(port: number, routePath: string): {
  events: Array<{ event: string; data: unknown }>;
  close: () => void;
  waitFor: (predicate: (events: Array<{ event: string; data: unknown }>) => boolean, timeoutMs?: number) => Promise<void>;
} {
  const events: Array<{ event: string; data: unknown }> = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: routePath }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const lines = frame.split('\n').filter((l) => !l.startsWith(':') && l.trim().length > 0);
        if (lines.length === 0) continue;
        let event = 'message';
        const dataLines: string[] = [];
        for (const l of lines) {
          if (l.startsWith('event: ')) event = l.slice(7).trim();
          else if (l.startsWith('data: ')) dataLines.push(l.slice(6));
        }
        if (dataLines.length > 0) {
          events.push({ event, data: JSON.parse(dataLines.join('\n')) as unknown });
          while (waiters.length > 0) waiters.shift()!();
        }
      }
    });
  });
  req.end();
  cleanups.push(() => { req.destroy(); });
  return {
    events,
    close: () => { req.destroy(); },
    waitFor: async (predicate, timeoutMs = 4_000) => {
      const start = Date.now();
      while (!predicate(events)) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for SSE event');
        await new Promise<void>((r) => {
          const t = setTimeout(r, 40);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
    },
  };
}

describe('managed-harness-manager', () => {
  it('resolves model sources in precedence order, preserves [1m], injects isolated extraEnv, and guarantees non-empty subagent tools', async () => {
    const tmp = mkTempDir('mhm-resolve-');
    const stateDir = path.join(tmp, '.mbot');
    const engineService = new EngineService({ stateDir, workspaceRoot: tmp });
    await engineService.upsertClaudeProvider({
      id: 'relay-1',
      name: 'Relay 1',
      baseUrl: 'https://relay.example.com',
      authToken: 'tok-123',
      modelSlots: { subagentModel: 'claude-sonnet-4-6[1m]', defaultModel: 'claude-opus-4-6' },
      activate: true,
    });
    const settingsStore = new WorkbenchSettingsStore({ stateDir, workspaceRoot: tmp });
    settingsStore.updateSettings({ defaultAuxModel: 'gemini-2.5-flash' });
    const routeStore = new SmartRouteStore(stateDir);
    routeStore.upsertRoute({
      id: 'smart-fast',
      name: 'Smart Fast',
      strategy: 'ordered',
      sources: [{ engine: 'claude-code', modelId: 'claude-haiku-4-5', providerId: 'relay-1' }],
    });

    const explicit = resolveManagedHarnessModelAndEnv({
      harness: 'claude-code',
      model: 'claude-sonnet-4-6[1m]',
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(explicit.modelSource, 'explicit');
    assert.equal(explicit.resolvedModel, 'claude-sonnet-4-6[1m]');
    assert.equal(explicit.extraEnv?.ANTHROPIC_BASE_URL, 'https://relay.example.com');

    const passive = resolveManagedHarnessModelAndEnv({
      harness: 'claude-code',
      parentPartner: {
        partnerId: 'lead',
        name: 'Lead',
        description: '',
        defaultHarness: 'claude-code',
        modelTier: 'pro',
        passiveModels: { 'claude-code': 'claude-haiku-4-5' },
        allowedTools: [],
        skills: [],
        mcpServers: [],
        runtimeEpochSha256: 'abc',
        updatedAt: new Date().toISOString(),
      },
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(passive.modelSource, 'partner-passive');
    assert.equal(passive.resolvedModel, 'claude-haiku-4-5');

    const slot = resolveManagedHarnessModelAndEnv({
      harness: 'claude-code',
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(slot.modelSource, 'provider-slot');
    assert.equal(slot.resolvedModel, 'claude-sonnet-4-6[1m]');

    const agyWb = resolveManagedHarnessModelAndEnv({
      harness: 'agy',
      settings: settingsStore.getSettings(),
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(agyWb.modelSource, 'workbench-default');
    assert.equal(agyWb.resolvedModel, 'gemini-2.5-flash');
    assert.equal(agyWb.extraEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(agyWb.geminiDir, path.join(stateDir, 'engines', 'antigravity', 'api-home', '.gemini'));
    assert.equal(agyWb.appDataDir, 'antigravity-cli');
    assert.equal(agyWb.extraEnv?.HOME, undefined);

    const fallback = resolveManagedHarnessModelAndEnv({
      harness: 'claude-code',
      smartRoutes: [],
    });
    assert.equal(fallback.modelSource, 'harness-default');
    assert.equal(fallback.resolvedModel, 'inherit');

    const smartRoute = resolveManagedHarnessModelAndEnv({
      model: 'route:smart-fast',
      smartRoutes: routeStore.listRoutes(),
      engineService,
    });
    assert.equal(smartRoute.modelSource, 'explicit');
    assert.equal(smartRoute.resolvedModel, 'claude-haiku-4-5');
    assert.equal(smartRoute.extraEnv?.ANTHROPIC_BASE_URL, 'https://relay.example.com');

    const customArtifact = buildManagedChildArtifact({
      role: 'lo-worker',
      harness: 'claude-code',
      resolvedModel: 'auto/gemini-4-hydrogen',
      cwd: tmp,
      workspaceRoot: tmp,
      systemPrompt: 'Custom prompt',
    });
    assert.equal(customArtifact.useDefaultAgent, false);
    assert.equal(customArtifact.sessionMode, 'custom-partner');
    assert.ok(customArtifact.artifact.subagentSpec.systemPrompt.length > 0);
    assert.ok(customArtifact.artifact.snapshot.allowedNativeTools.length > 0);

    const defaultArtifact = buildManagedChildArtifact({
      role: 'default',
      harness: 'claude-code',
      resolvedModel: 'auto/gemini-4-hydrogen',
      cwd: tmp,
      workspaceRoot: tmp,
    });
    assert.equal(defaultArtifact.useDefaultAgent, true);
    assert.equal(defaultArtifact.sessionMode, 'main-agent');
  });

  it('spawns, streams, steers, aborts, waits, wires RuntimeMcpHost tools.*, and exposes REST + SSE routes', async () => {
    const tmp = mkTempDir('mhm-e2e-');
    const stateDir = path.join(tmp, '.mbot');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const partnersDir = path.join(tmp, 'partners');
      writePartnerFixture(partnersDir, 'mtcode', 'claude-sonnet-4-6[1m]');
      const controls: FakeSessionControl[] = [];
      const { client } = await startTestBroker(stateDir, {
        'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
        agy: createFakeAdapter('agy', controls, { holdTurn: false }),
      }, localCleanups);

      const daemon = new MbotDaemonService({
        dbPath: path.join(stateDir, 'daemon.sqlite'),
        partnersRootDir: partnersDir,
        workspaceRoot: tmp,
        stateDir,
        brokerClient: client,
      });
      localCleanups.push(() => daemon.close({ killSessions: true }));

      const conv = await daemon.createConversation({
        kind: 'dm',
        title: 'Test Conv',
        cwd: tmp,
        members: [{ partnerId: 'mtcode', harness: 'claude-code', role: 'lead' }],
      });
      const server = createDaemonHttpServer(daemon, { port: 0 });
      const addr = await server.start();
      localCleanups.push(() => server.stop());

      const sse = readSseOnce(addr.port, `/api/events?conversationId=${encodeURIComponent(conv.id)}`);
      localCleanups.push(() => sse.close());
      await sse.waitFor((evs) => evs.some((e) => e.event === 'managed_harnesses'));

      const spawnRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/managed-harnesses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentPartnerId: 'mtcode',
          harness: 'claude-code',
          role: 'lo-worker',
          prompt: 'Implement Track T7',
          systemPrompt: 'Work strictly inside owned paths.',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const spawnJson = (await spawnRes.json()) as { ok: true; data: { run: ManagedHarnessRunRecord } };
      const run1 = spawnJson.data.run;
      assert.equal(run1.brokerManaged, true);
      assert.equal(run1.status, 'running');
      assert.equal(run1.resolvedModel, 'claude-sonnet-4-6[1m]');
      assert.equal(run1.modelSource, 'partner-passive');
      assert.equal(controls[0]?.request.useDefaultAgent, false);
      assert.ok((controls[0]?.request.artifact.snapshot.allowedNativeTools.length ?? 0) > 0);

      controls[0]!.emit({ kind: 'thinking_delta', turnId: 'turn-1', delta: 'Step 1. ' });
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Patch ready.' });
      controls[0]!.emit({
        kind: 'tool_call',
        turnId: 'turn-1',
        call: {
          toolCallId: 'tc-1',
          canonicalName: 'native/Read',
          kind: 'native',
          toolName: 'Read',
          arguments: { file_path: 'src/index.ts' },
          status: 'running',
        },
      });
      controls[0]!.emit({
        kind: 'tool_call_update',
        turnId: 'turn-1',
        call: {
          toolCallId: 'tc-1',
          canonicalName: 'native/Read',
          kind: 'native',
          toolName: 'Read',
          arguments: {},
          status: 'completed',
          output: 'ok',
        },
      });

      await sse.waitFor((evs) =>
        evs.some((e) => {
          if (e.event !== 'managed_harness_updated') return false;
          const env = e.data as DaemonStreamEnvelope;
          return env.payload.type === 'managed_harness_updated' && env.payload.run.toolCalls[0]?.status === 'completed';
        }),
      );

      const steerRes = await fetch(`${addr.baseUrl}/api/managed-harnesses/${run1.runId}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Also check edge cases' }),
      });
      const steerJson = (await steerRes.json()) as { ok: true; data: { outcome: string } };
      assert.equal(steerJson.data.outcome, 'injected');
      assert.deepEqual(controls[0]!.steeredTexts, ['Also check edge cases']);

      const waitPromise = daemon.waitManagedHarnesses([run1.runId], 5_000);
      controls[0]!.finishTurn('end_turn', 950);
      const [done1] = await waitPromise;
      assert.equal(done1?.status, 'completed');
      assert.equal(done1?.finalOutput, 'Patch ready.');
      assert.equal(done1?.contextTokens, 950);

      // Abort flow
      const run2 = await daemon.spawnManagedHarness({
        parentConversationId: conv.id,
        parentPartnerId: 'mtcode',
        harness: 'claude-code',
        role: 'lo-scout',
        prompt: 'Long scan',
      });
      const abortRes = await fetch(`${addr.baseUrl}/api/managed-harnesses/${run2.runId}/abort`, { method: 'POST' });
      const abortJson = (await abortRes.json()) as { ok: true; data: { run: ManagedHarnessRunRecord } };
      assert.equal(abortJson.data.run.status, 'aborted');

      // RuntimeMcpHost tools.* bridge verification
      const bridge = daemon.managedHarnessManager.createToolBridge({
        conversationId: conv.id,
        threadId: null,
        partnerId: 'mtcode',
        cwd: tmp,
      });
      const mcpSpawned = await bridge.spawnHarness({ harness: 'agy', role: 'reviewer', prompt: 'Audit', wait: true });
      assert.equal(mcpSpawned.status, 'completed');
      assert.equal(mcpSpawned.finalOutput, 'Echo: Audit');
      const listed = await bridge.listHarnesses();
      assert.equal(listed.length, 3);
      const readBack = await bridge.readHarness({ runId: run1.runId });
      assert.equal(readBack.toolCallCount, 1);
      assert.equal(readBack.thinkingTail, 'Step 1. ');
      const waited = await bridge.waitHarnesses({ runIds: [mcpSpawned.runId], timeoutMs: 2_000 });
      assert.equal(waited[0]?.status, 'completed');

      const httpGet = await fetch(`${addr.baseUrl}/api/managed-harnesses/${run1.runId}`);
      assert.equal(httpGet.status, 200);
      const httpList = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/managed-harnesses`);
      const listJson = (await httpList.json()) as { ok: true; data: { runs: ManagedHarnessRunRecord[] } };
      assert.equal(listJson.data.runs.length, 3);
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });

  it('reconciles active and missing broker child runs across daemon hot restart without duplicating deltas', async () => {
    const tmp = mkTempDir('mhm-restart-');
    const stateDir = path.join(tmp, '.mbot');
    const emptyStateDir = path.join(tmp, '.mbot-empty-broker');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const partnersDir = path.join(tmp, 'partners');
      const dbPath = path.join(stateDir, 'daemon.sqlite');
      writePartnerFixture(partnersDir, 'mtcode');
      const controls: FakeSessionControl[] = [];
      const broker = await startTestBroker(stateDir, {
        'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
      }, localCleanups);

      const daemon1 = new MbotDaemonService({
        dbPath,
        partnersRootDir: partnersDir,
        workspaceRoot: tmp,
        stateDir,
        brokerClient: broker.client,
      });
      localCleanups.push(() => daemon1.close({ killSessions: true }));
      const run = await daemon1.spawnManagedHarness({
        parentConversationId: 'conv-restart',
        parentPartnerId: 'mtcode',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Survive restart',
      });
      while ((await broker.client.listSessions()).find((s) => s.daemonSessionId === run.daemonSessionId)?.state !== 'running') {
        await new Promise((r) => setTimeout(r, 5));
      }
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Part-A ' });
      await new Promise((r) => setTimeout(r, 40));
      await daemon1.close({ shutdownSessions: false });
      await new Promise((r) => setTimeout(r, 80));

      // Simulate chunk buffered in broker while daemon was offline
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Part-B ' });
      await new Promise((r) => setTimeout(r, 40));

      const discovery = readBrokerDiscoveryRecord(stateDir)!;
      const client2 = await SessionRunnerBrokerClient.connect(discovery);
      localCleanups.push(() => client2.closeClientOnly());

      const daemon2 = new MbotDaemonService({
        dbPath,
        partnersRootDir: partnersDir,
        workspaceRoot: tmp,
        stateDir,
        brokerClient: client2,
      });
      localCleanups.push(() => daemon2.close({ killSessions: true }));

      const reconciledCount = await daemon2.reconcileBrokerSessions();
      assert.equal(reconciledCount, 1);

      const mid = daemon2.getManagedHarness(run.runId);
      assert.equal(mid?.status, 'running');
      assert.equal(mid?.textBuffer, 'Part-A Part-B ');

      const waitDone = daemon2.waitManagedHarnesses([run.runId], 5_000);
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Part-C' });
      controls[0]!.finishTurn('end_turn', 777);
      const [settled] = await waitDone;
      assert.equal(settled?.status, 'completed');
      assert.equal(settled?.finalOutput, 'Part-A Part-B Part-C');

      // Missing broker session case: spawn another run, then point a daemon to a fresh empty broker
      const orphan = await daemon2.spawnManagedHarness({
        parentConversationId: 'conv-restart',
        parentPartnerId: 'mtcode',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Missing broker session',
      });
      await daemon2.close({ shutdownSessions: false });

      const emptyBroker = await startTestBroker(emptyStateDir, { 'claude-code': createFakeAdapter('claude-code', []) }, localCleanups);
      const daemon3 = new MbotDaemonService({
        dbPath,
        partnersRootDir: partnersDir,
        workspaceRoot: tmp,
        stateDir: emptyStateDir,
        brokerClient: emptyBroker.client,
      });
      localCleanups.push(() => daemon3.close({ killSessions: true }));
      await daemon3.reconcileBrokerSessions();

      const failedOrphan = daemon3.getManagedHarness(orphan.runId);
      assert.equal(failedOrphan?.status, 'failed');
      assert.match(failedOrphan?.errorMessage ?? '', /Broker session no longer active/);
    } finally {
      await runCleanups(localCleanups, [stateDir, emptyStateDir]);
    }
  });

  it('preserves running SQLite status on transient broker disconnect during spawn and closeAll({ killSessions: false })', async () => {
    const tmp = mkTempDir('mhm-disconnect-');
    const stateDir = path.join(tmp, '.mbot');
    const stateDir2 = path.join(tmp, '.mbot-2');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const sqliteStore = new DaemonSqliteStore(path.join(stateDir, 'daemon.sqlite'));
      localCleanups.push(() => sqliteStore.close());
      const managedStore = new ManagedHarnessStore(sqliteStore.db);
      let closeCalls = 0;
      let sendPromptEntered!: () => void;
      const sendPromptStarted = new Promise<void>((r) => { sendPromptEntered = r; });

      const controls: FakeSessionControl[] = [];
      const baseAdapter = createFakeAdapter('claude-code', controls, { holdTurn: true });
      const blockingAdapter: HarnessAdapter = {
        id: 'claude-code',
        async openSession(req) {
          const h = await baseAdapter.openSession(req);
          return {
            ...h,
            async sendPrompt(input) {
              await h.sendPrompt(input);
              sendPromptEntered();
              return new Promise<{ turnId: string }>(() => { /* hang until broker disconnects */ });
            },
          };
        },
      };
      const { client } = await startTestBroker(stateDir, { 'claude-code': blockingAdapter }, localCleanups);
      const settledCalls: string[] = [];
      const manager = new ManagedHarnessManager({
        managedStore,
        sqliteStore,
        workspaceRoot: tmp,
        getBrokerClient: async () => client,
        emitStreamEvent: (ev) => ({ seq: 1, timestamp: ev.timestamp ?? new Date().toISOString(), conversationId: ev.conversationId, threadId: ev.threadId, payload: ev.payload }),
        onRunSettled: (run) => { settledCalls.push(run.runId); },
      });
      localCleanups.push(() => manager.closeAll({ killSessions: true }));

      const run = await manager.spawnManagedHarness({
        parentConversationId: 'conv-disc',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Disconnect mid-sendPrompt',
      });
      assert.equal(run.status, 'running');
      await sendPromptStarted;
      await client.closeClientOnly();
      await new Promise((r) => setTimeout(r, 40));

      const runs = managedStore.listRuns('conv-disc');
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, 'running');
      assert.equal(controls[0]?.closed, false);
      assert.equal(settledCalls.length, 0);
      const steerRes = await manager.steerManagedHarness(run.runId, 'after disconnect');
      assert.equal(steerRes.outcome, 'not_running');

      // Also verify closeAll({ killSessions: false }) detaches listeners without closing broker session or failing SQLite row
      const { client: client2 } = await startTestBroker(stateDir2, {
        'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
      }, localCleanups);
      const manager2 = new ManagedHarnessManager({
        managedStore,
        sqliteStore,
        workspaceRoot: tmp,
        getBrokerClient: async () => client2,
        emitStreamEvent: (ev) => ({ seq: 1, timestamp: ev.timestamp ?? new Date().toISOString(), conversationId: ev.conversationId, threadId: ev.threadId, payload: ev.payload }),
        onRunSettled: (run) => { settledCalls.push(run.runId); },
      });
      localCleanups.push(() => manager2.closeAll({ killSessions: true }));
      const run2 = await manager2.spawnManagedHarness({
        parentConversationId: 'conv-disc-2',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Keep running on closeAll',
      });
      const origClose = controls[1]!.closed;
      assert.equal(origClose, false);
      void closeCalls;
      await manager2.closeAll({ killSessions: false });
      controls[1]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'After closeAll' });
      await new Promise((r) => setTimeout(r, 40));
      const persisted2 = managedStore.getRun(run2.runId);
      assert.equal(persisted2?.status, 'running');
      assert.equal(persisted2?.textBuffer, '');
      assert.equal(controls[1]?.closed, false);
      assert.equal(settledCalls.length, 0);
    } finally {
      await runCleanups(localCleanups, [stateDir, stateDir2]);
    }
  });

  it('reconciles idle (completed & failed) and still-running broker sessions across restart and fires onRunSettled once with touchedFiles', async () => {
    const tmp = mkTempDir('mhm-idle-reconcile-');
    const stateDir = path.join(tmp, '.mbot');
    const localCleanups: Array<() => Promise<void> | void> = [];
    try {
      const dbPath = path.join(stateDir, 'daemon.sqlite');
      const sqliteStore1 = new DaemonSqliteStore(dbPath);
      localCleanups.push(() => sqliteStore1.close());
      const managedStore1 = new ManagedHarnessStore(sqliteStore1.db);

      const controls: FakeSessionControl[] = [];
      const broker = await startTestBroker(stateDir, {
        'claude-code': createFakeAdapter('claude-code', controls, { holdTurn: true }),
      }, localCleanups);
      const manager1 = new ManagedHarnessManager({
        managedStore: managedStore1,
        sqliteStore: sqliteStore1,
        workspaceRoot: tmp,
        getBrokerClient: async () => broker.client,
        emitStreamEvent: (ev) => ({ seq: 1, timestamp: ev.timestamp ?? new Date().toISOString(), conversationId: ev.conversationId, threadId: ev.threadId, payload: ev.payload }),
      });
      localCleanups.push(() => manager1.closeAll({ killSessions: true }));

      const idleCompletedRun = await manager1.spawnManagedHarness({
        parentConversationId: 'conv-rec',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Finish while daemon down',
      });
      const idleFailedRun = await manager1.spawnManagedHarness({
        parentConversationId: 'conv-rec',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Fail while daemon down',
      });
      const stillRunningRun = await manager1.spawnManagedHarness({
        parentConversationId: 'conv-rec',
        harness: 'claude-code',
        role: 'lo-worker',
        prompt: 'Stay running across restart',
      });

      await manager1.closeAll({ killSessions: false, shutdownSessions: false });
      await broker.client.closeClientOnly();
      await new Promise((r) => setTimeout(r, 80));

      // Mutate broker sessions while daemon is offline:
      // 0: complete with thinking, text, and Write toolCall -> state becomes 'idle'
      controls[0]!.emit({ kind: 'thinking_delta', turnId: 'turn-1', delta: 'Plan A' });
      controls[0]!.emit({
        kind: 'tool_call',
        turnId: 'turn-1',
        call: { toolCallId: 'tc-w', canonicalName: 'native/Write', kind: 'native', toolName: 'Write', arguments: { file_path: 'src/reconciled.ts' }, status: 'completed' },
      });
      controls[0]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Done offline' });
      controls[0]!.finishTurn('end_turn', 888);

      // 1: fail with turn_error -> state becomes 'idle'
      controls[1]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Partial before err' });
      controls[1]!.failTurn('EXEC_ERR', 'Subagent crashed');

      // 2: still running with partial delta
      controls[2]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Stream-1 ' });
      await new Promise((r) => setTimeout(r, 50));

      const discovery = readBrokerDiscoveryRecord(stateDir)!;
      const client2 = await SessionRunnerBrokerClient.connect(discovery);
      localCleanups.push(() => client2.closeClientOnly());

      const sqliteStore2 = new DaemonSqliteStore(dbPath);
      localCleanups.push(() => sqliteStore2.close());
      const managedStore2 = new ManagedHarnessStore(sqliteStore2.db);
      const ssePayloads: ManagedHarnessRunRecord[] = [];
      const settledEvents: Array<{ run: ManagedHarnessRunRecord; touchedFiles: readonly string[] }> = [];

      const manager2 = new ManagedHarnessManager({
        managedStore: managedStore2,
        sqliteStore: sqliteStore2,
        workspaceRoot: tmp,
        getBrokerClient: async () => client2,
        emitStreamEvent: (ev) => {
          if (ev.payload.type === 'managed_harness_updated') ssePayloads.push(ev.payload.run);
          return { seq: ssePayloads.length, timestamp: ev.timestamp ?? new Date().toISOString(), conversationId: ev.conversationId, threadId: ev.threadId, payload: ev.payload };
        },
        onRunSettled: (run, touchedFiles) => { settledEvents.push({ run, touchedFiles }); },
      });
      localCleanups.push(() => manager2.closeAll({ killSessions: true }));

      const count = await manager2.reconcileRunningHarnesses();
      assert.equal(count, 3);

      const recCompleted = managedStore2.getRun(idleCompletedRun.runId);
      assert.equal(recCompleted?.status, 'completed');
      assert.equal(recCompleted?.finalOutput, 'Done offline');
      assert.equal(recCompleted?.thinkingBuffer, 'Plan A');
      assert.equal(recCompleted?.contextTokens, 888);
      assert.equal(recCompleted?.toolCalls.length, 1);
      assert.ok(recCompleted?.completedAt);
      assert.equal(typeof recCompleted?.durationMs, 'number');
      assert.equal(controls[0]?.closed, true);

      const recFailed = managedStore2.getRun(idleFailedRun.runId);
      assert.equal(recFailed?.status, 'failed');
      assert.equal(recFailed?.errorMessage, 'Subagent crashed');
      assert.ok(recFailed?.completedAt);
      assert.equal(controls[1]?.closed, true);

      assert.equal(settledEvents.filter((s) => s.run.runId === idleCompletedRun.runId).length, 1);
      assert.deepEqual(settledEvents.find((s) => s.run.runId === idleCompletedRun.runId)?.touchedFiles, ['src/reconciled.ts']);
      assert.equal(settledEvents.filter((s) => s.run.runId === idleFailedRun.runId).length, 1);
      assert.ok(ssePayloads.some((r) => r.runId === idleCompletedRun.runId && r.status === 'completed'));
      assert.ok(ssePayloads.some((r) => r.runId === idleFailedRun.runId && r.status === 'failed'));

      // Still-running run resumes live streaming and settles on subsequent turn_completed
      assert.equal(controls[2]?.closed, false);
      const waitRunning = manager2.waitManagedHarnesses([stillRunningRun.runId], 5_000);
      controls[2]!.emit({
        kind: 'tool_call',
        turnId: 'turn-1',
        call: { toolCallId: 'tc-e', canonicalName: 'native/Edit', kind: 'native', toolName: 'Edit', arguments: { file_path: 'src/live.ts' }, status: 'completed' },
      });
      controls[2]!.emit({ kind: 'text_delta', turnId: 'turn-1', delta: 'Stream-2' });
      controls[2]!.finishTurn('end_turn', 555);
      const [settledLive] = await waitRunning;
      assert.equal(settledLive?.status, 'completed');
      assert.equal(settledLive?.finalOutput, 'Stream-1 Stream-2');
      assert.deepEqual(settledLive?.segments?.map((s) => s.kind), ['text', 'tools', 'text']);
      assert.deepEqual(managedStore2.getRun(stillRunningRun.runId)?.segments?.map((s) => s.kind), ['text', 'tools', 'text']);
      assert.equal(settledEvents.filter((s) => s.run.runId === stillRunningRun.runId).length, 1);
      assert.deepEqual(settledEvents.find((s) => s.run.runId === stillRunningRun.runId)?.touchedFiles, ['src/live.ts']);
      await manager2.closeAll({ killSessions: false });
    } finally {
      await runCleanups(localCleanups, [stateDir]);
    }
  });

  it('extractTouchedFilesFromRun deduplicates file-mutating tool paths and ignores read-only tools', () => {
    const touched = extractTouchedFilesFromRun({
      toolCalls: [
        { toolCallId: '1', canonicalName: 'native/Read', kind: 'native', toolName: 'Read', arguments: { file_path: 'src/ignored.ts' }, status: 'completed' },
        { toolCallId: '2', canonicalName: 'native/Grep', kind: 'native', toolName: 'Grep', arguments: { path: 'src/also-ignored.ts' }, status: 'completed' },
        { toolCallId: '3', canonicalName: 'native/Write', kind: 'native', toolName: 'Write', arguments: { file_path: './src/a.ts' }, status: 'completed' },
        { toolCallId: '4', canonicalName: 'native/Edit', kind: 'native', toolName: 'Edit', arguments: { filePath: 'src/a.ts' }, status: 'completed' },
        { toolCallId: '5', canonicalName: 'native/MultiEdit', kind: 'native', toolName: 'MultiEdit', arguments: { target_file: 'src/b.ts', edits: [{ path: 'src/c.ts' }] }, status: 'completed' },
        { toolCallId: '6', canonicalName: 'native/replace_file_content', kind: 'native', toolName: 'replace_file_content', arguments: { TargetFile: 'src\\d.ts' }, status: 'completed' },
        { toolCallId: '7', canonicalName: 'native/delete_file', kind: 'native', toolName: 'delete_file', arguments: { paths: ['src/e.ts', 'src/b.ts'] }, status: 'completed' },
        { toolCallId: '8', canonicalName: 'native/apply_patch', kind: 'native', toolName: 'apply_patch', arguments: { patch: '*** Update File: src/f.ts\n@@' }, status: 'completed' },
      ],
    });
    assert.deepEqual(touched, ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts']);

    assert.equal(isTransientBrokerDisconnectError(new Error('Broker client disconnected')), true);
    assert.equal(isTransientBrokerDisconnectError(new Error('Cannot send "session.list": broker client is closed')), true);
    assert.equal(isTransientBrokerDisconnectError(Object.assign(new Error('read error'), { code: 'ECONNRESET' })), true);
    assert.equal(isTransientBrokerDisconnectError(new Error('Unknown broker session "x"')), false);
  });
});
