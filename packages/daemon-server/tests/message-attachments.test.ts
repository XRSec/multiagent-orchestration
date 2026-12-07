/**
 * Purpose: Integration test for ImageAttachment persistence and prompt dispatch over HTTP.
 * Context: Verifies POST /api/conversations/:id/messages stores meta.attachments and forwards ImageAttachment[] to HarnessSessionHandle.sendPrompt.
 * Exports/Usage: Executed via `node --test tests/message-attachments.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  ImageAttachment,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon } from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RecordedPrompt {
  partnerId: string;
  text: string;
  attachments?: readonly ImageAttachment[];
}

interface RecordingAdapterOptions {
  recordedPrompts: RecordedPrompt[];
  recordedSteers?: RecordedPrompt[];
  sessionIds?: string[];
  holdTurns?: boolean;
}

function createRecordingAdapter(harness: HarnessId, opts: RecordingAdapterOptions): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `sess_${harness}_${++seq}`;
      opts.sessionIds?.push(sessionId);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text, attachments }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          opts.recordedPrompts.push({ partnerId: request.artifact.partnerId, text, attachments });
          state = 'running';
          if (!opts.holdTurns) {
            queueMicrotask(() => {
              if (state === 'closed') return;
              const ts = new Date().toISOString();
              emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text });
              emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'received image' });
              state = 'idle';
              emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' });
            });
          }
          return { turnId: tid };
        },
        async steer({ text, attachments }) {
          opts.recordedSteers?.push({ partnerId: request.artifact.partnerId, text, attachments });
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; },
        async close() { state = 'closed'; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

async function apiJson(baseUrl: string, method: string, routePath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as { ok: boolean; data?: unknown; error?: { code: string; message: string } } };
}

describe('Message ImageAttachment persistence and prompt dispatch', () => {
  it('stores meta.attachments and forwards ImageAttachment[] to HarnessSessionHandle.sendPrompt', async () => {
    const root = makeTempDir('mbot-img-attach-');
    const partnersRootDir = path.join(root, 'partners');
    const partnerDir = path.join(partnersRootDir, 'vision-bot');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify({
      id: 'vision-bot', name: 'Vision Bot', description: 'Image helper', defaultHarness: 'agy',
      modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [],
    }));
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'You inspect images.\n');

    const recorded: RecordedPrompt[] = [];
    const daemon = createMbotDaemon({
      partnersRootDir, workspaceRoot: root, stateDir: path.join(root, '.mbot'),
      brokerMode: 'in-process',
      adapters: {
        agy: createRecordingAdapter('agy', { recordedPrompts: recorded }),
        'claude-code': createRecordingAdapter('claude-code', { recordedPrompts: recorded }),
      },
      registerAgentsJson: 'none', webUiDistDir: false,
    });
    const addr = await daemon.start();
    try {
      const convRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations', {
        id: 'conv_img', kind: 'dm', title: 'Image Test', cwd: root,
        members: [{ partnerId: 'vision-bot', role: 'lead' }],
      });
      assert.equal(convRes.status, 201);

      const sampleAttachment: ImageAttachment = {
        id: 'att_1',
        name: 'diagram.png',
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      };

      const emptyRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations/conv_img/messages', { content: '   ' });
      assert.equal(emptyRes.status, 400);

      const postRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations/conv_img/messages', {
        content: '',
        attachments: [sampleAttachment],
      });
      assert.equal(postRes.status, 200);
      const posted = postRes.json.data as { userMessage: { meta?: { attachments?: ImageAttachment[] } } };
      assert.deepEqual(posted.userMessage.meta?.attachments, [sampleAttachment]);

      const listRes = await apiJson(addr.baseUrl, 'GET', '/api/conversations/conv_img/messages');
      assert.equal(listRes.status, 200);
      const messages = listRes.json.data as Array<{ senderKind: string; meta?: { attachments?: ImageAttachment[] } }>;
      const persistedUser = messages.find((m) => m.senderKind === 'user');
      assert.deepEqual(persistedUser?.meta?.attachments, [sampleAttachment]);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].partnerId, 'vision-bot');
      assert.deepEqual(recorded[0].attachments, [sampleAttachment]);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });

  it('forwards ImageAttachment[] on deliveryMode: steer and POST /api/sessions/:id/steer', async () => {
    const root = makeTempDir('mbot-img-steer-');
    const partnersRootDir = path.join(root, 'partners');
    const partnerDir = path.join(partnersRootDir, 'vision-bot');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(path.join(partnerDir, 'manifest.json'), JSON.stringify({
      id: 'vision-bot', name: 'Vision Bot', description: 'Image helper', defaultHarness: 'agy',
      modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [],
    }));
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'You inspect images.\n');

    const recordedPrompts: RecordedPrompt[] = [];
    const recordedSteers: RecordedPrompt[] = [];
    const sessionIds: string[] = [];
    const daemon = createMbotDaemon({
      partnersRootDir, workspaceRoot: root, stateDir: path.join(root, '.mbot'),
      brokerMode: 'in-process',
      adapters: {
        agy: createRecordingAdapter('agy', { recordedPrompts, recordedSteers, sessionIds, holdTurns: true }),
        'claude-code': createRecordingAdapter('claude-code', { recordedPrompts, recordedSteers, sessionIds, holdTurns: true }),
      },
      registerAgentsJson: 'none', webUiDistDir: false,
    });
    const addr = await daemon.start();
    try {
      const convRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations', {
        id: 'conv_steer_img', kind: 'dm', title: 'Steer Image Test', cwd: root,
        members: [{ partnerId: 'vision-bot', role: 'lead' }],
      });
      assert.equal(convRes.status, 201);

      const startRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations/conv_steer_img/messages', {
        content: 'Start long running turn',
      });
      assert.equal(startRes.status, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sessionIds.length, 1);

      const steerAtt1: ImageAttachment = {
        id: 'att_steer_1',
        name: 'steer1.png',
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      };
      const steerMsgRes = await apiJson(addr.baseUrl, 'POST', '/api/conversations/conv_steer_img/messages', {
        content: '',
        attachments: [steerAtt1],
        deliveryMode: 'steer',
      });
      assert.equal(steerMsgRes.status, 200);
      const steerMsgData = steerMsgRes.json.data as {
        userMessage: { meta?: { attachments?: ImageAttachment[] } };
        dispatches: Array<{ action: string }>;
      };
      assert.deepEqual(steerMsgData.userMessage.meta?.attachments, [steerAtt1]);
      assert.equal(steerMsgData.dispatches[0]?.action, 'steered');
      assert.equal(recordedSteers.length, 1);
      assert.deepEqual(recordedSteers[0].attachments, [steerAtt1]);

      const invalidSteer = await apiJson(addr.baseUrl, 'POST', `/api/sessions/${sessionIds[0]}/steer`, {
        text: '   ',
      });
      assert.equal(invalidSteer.status, 400);

      const steerAtt2: ImageAttachment = {
        id: 'att_steer_2',
        name: 'steer2.png',
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      };
      const directSteerRes = await apiJson(addr.baseUrl, 'POST', `/api/sessions/${sessionIds[0]}/steer`, {
        text: 'Inspect this too',
        attachments: [steerAtt2],
      });
      assert.equal(directSteerRes.status, 200);
      assert.equal(recordedSteers.length, 2);
      assert.equal(recordedSteers[1].text, 'Inspect this too');
      assert.deepEqual(recordedSteers[1].attachments, [steerAtt2]);
    } finally {
      await daemon.stop({ killSessions: true });
    }
  });
});
