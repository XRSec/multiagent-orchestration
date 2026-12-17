/**
 * Purpose: Unit tests for T181-CLAUDE host-layer bypass auto-allow and uninterrupted AskUserQuestion handling.
 * Context: Verifies Claude CLI spawn args keep --permission-prompt-tool=stdio active while ClaudeSessionHandle auto-allows regular tools and parks AskUserQuestion.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t181-claude-host-bypass-ask-question.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ClaudeCodeHarnessAdapter,
  ClaudeCodePartnerCompiler,
  buildClaudeCodeSpawnArgs,
  mapPermissionModeToClaudeWire,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type NormalizedTurnEvent,
} from '../src/index.ts';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..', '..', '..');
const REAL_PARTNER_DIR = path.join(REPO_ROOT, 'partners', 'research-auditor');
const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

function createTempSandbox(): { partnerDir: string; workspaceRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t181-claude-'));
  cleanupQueue.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const partnerDir = path.join(root, 'research-auditor');
  const workspaceRoot = path.join(root, 'workspace');
  fs.cpSync(REAL_PARTNER_DIR, partnerDir, { recursive: true });
  fs.writeFileSync(path.join(partnerDir, 'mcp.json'), JSON.stringify({ servers: {} }, null, 2), 'utf8');
  const manifestPath = path.join(partnerDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.mcpServers = [];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { partnerDir, workspaceRoot };
}

function readArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function createMockClaudeFactory() {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    return {
      async send(frame) { sentFrames.push(frame); },
      onFrame(handler) { frameListeners.add(handler); return () => frameListeners.delete(handler); },
      onClose() { return () => {}; },
      async close() {},
    } satisfies ClaudeStreamTransport;
  };
  return {
    spawnSpecs,
    sentFrames,
    factory,
    emitFrame: (frame: Record<string, unknown>) => { for (const h of [...frameListeners]) h(frame); },
  };
}

describe('T181-CLAUDE: Host-layer bypass auto-allow for uninterrupted AskUserQuestion', () => {
  it('maps bypass to default on the Claude wire and preserves --permission-prompt-tool=stdio without bypass flags', () => {
    assert.equal(mapPermissionModeToClaudeWire('default'), 'default');
    assert.equal(mapPermissionModeToClaudeWire('accept-edits'), 'acceptEdits');
    assert.equal(mapPermissionModeToClaudeWire('auto'), 'auto');
    assert.equal(mapPermissionModeToClaudeWire('bypass'), 'default');

    const args = buildClaudeCodeSpawnArgs({
      useDefaultAgent: true,
      permissionMode: 'bypass',
    });
    assert.equal(readArgValue(args, '--permission-mode'), 'default');
    assert.ok(args.includes('--permission-prompt-tool=stdio'));
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    assert.equal(args.includes('bypassPermissions'), false);
  });

  it('sends set_permission_mode=default and activates host auto-allow when switching to bypass at runtime', async () => {
    const { partnerDir, workspaceRoot } = createTempSandbox();
    const artifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });

    const handle = await adapter.openSession({
      sessionId: 't181-runtime-bypass',
      artifact,
      cwd: workspaceRoot,
      permissionMode: 'default',
    });
    cleanupQueue.push(() => handle.close());

    await handle.updateSessionConfig({ permissionMode: 'bypass' });
    assert.deepEqual((mock.sentFrames.at(-1) as { request: unknown }).request, {
      subtype: 'set_permission_mode',
      mode: 'default',
    });

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-runtime',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls -la' }, tool_use_id: 'tu-bash-rt' },
    });

    const reqEv = events.find((e) => e.kind === 'permission_requested');
    assert.ok(reqEv && reqEv.kind === 'permission_requested');
    assert.equal(reqEv.autoResolved, true);
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-bash-runtime',
        response: { behavior: 'allow', updatedInput: { command: 'ls -la' }, toolUseID: 'tu-bash-rt' },
      },
    });
  });

  it('auto-allows Bash/Edit immediately under bypass while parking multi-question AskUserQuestion and resuming the same turn', async () => {
    const { partnerDir, workspaceRoot } = createTempSandbox();
    const artifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });

    const handle = await adapter.openSession({
      sessionId: 't181-bypass-turn',
      artifact,
      cwd: workspaceRoot,
      permissionMode: 'bypass',
    });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    let turnSettled = false;
    const turnPromise = handle.sendPrompt({ turnId: 'turn-t181', text: 'Inspect and configure project' }).then((r) => {
      turnSettled = true;
      return r;
    });

    mock.emitFrame({ type: 'system', subtype: 'init', session_id: 'cc-t181-1' });
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-bash-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' }, tool_use_id: 'tu-bash-1' },
    });
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-edit-1',
      request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'src/index.ts' }, tool_use_id: 'tu-edit-1' },
    });

    const autoReqEvents = events.filter((e) => e.kind === 'permission_requested');
    assert.equal(autoReqEvents.length, 2);
    for (const ev of autoReqEvents) {
      assert.equal(ev.kind === 'permission_requested' && ev.autoResolved, true);
    }
    assert.equal(mock.sentFrames.length, 3); // 1 user prompt + 2 auto-allow control_response frames
    assert.deepEqual(mock.sentFrames[1], {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-bash-1',
        response: { behavior: 'allow', updatedInput: { command: 'git status' }, toolUseID: 'tu-bash-1' },
      },
    });
    assert.deepEqual(mock.sentFrames[2], {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-edit-1',
        response: { behavior: 'allow', updatedInput: { file_path: 'src/index.ts' }, toolUseID: 'tu-edit-1' },
      },
    });

    const askInput = {
      questions: [
        {
          question: 'Which database engine should we use?',
          header: 'Database',
          options: [
            { label: 'PostgreSQL', description: 'Primary production DB' },
            { label: 'SQLite', description: 'Local file DB' },
          ],
        },
        {
          question: 'Which deployment targets?',
          header: 'Targets',
          multiSelect: true,
          options: [{ label: 'Staging' }, { label: 'Production' }],
        },
      ],
    };
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: askInput,
        tool_use_id: 'tu-ask-1',
      },
    });

    // AskUserQuestion must park (no control_response sent yet)
    assert.equal(mock.sentFrames.length, 3);
    assert.equal(turnSettled, false);
    assert.equal(handle.getState().state, 'running');

    const askReq = events.find((e) => e.kind === 'permission_requested' && e.toolName === 'AskUserQuestion');
    assert.ok(askReq && askReq.kind === 'permission_requested');
    assert.equal(askReq.autoResolved, undefined);
    assert.equal(askReq.questions?.length, 2);
    assert.equal(askReq.questions?.[0]?.question, 'Which database engine should we use?');
    assert.equal(askReq.questions?.[1]?.multiSelect, true);

    await assert.rejects(
      () => handle.respondPermission({ requestId: askReq.requestId, optionId: 'invalid_opt' }),
      /Invalid permission optionId/,
    );

    const answers = {
      'Which database engine should we use?': 'PostgreSQL',
      'Which deployment targets?': 'Staging, Production',
    };
    await handle.respondPermission({
      requestId: askReq.requestId,
      optionId: 'allow',
      answers,
    });

    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-ask-1',
        response: {
          behavior: 'allow',
          updatedInput: { ...askInput, answers },
          toolUseID: 'tu-ask-1',
        },
      },
    });
    assert.equal(turnSettled, false);
    assert.equal(handle.getState().state, 'running');

    // Same turn continues streaming text and finishes cleanly
    mock.emitFrame({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Configured PostgreSQL for Staging and Production.' } },
    });
    mock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });

    const completed = await turnPromise;
    assert.equal(completed.turnId, 'turn-t181');
    assert.equal(turnSettled, true);
    assert.equal(handle.getState().state, 'idle');
    assert.deepEqual(
      events.filter((e) => e.kind === 'text_delta').map((e) => (e.kind === 'text_delta' ? e.delta : '')),
      ['Configured PostgreSQL for Staging and Production.'],
    );
    assert.equal(events.at(-1)?.kind, 'turn_completed');
  });

  it('supports answers-only response payload and cleanly sends deny when AskUserQuestion is cancelled', async () => {
    const { partnerDir, workspaceRoot } = createTempSandbox();
    const artifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });

    const handle = await adapter.openSession({
      sessionId: 't181-bypass-cancel',
      artifact,
      cwd: workspaceRoot,
      permissionMode: 'bypass',
    });
    cleanupQueue.push(() => handle.close());

    const events: NormalizedTurnEvent[] = [];
    handle.subscribe((e) => events.push(e));

    const input1 = { questions: [{ question: 'Pick env?', options: [{ label: 'Dev' }] }] };
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-implicit-allow',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: input1, tool_use_id: 'tu-ask-imp' },
    });
    const req1 = events.find((e) => e.kind === 'permission_requested');
    assert.ok(req1 && req1.kind === 'permission_requested');
    await handle.respondPermission({
      requestId: req1.requestId,
      answers: { 'Pick env?': 'Dev' },
      customText: 'Use local profile',
    });
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-ask-implicit-allow',
        response: {
          behavior: 'allow',
          updatedInput: { ...input1, answers: { 'Pick env?': 'Dev' }, customText: 'Use local profile' },
          toolUseID: 'tu-ask-imp',
        },
      },
    });

    const input2 = { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-cancel',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: input2, tool_use_id: 'tu-ask-can' },
    });
    const req2 = events.filter((e) => e.kind === 'permission_requested').at(-1);
    assert.ok(req2 && req2.kind === 'permission_requested');
    await handle.respondPermission({ requestId: req2.requestId, cancelled: true });
    assert.deepEqual(mock.sentFrames.at(-1), {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-ask-cancel',
        response: {
          behavior: 'deny',
          message: 'Permission denied by operator',
          toolUseID: 'tu-ask-can',
        },
      },
    });
    const resolvedCancel = events.filter((e) => e.kind === 'permission_resolved').at(-1);
    assert.ok(resolvedCancel && resolvedCancel.kind === 'permission_resolved');
    assert.equal(resolvedCancel.outcome, 'cancelled');
  });

  it('auto-allows nested Agent subagent tool calls via can_use_tool under permissionMode=bypass', async () => {
    const { partnerDir, workspaceRoot } = createTempSandbox();
    const artifact = await new ClaudeCodePartnerCompiler().compile({ partnerDir, workspaceRoot });
    const mock = createMockClaudeFactory();
    const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
    const handle = await adapter.openSession({
      sessionId: 't181-bypass-subagent', artifact, cwd: workspaceRoot, permissionMode: 'bypass',
    });
    cleanupQueue.push(() => handle.close());
    mock.emitFrame({
      type: 'control_request',
      request_id: 'cli-subagent-bash',
      parent_tool_use_id: 'tu-agent-parent',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' }, tool_use_id: 'tu-sub-bash' },
    });
    const reply = mock.sentFrames.at(-1);
    assert.equal(reply?.type, 'control_response');
    assert.equal((reply?.response as Record<string, unknown>)?.request_id, 'cli-subagent-bash');
    assert.equal(((reply?.response as Record<string, unknown>)?.response as Record<string, unknown>)?.behavior, 'allow');
  });
});
