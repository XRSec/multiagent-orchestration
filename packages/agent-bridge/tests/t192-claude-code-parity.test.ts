/**
 * Purpose: Unit tests for Track T192 Lane A Claude Code parity fixes in @multiagent/agent-bridge.
 * Context: Covers compiler roster/binding split-brain removal, inherit fallback, steer turn-settlement, and progress/final text tagging.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/t192-claude-code-parity.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ClaudeCodeHarnessAdapter,
  ClaudeCodePartnerCompiler,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  PromptBuildGenerationCache,
  buildHarnessSubagentBindingBlock,
  compilePartitionedSystemPrompt,
  createDefaultBuiltInArtifact,
  loadPartnerSourceBundle,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
  type NormalizedTurnEvent,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) {
      try { await task(); } catch { /* ignore cleanup error */ }
    }
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePartnerBundle(rootDir: string, manifest: Record<string, unknown>, soul = '# Partner\nReady.\n'): string {
  const partnerDir = path.join(rootDir, String(manifest.id));
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), soul, 'utf8');
  fs.writeFileSync(path.join(partnerDir, 'mcp.json'), JSON.stringify({ servers: {} }), 'utf8');
  return partnerDir;
}

function createFakeClaudeTransport() {
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<(info: ClaudeTransportCloseInfo) => void>();
  let failSend = false;

  const factory: ClaudeStreamTransportFactory = async () => {
    const transport: ClaudeStreamTransport = {
      pid: 51920,
      async send(frame) {
        if (failSend) throw new Error('stdin broken pipe');
        sentFrames.push(frame);
      },
      onFrame(handler) {
        frameListeners.add(handler);
        return () => frameListeners.delete(handler);
      },
      onClose(handler) {
        closeListeners.add(handler);
        return () => closeListeners.delete(handler);
      },
      async close() {},
    };
    return transport;
  };

  return {
    sentFrames,
    factory,
    setFailSend: (value: boolean) => { failSend = value; },
    emitFrame: (frame: Record<string, unknown>) => {
      for (const listener of [...frameListeners]) listener(frame);
    },
  };
}

function createNoopMcpManager() {
  const bucket = new McpToolResultBucket();
  return new DefaultMcpLifecycleManager({
    onMcpToolResult: (entry) => bucket.record(entry),
  });
}

