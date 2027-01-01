/**
 * Purpose: Unit and sandbox tests for Track A-171 codemode schema hints on errors, upfront input guards, and categorized descriptor.
 * Context: Verifies createSafeToolsProxy schema hint attachment/skipping, input-guards error hints, and CODEMODE_TOOL_DESCRIPTOR structure.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t171-codemode-schema-hints-and-guards.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, erasableSyntaxOnly TS) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  InMemoryBlackboardReader,
  attachSchemaHintToError,
  createCodemodeBoardTools,
  createCodemodeDispatchTools,
  createCodemodeToolsApi,
  createCurationTools,
  createDefaultBuiltInArtifact,
  executeCodemode,
  type GroupDispatchToolBridge,
  type MemoryCurationToolBridge,
} from '../src/index.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t171-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDispatchBridge(): GroupDispatchToolBridge {
  return {
    dispatchJob: () => ({ ok: true }),
    manageJob: () => ({ ok: true }),
    askLead: () => ({ ok: true }),
    replyLead: () => ({ ok: true }),
    answerWorker: () => ({ ok: true }),
    acquireVerifyLock: () => ({ acquired: true, token: 'tok' }),
    releaseVerifyLock: () => ({ released: true }),
  };
}

function makeCurationBridge(): MemoryCurationToolBridge {
  const budget = {
    activeCount: 0,
    activeBytes: 0,
    softLimitBytes: 6_144,
    hardLimitBytes: 12_288,
    overSoftLimit: false,
    overHardLimit: false,
  };
  return {
    readDelta: () => ({
      evidence: [],
      memories: [],
      budget,
      snapshotBound: '2026-01-01T00:00:00.000Z',
      lastEvidenceId: '',
      offset: 0,
      nextOffset: 0,
      total: 0,
      hasMore: false,
      hasBacklog: false,
      remainingCount: 0,
      truncatedCount: 0,
    }),
    readActiveMemory: () => ({ scope: { mode: 'group', targetId: 'g1' }, memories: [], budget }),
    patchGroupDigests: () => ({ digests: [], budget }),
    patchPartnerMemories: () => ({ memories: [], budget }),
    advanceWatermark: () => ({
      advanced: true,
      lastReviewedAt: '2026-01-01T00:00:00.000Z',
      lastReviewedId: '',
      hasBacklog: false,
      remainingCount: 0,
    }),
  };
}

describe('A-171: codemode schema hints on error, input guards, and categorized descriptor', () => {
  it('sandbox proxy auto-attaches Expected signature for sync & async errors while skipping boundary/conflict/timeout errors', async () => {
    const syncHint = attachSchemaHintToError('board_read', new TypeError('Cannot read properties of undefined'));
    assert.match(syncHint.message, /Cannot read properties of undefined/);
    assert.match(syncHint.message, /Expected signature: board_read\(/);

    const doubleWrap = attachSchemaHintToError('board_read', syncHint);
    assert.equal(doubleWrap.message.match(/Expected signature:/g)?.length, 1);

    for (const msg of [
      '[CODEMODE_TIMED_OUT] codemode execution timed out',
      '[REVISION_CONFLICT] Affair "A-1" expected revision 1, actual 2',
      '[MBOT_CONTROL_FORBIDDEN] Partner "coder" is not authorized',
      '[BOARD_CROSS_CWD_FORBIDDEN] Cross-cwd board_read requires @default',
      '[AFFAIR_ROLE_FORBIDDEN] Worker cannot set status="done"',
      '[WORKFLOW_ALREADY_ACTIVE] Run already active',
      '[READONLY_CLI_DENIED] cat path "/etc/passwd" escapes workspaceRoot.',
    ]) {
      const preserved = attachSchemaHintToError('board_affairs_patch', new Error(msg));
      assert.equal(preserved.message, msg);
    }

    // [READONLY_CLI_DENIED] shape error SHOULD get Expected signature
    const shapeErr = attachSchemaHintToError(
      'run_readonly_cmd',
      new Error('[READONLY_CLI_DENIED] command must be a non-empty string (use "command" instead of "cmd").'),
    );
    assert.match(shapeErr.message, /\[READONLY_CLI_DENIED\]/);
    assert.match(shapeErr.message, /Expected signature: run_readonly_cmd\(/);

    // Inside executeCodemode VM for both sync and async errors
    const resSync = await executeCodemode({
      code: 'return tools.board_read("bad");',
      tools: {
        board_read: () => {
          throw new TypeError('bad input');
        },
      },
    });
    assert.equal(resSync.ok, false);
    assert.match(resSync.error ?? '', /bad input[\s\S]*Expected signature: board_read\(/);

    const resAsync = await executeCodemode({
      code: 'return await tools.board_affairs_patch({ ops: [] });',
      tools: {
        board_affairs_patch: async () => {
          throw new Error('board_affairs_patch requires a non-empty "patches" array');
        },
      },
    });
    assert.equal(resAsync.ok, false);
    assert.match(resAsync.error ?? '', /Expected signature: board_affairs_patch\(/);

    const resForbidden = await executeCodemode({
      code: 'return await tools.board_affairs_patch({ patches: [] });',
      tools: {
        board_affairs_patch: async () => {
          throw new Error('[MBOT_CONTROL_FORBIDDEN] nope');
        },
      },
    });
    assert.equal(resForbidden.ok, false);
    assert.equal(resForbidden.error, '[MBOT_CONTROL_FORBIDDEN] nope');
  });

  it('guards run_readonly_cmd malformed inputs inside sandbox without raw TypeError', async () => {
    const ws = makeTempDir();
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code' });
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv_ro',
      workspaceRoot: ws,
      snapshot: artifact.snapshot,
    });

    const strRes = await executeCodemode({
      code: 'return await tools.run_readonly_cmd("git status");',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(strRes.ok, false);
    assert.match(strRes.error ?? '', /\[READONLY_CLI_DENIED\]/);
    assert.doesNotMatch(strRes.error ?? '', /Cannot read properties/);
    assert.match(strRes.error ?? '', /Expected signature: run_readonly_cmd\(/);

    const cmdAliasRes = await executeCodemode({
      code: 'return await tools.run_readonly_cmd({ cmd: "git", args: ["status"] });',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(cmdAliasRes.ok, false);
    assert.match(cmdAliasRes.error ?? '', /command must be a non-empty string.*use "command" instead of "cmd"/);
    assert.match(cmdAliasRes.error ?? '', /Expected signature: run_readonly_cmd\(/);

    const spaceCmdRes = await executeCodemode({
      code: 'return await tools.run_readonly_cmd({ command: "git status -sb" });',
      tools: toolsApi as unknown as Record<string, unknown>,
    });
    assert.equal(spaceCmdRes.ok, false);
    assert.match(spaceCmdRes.error ?? '', /pass bare binary in "command" and split flags\/paths into "args"/);
    assert.match(spaceCmdRes.error ?? '', /Expected signature: run_readonly_cmd\(/);
  });

  it('guards board_affairs_patch, board_digest_patch, dispatch_job, and curation_* malformed shapes', async () => {
    const reader = new InMemoryBlackboardReader();
    const boardTools = createCodemodeBoardTools('conv-1', reader);

    await assert.rejects(
      () => boardTools.board_affairs_patch({ ops: [{ action: 'ADD', title: 'x' }] } as never),
      /use "patches" instead of "ops"\/"upsert"/,
    );
    await assert.rejects(
      () => boardTools.board_affairs_patch({ patches: [{ op: 'ADD', title: 'x' }] } as never),
      /use "action": "ADD"\|"UPDATE"\|"DONE"\|"DROP" instead of "op"/,
    );
    await assert.rejects(
      () => boardTools.board_affairs_patch({ patches: [{ action: 'ADD', key: 'A-1', title: 'x' }] } as never),
      /use "affairKey" instead of "key"/,
    );
    await assert.rejects(
      () => boardTools.board_affairs_patch({ patches: [{ action: 'DONE', affairKey: 'A-1', summary: 'done' }] } as never),
      /use "outcome" \(or "title"\) instead of "summary"/,
    );
    await assert.rejects(
      () => boardTools.board_digest_patch({ ops: [{ op: 'ADD', scopeType: 'group', content: 'x' }] } as never),
      /use "patches" instead of "ops"/,
    );

    const dispatchTools = createCodemodeDispatchTools(makeDispatchBridge());
    await assert.rejects(
      () => dispatchTools.dispatch_job({ target: 'coder', title: 'T', brief: 'B', mode: 'invalid' as never }),
      /\[DISPATCH_INVALID_INPUT\].*valid: "read_only" \| "write"/,
    );

    const curationTools = createCurationTools(makeCurationBridge());
    await assert.rejects(
      () => curationTools.curation_read_delta('bad' as never),
      /curation_read_delta expects a plain object argument/,
    );
    await assert.rejects(
      () => curationTools.curation_patch_group_digests({ ops: [] } as never),
      /use "patches" instead of "ops"/,
    );
    await assert.rejects(
      () => curationTools.curation_patch_partner_memories({ patches: [] } as never),
      /use "ops" instead of "patches"/,
    );
    await assert.rejects(
      () => curationTools.curation_advance_watermark([] as never),
      /curation_advance_watermark expects a plain object argument/,
    );
    await assert.rejects(
      () => curationTools.curation_read_active_memory('bad' as never),
      /curation_read_active_memory expects a plain object argument/,
    );
    await assert.rejects(
      () => curationTools.curation_read_active_memory({ targetId: 'group2' } as never),
      /curation_read_active_memory takes no parameters/,
    );
  });

  it('structures CODEMODE_TOOL_DESCRIPTOR with categories, return shapes, and previously missing signatures', () => {
    const desc = CODEMODE_TOOL_DESCRIPTOR.description;
    for (const category of [
      '[Discovery & Skills]',
      '[Blackboard]',
      '[Workflow]',
      '[Dispatch & Comms]',
      '[Harnesses]',
      '[Read-Only CLI]',
      '[MBot Control]',
    ]) {
      assert.ok(desc.includes(category), `Missing category ${category}`);
    }
    for (const token of [
      'describe_tools({ names? }) -> { tools: [...] }',
      'board_page(',
      'board_search(',
      'board_raw(',
      'peer_activity(',
      'send_to_peer(',
      'list_peers(',
      'run_readonly_cmd({ command, args?, cwd?, timeoutMs? })',
      'inProgress, awaitingVerify, todo',
    ]) {
      assert.ok(desc.includes(token), `Missing token: ${token}`);
    }
  });
});
