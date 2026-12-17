/**
 * Purpose: Track T183 Lane A unit and integration tests for /btw attachments, strict read-only tools, and SSE tool events.
 * Context: Verifies SideQuestionInputSchema, side-question-materializer, SideQuestionService, and btw-stream-route.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t183-btw-attachments-and-readonly-tools.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedToolCall,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  materializeSideQuestionAgent,
  prepareSideQuestionOpenRequest,
  SIDE_QUESTION_AGY_READONLY_TOOLS,
  SIDE_QUESTION_CLAUDE_READONLY_TOOLS,
  type SideQuestionOpenRequest,
} from '../src/blackboard/side-question-materializer.ts';
import {
  SIDE_QUESTION_READONLY_SYSTEM_PROMPT,
  SIDE_QUESTION_SYSTEM_PROMPT,
} from '../src/blackboard/side-question-service.ts';
import { SideQuestionInputSchema, type SideQuestionResult } from '../src/contracts.ts';
import { createDaemonHttpServer } from '../src/http/index.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import type { ResolvedManagedHarnessModel } from '../src/orchestrator/managed-harness-helpers.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAttachment(idx: number): ImageAttachment {
  return {
    id: `img_${idx}`,
    name: `screenshot-${idx}.png`,
    mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  };
}

function parseSseFrames(raw: string): Array<{ event: string; data: unknown }> {
  return raw
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      return { event, data: dataLines.length > 0 ? JSON.parse(dataLines.join('\n')) : null };
    });
}

function createBtwToolCapturingAdapter(harness: 'agy' | 'claude-code') {
  const openRequests: SideQuestionOpenRequest[] = [];
  const sentPrompts: Array<{ text: string; attachments?: readonly ImageAttachment[] }> = [];
  const closedSessionIds: string[] = [];
  let seqSeed = 0;

  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openRequests.push(request as SideQuestionOpenRequest);
      const sessionId = `btw_t183_${harness}_${++seqSeed}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text, attachments }) {
          sentPrompts.push({ text, attachments });
          const tid = turnId ?? `turn_${++turnSeq}`;
          state = 'running';
          queueMicrotask(() => {
            if (state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            const toolName = harness === 'agy' ? 'read_file' : 'Read';
            const runningCall: NormalizedToolCall = {
              toolCallId: 'tc_ro_1',
              canonicalName: toolName,
              kind: 'native',
              toolName,
              arguments: { file_path: 'src/index.ts' },
              status: 'running',
            };
            const completedCall: NormalizedToolCall = { ...runningCall, status: 'completed', output: 'ok' };
            emit({ kind: 'tool_call', sessionId, turnId: tid, partnerId, timestamp: ts, call: runningCall } as NormalizedTurnEvent);
            emit({ kind: 'tool_call_update', sessionId, turnId: tid, partnerId, timestamp: ts, call: completedCall } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'Inspected ' } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId, timestamp: ts, delta: 'safely.' } as NormalizedTurnEvent);
            state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() {
          state = 'closed';
          closedSessionIds.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };

  return { adapter, openRequests, sentPrompts, closedSessionIds };
}

describe('Track T183 Lane A: /btw attachments, strict read-only tools & SSE tool events', () => {
  it('validates attachments (max 6) and enableReadOnlyTools in SideQuestionInputSchema', () => {
    const validSix = SideQuestionInputSchema.parse({
      question: 'Check these 6 screenshots',
      attachments: [1, 2, 3, 4, 5, 6].map(makeAttachment),
      enableReadOnlyTools: true,
    });
    assert.equal(validSix.attachments?.length, 6);
    assert.equal(validSix.enableReadOnlyTools, true);

    const seven = [1, 2, 3, 4, 5, 6, 7].map(makeAttachment);
    assert.throws(() => SideQuestionInputSchema.parse({
      question: 'Too many attachments',
      attachments: seven,
    }));

    assert.throws(() => SideQuestionInputSchema.parse({
      question: 'Invalid mime',
      attachments: [{ ...makeAttachment(1), mimeType: 'application/pdf' }],
    }));

    assert.throws(() => SideQuestionInputSchema.parse({
      question: 'Invalid flag',
      enableReadOnlyTools: 'yes',
    }));
  });

  it('materializes zero-tool side_question.md by default and strict read-only side_question_ro.md when enableReadOnlyTools=true', () => {
    const root = makeTempDir('mbot-t183-mat-');
    const stateDir = path.join(root, '.mbot');
    const cwd = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });

    // 1. Default zero-tool AGY materialization
    const zeroMat = materializeSideQuestionAgent({
      stateDir,
      model: 'gemini-2.5-flash',
      systemPrompt: SIDE_QUESTION_SYSTEM_PROMPT,
    });
    assert.equal(path.basename(zeroMat.compiledFilePath), 'side_question.md');
    const zeroMd = fs.readFileSync(zeroMat.compiledFilePath, 'utf8');
    assert.match(zeroMd, /name:\s*"side_question"/);
    assert.match(zeroMd, /tools:\s*\[\]/);
    assert.match(zeroMd, /mcpServers:\s*\[\]/);

    // 2. Read-only AGY materialization & open request
    const agyResolved: ResolvedManagedHarnessModel = {
      harness: 'agy',
      requestedModel: 'gemini-2.5-flash',
      resolvedModel: 'gemini-2.5-flash',
      modelSource: 'explicit',
    };
    const agyReq = prepareSideQuestionOpenRequest({
      daemonSessionId: 'btw_ro_agy',
      conversationId: 'conv_ro',
      cwd,
      stateDir,
      systemPrompt: SIDE_QUESTION_READONLY_SYSTEM_PROMPT,
      resolved: agyResolved,
      enableReadOnlyTools: true,
    }).request;

    assert.equal(agyReq.artifact.partnerId, 'side_question_ro');
    assert.equal(path.basename(agyReq.artifact.compiledFilePath), 'side_question_ro.md');
    const roMd = fs.readFileSync(agyReq.artifact.compiledFilePath, 'utf8');
    assert.match(roMd, /name:\s*"side_question_ro"/);
    for (const tool of SIDE_QUESTION_AGY_READONLY_TOOLS) {
      assert.ok(roMd.includes(JSON.stringify(tool)), `Expected AGY tool ${tool} in side_question_ro.md`);
    }
    assert.deepEqual(agyReq.nativeTools, [...SIDE_QUESTION_AGY_READONLY_TOOLS]);
    assert.deepEqual(agyReq.artifact.snapshot.allowedNativeTools, [...SIDE_QUESTION_AGY_READONLY_TOOLS]);
    assert.equal(agyReq.artifact.subagentSpec.enableWriteTools, false);
    assert.equal(agyReq.artifact.subagentSpec.enableMcpTools, false);
    assert.deepEqual(agyReq.artifact.snapshot.resolvedMcpServers, []);
    assert.deepEqual(agyReq.mcpServers, {});

    // 3. Read-only Claude Code open request
    const claudeResolved: ResolvedManagedHarnessModel = {
      harness: 'claude-code',
      requestedModel: 'claude-haiku-4-5',
      resolvedModel: 'claude-haiku-4-5',
      modelSource: 'explicit',
    };
    const claudeDefaultReq = prepareSideQuestionOpenRequest({
      daemonSessionId: 'btw_zero_claude',
      conversationId: 'conv_ro',
      cwd,
      stateDir,
      systemPrompt: SIDE_QUESTION_SYSTEM_PROMPT,
      resolved: claudeResolved,
    }).request;
    assert.equal(claudeDefaultReq.artifact.partnerId, 'side_question');
    assert.deepEqual(claudeDefaultReq.nativeTools, []);
    assert.deepEqual(claudeDefaultReq.artifact.snapshot.allowedNativeTools, []);

    const claudeRoReq = prepareSideQuestionOpenRequest({
      daemonSessionId: 'btw_ro_claude',
      conversationId: 'conv_ro',
      cwd,
      stateDir,
      systemPrompt: SIDE_QUESTION_READONLY_SYSTEM_PROMPT,
      resolved: claudeResolved,
      enableReadOnlyTools: true,
    }).request;
    assert.equal(claudeRoReq.artifact.partnerId, 'side_question_ro');
    assert.deepEqual(claudeRoReq.nativeTools, [...SIDE_QUESTION_CLAUDE_READONLY_TOOLS]);
    assert.deepEqual(claudeRoReq.artifact.snapshot.allowedNativeTools, [...SIDE_QUESTION_CLAUDE_READONLY_TOOLS]);
    assert.equal(claudeRoReq.artifact.subagentSpec.enableWriteTools, false);
    assert.equal(claudeRoReq.artifact.subagentSpec.enableMcpTools, false);
    assert.deepEqual(claudeRoReq.artifact.snapshot.resolvedMcpServers, []);
    assert.deepEqual(claudeRoReq.mcpServers, {});
  });

  it('forwards attachments, sets readOnlyToolsEnabled meta, streams SSE tool events, and leaves SQLite messages & memories untouched', async () => {
    const root = makeTempDir('mbot-t183-sse-');
    const partnersRootDir = path.join(root, 'partners');
    const workspaceRoot = path.join(root, 'workspace');
    const stateDir = path.join(root, '.mbot');
    for (const d of [partnersRootDir, workspaceRoot, stateDir]) fs.mkdirSync(d, { recursive: true });

    const claudeRig = createBtwToolCapturingAdapter('claude-code');
    const agyRig = createBtwToolCapturingAdapter('agy');
    const service = new MbotDaemonService({
      dbPath: path.join(stateDir, 'daemon.db'),
      partnersRootDir,
      workspaceRoot,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': claudeRig.adapter, agy: agyRig.adapter },
      registerAgentsJson: 'none',
    });
    await service.engineService.upsertClaudeProvider({
      id: 'test-claude',
      name: 'Test Claude',
      providerKind: 'anthropic-official',
      activate: true,
    });
    const server = createDaemonHttpServer(service, { port: 0, webUiDistDir: false });
    const addr = await server.start();

    try {
      const conv = await service.createConversation({
        id: 'conv_t183_stream',
        kind: 'dm',
        agentMode: 'main-agent',
        title: 'T183 Stream Chat',
        cwd: workspaceRoot,
        members: [],
      });

      const attachments = [makeAttachment(1), makeAttachment(2)];

      // 1. Read-only SSE stream with attachments on Claude Code
      const sseRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/btw/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Inspect src/index.ts with attached screenshots',
          model: 'claude-haiku-4-5',
          attachments,
          enableReadOnlyTools: true,
        }),
      });
      assert.equal(sseRes.status, 200);
      const frames = parseSseFrames(await sseRes.text());
      assert.equal(frames[0]?.event, 'meta');
      const meta = frames[0]?.data as { model: string; harness: string; readOnlyToolsEnabled?: boolean };
      assert.equal(meta.model, 'claude-haiku-4-5');
      assert.equal(meta.harness, 'claude-code');
      assert.equal(meta.readOnlyToolsEnabled, true);

      const toolFrames = frames.filter((f) => f.event === 'tool').map((f) => f.data as {
        toolName: string;
        summary?: string;
        status: string;
      });
      assert.deepEqual(toolFrames, [
        { toolName: 'Read', summary: 'src/index.ts', status: 'running' },
        { toolName: 'Read', summary: 'src/index.ts', status: 'completed' },
      ]);

      const doneFrame = frames[frames.length - 1];
      assert.equal(doneFrame?.event, 'done');
      assert.equal((doneFrame?.data as SideQuestionResult).answer, 'Inspected safely.');

      assert.equal(claudeRig.openRequests.length, 1);
      assert.equal(claudeRig.openRequests[0]?.artifact.subagentSpec.systemPrompt, SIDE_QUESTION_READONLY_SYSTEM_PROMPT);
      assert.deepEqual(claudeRig.openRequests[0]?.nativeTools, [...SIDE_QUESTION_CLAUDE_READONLY_TOOLS]);
      assert.deepEqual(claudeRig.sentPrompts[0]?.attachments, attachments);
      assert.equal(claudeRig.closedSessionIds.length, 1);

      // 2. Default (enableReadOnlyTools omitted -> false) on AGY emits readOnlyToolsEnabled=false and zero tools
      const agyStreamRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/btw/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Plain zero-tool AGY question',
          model: 'gemini-2.5-flash',
          attachments: [makeAttachment(3)],
        }),
      });
      assert.equal(agyStreamRes.status, 200);
      const agyFrames = parseSseFrames(await agyStreamRes.text());
      const agyMeta = agyFrames[0]?.data as { harness: string; readOnlyToolsEnabled?: boolean };
      assert.equal(agyMeta.harness, 'agy');
      assert.equal(agyMeta.readOnlyToolsEnabled, false);
      assert.equal(agyRig.openRequests[0]?.artifact.partnerId, 'side_question');
      assert.equal(agyRig.openRequests[0]?.artifact.subagentSpec.systemPrompt, SIDE_QUESTION_SYSTEM_PROMPT);
      assert.deepEqual(agyRig.openRequests[0]?.nativeTools, []);
      assert.deepEqual(agyRig.sentPrompts[0]?.attachments, [makeAttachment(3)]);

      // 3. Rejects > 6 attachments with 400
      const tooManyRes = await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/btw/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Too many',
          attachments: [1, 2, 3, 4, 5, 6, 7].map(makeAttachment),
        }),
      });
      assert.equal(tooManyRes.status, 400);

      // 4. Hard invariant: 0 SQLite messages & 0 partner_memories written
      assert.equal(service.store.listMessages({ conversationId: conv.id }).length, 0);
      const memoryCount = (
        service.store.db.prepare('SELECT COUNT(*) AS cnt FROM partner_memories').get() as { cnt: number }
      ).cnt;
      assert.equal(memoryCount, 0);
    } finally {
      await server.stop();
      await service.close({ killSessions: true });
    }
  });
});
