/**
 * Purpose: Unit and sandbox integration tests for Track T77 codemode dispatch, bidirectional lead/worker comms, and verify-lock tools.
 * Context: Verifies createCodemodeDispatchTools, createCodemodeToolsApi, executeCodemode sandbox wiring, input validation, missing-bridge guards, and CODEMODE_TOOL_DESCRIPTOR.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t77-dispatch-tools.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  DISPATCH_INVALID_INPUT_CODE,
  DISPATCH_UNAVAILABLE_CODE,
  createCodemodeDispatchTools,
  createCodemodeToolsApi,
  describeCodemodeTools,
  executeCodemode,
  type DispatchWakePolicy,
  type GroupDispatchToolBridge,
} from '../src/codemode/index.ts';
import { createDefaultBuiltInArtifact } from '../src/index.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t77-dispatch-'));
  tempDirs.push(dir);
  return dir;
}

interface RecordedCalls {
  readonly dispatchJob: unknown[];
  readonly manageJob: unknown[];
  readonly askLead: unknown[];
  readonly replyLead: unknown[];
  readonly answerWorker: unknown[];
  readonly acquireVerifyLock: unknown[];
  readonly releaseVerifyLock: unknown[];
}

function makeMockBridge(): { calls: RecordedCalls; bridge: GroupDispatchToolBridge } {
  const calls: RecordedCalls = {
    dispatchJob: [],
    manageJob: [],
    askLead: [],
    replyLead: [],
    answerWorker: [],
    acquireVerifyLock: [],
    releaseVerifyLock: [],
  };
  const bridge: GroupDispatchToolBridge = {
    dispatchJob(input) {
      calls.dispatchJob.push(input);
      return { jobId: 'job-1', status: 'running', ...input };
    },
    manageJob(input) {
      calls.manageJob.push(input);
      return { ok: true, ...input };
    },
    askLead(input) {
      calls.askLead.push(input);
      return { questionId: 'q-1', status: 'pending', ...input };
    },
    replyLead(input) {
      calls.replyLead.push(input);
      return { acknowledged: true, ...input };
    },
    answerWorker(input) {
      calls.answerWorker.push(input);
      return { delivered: true, ...input };
    },
    acquireVerifyLock(input) {
      calls.acquireVerifyLock.push(input ?? {});
      return { acquired: true, token: 'vlock-1' };
    },
    releaseVerifyLock(input) {
      calls.releaseVerifyLock.push(input);
      return { released: input.token === 'vlock-1' };
    },
  };
  return { calls, bridge };
}

const INVALID_RE = new RegExp(DISPATCH_INVALID_INPUT_CODE.replace(/[[\]]/g, '\\$&'));
const UNAVAILABLE_RE = new RegExp(DISPATCH_UNAVAILABLE_CODE.replace(/[[\]]/g, '\\$&'));

describe('Track T77 Part A: Codemode Group Dispatch & Verify Lock Tools', () => {
  it('routes and normalizes inputs across all 7 tools via createCodemodeDispatchTools', async () => {
    const { calls, bridge } = makeMockBridge();
    const tools = createCodemodeDispatchTools(bridge);

    const dispatched = await tools.dispatch_job({
      target: '  coder  ',
      delivery: 'queue',
      mode: 'write',
      writePaths: ['  src/a.ts  ', '   ', 'src/b.ts'],
      title: '  Implement A  ',
      brief: '  Write module A  ',
      affairKey: '  A-77  ',
      harness: 'agy',
      model: '  gemini-4-hydrogen  ',
    });
    assert.equal(dispatched.jobId, 'job-1');
    assert.deepEqual(calls.dispatchJob[0], {
      target: 'coder',
      delivery: 'queue',
      mode: 'write',
      writePaths: ['src/a.ts', 'src/b.ts'],
      title: 'Implement A',
      brief: 'Write module A',
      affairKey: 'A-77',
      harness: 'agy',
      model: 'gemini-4-hydrogen',
    });

    await tools.dispatch_job({
      target: 'reviewer',
      title: 'Review',
      brief: 'Read files',
      affairKey: '   ',
      model: '',
    });
    assert.deepEqual(calls.dispatchJob[1], {
      target: 'reviewer',
      title: 'Review',
      brief: 'Read files',
    });

    await tools.manage_job({ action: 'list' });
    await tools.manage_job({ action: 'update_queued', jobId: ' job-1 ', brief: ' updated ' });
    await tools.manage_job({ action: 'steer', jobId: 'job-1', text: ' focus on tests ' });
    assert.deepEqual(calls.manageJob, [
      { action: 'list' },
      { action: 'update_queued', jobId: 'job-1', brief: 'updated' },
      { action: 'steer', jobId: 'job-1', text: 'focus on tests' },
    ]);

    const asked = await tools.ask_lead({
      jobId: ' job-1 ',
      question: ' Which schema? ',
      context: ' Checking types ',
      options: [' v1 ', '', 'v2'],
    });
    assert.equal(asked.questionId, 'q-1');
    assert.deepEqual(calls.askLead[0], {
      jobId: 'job-1',
      question: 'Which schema?',
      context: 'Checking types',
      options: ['v1', 'v2'],
    });

    await tools.reply_lead({
      jobId: ' job-1 ',
      summary: ' Done with A ',
      status: 'completed',
      touchedFiles: [' src/a.ts ', ' '],
    });
    assert.deepEqual(calls.replyLead[0], {
      jobId: 'job-1',
      summary: 'Done with A',
      status: 'completed',
      touchedFiles: ['src/a.ts'],
    });

    await tools.answer_worker({
      questionId: ' q-1 ',
      answer: ' Use v2 ',
      grantPaths: [' src/v2.ts '],
    });
    assert.deepEqual(calls.answerWorker[0], {
      questionId: 'q-1',
      answer: 'Use v2',
      grantPaths: ['src/v2.ts'],
    });

    const lock = await tools.acquire_verify_lock({ label: ' full-verify ', ttlMs: 1200.9 });
    assert.deepEqual(lock, { acquired: true, token: 'vlock-1' });
    assert.deepEqual(calls.acquireVerifyLock[0], { label: 'full-verify', ttlMs: 1200 });

    const defaultLock = await tools.acquire_verify_lock();
    assert.equal(defaultLock.acquired, true);
    assert.deepEqual(calls.acquireVerifyLock[1], {});

    const released = await tools.release_verify_lock({ token: ' vlock-1 ' });
    assert.deepEqual(released, { released: true });
    assert.deepEqual(calls.releaseVerifyLock[0], { token: 'vlock-1' });
  });

  it('rejects malformed inputs with [DISPATCH_INVALID_INPUT]', async () => {
    const { bridge } = makeMockBridge();
    const tools = createCodemodeDispatchTools(bridge);

    await assert.rejects(() => tools.dispatch_job(null as never), INVALID_RE);
    await assert.rejects(() => tools.dispatch_job({ target: '', title: 'T', brief: 'B' }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_job({ target: 'c', title: ' ', brief: 'B' }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_job({ target: 'c', title: 'T', brief: '' }), INVALID_RE);
    await assert.rejects(
      () => tools.dispatch_job({ target: 'c', title: 'T', brief: 'B', delivery: 'invalid' as never }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'c', title: 'T', brief: 'B', mode: 'bad' as never }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'c', title: 'T', brief: 'B', harness: 'bad' as never }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'c', title: 'T', brief: 'B', writePaths: [123 as never] }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'c', title: 'T', brief: 'B', model: 42 as never }),
      INVALID_RE,
    );

    await assert.rejects(() => tools.manage_job(null as never), INVALID_RE);
    await assert.rejects(() => tools.manage_job({ action: 'unknown' as never }), INVALID_RE);
    await assert.rejects(() => tools.manage_job({ action: 'cancel' }), INVALID_RE);
    await assert.rejects(() => tools.manage_job({ action: 'update_queued', jobId: 'j1' }), INVALID_RE);
    await assert.rejects(() => tools.manage_job({ action: 'steer', jobId: 'j1', text: '  ' }), INVALID_RE);

    await assert.rejects(() => tools.ask_lead(null as never), INVALID_RE);
    await assert.rejects(() => tools.ask_lead({ question: '   ' }), INVALID_RE);
    await assert.rejects(() => tools.ask_lead({ question: 'ok?', options: 'not-array' as never }), INVALID_RE);

    await assert.rejects(() => tools.reply_lead(null as never), INVALID_RE);
    await assert.rejects(() => tools.reply_lead({ summary: '' }), INVALID_RE);
    await assert.rejects(() => tools.reply_lead({ summary: 'ok', status: 'unknown' as never }), INVALID_RE);
    await assert.rejects(() => tools.reply_lead({ summary: 'ok', touchedFiles: [1 as never] }), INVALID_RE);

    await assert.rejects(() => tools.answer_worker(null as never), INVALID_RE);
    await assert.rejects(() => tools.answer_worker({ questionId: '', answer: 'yes' }), INVALID_RE);
    await assert.rejects(() => tools.answer_worker({ questionId: 'q1', answer: ' ' }), INVALID_RE);

    await assert.rejects(() => tools.acquire_verify_lock(null as never), INVALID_RE);
    await assert.rejects(() => tools.acquire_verify_lock({ ttlMs: 0 }), INVALID_RE);
    await assert.rejects(() => tools.acquire_verify_lock({ ttlMs: Number.POSITIVE_INFINITY }), INVALID_RE);

    await assert.rejects(() => tools.release_verify_lock(null as never), INVALID_RE);
    await assert.rejects(() => tools.release_verify_lock({ token: '  ' }), INVALID_RE);
  });

  it('throws [MBOT_DISPATCH_UNAVAILABLE] on all 7 tools when dispatch bridge is missing', async () => {
    const tools = createCodemodeDispatchTools(undefined);

    await assert.rejects(() => tools.dispatch_job({ target: 'c', title: 'T', brief: 'B' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.manage_job({ action: 'list' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.ask_lead({ question: 'Why?' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.reply_lead({ summary: 'Done' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.answer_worker({ questionId: 'q1', answer: 'Yes' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.acquire_verify_lock({ label: 'test' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.release_verify_lock({ token: 'tok-1' }), UNAVAILABLE_RE);
  });

  it('executes all 7 dispatch tools end-to-end via createCodemodeToolsApi + executeCodemode sandbox', async () => {
    const ws = makeTempWorkspace();
    const { calls, bridge } = makeMockBridge();
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'agy' });
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-t77',
      workspaceRoot: ws,
      snapshot: artifact.snapshot,
      dispatchBridge: bridge,
    });

    const execRes = await executeCodemode({
      tools: toolsApi as unknown as Record<string, unknown>,
      code: `
        const d = await tools.dispatch_job({
          target: 'coder',
          delivery: 'new',
          mode: 'write',
          writePaths: ['packages/daemon-server/src/x.ts'],
          title: 'Task X',
          brief: 'Implement X',
          affairKey: 'A-1',
        });
        const m = await tools.manage_job({ action: 'status', jobId: d.jobId });
        const q = await tools.ask_lead({ jobId: d.jobId, question: 'Proceed?' });
        const a = await tools.answer_worker({ questionId: q.questionId, answer: 'Go ahead', grantPaths: ['packages/daemon-server/src/y.ts'] });
        const r = await tools.reply_lead({ jobId: d.jobId, summary: 'Done X', status: 'completed', touchedFiles: ['packages/daemon-server/src/x.ts'] });
        const lock = await tools.acquire_verify_lock({ label: 'verify-all', ttlMs: 30000 });
        const rel = await tools.release_verify_lock({ token: lock.token });
        return { d, m, q, a, r, lock, rel };
      `,
    });

    assert.equal(execRes.ok, true, execRes.error);
    const result = execRes.result as Record<string, Record<string, unknown>>;
    assert.equal(result.d?.jobId, 'job-1');
    assert.equal(result.m?.action, 'status');
    assert.equal(result.q?.questionId, 'q-1');
    assert.equal(result.a?.delivered, true);
    assert.equal(result.r?.acknowledged, true);
    assert.equal(result.lock?.acquired, true);
    assert.equal(result.rel?.released, true);

    assert.equal(calls.dispatchJob.length, 1);
    assert.equal(calls.manageJob.length, 1);
    assert.equal(calls.askLead.length, 1);
    assert.equal(calls.answerWorker.length, 1);
    assert.equal(calls.replyLead.length, 1);
    assert.equal(calls.acquireVerifyLock.length, 1);
    assert.equal(calls.releaseVerifyLock.length, 1);

    const noBridgeApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-t77-nobridge',
      workspaceRoot: ws,
      snapshot: artifact.snapshot,
    });
    const failRes = await executeCodemode({
      tools: noBridgeApi as unknown as Record<string, unknown>,
      code: `return await tools.dispatch_job({ target: 'coder', title: 'T', brief: 'B' });`,
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.error ?? '', UNAVAILABLE_RE);
  });

  it('documents all 7 dispatch/comms/verify-lock tools in CODEMODE_TOOL_DESCRIPTOR', () => {
    const requiredToolNames = [
      'dispatch_job',
      'manage_job',
      'ask_lead',
      'reply_lead',
      'answer_worker',
      'acquire_verify_lock',
      'release_verify_lock',
    ];
    for (const toolName of requiredToolNames) {
      assert.match(
        CODEMODE_TOOL_DESCRIPTOR.description,
        new RegExp(`\\b${toolName}\\b`),
        `CODEMODE_TOOL_DESCRIPTOR missing ${toolName}`,
      );
    }
  });
});

describe('Track T93 Part A: Wave, WakePolicy, and RepoRoot Dispatch Extensions', () => {
  it('forwards trimmed waveId, wakePolicy, and repoRoot in dispatch_job and omits blank optional strings', async () => {
    const { calls, bridge } = makeMockBridge();
    const tools = createCodemodeDispatchTools(bridge);

    const policies: readonly DispatchWakePolicy[] = ['each', 'on_error_or_wave_idle', 'never'];
    for (const [idx, wakePolicy] of policies.entries()) {
      await tools.dispatch_job({
        target: 'lead-code',
        mode: 'write',
        writePaths: [`packages/agent-bridge/src/file-${idx}.ts`],
        title: `Wave lane ${idx}`,
        brief: `Implement lane ${idx}`,
        waveId: `  wave-t93-${idx}  `,
        wakePolicy,
        repoRoot: '  repos/multiagent-orchestration  ',
      });
      assert.deepEqual(calls.dispatchJob[idx], {
        target: 'lead-code',
        mode: 'write',
        writePaths: [`packages/agent-bridge/src/file-${idx}.ts`],
        title: `Wave lane ${idx}`,
        brief: `Implement lane ${idx}`,
        waveId: `wave-t93-${idx}`,
        wakePolicy,
        repoRoot: 'repos/multiagent-orchestration',
      });
    }

    await tools.dispatch_job({
      target: 'lead-code',
      title: 'Blank optionals',
      brief: 'Verify blank waveId and repoRoot are omitted',
      waveId: '   ',
      repoRoot: '',
    });
    assert.deepEqual(calls.dispatchJob[3], {
      target: 'lead-code',
      title: 'Blank optionals',
      brief: 'Verify blank waveId and repoRoot are omitted',
    });
  });

  it('rejects invalid wakePolicy and non-string waveId or repoRoot with [DISPATCH_INVALID_INPUT]', async () => {
    const { bridge } = makeMockBridge();
    const tools = createCodemodeDispatchTools(bridge);

    await assert.rejects(
      () => tools.dispatch_job({ target: 'lead-code', title: 'T', brief: 'B', wakePolicy: 'always' as never }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'lead-code', title: 'T', brief: 'B', wakePolicy: 42 as never }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'lead-code', title: 'T', brief: 'B', waveId: 123 as never }),
      INVALID_RE,
    );
    await assert.rejects(
      () => tools.dispatch_job({ target: 'lead-code', title: 'T', brief: 'B', repoRoot: ['repos/a'] as never }),
      INVALID_RE,
    );
  });

  it('forwards and validates repoRoot in acquire_verify_lock and release_verify_lock', async () => {
    const { calls, bridge } = makeMockBridge();
    const tools = createCodemodeDispatchTools(bridge);

    const lock = await tools.acquire_verify_lock({
      label: '  wave-verify  ',
      ttlMs: 45000.8,
      repoRoot: '  repos/main  ',
    });
    assert.deepEqual(lock, { acquired: true, token: 'vlock-1' });
    assert.deepEqual(calls.acquireVerifyLock[0], {
      label: 'wave-verify',
      ttlMs: 45000,
      repoRoot: 'repos/main',
    });

    await tools.acquire_verify_lock({ label: 'no-root', repoRoot: '   ' });
    assert.deepEqual(calls.acquireVerifyLock[1], { label: 'no-root' });

    const released = await tools.release_verify_lock({
      token: '  vlock-1  ',
      repoRoot: '  repos/main  ',
    });
    assert.deepEqual(released, { released: true });
    assert.deepEqual(calls.releaseVerifyLock[0], {
      token: 'vlock-1',
      repoRoot: 'repos/main',
    });

    await tools.release_verify_lock({ token: 'vlock-1', repoRoot: '  ' });
    assert.deepEqual(calls.releaseVerifyLock[1], { token: 'vlock-1' });

    await assert.rejects(() => tools.acquire_verify_lock({ repoRoot: 99 as never }), INVALID_RE);
    await assert.rejects(() => tools.release_verify_lock({ token: 'vlock-1', repoRoot: {} as never }), INVALID_RE);
  });

  it('includes waveId, wakePolicy, and repoRoot in describeCodemodeTools schemas', () => {
    const res = describeCodemodeTools({
      names: ['dispatch_job', 'acquire_verify_lock', 'release_verify_lock'],
    });
    assert.equal(res.unknownNames, undefined);
    assert.deepEqual(
      res.tools.map((entry) => entry.name),
      ['dispatch_job', 'acquire_verify_lock', 'release_verify_lock'],
    );

    const [dispatchSchema, acquireSchema, releaseSchema] = res.tools;
    assert.ok(dispatchSchema && acquireSchema && releaseSchema);

    assert.match(dispatchSchema.signature, /\bwaveId\?/);
    assert.match(dispatchSchema.signature, /\bwakePolicy\?/);
    assert.match(dispatchSchema.signature, /\brepoRoot\?/);
    const dispatchProps = (dispatchSchema.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    assert.deepEqual(dispatchProps.waveId, { type: 'string' });
    assert.deepEqual(dispatchProps.wakePolicy, { type: 'string', enum: ['each', 'on_error_or_wave_idle', 'never'] });
    assert.deepEqual(dispatchProps.repoRoot, { type: 'string' });

    assert.match(acquireSchema.signature, /\brepoRoot\?/);
    const acquireProps = (acquireSchema.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    assert.deepEqual(acquireProps.repoRoot, { type: 'string' });

    assert.match(releaseSchema.signature, /\brepoRoot\?/);
    const releaseProps = (releaseSchema.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    assert.deepEqual(releaseProps.repoRoot, { type: 'string' });
  });
});