describe('T192 Lane A: Claude Code compiler roster binding & inherit default', () => {
  it('emits only allowlisted delegates in claude-code binding block and invalidates builtGen on changes', async () => {
    const block = buildHarnessSubagentBindingBlock('claude-code', [' lead-code ', 'lead-code', '  ']);
    assert.match(block, /<harness_subagent_binding harness="claude-code">/);
    assert.match(block, /`subagent_type: "lead-code"`/);
    assert.doesNotMatch(block, /lo-scout|lo-worker|lo-implementer|lo-verifier|lo-gate|lo-integrator|lo-investigator/);

    const fallbackBlock = buildHarnessSubagentBindingBlock('claude-code', []);
    assert.doesNotMatch(fallbackBlock, /lo-scout|lo-implementer/);

    const cache = new PromptBuildGenerationCache();
    const baseInput = {
      soulMarkdown: '# Lead\nCoordinate.\n',
      resolvedSkills: [],
      harness: 'claude-code' as const,
      allowedNativeTools: ['Read', 'Agent'],
      generationCache: cache,
    };
    const r1 = await compilePartitionedSystemPrompt({ ...baseInput, delegatesTo: ['lead-code'] });
    const r2 = await compilePartitionedSystemPrompt({ ...baseInput, delegatesTo: ['lead-code', 'lo-verifier'] });
    const r3 = await compilePartitionedSystemPrompt({ ...baseInput, delegatesTo: [' lead-code ', 'lead-code'] });
    assert.notEqual(r1.builtGen, r2.builtGen);
    assert.equal(r1.builtGen, r3.builtGen);
    assert.equal(r3.cacheHit, true);
  });

  it('compiles lead-orchestrator with delegatesTo: ["lead-code"] and defaults unconfigured lo-* roles to inherit', async () => {
    const sandbox = createTempDir('mbot-t192-compile-');
    const partnersDir = path.join(sandbox, 'partners');
    const leadDir = writePartnerBundle(partnersDir, {
      id: 'lead-orchestrator',
      name: 'Lead Orchestrator',
      description: 'Delegates to lead-code',
      modelTier: 'pro',
      delegatesTo: ['lead-code'],
      nativeTools: ['read_file', 'invoke_subagent', 'send_message'],
      skills: [],
      mcpServers: [],
    });
    const leadCodeDir = writePartnerBundle(partnersDir, {
      id: 'lead-code',
      name: 'Lead Code',
      description: 'Implementation worker',
      modelTier: 'flash',
      nativeTools: ['read_file', 'edit_file', 'run_command'],
      skills: [],
      mcpServers: [],
    });
    const leadCodeBundle = await loadPartnerSourceBundle(leadCodeDir);

    const compiler = new ClaudeCodePartnerCompiler();
    const artifact = await compiler.compile({
      partnerDir: leadDir,
      workspaceRoot: sandbox,
      peerPartnerBundles: [leadCodeBundle],
    });
    const md = fs.readFileSync(artifact.compiledFilePath, 'utf8');
    const promptMd = fs.readFileSync(artifact.systemPromptFile!, 'utf8');
    const roster = JSON.parse(fs.readFileSync(artifact.agentsRosterFile!, 'utf8')) as Record<string, { model: string }>;

    assert.deepEqual(Object.keys(roster), ['lead-code']);
    assert.match(md, /`subagent_type: "lead-code"`/);
    assert.match(promptMd, /`subagent_type: "lead-code"`/);
    assert.doesNotMatch(md, /lo-scout|lo-worker|lo-implementer/);
    assert.doesNotMatch(promptMd, /lo-scout|lo-worker|lo-implementer/);

    // Also verify unrestricted orchestrator defaults all lo-* roles to inherit (never dead 'fable').
    const openLeadDir = writePartnerBundle(partnersDir, {
      id: 'open-orchestrator',
      name: 'Open Orchestrator',
      description: 'Unrestricted built-in roles',
      modelTier: 'pro',
      nativeTools: ['read_file', 'invoke_subagent'],
      skills: [],
      mcpServers: [],
    });
    const openArtifact = await compiler.compile({
      partnerDir: openLeadDir,
      workspaceRoot: sandbox,
      defaultPassiveModels: { agy: 'inherit', 'claude-code': 'inherit' },
    });
    const openRoster = JSON.parse(fs.readFileSync(openArtifact.agentsRosterFile!, 'utf8')) as Record<string, { model: string }>;
    for (const [role, entry] of Object.entries(openRoster)) {
      assert.equal(entry.model, 'inherit', `Expected ${role} to default to inherit`);
      assert.notEqual(entry.model, 'fable');
    }
  });
});

describe('T192 Lane A: Claude steer settlement deadlock & stale result guards', () => {
  it('settles on a single result frame after multiple steers and ignores stale/post-close result frames', async () => {
    const cwd = createTempDir('mbot-t192-steer-');
    const mock = createFakeClaudeTransport();
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const handle = await adapter.openSession({ sessionId: 't192-s1', artifact, cwd, useDefaultAgent: true });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    const turnPromise = handle.sendPrompt({ turnId: 'turn-1', text: 'Initial' });
    assert.deepEqual(await handle.steer({ text: 'Steer 1' }), { outcome: 'injected' });
    assert.deepEqual(await handle.steer({ text: 'Steer 2' }), { outcome: 'injected' });

    // Failed steer write must NOT corrupt #pendingPromptCount either.
    mock.setFailSend(true);
    assert.deepEqual(await handle.steer({ text: 'Steer failed' }), { outcome: 'fallback_queued', reason: 'STEER_UNSUPPORTED' });
    mock.setFailSend(false);

    // Single CLI result settles cleanly.
    mock.emitFrame({ type: 'result', uuid: 'result-1', subtype: 'success', session_id: 'ext-1', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;
    assert.equal(handle.getState().state, 'idle');
    assert.equal(handle.externalSessionId, 'ext-1');
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);

    // Late duplicate success & error result frames must be ignored completely.
    mock.emitFrame({ type: 'result', subtype: 'success', session_id: 'ext-stale', is_error: false, stop_reason: 'end_turn' });
    mock.emitFrame({ type: 'result', subtype: 'error_during_execution', session_id: 'ext-stale-2', is_error: true, result: 'late boom' });
    assert.equal(handle.getState().state, 'idle');
    assert.equal(handle.externalSessionId, 'ext-1');
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);
    assert.equal(events.filter((e) => e.kind === 'turn_error').length, 0);

    // Close during active turn -> late result frame must be ignored.
    const turn2 = handle.sendPrompt({ turnId: 'turn-2', text: 'Aborted by close' });
    mock.emitFrame({ type: 'result', uuid: 'result-1', is_error: false });
    mock.emitFrame({ type: 'result', turn_id: 'turn-1', is_error: true });
    assert.equal(handle.getState().activeTurnId, 'turn-2');
    await handle.close();
    await turn2;
    mock.emitFrame({ type: 'result', subtype: 'success', session_id: 'ext-closed', is_error: false, stop_reason: 'end_turn' });
    assert.equal(handle.getState().state, 'closed');
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);
  });
});

