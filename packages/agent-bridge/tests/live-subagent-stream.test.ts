/**
 * Purpose: Unit tests for live Depth 1 and Depth 2+ subagent stream tracking in Claude and AGY harnesses.
 * Context: Verifies parent_tool_use_id isolation, CLI claude detection, nested subagents, and AGY child session routing.
 * Exports/Usage: Run via `node --test packages/agent-bridge/tests/live-subagent-stream.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type CompiledPartnerArtifact,
  type NormalizedTurnEvent,
} from '../src/index.ts';

function makeArtifact(harness: 'claude-code' | 'agy'): CompiledPartnerArtifact {
  return {
    partnerId: 'worker-lead',
    harness,
    compiledFilePath: '/tmp/partner.md',
    compiledSkillsDir: '/tmp/skills',
    subagentSpec: {
      typeName: 'worker-lead',
      description: 'Lead partner',
      systemPrompt: 'Lead prompt',
      model: 'inherit',
      enableWriteTools: true,
      enableMcpTools: true,
    },
    snapshot: {
      partnerId: 'worker-lead',
      harness,
      soulSha256: 'sha-soul',
      allowedNativeTools: ['Read', 'Bash', 'Agent'],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'sha-epoch',
      createdAt: '2026-12-04T00:00:00.000Z',
    },
  };
}

function createMockClaudeFactory(): {
  factory: ClaudeStreamTransportFactory;
  emitFrame: (frame: Record<string, unknown>) => void;
} {
  const listeners = new Set<(frame: Record<string, unknown>) => void>();
  const factory: ClaudeStreamTransportFactory = async () => ({
    async send() {},
    onFrame(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onClose() { return () => {}; },
    async close() {},
  } satisfies ClaudeStreamTransport);
  return {
    factory,
    emitFrame(frame) {
      for (const fn of listeners) fn(frame);
    },
  };
}

function createMockAgyFactory(): {
  factory: AcpTransportFactory;
  emitNotification: (method: string, params: unknown) => void;
  resolvePrompt: (stopReason?: string) => void;
  rejectPrompt: (err?: Error) => void;
} {
  const notifListeners = new Set<(method: string, params: unknown) => void>();
  let promptResolve: ((val: { stopReason?: string }) => void) | undefined;
  let promptReject: ((err: Error) => void) | undefined;
  const factory: AcpTransportFactory = async () => ({
    async request<T>(method: string): Promise<T> {
      if (method === 'initialize') return { protocolVersion: 1 } as T;
      if (method === 'session/new') return { sessionId: 'agy-root-sess' } as T;
      if (method === 'session/prompt') {
        return await new Promise<{ stopReason?: string }>((resolve, reject) => {
          promptResolve = resolve;
          promptReject = reject;
        }) as T;
      }
      return {} as T;
    },
    async notify() {},
    onNotification(fn) { notifListeners.add(fn); return () => notifListeners.delete(fn); },
    onServerRequest() {},
    async close() {},
  } satisfies AcpTransport);
  return {
    factory,
    emitNotification(method, params) { for (const fn of notifListeners) fn(method, params); },
    resolvePrompt(stopReason = 'end_turn') { promptResolve?.({ stopReason }); },
    rejectPrompt(err = new Error('ACP prompt failed')) { promptReject?.(err); },
  };
}

function emitClaudeNestedTurn(emitFrame: (frame: Record<string, unknown>) => void): void {
  emitFrame({ type: 'system', subtype: 'init', session_id: 'claude-ext-1' });
  emitFrame({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_d1', name: 'Agent', input: { subagent_type: 'lo-scout', description: 'Depth 1 scan', prompt: 'Inspect repo' } }],
    },
  });
  emitFrame({ type: 'stream_event', parent_tool_use_id: 'tu_d1', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'D1 thinking ' } } });
  emitFrame({ type: 'stream_event', parent_tool_use_id: 'tu_d1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'D1 stream prose' } } });
  emitFrame({
    type: 'assistant',
    parent_tool_use_id: 'tu_d1',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [
        { type: 'tool_use', id: 'tu_d1_read', name: 'Read', input: { file_path: 'README.md' } },
        { type: 'tool_use', id: 'tu_d2', name: 'Agent', input: { subagent_type: 'lo-worker', description: 'Depth 2 edit' } },
      ],
    },
  });
  emitFrame({ type: 'stream_event', parent_tool_use_id: 'tu_d2', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'D2 working' } } });
  emitFrame({
    type: 'assistant',
    parent_tool_use_id: 'tu_d2',
    message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'tu_d2_grep', name: 'Grep', input: { pattern: 'foo' } }] },
  });
  emitFrame({ type: 'user', parent_tool_use_id: 'tu_d2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_d2_grep', content: 'src/a.ts:1' }] } });
  emitFrame({
    type: 'user',
    parent_tool_use_id: 'tu_d1',
    toolUseResult: { agentId: 'agent-d2-id' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_d2', content: 'Depth 2 finished' }] },
  });
  emitFrame({
    type: 'user',
    toolUseResult: { agentId: 'agent-d1-id' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_d1', content: 'Depth 1 finished' }] },
  });
  emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Root final answer.' } } });
  emitFrame({ type: 'result', subtype: 'success', session_id: 'claude-ext-1' });
}

function emitAgyNestedTurn(emitNotification: (method: string, params: unknown) => void): void {
  emitNotification('session/update', { sessionId: 'unrelated-sess', update: { sessionUpdate: 'agent_message_chunk', text: 'ignored' } });
  emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_sub_1', name: 'invoke_subagent', status: 'running', rawInput: { Role: 'researcher', Prompt: 'Check docs', Model: 'gemini-3-flash' } },
  });
  emitNotification('session/update', { sessionId: 'agy-child-1', update: { sessionUpdate: 'agent_thought_chunk', text: 'Child thought.' } });
  emitNotification('session/update', { sessionId: 'agy-child-1', update: { sessionUpdate: 'agent_message_chunk', text: 'Child output.' } });
  emitNotification('session/update', {
    sessionId: 'agy-child-1',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_sub_2', name: 'invoke_subagent', status: 'running', rawInput: { AgentName: 'deep-verifier', Prompt: 'Verify leaf' } },
  });
  emitNotification('session/update', { sessionId: 'agy-child-2', update: { sessionUpdate: 'agent_message_chunk', text: 'Leaf verified.' } });
  emitNotification('session/update', {
    sessionId: 'agy-child-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_sub_2', status: 'completed', rawOutput: 'Leaf verified.' },
  });
  emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_sub_1', status: 'completed', rawOutput: 'Subagent done' },
  });
  emitNotification('session/update', { sessionId: 'agy-root-sess', update: { sessionUpdate: 'agent_message_chunk', text: 'Root AGY done.' } });
}

test('routes Claude Depth 1 and Depth 2 parent_tool_use_id streams without leaking into root prose', async () => {
  const mock = createMockClaudeFactory();
  const handle = await new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-claude-1', artifact: makeArtifact('claude-code'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const p = handle.sendPrompt({ turnId: 'turn-1', text: 'Go' });
  await new Promise((r) => setTimeout(r, 5));
  emitClaudeNestedTurn(mock.emitFrame);
  await p;

  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.delta).join(''), 'Root final answer.');
  assert.equal(events.filter((e) => e.kind === 'thinking_delta').map((e) => e.delta).join(''), '');
  const latest = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update').pop()?.call;
  assert.equal(latest?.subagent?.depth, 1);
  assert.equal(latest?.subagent?.agentId, 'agent-d1-id');
  assert.equal(latest?.subagent?.thinking, 'D1 thinking ');
  assert.equal(latest?.subagent?.textBuffer, 'D1 stream prose');
  assert.equal(latest?.subagent?.toolCalls?.length, 2);
  const d2 = latest?.subagent?.toolCalls?.[1];
  assert.equal(d2?.subagent?.depth, 2);
  assert.equal(d2?.subagent?.parentToolCallId, 'tu_d1');
  assert.equal(d2?.subagent?.agentId, 'agent-d2-id');
  assert.equal(d2?.subagent?.textBuffer, 'D2 working');
  assert.equal(d2?.subagent?.finalOutput, 'Depth 2 finished');
  assert.equal(d2?.subagent?.toolCalls?.[0]?.output, 'src/a.ts:1');
  await handle.close();
});

test('detects Claude CLI Bash claude --agent / --system-prompt-file and parses JSON result', async () => {
  const mock = createMockClaudeFactory();
  const handle = await new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-claude-cli', artifact: makeArtifact('claude-code'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const p = handle.sendPrompt({ turnId: 'turn-cli', text: 'Run CLI worker' });
  await new Promise((r) => setTimeout(r, 5));
  mock.emitFrame({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_bash_cli', name: 'Bash', input: { command: 'claude -p "audit" --agent lo-worker --model claude-sonnet-4-6 --output-format json' } }] },
  });
  mock.emitFrame({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bash_cli', content: JSON.stringify({ result: 'CLI audit ok', session_id: 'cli-sess-99', is_error: false }) }] },
  });
  mock.emitFrame({ type: 'result', subtype: 'success', session_id: 'claude-root-cli' });
  await p;

  const toolStart = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call' }> => e.kind === 'tool_call');
  assert.equal(toolStart?.call.subagent?.subagentType, 'lo-worker');
  assert.equal(toolStart?.call.subagent?.model, 'claude-sonnet-4-6');
  const toolDone = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update');
  assert.equal(toolDone?.call.subagent?.status, 'completed');
  assert.equal(toolDone?.call.subagent?.agentId, 'cli-sess-99');
  assert.equal(toolDone?.call.subagent?.finalOutput, 'CLI audit ok');
  await handle.close();
});

test('routes AGY child sessionId, nested invoke_subagent, and run_command CLI claude workers', async () => {
  const mock = createMockAgyFactory();
  const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-agy-1', artifact: makeArtifact('agy'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const p = handle.sendPrompt({ turnId: 'turn-agy', text: 'Delegate' });
  await new Promise((r) => setTimeout(r, 5));
  emitAgyNestedTurn(mock.emitNotification);
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_cli_1', name: 'run_command', status: 'running', rawInput: { CommandLine: 'claude -p "review" --system-prompt-file /tmp/lo-gate.md --output-format json' } },
  });
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_cli_1', status: 'completed', rawOutput: JSON.stringify({ result: 'Gate OK', session_id: 'agy-cli-sess' }) },
  });
  mock.resolvePrompt('end_turn');
  await p;

  assert.equal(events.filter((e) => e.kind === 'text_delta').map((e) => e.delta).join(''), 'Root AGY done.');
  const updates = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update');
  const sub1 = updates.filter((u) => u.call.toolCallId === 'agy_sub_1').pop()?.call;
  assert.equal(sub1?.subagent?.agentId, 'agy-child-1');
  assert.equal(sub1?.subagent?.thinking, 'Child thought.');
  assert.equal(sub1?.subagent?.toolCalls?.[0]?.subagent?.depth, 2);
  assert.equal(sub1?.subagent?.toolCalls?.[0]?.subagent?.finalOutput, 'Leaf verified.');

  const cliCall = updates.filter((u) => u.call.toolCallId === 'agy_cli_1').pop()?.call;
  assert.equal(cliCall?.subagent?.harness, 'claude-code');
  assert.equal(cliCall?.subagent?.subagentType, 'lo-gate');
  assert.equal(cliCall?.subagent?.agentId, 'agy-cli-sess');
  assert.equal(cliCall?.subagent?.finalOutput, 'Gate OK');
  await handle.close();
});

test('detects claude --resume <uuid> with <repair_brief> and preserves agentId before/after completion', async () => {
  const mock = createMockAgyFactory();
  const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-agy-resume', artifact: makeArtifact('agy'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const uuid = '0edeeaf0-f352-4d5c-9164-d3918f2ac4c7';
  const resumeCmd = [
    `claude --resume "${uuid}" -p --output-format json <<'EOF'`,
    '<repair_brief>',
    '- ROUND: 1 of 3',
    '- FAILED_CRITERIA: ...',
    '</repair_brief>',
    'EOF',
  ].join('\n');

  const p = handle.sendPrompt({ turnId: 'turn-resume', text: 'Repair' });
  await new Promise((r) => setTimeout(r, 5));
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_resume_1', name: 'run_command', status: 'running', rawInput: { CommandLine: resumeCmd } },
  });
  const startCall = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call' }> => e.kind === 'tool_call')?.call;
  assert.equal(startCall?.subagent?.harness, 'claude-code');
  assert.equal(startCall?.subagent?.subagentType, 'claude-resume');
  assert.equal(startCall?.subagent?.agentId, uuid);
  assert.equal(startCall?.subagent?.description, 'Warm Repair R1');

  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_resume_1', status: 'completed', rawOutput: 'done without json' },
  });
  mock.resolvePrompt('end_turn');
  await p;

  const doneCall = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update').pop()?.call;
  assert.equal(doneCall?.subagent?.status, 'completed');
  assert.equal(doneCall?.subagent?.agentId, uuid);
  assert.equal(doneCall?.subagent?.finalOutput, 'done without json');
  await handle.close();
});

test('extracts <task_brief> objective title and preserves redirect .json path on run_command', async () => {
  const mock = createMockAgyFactory();
  const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-agy-task', artifact: makeArtifact('agy'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const taskCmd = [
    "claude --agent lo-worker -p --output-format json <<'EOF' > /tmp/out.json 2>/tmp/out.err",
    '<task_brief>',
    '- JOB_ID & OBJECTIVE: [worker-backend] Build routes for provider config',
    '- OWNED_PATHS: packages/daemon-server/src/routes.ts',
    '</task_brief>',
    'EOF',
  ].join('\n');

  const p = handle.sendPrompt({ turnId: 'turn-task', text: 'Implement' });
  await new Promise((r) => setTimeout(r, 5));
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_task_1', name: 'run_command', status: 'running', rawInput: { CommandLine: taskCmd } },
  });
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_task_1', status: 'completed', rawOutput: '' },
  });
  mock.resolvePrompt('end_turn');
  await p;

  const startCall = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call' }> => e.kind === 'tool_call')?.call;
  assert.equal(startCall?.subagent?.subagentType, 'lo-worker');
  assert.equal(startCall?.subagent?.description, '[worker-backend] Build routes for provider config');
  assert.equal(startCall?.arguments.redirectOutputPath, '/tmp/out.json');
  assert.equal(startCall?.arguments.CommandLine, taskCmd);

  const doneCall = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update').pop()?.call;
  assert.equal(doneCall?.arguments.redirectOutputPath, '/tmp/out.json');
  assert.equal(doneCall?.arguments.CommandLine, taskCmd);
  await handle.close();
});

test('keeps async invoke_subagent running across empty dispatch ack and settles on parent turn completion', async () => {
  const mock = createMockAgyFactory();
  const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-agy-async-ok', artifact: makeArtifact('agy'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const p = handle.sendPrompt({ turnId: 'turn-async-ok', text: 'Run async worker' });
  await new Promise((r) => setTimeout(r, 5));
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_async_1', name: 'invoke_subagent', status: 'running', rawInput: { Role: 'researcher', Prompt: 'Inspect' } },
  });
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_async_1', status: 'completed', rawOutput: undefined },
  });

  const ackCall = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update').pop()?.call;
  assert.equal(ackCall?.status, 'running');
  assert.equal(ackCall?.subagent?.status, 'running');

  mock.emitNotification('session/update', { sessionId: 'agy-async-child-1', update: { sessionUpdate: 'agent_thought_chunk', text: 'Async thinking.' } });
  mock.emitNotification('session/update', {
    sessionId: 'agy-async-child-1',
    update: { sessionUpdate: 'tool_call', toolCallId: 'async_child_read', name: 'Read', status: 'completed', rawInput: { path: 'a.ts' }, rawOutput: 'file-contents' },
  });
  mock.emitNotification('session/update', { sessionId: 'agy-async-child-1', update: { sessionUpdate: 'agent_message_chunk', text: 'Async answer.' } });

  const midCall = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update').pop()?.call;
  assert.equal(midCall?.status, 'running');
  assert.equal(midCall?.subagent?.status, 'running');
  assert.equal(midCall?.subagent?.agentId, 'agy-async-child-1');
  assert.equal(midCall?.subagent?.thinking, 'Async thinking.');
  assert.equal(midCall?.subagent?.toolCalls?.length, 1);

  mock.resolvePrompt('end_turn');
  await p;

  const finalUpdateIdx = events.map((e, i) => (e.kind === 'tool_call_update' && e.call.toolCallId === 'agy_async_1' ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
  const turnCompletedIdx = events.findIndex((e) => e.kind === 'turn_completed');
  assert.ok(finalUpdateIdx >= 0 && turnCompletedIdx > finalUpdateIdx);

  const finalCall = (events[finalUpdateIdx] as Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }>).call;
  assert.equal(finalCall.status, 'completed');
  assert.equal(finalCall.subagent?.status, 'completed');
  assert.equal(typeof finalCall.subagent?.durationMs, 'number');
  assert.equal(finalCall.subagent?.finalOutput, 'Async answer.');
  await handle.close();
});

test('binds dispatch receipt conversationId, keeps running, and settles to failed before turn_error', async () => {
  const mock = createMockAgyFactory();
  const handle = await new AgyHarnessAdapter({ transportFactory: mock.factory }).openSession({ sessionId: 's-agy-async-fail', artifact: makeArtifact('agy'), cwd: '/tmp' });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const p = handle.sendPrompt({ turnId: 'turn-async-fail', text: 'Run async receipt' });
  await new Promise((r) => setTimeout(r, 5));
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call', toolCallId: 'agy_receipt_1', name: 'invoke_subagent', status: 'running', rawInput: { Role: 'worker', Prompt: 'Do work' } },
  });
  mock.emitNotification('session/update', {
    sessionId: 'agy-root-sess',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy_receipt_1', status: 'completed', rawOutput: { conversationId: 'agy-async-receipt', status: 'dispatched' } },
  });

  const ackCall = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update').pop()?.call;
  assert.equal(ackCall?.status, 'running');
  assert.equal(ackCall?.subagent?.status, 'running');
  assert.equal(ackCall?.subagent?.agentId, 'agy-async-receipt');

  mock.emitNotification('session/update', { sessionId: 'agy-async-receipt', update: { sessionUpdate: 'agent_thought_chunk', text: 'Working...' } });
  mock.emitNotification('session/update', {
    sessionId: 'agy-async-receipt',
    update: { sessionUpdate: 'tool_call', toolCallId: 'receipt_child_grep', name: 'Grep', status: 'completed', rawInput: { pattern: 'x' }, rawOutput: 'match' },
  });
  mock.emitNotification('session/update', { sessionId: 'agy-async-receipt', update: { sessionUpdate: 'agent_message_chunk', text: 'Partial output' } });

  mock.rejectPrompt(new Error('Parent prompt failed'));
  await assert.rejects(p, /Parent prompt failed/);

  const finalUpdateIdx = events.map((e, i) => (e.kind === 'tool_call_update' && e.call.toolCallId === 'agy_receipt_1' ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
  const turnErrorIdx = events.findIndex((e) => e.kind === 'turn_error');
  assert.ok(finalUpdateIdx >= 0 && turnErrorIdx > finalUpdateIdx);

  const finalCall = (events[finalUpdateIdx] as Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }>).call;
  assert.equal(finalCall.status, 'failed');
  assert.equal(finalCall.subagent?.status, 'failed');
  assert.equal(typeof finalCall.subagent?.durationMs, 'number');
  assert.equal(finalCall.subagent?.toolCalls?.length, 1);
  assert.equal(finalCall.subagent?.finalOutput, 'Partial output');
  await handle.close();
});

test('Claude Code emits immediate tool_call on stream content_block_start and enriches via tool_call_update without duplication', async () => {
  const mock = createMockClaudeFactory();
  const handle = await new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory }).openSession({
    sessionId: 's-claude-early-tool',
    artifact: makeArtifact('claude-code'),
    cwd: '/tmp',
  });
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe((ev) => events.push(ev));

  const p = handle.sendPrompt({ turnId: 'turn-early-1', text: 'Edit files and delegate' });
  await new Promise((r) => setTimeout(r, 5));

  mock.emitFrame({ type: 'system', subtype: 'init', session_id: 'claude-early-ext' });

  // 1. Root Edit tool starts streaming via content_block_start BEFORE assistant frame completes.
  mock.emitFrame({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_edit_1', name: 'Edit', input: {} } },
  });
  const firstEditEvent = events.find((e) => e.kind === 'tool_call' && e.call.toolCallId === 'tu_edit_1');
  assert.ok(firstEditEvent && firstEditEvent.kind === 'tool_call');
  assert.equal(firstEditEvent.call.status, 'running');
  assert.equal(firstEditEvent.call.toolName, 'Edit');
  assert.deepEqual(firstEditEvent.call.arguments, {});

  // 2. Complete assistant frame arrives later with full file_path -> emits tool_call_update, NOT duplicate tool_call.
  mock.emitFrame({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_edit_1', name: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'x', new_string: 'y' } }],
    },
  });
  assert.equal(events.filter((e) => e.kind === 'tool_call' && e.call.toolCallId === 'tu_edit_1').length, 1);
  const editUpdates = events.filter(
    (e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update' && e.call.toolCallId === 'tu_edit_1',
  );
  assert.equal(editUpdates.length, 1);
  assert.equal(editUpdates[0]?.call.arguments.file_path, '/repo/a.ts');

  // 3. Root Agent subagent starts via content_block_start, gets enriched on assistant, and child tool starts via content_block_start.
  mock.emitFrame({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_agent_1', name: 'Agent', input: {} } },
  });
  mock.emitFrame({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_agent_1', name: 'Agent', input: { subagent_type: 'lo-scout', description: 'Check status' } }],
    },
  });
  mock.emitFrame({
    type: 'stream_event',
    parent_tool_use_id: 'tu_agent_1',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_child_bash', name: 'Bash', input: {} } },
  });
  mock.emitFrame({
    type: 'assistant',
    parent_tool_use_id: 'tu_agent_1',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_child_bash', name: 'Bash', input: { command: 'rg -n foo', description: 'Search foo usages' } }],
    },
  });
  // 4. tool_progress for an unseen root tool_use_id surfaces it immediately without waiting for assistant.
  mock.emitFrame({ type: 'tool_progress', tool_use_id: 'tu_prog_1', tool_name: 'Bash', elapsed_time_seconds: 2.1 });

  const agentSnapshots = events.filter(
    (e): e is Extract<NormalizedTurnEvent, { kind: 'tool_call_update' }> => e.kind === 'tool_call_update' && e.call.toolCallId === 'tu_agent_1',
  );
  const latestAgent = agentSnapshots.at(-1)?.call;
  assert.equal(latestAgent?.subagent?.subagentType, 'lo-scout');
  assert.equal(latestAgent?.subagent?.description, 'Check status');
  assert.equal(latestAgent?.subagent?.toolCalls?.length, 1, 'child tool must not duplicate across content_block_start + assistant');
  assert.equal(latestAgent?.subagent?.toolCalls?.[0]?.arguments.command, 'rg -n foo');
  assert.equal(latestAgent?.subagent?.toolCalls?.[0]?.summary, 'Search foo usages');

  const progCall = events.find((e) => e.kind === 'tool_call' && e.call.toolCallId === 'tu_prog_1');
  assert.ok(progCall && progCall.kind === 'tool_call');
  assert.equal(progCall.call.status, 'running');

  mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, result: 'Done' });
  await p;
  await handle.close();
});

