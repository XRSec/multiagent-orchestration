/**
 * Purpose: Unit tests for A-214 P0 codemode sandbox TextEncoder/TextDecoder, manage_job "get" alias, and board_affairs_patch OCC/retry.
 * Context: Verifies A-213 P0-2, P0-3 (alias), and P0-4 (InMemoryBlackboardReader 3-way merge & bounded non-conflicting retry).
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/a214-codemode-p0.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  InMemoryBlackboardReader,
  createCodemodeBoardTools,
  createCodemodeDispatchTools,
  executeCodemode,
  type BlackboardReader,
  type GroupDispatchToolBridge,
} from '../src/index.ts';

function makeStubDispatchBridge(recordedManage: unknown[]): GroupDispatchToolBridge {
  return {
    dispatchJob: () => ({ ok: true }),
    manageJob: (input) => {
      recordedManage.push(input);
      return { ok: true, ...input };
    },
    askLead: () => ({ ok: true }),
    replyLead: () => ({ ok: true }),
    answerWorker: () => ({ ok: true }),
    acquireVerifyLock: () => ({ acquired: true, token: 'tok' }),
    releaseVerifyLock: () => ({ released: true }),
  };
}

describe('A-214 P0 Codemode Sandbox, Alias, and OCC Retry', () => {
  it('exposes TextEncoder and TextDecoder inside executeCodemode VM without host escape', async () => {
    const res = await executeCodemode({
      code: `
        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const sample = 'Hello 世界 🚀';
        const bytes = enc.encode(sample);
        const target = new Uint8Array(5);
        const into = enc.encodeInto('abcde', target);
        const roundTrip = dec.decode(bytes);
        const utf16 = new TextDecoder('utf-16le').decode(new Uint8Array([0x68, 0x00, 0x69, 0x00]));
        let escaped = false;
        try {
          bytes.constructor.constructor('return process')();
          escaped = true;
        } catch {}
        let badLabelErr = '';
        try {
          new TextDecoder('nonexistent-encoding-xyz');
        } catch (err) {
          badLabelErr = err.name + ':' + (err instanceof RangeError);
        }
        return {
          encEncoding: enc.encoding,
          decEncoding: dec.encoding,
          isVmUint8: bytes instanceof Uint8Array,
          byteLen: bytes.length,
          into,
          target: Array.from(target),
          roundTrip,
          utf16,
          escaped,
          badLabelErr,
        };
      `,
      tools: {},
    });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(JSON.parse(res.output), {
      encEncoding: 'utf-8',
      decEncoding: 'utf-8',
      isVmUint8: true,
      byteLen: 17,
      into: { read: 5, written: 5 },
      target: [97, 98, 99, 100, 101],
      roundTrip: 'Hello 世界 🚀',
      utf16: 'hi',
      escaped: false,
      badLabelErr: 'RangeError:true',
    });
  });

  it('normalizes manage_job action alias "get" -> "status" while enforcing jobId and rejecting invalid actions', async () => {
    const recorded: unknown[] = [];
    const tools = createCodemodeDispatchTools(makeStubDispatchBridge(recorded));

    const res = await tools.manage_job({ action: 'get', jobId: '  djob_e962a7db  ' });
    assert.equal(res.action, 'status');
    assert.equal(res.jobId, 'djob_e962a7db');
    assert.deepEqual(recorded, [{ action: 'status', jobId: 'djob_e962a7db' }]);

    await assert.rejects(
      () => tools.manage_job({ action: 'get' }),
      /\[DISPATCH_INVALID_INPUT\].*"jobId" is required/,
    );
    await assert.rejects(
      () => tools.manage_job({ action: 'unknown' as never, jobId: 'djob_1' }),
      /\[DISPATCH_INVALID_INPUT\].*Invalid "action"/,
    );
  });

  it('auto-merges orthogonal board_affairs_patch updates and preserves [REVISION_CONFLICT] on same-field clash', async () => {
    const reader = new InMemoryBlackboardReader();
    const board = createCodemodeBoardTools('conv-a214', reader);

    await board.board_affairs_patch({
      patches: [{ action: 'ADD', affairKey: 'A-1', title: 'Task 1', status: 'in_progress' }],
    });
    await board.board_affairs_patch({
      patches: [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'implement' }],
    });

    // Stale expectedRevision=1 on disjoint assignee + appendable files/fromEntries/deliverable succeeds
    const merged = await board.board_affairs_patch({
      patches: [{
        action: 'UPDATE',
        affairKey: 'A-1',
        actorRole: 'worker',
        expectedRevision: 1,
        assignee: 'lead-code',
        files: ['src/a.ts'],
        fromEntries: ['E-2'],
        deliverable: { summary: 'First pass', files: ['src/a.ts'], checks: ['typecheck'], recordedAt: '2026-12-31T00:00:00Z' },
      }],
    });
    assert.equal(merged.applied, 1);

    // Subsequent stale expectedRevision=1 with additional files unions list instead of overwriting
    await board.board_affairs_patch({
      patches: [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, files: ['src/b.ts'] }],
    });
    const snap = await board.board_read({ preset: 'full' });
    const a1 = (snap.affairs as { inProgress: Array<Record<string, unknown>> }).inProgress[0]!;
    assert.equal(a1.revision, 4);
    assert.equal(a1.stage, 'implement');
    assert.equal(a1.assignee, 'lead-code');
    assert.deepEqual(a1.files, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(a1.fromEntries, ['E-2']);

    // Stale expectedRevision=1 mutating same scalar field (`stage`) still fails with [REVISION_CONFLICT]
    await assert.rejects(
      () =>
        board.board_affairs_patch({
          patches: [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'verify' }],
        }),
      /\[REVISION_CONFLICT\].*conflict on field "stage"/,
    );
  });

  it('retries non-conflicting stale expectedRevision against strict backends but never bypasses conflicting scalars', async () => {
    let revision = 2;
    let attempts = 0;
    const strictReader: BlackboardReader = {
      async page() { return { entries: [] }; },
      async search() { return { entries: [] }; },
      async raw() { return null; },
      async readFiltered() {
        return {
          conversationId: 'conv-strict',
          affairs: {
            inProgress: [{ affairKey: 'A-1', status: 'in_progress', title: 'Strict', stage: 'implement', revision }],
            awaitingVerify: [],
            todo: [],
            done: [],
            dropped: [],
          },
        };
      },
      async patchAffairs(_convId, patches) {
        attempts += 1;
        const p = patches[0]!;
        if (p.expectedRevision !== revision) {
          throw new Error(`[REVISION_CONFLICT] Affair "A-1" expected revision ${p.expectedRevision}, actual ${revision}`);
        }
        revision += 1;
        return { affairs: { inProgress: [{ affairKey: 'A-1', revision }] }, applied: 1 };
      },
    };
    const board = createCodemodeBoardTools('conv-strict', strictReader);

    // Non-scalar append with stale expectedRevision=1 rebases to revision=2 and succeeds
    const okRes = await board.board_affairs_patch({
      patches: [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, files: ['src/x.ts'], fromEntries: ['E-5'] }],
    });
    assert.equal(okRes.applied, 1);
    assert.equal(attempts, 2);

    // Scalar change (`stage: 'verify'`) differing from latest (`stage: 'implement'`) must NOT bypass [REVISION_CONFLICT]
    const beforeAttempts = attempts;
    await assert.rejects(
      () =>
        board.board_affairs_patch({
          patches: [{ action: 'UPDATE', affairKey: 'A-1', expectedRevision: 1, stage: 'verify' }],
        }),
      /\[REVISION_CONFLICT\]/,
    );
    assert.equal(attempts, beforeAttempts + 1);
  });
});