describe('T192 Lane A: pre-tool progress text vs final reply tagging', () => {
  it('segments streamed text across tool calls and attaches lossless progressText + finalText on turn_completed', async () => {
    const cwd = createTempDir('mbot-t192-stream-seg-');
    const mock = createFakeClaudeTransport();
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const handle = await adapter.openSession({ sessionId: 't192-seg-1', artifact, cwd, useDefaultAgent: true });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    const turnPromise = handle.sendPrompt({ turnId: 'turn-seg-1', text: 'Inspect and fix' });
    mock.emitFrame({ type: 'stream_event', event: { type: 'message_start' } });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Inspecting files. ' } } });
    mock.emitFrame({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Inspecting files. ' },
          { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.ts' } },
        ],
      },
    });
    mock.emitFrame({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] },
    });

    // Subagent text must NOT pollute root progressText / finalText.
    mock.emitFrame({
      type: 'stream_event',
      parent_tool_use_id: 'tu-1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'CHILD_SECRET' } },
    });

    mock.emitFrame({ type: 'stream_event', event: { type: 'message_start' } });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Running checks. ' } } });
    mock.emitFrame({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'npm test' } }] },
    });
    mock.emitFrame({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'pass', is_error: false }] },
    });
    mock.emitFrame({ type: 'stream_event', event: { type: 'message_start' } });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'All checks passed.' } } });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await turnPromise;

    const deltas = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'text_delta' }> => e.kind === 'text_delta');
    assert.deepEqual(deltas.map((d) => ({ delta: d.delta, segmentIndex: d.segmentIndex })), [
      { delta: 'Inspecting files. ', segmentIndex: 0 },
      { delta: 'Running checks. ', segmentIndex: 1 },
      { delta: 'All checks passed.', segmentIndex: 2 },
    ]);

    const completed = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed');
    assert.ok(completed);
    assert.equal(completed.progressText, 'Inspecting files. Running checks. ');
    assert.equal(completed.finalText, 'All checks passed.');
    assert.equal(`${completed.progressText}${completed.finalText}`, deltas.map((d) => d.delta).join(''));
  });

  it('tags non-streamed assistant text before tool_use as textPhase="progress" and omits progress fields when no tools run', async () => {
    const cwd = createTempDir('mbot-t192-nostream-');
    const mock = createFakeClaudeTransport();
    const adapter = new ClaudeCodeHarnessAdapter({
      transportFactory: mock.factory,
      mcpLifecycleManager: createNoopMcpManager(),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
    const handle = await adapter.openSession({ sessionId: 't192-ns-1', artifact, cwd, useDefaultAgent: true });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((ev) => events.push(ev));

    // Turn 1: non-streamed assistant with text + tool_use, then final answer text.
    const t1 = handle.sendPrompt({ turnId: 't1', text: 'Run read' });
    mock.emitFrame({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Reading now.' },
          { type: 'tool_use', id: 'tu-ns-1', name: 'Read', input: { file_path: 'b.ts' } },
        ],
      },
    });
    mock.emitFrame({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Done reading.' }] },
    });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await t1;

    const t1Deltas = events.filter((e): e is Extract<NormalizedTurnEvent, { kind: 'text_delta' }> => e.kind === 'text_delta' && e.turnId === 't1');
    assert.equal(t1Deltas[0]?.textPhase, 'progress');
    assert.equal(t1Deltas[0]?.segmentIndex, 0);
    assert.equal(t1Deltas[1]?.textPhase, undefined);
    assert.equal(t1Deltas[1]?.segmentIndex, 1);

    const t1Done = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed' && e.turnId === 't1');
    assert.equal(t1Done?.progressText, 'Reading now.');
    assert.equal(t1Done?.finalText, 'Done reading.');

    // Turn 2: plain reply with no tool calls -> progressText and finalText omitted.
    const t2 = handle.sendPrompt({ turnId: 't2', text: 'Hi' });
    mock.emitFrame({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Hello!' }] },
    });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await t2;

    const t2Done = events.find((e): e is Extract<NormalizedTurnEvent, { kind: 'turn_completed' }> => e.kind === 'turn_completed' && e.turnId === 't2');
    assert.equal(t2Done?.progressText, undefined);
    assert.equal(t2Done?.finalText, undefined);
  });
});

