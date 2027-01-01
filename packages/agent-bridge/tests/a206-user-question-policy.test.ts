/**
 * Purpose: Unit and IPC integration tests for A-206 Layer B.1 UserQuestionPolicy hard gating and guidance refinement.
 * Context: Verifies block_to_lead / auto_cancel / allow behavior in AcpPermissionGate, AgySessionHandle, ClaudeSessionHandle, Broker, and compute-lease.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/a206-user-question-policy.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AUTO_CANCEL_USER_QUESTION_MESSAGE,
  AcpPermissionGate,
  AgyHarnessAdapter,
  BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
  ClaudeCodeHarnessAdapter,
  ManagedBrokerSession,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  UserQuestionPolicySchema,
  buildHarnessExecutionGuidanceBlock,
  createDefaultBuiltInArtifact,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type NormalizedTurnEvent,
  type PermissionTurnEventPayload,
  type UserQuestionPolicy,
} from '../src/index.ts';
import {
  BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE as CONTRACTS_BLOCKED_MSG,
  UserQuestionPolicySchema as CONTRACTS_POLICY_SCHEMA,
} from '../src/contracts.ts';
import { ACP_FORM_ELICITATION_METHOD } from '../src/harness/acp-elicitation.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SAMPLE_ELICITATION_FORM = {
  mode: 'form',
  message: 'The agent has 1 question.',
  requestedSchema: {
    properties: {
      target: {
        type: 'string',
        title: 'Choose target',
        oneOf: [
          { const: 'staging', title: 'Staging' },
          { const: 'prod', title: 'Production' },
        ],
      },
    },
    required: ['target'],
  },
};

function createMockAcpFactory() {
  const serverRequestHandlers = new Set<(method: string, params: unknown) => Promise<unknown>>();
  const notifications = new Set<(method: string, params: unknown) => void>();
  const requests: Array<{ method: string; params: unknown }> = [];
  const factory: AcpTransportFactory = async () => ({
    pid: 11111,
    async request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} } as T;
      if (method === 'session/new') return { sessionId: 'ext-agy-1', configOptions: [] } as T;
      return {} as T;
    },
    async notify() {},
    onNotification(handler) { notifications.add(handler); return () => notifications.delete(handler); },
    onServerRequest(handler) { serverRequestHandlers.add(handler); return () => serverRequestHandlers.delete(handler); },
    async close() {},
  } satisfies AcpTransport);

  return {
    factory,
    requests,
    async sendServerRequest(method: string, params: unknown): Promise<unknown> {
      const handler = [...serverRequestHandlers][0];
      assert.ok(handler, 'Expected registered ACP server request handler');
      return handler(method, params);
    },
  };
}

function createMockClaudeFactory() {
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const factory: ClaudeStreamTransportFactory = async () => ({
    pid: 22222,
    async send(frame) { sentFrames.push(frame); },
    onFrame(handler) { frameListeners.add(handler); return () => frameListeners.delete(handler); },
    onClose() { return () => {}; },
    async close() {},
  } satisfies ClaudeStreamTransport);

  return {
    factory,
    sentFrames,
    emitFrame(frame: Record<string, unknown>) {
      for (const listener of [...frameListeners]) listener(frame);
    },
  };
}

describe('A-206 Layer B.1: UserQuestionPolicy contracts & execution guidance', () => {
  it('exports UserQuestionPolicySchema, UserQuestionPolicy, and BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE from index and contracts', () => {
    assert.strictEqual(UserQuestionPolicySchema, CONTRACTS_POLICY_SCHEMA);
    assert.strictEqual(BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE, CONTRACTS_BLOCKED_MSG);
    assert.deepEqual(UserQuestionPolicySchema.options, ['allow', 'block_to_lead', 'auto_cancel']);
    const parsed: UserQuestionPolicy = UserQuestionPolicySchema.parse('block_to_lead');
    assert.equal(parsed, 'block_to_lead');
    assert.throws(() => UserQuestionPolicySchema.parse('invalid_policy'));
    assert.match(BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE, /tools\.ask_lead/);
  });

  it('refines <harness_execution_guidance> wording without unconditional post-diagnosis go/no-go prompts', () => {
    const agyGuidance = buildHarnessExecutionGuidanceBlock('agy', ['read_file', 'ask_question']);
    assert.ok(agyGuidance);
    assert.ok(
      agyGuidance.includes(
        'Reserve `ask_question` strictly for owner red lines, irreversible external actions, or genuine preference ambiguity not resolved by existing policy; when you do need to present 2–4 discrete owner choices, invoke `ask_question` in-turn instead of ending with a plain-text question.',
      ),
    );
    assert.equal(agyGuidance.includes('post-diagnosis go/no-go'), false);

    const ccGuidance = buildHarnessExecutionGuidanceBlock('claude-code', ['Read', 'AskUserQuestion']);
    assert.ok(ccGuidance);
    assert.ok(
      ccGuidance.includes(
        '3. Reserve `AskUserQuestion` strictly for owner red lines, irreversible external actions, or genuine preference ambiguity not resolved by existing policy; when you do need to present 2–4 discrete owner choices, invoke `AskUserQuestion` in-turn instead of ending with a plain-text question (if deferred, call `ToolSearch("select:AskUserQuestion")` first).',
      ),
    );
    assert.equal(ccGuidance.includes('post-diagnosis go/no-go'), false);
  });
});

describe('A-206 Layer B.1: AcpPermissionGate hard-gating', () => {
  it('blocks elicitation/create and interaction_* / ask_question under block_to_lead without parking while preserving regular permissions', async () => {
    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({
      policy: 'ask',
      userQuestionPolicy: 'block_to_lead',
      emitEvent: (ev) => events.push(ev),
    });

    // 1. elicitation/create -> decline immediately, autoResolved: true, diagnostic: permission_denied
    const elicitRes = await gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, SAMPLE_ELICITATION_FORM);
    assert.deepEqual(elicitRes, { action: 'decline' });
    assert.equal(gate.hasPending, false);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.kind, 'permission_requested');
    if (events[0]?.kind === 'permission_requested') {
      assert.equal(events[0].autoResolved, true);
      assert.equal(events[0].toolName, 'ask_question');
    }
    assert.equal(events[1]?.kind, 'permission_resolved');
    if (events[1]?.kind === 'permission_resolved') {
      assert.equal(events[1].outcome, 'cancelled');
      assert.equal(events[1].reason, 'user_question_blocked_to_lead');
      assert.equal(events[1].explanation, BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE);
      assert.equal(events[1].diagnostic?.code, 'permission_denied');
    }

    // 2. session/request_permission with isUserQuestion === true and reject option -> pickRejectOption
    const permWithReject = await gate.handleServerRequest('session/request_permission', {
      toolCall: { toolCallId: 'interaction_99', title: 'Ask user choice' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(permWithReject, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    assert.equal(gate.hasPending, false);
    const resolvedWithReject = events.at(-1);
    assert.ok(resolvedWithReject && resolvedWithReject.kind === 'permission_resolved');
    assert.equal(resolvedWithReject.reason, 'user_question_blocked_to_lead');
    assert.equal(resolvedWithReject.explanation, BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE);

    // 3. session/request_permission with isUserQuestion === true and NO reject option -> cancelled
    const permNoReject = await gate.handleServerRequest('session/request_permission', {
      toolCall: { name: 'ask_question', title: 'ask_question' },
      options: [{ optionId: 'opt_a', name: 'Option A', kind: 'allow_once' }],
    });
    assert.deepEqual(permNoReject, { outcome: { outcome: 'cancelled' } });
    assert.equal(gate.hasPending, false);

    // 4. Regular non-question tool under policy: 'ask' MUST still park as normal
    const bashPromise = gate.handleServerRequest('session/request_permission', {
      toolCall: { title: 'run_command' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    });
    assert.equal(gate.hasPending, true);
    const bashReq = events.at(-1);
    assert.ok(bashReq && bashReq.kind === 'permission_requested');
    assert.equal(bashReq.autoResolved, undefined);
    await gate.respondPermission({ requestId: bashReq.requestId, optionId: 'allow_once' });
    assert.deepEqual(await bashPromise, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.equal(gate.hasPending, false);
  });

  it('auto-cancels elicitation/create and interaction_* under auto_cancel and supports setUserQuestionPolicy', async () => {
    const events: PermissionTurnEventPayload[] = [];
    const gate = new AcpPermissionGate({
      policy: 'auto-allow',
      userQuestionPolicy: 'auto_cancel',
      emitEvent: (ev) => events.push(ev),
    });

    const elicitRes = await gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, SAMPLE_ELICITATION_FORM);
    assert.deepEqual(elicitRes, { action: 'cancel' });
    assert.equal(gate.hasPending, false);
    const elicitResolved = events.at(-1);
    assert.ok(elicitResolved && elicitResolved.kind === 'permission_resolved');
    assert.equal(elicitResolved.outcome, 'cancelled');
    assert.equal(elicitResolved.reason, 'user_question_auto_cancelled');
    assert.equal(elicitResolved.diagnostic?.code, 'permission_cancelled');

    const permRes = await gate.handleServerRequest('session/request_permission', {
      toolCall: { toolCallId: 'interaction_auto', title: 'Confirm?' },
      options: [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }],
    });
    assert.deepEqual(permRes, { outcome: { outcome: 'cancelled' } });
    assert.equal(gate.hasPending, false);

    // Regular tool under auto-allow still auto-allows immediately
    const regularRes = await gate.handleServerRequest('session/request_permission', {
      toolCall: { title: 'write_file' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    assert.deepEqual(regularRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // Switching back to allow parks elicitation again
    gate.setUserQuestionPolicy('allow');
    const parkedPromise = gate.handleServerRequest(ACP_FORM_ELICITATION_METHOD, SAMPLE_ELICITATION_FORM);
    assert.equal(gate.hasPending, true);
    const parkedReq = events.at(-1);
    assert.ok(parkedReq && parkedReq.kind === 'permission_requested');
    await gate.respondPermission({ requestId: parkedReq.requestId, optionId: 'allow', answers: { 'Choose target': 'Staging' } });
    assert.deepEqual(await parkedPromise, { action: 'accept', content: { target: 'staging' } });
  });
});

describe('A-206 Layer B.1: AgySessionHandle, ClaudeSessionHandle, and Broker end-to-end threading', () => {
  it('threads userQuestionPolicy through AgyHarnessAdapter -> AgySessionHandle and keeps it across permissionMode updates', async () => {
    const dir = createTempDir('a206-agy-');
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'worker-agy', harness: 'agy' });
    const mock = createMockAcpFactory();
    const adapter = new AgyHarnessAdapter({ transportFactory: mock.factory });

    const handle = await adapter.openSession({
      sessionId: 'agy-blocked-1',
      artifact,
      cwd: dir,
      permissionPolicy: 'auto-allow',
      userQuestionPolicy: 'block_to_lead',
    });
    cleanupQueue.push(() => handle.close());
    assert.equal(handle.userQuestionPolicy, 'block_to_lead');

    await handle.updateSessionConfig({ permissionMode: 'bypass' });

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    const elicitRes = await mock.sendServerRequest(ACP_FORM_ELICITATION_METHOD, SAMPLE_ELICITATION_FORM);
    assert.deepEqual(elicitRes, { action: 'decline' });
    assert.equal(events.length, 2);
    assert.equal(events[0]?.kind, 'permission_requested');
    if (events[0]?.kind === 'permission_requested') assert.equal(events[0].autoResolved, true);
    assert.equal(events[1]?.kind, 'permission_resolved');
    if (events[1]?.kind === 'permission_resolved') {
      assert.equal(events[1].reason, 'user_question_blocked_to_lead');
      assert.equal(events[1].explanation, BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE);
    }
  });

  it('hard-blocks AskUserQuestion in ClaudeSessionHandle for block_to_lead & auto_cancel while keeping allow & regular tools unchanged', async () => {
    const dir = createTempDir('a206-claude-');
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'worker-cc', harness: 'claude-code' });

    // 1. block_to_lead
    const mockBlocked = createMockClaudeFactory();
    const adapterBlocked = new ClaudeCodeHarnessAdapter({ transportFactory: mockBlocked.factory });
    const blockedHandle = await adapterBlocked.openSession({
      sessionId: 'cc-blocked-1',
      artifact,
      cwd: dir,
      permissionPolicy: 'ask',
      userQuestionPolicy: 'block_to_lead',
    });
    cleanupQueue.push(() => blockedHandle.close());
    assert.equal(blockedHandle.userQuestionPolicy, 'block_to_lead');

    const blockedEvents: NormalizedTurnEvent[] = [];
    blockedHandle.subscribe((ev) => blockedEvents.push(ev));
    mockBlocked.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-blocked',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-1',
        input: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      },
    });

    assert.equal(blockedEvents.length, 3); // turn_started (spontaneous), permission_requested, permission_resolved
    const reqEv = blockedEvents[1];
    const resEv = blockedEvents[2];
    assert.ok(reqEv?.kind === 'permission_requested' && reqEv.autoResolved === true);
    assert.ok(resEv?.kind === 'permission_resolved');
    assert.equal(resEv.outcome, 'cancelled');
    assert.equal(resEv.reason, 'user_question_blocked_to_lead');
    assert.equal(resEv.explanation, BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE);
    assert.deepEqual(mockBlocked.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-ask-blocked',
        response: {
          behavior: 'deny',
          message: BLOCKED_USER_QUESTION_TO_LEAD_MESSAGE,
          toolUseID: 'tu-ask-1',
        },
      },
    });

    // Regular Bash tool under permissionPolicy: 'ask' still parks
    mockBlocked.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-bash-1', input: { command: 'ls' } },
    });
    const bashReq = blockedEvents.at(-1);
    assert.ok(bashReq?.kind === 'permission_requested' && bashReq.autoResolved === undefined);
    await blockedHandle.respondPermission({ requestId: bashReq.requestId, optionId: 'allow' });
    assert.equal((mockBlocked.sentFrames.at(-1) as { response: { response: { behavior: string } } }).response.response.behavior, 'allow');

    // 2. auto_cancel
    const mockAutoCancel = createMockClaudeFactory();
    const adapterAutoCancel = new ClaudeCodeHarnessAdapter({ transportFactory: mockAutoCancel.factory });
    const cancelHandle = await adapterAutoCancel.openSession({
      sessionId: 'cc-autocancel-1',
      artifact,
      cwd: dir,
      permissionPolicy: 'auto-allow',
      userQuestionPolicy: 'auto_cancel',
    });
    cleanupQueue.push(() => cancelHandle.close());
    const cancelEvents: NormalizedTurnEvent[] = [];
    cancelHandle.subscribe((ev) => cancelEvents.push(ev));

    mockAutoCancel.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-cancel',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu-ask-2', input: { question: 'Pick' } },
    });
    const cancelRes = cancelEvents.find((e) => e.kind === 'permission_resolved');
    assert.ok(cancelRes?.kind === 'permission_resolved');
    assert.equal(cancelRes.reason, 'user_question_auto_cancelled');
    assert.deepEqual(mockAutoCancel.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-ask-cancel',
        response: {
          behavior: 'deny',
          message: AUTO_CANCEL_USER_QUESTION_MESSAGE,
          toolUseID: 'tu-ask-2',
        },
      },
    });

    // 3. Default / 'allow' under bypass still parks AskUserQuestion
    const mockAllow = createMockClaudeFactory();
    const adapterAllow = new ClaudeCodeHarnessAdapter({ transportFactory: mockAllow.factory });
    const allowHandle = await adapterAllow.openSession({
      sessionId: 'cc-allow-1',
      artifact,
      cwd: dir,
      permissionMode: 'bypass',
    });
    cleanupQueue.push(() => allowHandle.close());
    assert.equal(allowHandle.userQuestionPolicy, 'allow');
    const allowEvents: NormalizedTurnEvent[] = [];
    allowHandle.subscribe((ev) => allowEvents.push(ev));

    mockAllow.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-allow',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu-ask-3', input: { question: 'Pick' } },
    });
    const parkedAsk = allowEvents.find((e) => e.kind === 'permission_requested');
    assert.ok(parkedAsk?.kind === 'permission_requested');
    assert.equal(parkedAsk.autoResolved, undefined);
    assert.equal(allowEvents.some((e) => e.kind === 'permission_resolved'), false);
  });

  it('threads userQuestionPolicy across BrokerClient -> BrokerServer -> ManagedBrokerSession -> BrokerSessionHandle over IPC', async () => {
    const dir = createTempDir('a206-broker-');
    const stateDir = path.join(dir, 'broker');
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'worker-broker', harness: 'claude-code' });
    const mockClaude = createMockClaudeFactory();
    const claudeAdapter = new ClaudeCodeHarnessAdapter({ transportFactory: mockClaude.factory });

    const server = new SessionRunnerBrokerServer({
      stateDir,
      adapters: { 'claude-code': claudeAdapter },
    });
    cleanupQueue.push(() => server.shutdown({ killSessions: true }));
    const discovery = await server.start();
    const client = await SessionRunnerBrokerClient.connect(discovery);
    cleanupQueue.push(() => client.closeClientOnly());

    const brokerHandle = await client.openSession({
      daemonSessionId: 'broker-a206-1',
      artifact,
      cwd: dir,
      permissionMode: 'bypass',
      userQuestionPolicy: 'block_to_lead',
    });
    assert.equal(brokerHandle.userQuestionPolicy, 'block_to_lead');

    const listed = await client.listSessions();
    assert.equal(listed[0]?.userQuestionPolicy, 'block_to_lead');

    const events: NormalizedTurnEvent[] = [];
    brokerHandle.subscribe((ev) => events.push(ev));
    mockClaude.emitFrame({
      type: 'control_request',
      request_id: 'cli-broker-ask',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu-b1', input: { question: 'Ask?' } },
    });

    await new Promise((r) => setTimeout(r, 30));
    const sessionsAfter = await client.listSessions();
    assert.equal(sessionsAfter[0]?.pendingPermissions.length, 0);
    assert.equal(events.some((e) => e.kind === 'permission_resolved' && e.reason === 'user_question_blocked_to_lead'), true);

    // Direct ManagedBrokerSession check
    const directHandle = await claudeAdapter.openSession({
      daemonSessionId: 'slot-a206-direct',
      artifact,
      cwd: dir,
      userQuestionPolicy: 'auto_cancel',
    });
    const slot = new ManagedBrokerSession({ handle: directHandle, cwd: dir, userQuestionPolicy: 'auto_cancel' });
    cleanupQueue.push(() => slot.close());
    assert.equal(slot.userQuestionPolicy, 'auto_cancel');
    assert.equal(slot.getDescriptor().userQuestionPolicy, 'auto_cancel');
  });
});
