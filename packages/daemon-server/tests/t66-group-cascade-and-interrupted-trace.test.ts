/**
 * Purpose: Track T66 backend tests for bundled-group lead-orchestrator migration, partner-delete cascade, and interrupted-turn trajectory preservation.
 * Context: Verifies Part A.1 (bundled groups), Part A.2 (ConversationMemberStore + PartnerCrudService cascade), and Part C.3.2 (interrupted-turn-helper).
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t66-group-cascade-and-interrupted-trace.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  BundledGroupTemplateSchema,
  MbotDaemonService,
  type DaemonStreamEnvelope,
  type MessageTrajectoryMeta,
} from '../src/index.ts';

const BUNDLED_GROUPS_DIR = fileURLToPath(new URL('../bundled-groups', import.meta.url));
const BUNDLED_GROUP_IDS = ['cem-dev', 'intel-center', 'ops-hub', 'screen-remote', 'tunnelflow-dev'] as const;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writePartnerBundle(partnersRootDir: string, id: string, roleHint = id): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: roleHint,
      description: `Partner ${roleHint}`,
      modelTier: 'flash',
      nativeTools: ['read_file', 'run_command'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${roleHint}.\n`);
}

interface MockSessionController {
  sessionId: string;
  activeTurnId?: string;
  emit: (partial: Record<string, unknown>) => void;
  abortCount: number;
}

function createControllableAdapterRig() {
  const controllers = new Map<string, MockSessionController>();
  let sessionSeq = 0;
  let turnSeq = 0;

  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `mock-sess-${++sessionSeq}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';

      const ctrl: MockSessionController = {
        sessionId,
        abortCount: 0,
        emit(partial) {
          const ev = {
            ...partial,
            seq: ++seq,
            sessionId,
            partnerId,
            timestamp: new Date().toISOString(),
          } as NormalizedTurnEvent;
          for (const listener of [...listeners]) listener(ev);
        },
      };
      controllers.set(partnerId, ctrl);

      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          ...(ctrl.activeTurnId ? { activeTurnId: ctrl.activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${++turnSeq}`;
          ctrl.activeTurnId = turnId;
          state = 'running';
          ctrl.emit({ kind: 'turn_started', turnId, promptText: input.text });
          return { turnId };
        },
        async steer() {
          return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const };
        },
        async updateSessionConfig() {},
        async respondPermission() {},
        async abort() {
          ctrl.abortCount += 1;
          const endedTurnId = ctrl.activeTurnId;
          state = 'idle';
          ctrl.activeTurnId = undefined;
          if (endedTurnId) {
            ctrl.emit({
              kind: 'turn_error',
              turnId: endedTurnId,
              code: 'ABORTED',
              message: 'Aborted by operator',
            });
          }
        },
        async close() {
          state = 'closed';
          ctrl.activeTurnId = undefined;
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };

  return {
    adapters: { agy: adapter } satisfies Partial<Record<HarnessId, HarnessAdapter>>,
    getController: (partnerId: string) => controllers.get(partnerId),
  };
}

async function createTestService(partnerIds: readonly string[]) {
  const root = createTempDir('mbot-t66-');
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const workspaceRoot = path.join(root, 'ws');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  for (const id of partnerIds) writePartnerBundle(partnersRootDir, id);

  const rig = createControllableAdapterRig();
  const service = new MbotDaemonService({
    dbPath: path.join(stateDir, 'daemon.sqlite'),
    stateDir,
    partnersRootDir,
    workspaceRoot,
    adapters: rig.adapters,
    brokerMode: 'in-process',
    autoStartScheduler: false,
    seedOptionalBundled: false,
  });
  cleanups.push(() => service.close({ killSessions: true }));
  await service.reloadPartners();
  return { root, workspaceRoot, service, rig };
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Track T66: Bundled Groups Lead Migration & Partner-Delete Cascade', () => {
  it('migrates all 5 bundled-groups templates and workflow owners to lead-orchestrator', () => {
    for (const groupId of BUNDLED_GROUP_IDS) {
      const raw = fs.readFileSync(path.join(BUNDLED_GROUPS_DIR, `${groupId}.json`), 'utf8');
      assert.equal(raw.includes('global-assistant'), false, `${groupId}.json must not reference global-assistant`);
      assert.equal(raw.includes('cindy-chief'), false, `${groupId}.json must not reference cindy-chief`);

      const tpl = BundledGroupTemplateSchema.parse(JSON.parse(raw));
      assert.equal(tpl.members[0]?.partnerId, 'lead-orchestrator');
      assert.equal(tpl.members[0]?.role, 'lead');
      assert.equal(tpl.members.some((m) => m.partnerId === 'default'), false);
      for (const stage of tpl.defaultWorkflow?.stages ?? []) {
        assert.notEqual(stage.ownerPartnerId, 'default', `Stage ${stage.id} in ${groupId} still uses default`);
      }
    }
  });

  it('cascades deletePartner across conversation_members, promotes lead-orchestrator or lowest position, and broadcasts SSE', async () => {
    const { workspaceRoot, service } = await createTestService([
      'custom-lead',
      'lead-orchestrator',
      'temp-lead',
      'worker-a',
      'worker-b',
    ]);
    const events: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => events.push(env));
    cleanups.push(unsub);

    // Group 1: custom-lead (pos 0, lead), worker-b (pos 1, specialist), lead-orchestrator (pos 2, specialist)
    const conv1 = await service.createConversation({
      kind: 'group',
      title: 'Prefer Lead Orchestrator',
      cwd: workspaceRoot,
      members: [
        { partnerId: 'custom-lead', role: 'lead' },
        { partnerId: 'worker-b', role: 'specialist' },
        { partnerId: 'lead-orchestrator', role: 'specialist' },
      ],
    });

    // Group 2: temp-lead (pos 0, lead), worker-b (pos 1, specialist), worker-a (pos 2, specialist) -> promote pos 1 (worker-b)
    const conv2 = await service.createConversation({
      kind: 'group',
      title: 'Fallback Lowest Position',
      cwd: workspaceRoot,
      members: [
        { partnerId: 'temp-lead', role: 'lead' },
        { partnerId: 'worker-b', role: 'specialist' },
        { partnerId: 'worker-a', role: 'specialist' },
      ],
    });

    const beforeDeleteCount = events.length;
    await service.deletePartner('custom-lead');

    const updatedConv1 = service.getConversation(conv1.id)!;
    assert.deepEqual(
      updatedConv1.members.map((m) => ({ id: m.partnerId, role: m.role })),
      [
        { id: 'worker-b', role: 'specialist' },
        { id: 'lead-orchestrator', role: 'lead' },
      ],
    );
    const upserted1 = events
      .slice(beforeDeleteCount)
      .find((e) => e.payload.type === 'conversation_upserted' && e.conversationId === conv1.id);
    assert.ok(upserted1, 'Expected conversation_upserted SSE event for conv1');
    if (upserted1.payload.type === 'conversation_upserted') {
      assert.equal(upserted1.payload.conversation.members.find((m) => m.partnerId === 'lead-orchestrator')?.role, 'lead');
    }

    const beforeSecondDelete = events.length;
    await service.deletePartner('temp-lead');

    const updatedConv2 = service.getConversation(conv2.id)!;
    assert.deepEqual(
      updatedConv2.members.map((m) => ({ id: m.partnerId, role: m.role })),
      [
        { id: 'worker-b', role: 'lead' },
        { id: 'worker-a', role: 'specialist' },
      ],
    );
    const upserted2 = events
      .slice(beforeSecondDelete)
      .find((e) => e.payload.type === 'conversation_upserted' && e.conversationId === conv2.id);
    assert.ok(upserted2, 'Expected conversation_upserted SSE event for conv2');
  });
});

describe('Track T66: Interrupted-Turn Trajectory Preservation', () => {
  it('preserves thinking, partial text, and toolCalls (marking running/subagent calls failed) when trashing a running conversation', async () => {
    const { workspaceRoot, service, rig } = await createTestService(['lead-orchestrator']);
    const events: DaemonStreamEnvelope[] = [];
    const unsub = service.subscribeStream((env) => events.push(env));
    cleanups.push(unsub);

    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Trash Mid-Turn',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }],
    });

    await service.postMessage({ conversationId: conv.id, content: 'Inspect repo and run tests' });
    await waitForCondition(() => Boolean(rig.getController('lead-orchestrator')?.activeTurnId), 'turn started');
    const ctrl = rig.getController('lead-orchestrator')!;
    const turnId = ctrl.activeTurnId!;

    ctrl.emit({ kind: 'thinking_delta', turnId, delta: 'Checking repository files first...' });
    ctrl.emit({
      kind: 'tool_call',
      turnId,
      call: {
        toolCallId: 'tc-read-1',
        canonicalName: 'read_file',
        kind: 'native',
        toolName: 'read_file',
        arguments: { Path: 'package.json' },
        status: 'completed',
        output: '{"name":"ok"}',
      },
    });
    ctrl.emit({
      kind: 'tool_call',
      turnId,
      call: {
        toolCallId: 'tc-sub-1',
        canonicalName: 'invoke_subagent',
        kind: 'native',
        toolName: 'invoke_subagent',
        arguments: { TypeName: 'lead-code' },
        status: 'running',
        subagent: {
          subagentType: 'lead-code',
          status: 'running',
          toolCalls: [
            {
              toolCallId: 'child-cmd-1',
              canonicalName: 'run_command',
              kind: 'native',
              toolName: 'run_command',
              arguments: { CommandLine: 'npm test' },
              status: 'running',
            },
          ],
        },
      },
    });
    ctrl.emit({ kind: 'text_delta', turnId, delta: 'Reading files now...' });

    await service.deleteConversation(conv.id);

    const partnerMsgs = service.listMessages({ conversationId: conv.id }).filter((m) => m.senderKind === 'partner');
    assert.equal(partnerMsgs.length, 1);
    const saved = partnerMsgs[0];
    assert.equal(saved.content, 'Reading files now...\n\n> [任务已中断：对话已移入垃圾篓]');
    assert.equal(saved.meta?.interrupted, true);
    assert.equal(saved.meta?.interruptReason, 'conversation_trashed');

    const traj = saved.meta?.trajectory as MessageTrajectoryMeta | undefined;
    assert.ok(traj, 'Expected meta.trajectory to be preserved');
    assert.equal(traj.interrupted, true);
    assert.equal(traj.interruptReason, 'conversation_trashed');
    assert.equal(traj.thinking, 'Checking repository files first...');
    assert.equal(traj.toolCalls.length, 2);
    assert.equal(traj.toolCalls[0]?.status, 'completed');
    assert.equal(traj.toolCalls[0]?.output, '{"name":"ok"}');
    assert.equal(traj.toolCalls[1]?.status, 'failed');
    assert.equal(traj.toolCalls[1]?.output, 'Interrupted before completion');
    assert.equal(traj.toolCalls[1]?.subagent?.status, 'failed');
    assert.equal(traj.toolCalls[1]?.subagent?.toolCalls?.[0]?.status, 'failed');
    assert.equal(traj.toolCalls[1]?.subagent?.toolCalls?.[0]?.output, 'Interrupted before completion');

    const interruptedEvt = events.find(
      (e) =>
        e.conversationId === conv.id &&
        e.payload.type === 'turn_event' &&
        e.payload.event.kind === 'turn_error' &&
        e.payload.event.code === 'TURN_INTERRUPTED',
    );
    assert.ok(interruptedEvt, 'Expected TURN_INTERRUPTED turn_event on SSE stream');
  });

  it('persists fallback summary on abortSession with pending tool call and avoids duplicate error messages', async () => {
    const { workspaceRoot, service, rig } = await createTestService(['lead-orchestrator']);
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Abort Mid-Turn',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }],
    });

    await service.postMessage({ conversationId: conv.id, content: 'Run long command' });
    await waitForCondition(() => Boolean(rig.getController('lead-orchestrator')?.activeTurnId), 'abort turn started');
    const ctrl = rig.getController('lead-orchestrator')!;
    const turnId = ctrl.activeTurnId!;

    ctrl.emit({
      kind: 'tool_call',
      turnId,
      call: {
        toolCallId: 'tc-pending-1',
        canonicalName: 'run_command',
        kind: 'native',
        toolName: 'run_command',
        arguments: { CommandLine: 'sleep 10' },
        status: 'pending',
      },
    });

    await service.abortSession(ctrl.sessionId);
    assert.equal(ctrl.abortCount, 1);

    const partnerMsgs = service.listMessages({ conversationId: conv.id }).filter((m) => m.senderKind === 'partner');
    assert.equal(partnerMsgs.length, 1, 'Adapter turn_error after abort must not append duplicate error message');
    assert.equal(partnerMsgs[0].content, '> [任务已中断：已手动中止，已保留 1 条工具调用轨迹]');
    assert.equal(partnerMsgs[0].meta?.interrupted, true);
    assert.equal(partnerMsgs[0].meta?.interruptReason, 'aborted');
    const traj = partnerMsgs[0].meta?.trajectory as MessageTrajectoryMeta;
    assert.equal(traj.toolCalls[0]?.status, 'failed');
    assert.equal(traj.toolCalls[0]?.output, 'Interrupted before completion');
  });

  it('persists interrupted thinking on cwd change and emits zero messages for idle or empty-work close', async () => {
    const { root, workspaceRoot, service, rig } = await createTestService(['lead-orchestrator']);
    const nextDir = path.join(root, 'ws-next');
    fs.mkdirSync(nextDir, { recursive: true });

    // 1. Active turn with thinking -> cwd change
    const convCwd = await service.createConversation({
      kind: 'dm',
      title: 'CWD Mid-Turn',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }],
    });
    await service.postMessage({ conversationId: convCwd.id, content: 'Think first' });
    await waitForCondition(() => Boolean(rig.getController('lead-orchestrator')?.activeTurnId), 'cwd turn started');
    const ctrl1 = rig.getController('lead-orchestrator')!;
    ctrl1.emit({ kind: 'thinking_delta', turnId: ctrl1.activeTurnId!, delta: 'Analyzing cwd state' });

    await service.updateConversation(convCwd.id, { cwd: nextDir });
    const cwdPartnerMsgs = service.listMessages({ conversationId: convCwd.id }).filter((m) => m.senderKind === 'partner');
    assert.equal(cwdPartnerMsgs.length, 1);
    assert.equal(cwdPartnerMsgs[0].meta?.interruptReason, 'cwd_changed');
    assert.match(cwdPartnerMsgs[0].content, /工作目录已变更/);

    // 2. Empty active turn (zero tool calls, zero thinking, zero text) -> zero spurious messages
    const convEmpty = await service.createConversation({
      kind: 'dm',
      title: 'Empty Turn Close',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }],
    });
    await service.postMessage({ conversationId: convEmpty.id, content: 'Immediate close' });
    await waitForCondition(() => Boolean(rig.getController('lead-orchestrator')?.activeTurnId), 'empty turn started');

    await service.deleteConversation(convEmpty.id);
    const emptyPartnerMsgs = service.listMessages({ conversationId: convEmpty.id }).filter((m) => m.senderKind === 'partner');
    assert.equal(emptyPartnerMsgs.length, 0, 'Empty interrupted turn must produce ZERO spurious messages');

    // 3. Idle session (no active turn) -> trash produces zero spurious messages
    const convIdle = await service.createConversation({
      kind: 'dm',
      title: 'Idle Trash',
      cwd: workspaceRoot,
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }],
    });
    await service.deleteConversation(convIdle.id);
    assert.equal(service.listMessages({ conversationId: convIdle.id }).length, 0);
  });
});