async function timedClaudeSession() {
  const mock = createFakeClaudeTransport();
  const adapter = new ClaudeCodeHarnessAdapter({
    transportFactory: mock.factory, mcpLifecycleManager: createNoopMcpManager(), defaultPermissionPolicy: 'ask',
    turnStallMs: 100, turnStallSliceMs: 25, turnStallSuspendGapMs: 15,
  });
  const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
  const handle = await adapter.openSession({ artifact, cwd: createTempDir('cc-background-'), permissionPolicy: 'ask' });
  cleanupQueue.push(() => handle.close());
  const events: NormalizedTurnEvent[] = [];
  handle.subscribe(event => events.push(event));
  return { handle, mock, events };
}

describe('Claude asynchronous turns and active-time watchdog', () => {
  it('settles spontaneous stream and assistant turns exactly once without orphan or child wakeups', async () => {
    const { handle, mock, events } = await timedClaudeSession();
    const user = handle.sendPrompt({ text: 'start' });
    mock.emitFrame({ type: 'result', uuid: 'first' });
    await user;
    events.length = 0;
    const delta = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ready' } } };
    mock.emitFrame({ ...delta, parent_tool_use_id: 'child' });
    mock.emitFrame({ type: 'result', uuid: 'orphan' });
    assert.equal(events.length, 0);
    mock.emitFrame({ type: 'stream_event', event: { type: 'message_start' } });
    mock.emitFrame(delta);
    mock.emitFrame({ type: 'result', uuid: 'first' });
    assert.equal(handle.getState().state, 'running');
    mock.emitFrame({ type: 'result', uuid: 'notice' });
    mock.emitFrame({ type: 'result', uuid: 'late' });
    assert.deepEqual(events.map(e => e.kind), ['turn_started', 'text_delta', 'turn_completed']);
    assert.match(events[0].turnId, /^bg-/);
    assert.equal(new Set(events.map(e => e.turnId)).size, 1);
    assert.equal(handle.getState().state, 'idle');
    mock.emitFrame({ type: 'assistant', message: { content: [{ type: 'text', text: 'second' }] } });
    mock.emitFrame({ type: 'result' });
    assert.notEqual(events[3].turnId, events[0].turnId);
    assert.equal(events.at(-1)?.kind, 'turn_completed');
  });

  it('resets silence on provider activity, interrupts on timeout and ignores late results', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const { handle, mock, events } = await timedClaudeSession();
    const done = assert.rejects(handle.sendPrompt({ text: 'test' }), { code: 'TURN_STALLED' });
    const tick = () => t.mock.timers.tick(25);
    tick(); tick(); tick();
    mock.emitFrame({ type: 'stream_event', event: { type: 'message_start' } });
    tick(); tick(); tick();
    assert.equal(handle.getState().state, 'running');
    tick();
    await done;
    assert.equal(handle.getState().activeTurnId, undefined);
    assert.deepEqual(mock.sentFrames.at(-1)?.request, { subtype: 'interrupt' });
    mock.emitFrame({ type: 'result' });
    assert.equal(events.filter(e => e.kind === 'turn_error' && e.code === 'TURN_STALLED').length, 1);
    assert.equal(events.some(e => e.kind === 'turn_completed'), false);
  });

  it('suspends an unsolicited permission turn until the human responds and stops after completion', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const { handle, mock, events } = await timedClaudeSession();
    mock.emitFrame({ type: 'control_request', request_id: 'gate', request: { subtype: 'can_use_tool', tool_name: 'Read', input: {} } });
    for (let i = 0; i < 10; i++) t.mock.timers.tick(25);
    assert.equal(handle.getState().state, 'running');
    await handle.respondPermission({ requestId: 'gate', optionId: 'allow' });
    t.mock.timers.tick(5000);
    mock.emitFrame({ type: 'result' });
    for (let i = 0; i < 6; i++) t.mock.timers.tick(25);
    assert.equal(events.at(-1)?.kind, 'turn_completed');
    assert.equal(handle.getState().state, 'idle');
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'checking' } } });
    for (let i = 0; i < 4; i++) t.mock.timers.tick(25);
    assert.equal(events.at(-1)?.kind, 'turn_error');
  });
});

it('reserves a distinct external session ID for a daemon-requested Claude fork before the first CLI frame', async () => {
  const mock = createFakeClaudeTransport();
  let args: readonly string[] = [];
  const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: spec => { args = spec.args; return mock.factory(spec); } });
  const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
  const id = '072892bb-24e7-4c70-9d06-1c320f590407';
  const handle = await adapter.openSession({ artifact, cwd: createTempDir('cc-fork-'),
    resumeExternalSessionId: 'source', forkSession: true, forkExternalSessionId: id });
  cleanupQueue.push(() => handle.close());
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 5),
    ['--resume', 'source', '--fork-session', '--session-id', id]);
  assert.equal(handle.externalSessionId, id);
});

describe('Claude turn_id wire reconciliation and idle control_request gating', () => {
  it('settles sendPrompt when result carries a CLI/proxy-originated turn_id distinct from local turnId', async () => {
    const { handle, mock, events } = await timedClaudeSession();
    const t1 = handle.sendPrompt({ turnId: 'local-turn-1', text: 'hello' });
    mock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world' } } });
    mock.emitFrame({ type: 'result', turn_id: 'cli-wire-turn-99', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await t1;

    assert.equal(handle.getState().state, 'idle');
    const completed = events.filter((e) => e.kind === 'turn_completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.turnId, 'local-turn-1');

    // Late duplicate carrying the retired CLI turn_id must be rejected during a subsequent turn.
    const t2 = handle.sendPrompt({ turnId: 'local-turn-2', text: 'next' });
    mock.emitFrame({ type: 'result', turn_id: 'cli-wire-turn-99', is_error: true, result: 'late stale error' });
    assert.equal(handle.getState().state, 'running');
    assert.equal(handle.getState().activeTurnId, 'local-turn-2');
    mock.emitFrame({ type: 'result', turnId: 'cli-wire-turn-100', subtype: 'success', is_error: false });
    await t2;
    assert.equal(handle.getState().state, 'idle');
    assert.equal(events.filter((e) => e.kind === 'turn_error').length, 0);
  });

  it('rejects retired turn_ids and results conflicting with observed wireTurnId while accepting matching wireTurnId', async () => {
    const { handle, mock, events } = await timedClaudeSession();
    const t1 = handle.sendPrompt({ turnId: 'turn-1', text: 'first' });
    mock.emitFrame({ type: 'assistant', turn_id: 'wire-1', message: { content: [{ type: 'text', text: 'one' }] } });
    mock.emitFrame({ type: 'result', turn_id: 'wire-1', is_error: false });
    await t1;

    const t2 = handle.sendPrompt({ turnId: 'turn-2', text: 'second' });
    // Retired local and retired wire turn_ids are rejected before any wireTurnId is observed on turn-2.
    mock.emitFrame({ type: 'result', turn_id: 'turn-1', is_error: true });
    mock.emitFrame({ type: 'result', turn_id: 'wire-1', is_error: true });
    assert.equal(handle.getState().activeTurnId, 'turn-2');

    // Child subagent frames must not capture wireTurnId for the root turn.
    mock.emitFrame({
      type: 'stream_event',
      parent_tool_use_id: 'sub-1',
      turn_id: 'child-wire-id',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'child' } },
    });

    // Root stream_event captures wireTurnId for turn-2.
    mock.emitFrame({
      type: 'stream_event',
      turn_id: 'wire-2',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'two' } },
    });
    // Conflicting wire turn_id on result is rejected.
    mock.emitFrame({ type: 'result', turn_id: 'wire-conflict', is_error: true });
    assert.equal(handle.getState().state, 'running');
    assert.equal(handle.getState().activeTurnId, 'turn-2');

    // Matching observed wireTurnId settles cleanly.
    mock.emitFrame({ type: 'result', turn_id: 'wire-2', is_error: false });
    await t2;
    assert.equal(handle.getState().state, 'idle');
    assert.equal(events.filter((e) => e.kind === 'turn_error').length, 0);
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 2);
  });

  it('ignores non-can_use_tool control_request while idle and still opens bg turn for can_use_tool', async () => {
    const { handle, mock, events } = await timedClaudeSession();
    assert.equal(handle.getState().state, 'idle');

    mock.emitFrame({
      type: 'control_request',
      request_id: 'hook-1',
      request: { subtype: 'hook_callback', callback_id: 'cb-1' },
    });
    assert.equal(handle.getState().state, 'idle');
    assert.equal(handle.getState().activeTurnId, undefined);
    assert.equal(events.length, 0);

    mock.emitFrame({
      type: 'control_request',
      request_id: 'perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'README.md' } },
    });
    assert.equal(handle.getState().state, 'running');
    assert.match(handle.getState().activeTurnId ?? '', /^bg-/);

    await handle.respondPermission({ requestId: 'perm-1', optionId: 'allow' });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false });
    assert.equal(handle.getState().state, 'idle');
    assert.equal(events.filter((e) => e.kind === 'turn_started').length, 1);
    assert.equal(events.filter((e) => e.kind === 'turn_completed').length, 1);
  });
});
