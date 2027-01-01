/**
 * Purpose: Unit and sandbox integration tests for Track T139 codemode peer-comms and cross-domain dispatch tools.
 * Context: Verifies createCodemodePeerCommsTools validation, error codes, createCodemodeToolsApi wiring, executeCodemode sandbox, describeCodemodeTools, and CODEMODE_TOOL_DESCRIPTOR.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t139-peer-comms-tools.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  MAX_PEER_COMMS_TIMEOUT_MS,
  PEER_COMMS_INVALID_INPUT_CODE,
  PEER_COMMS_UNAVAILABLE_CODE,
  createCodemodePeerCommsTools,
  createCodemodeToolsApi,
  describeCodemodeTools,
  executeCodemode,
  type GroupDispatchToolBridge,
  type PeerCommsToolBridge,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t139-peer-comms-'));
  tempDirs.push(dir);
  return dir;
}

interface RecordedPeerCalls {
  readonly listPeers: unknown[];
  readonly sendToPeer: unknown[];
  readonly dispatchCrossConversation: unknown[];
}

function makeMockPeerCommsBridge(): { calls: RecordedPeerCalls; bridge: PeerCommsToolBridge } {
  const calls: RecordedPeerCalls = {
    listPeers: [],
    sendToPeer: [],
    dispatchCrossConversation: [],
  };
  const bridge: PeerCommsToolBridge = {
    listPeers(input) {
      calls.listPeers.push(input ?? {});
      return { caller: { partnerId: 'lead', conversationId: 'conv-1' }, groupMembers: [], allPartners: [], conversations: [], ...input };
    },
    sendToPeer(input) {
      calls.sendToPeer.push(input);
      return { dispatched: true, mode: 'direct_peer', ...input };
    },
    dispatchCrossConversation(input) {
      calls.dispatchCrossConversation.push(input);
      return { dispatched: true, mode: 'cross_domain', replyText: 'ACK', ...input };
    },
  };
  return { calls, bridge };
}

function makeStubDispatchBridge(peerComms?: PeerCommsToolBridge): GroupDispatchToolBridge {
  return {
    dispatchJob: () => ({ jobId: 'j1', status: 'running' }),
    manageJob: () => ({ ok: true }),
    askLead: () => ({ questionId: 'q1' }),
    replyLead: () => ({ notified: true }),
    answerWorker: () => ({ delivered: true }),
    acquireVerifyLock: () => ({ acquired: true, token: 'tok' }),
    releaseVerifyLock: () => ({ released: true }),
    ...(peerComms ? { peerComms } : {}),
  };
}

const INVALID_RE = new RegExp(PEER_COMMS_INVALID_INPUT_CODE.replace(/[[\]]/g, '\\$&'));
const UNAVAILABLE_RE = new RegExp(PEER_COMMS_UNAVAILABLE_CODE.replace(/[[\]]/g, '\\$&'));

describe('Track T139 Part A: Codemode Peer Comms & Cross-Domain Tools', () => {
  it('validates and normalizes inputs across list_peers, send_to_peer, and dispatch_cross_conversation', async () => {
    const { calls, bridge } = makeMockPeerCommsBridge();
    const tools = createCodemodePeerCommsTools(bridge);

    const peers = await tools.list_peers({ scope: 'group', includeArchived: true });
    assert.equal(peers.scope, 'group');
    assert.deepEqual(calls.listPeers[0], { scope: 'group', includeArchived: true });

    await tools.list_peers();
    assert.deepEqual(calls.listPeers[1], {});

    const sent = await tools.send_to_peer({
      target: '  peer-beta  ',
      message: '  Please review schema.  ',
      conversationId: '  ',
      threadId: null,
      deliveryMode: 'steer',
      replyExpected: true,
    });
    assert.equal(sent.dispatched, true);
    assert.deepEqual(calls.sendToPeer[0], {
      target: 'peer-beta',
      message: 'Please review schema.',
      threadId: null,
      deliveryMode: 'steer',
      replyExpected: true,
    });

    const cross = await tools.dispatch_cross_conversation({
      targetConversationId: ' conv-group-1 ',
      targetPartnerId: ' lead-alpha ',
      message: '  Sync release status  ',
      title: ' Release ',
      cwd: ' /tmp/proj ',
      threadId: ' thr-1 ',
      deliveryMode: 'queue',
      waitForReply: true,
      timeoutMs: 999_999,
    });
    assert.equal(cross.replyText, 'ACK');
    assert.deepEqual(calls.dispatchCrossConversation[0], {
      targetConversationId: 'conv-group-1',
      targetPartnerId: 'lead-alpha',
      message: 'Sync release status',
      title: 'Release',
      cwd: '/tmp/proj',
      threadId: 'thr-1',
      deliveryMode: 'queue',
      waitForReply: true,
      timeoutMs: MAX_PEER_COMMS_TIMEOUT_MS,
    });

    await tools.dispatch_cross_conversation({
      targetPartnerId: 'specialist',
      message: 'Ping',
      timeoutMs: 100,
    });
    assert.equal((calls.dispatchCrossConversation[1] as { timeoutMs?: number }).timeoutMs, 1_000);
  });

  it('rejects malformed inputs with [PEER_COMMS_INVALID_INPUT]', async () => {
    const { bridge } = makeMockPeerCommsBridge();
    const tools = createCodemodePeerCommsTools(bridge);

    await assert.rejects(() => tools.list_peers(null as never), INVALID_RE);
    await assert.rejects(() => tools.list_peers([] as never), INVALID_RE);
    await assert.rejects(() => tools.list_peers({ scope: 'bad' as never }), INVALID_RE);
    await assert.rejects(() => tools.list_peers({ includeArchived: 'yes' as never }), INVALID_RE);

    await assert.rejects(() => tools.send_to_peer(null as never), INVALID_RE);
    await assert.rejects(() => tools.send_to_peer({ target: '  ', message: 'hi' }), INVALID_RE);
    await assert.rejects(() => tools.send_to_peer({ target: 'peer-b', message: '' }), INVALID_RE);
    await assert.rejects(() => tools.send_to_peer({ target: 'peer-b', message: 'hi', deliveryMode: 'preempt' as never }), INVALID_RE);
    await assert.rejects(() => tools.send_to_peer({ target: 'peer-b', message: 'hi', replyExpected: 'true' as never }), INVALID_RE);
    await assert.rejects(() => tools.send_to_peer({ target: 'peer-b', message: 'hi', conversationId: 123 as never }), INVALID_RE);

    await assert.rejects(() => tools.dispatch_cross_conversation(null as never), INVALID_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ message: 'hi' }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ targetPartnerId: 'p1', message: '  ' }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ targetPartnerId: 'p1', message: 'hi', deliveryMode: 'bad' as never }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ targetPartnerId: 'p1', message: 'hi', waitForReply: 1 as never }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ targetPartnerId: 'p1', message: 'hi', timeoutMs: 0 }), INVALID_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ targetPartnerId: 'p1', message: 'hi', timeoutMs: Number.NaN }), INVALID_RE);
  });

  it('throws [MBOT_PEER_COMMS_UNAVAILABLE] when peerComms bridge is missing', async () => {
    const tools = createCodemodePeerCommsTools(undefined);
    await assert.rejects(() => tools.list_peers(), UNAVAILABLE_RE);
    await assert.rejects(() => tools.send_to_peer({ target: 'p1', message: 'hi' }), UNAVAILABLE_RE);
    await assert.rejects(() => tools.dispatch_cross_conversation({ targetPartnerId: 'p1', message: 'hi' }), UNAVAILABLE_RE);
  });

  it('executes all 3 peer comms tools end-to-end via createCodemodeToolsApi({ dispatchBridge: { ..., peerComms } }) + executeCodemode', async () => {
    const ws = makeTempWorkspace();
    const { calls, bridge } = makeMockPeerCommsBridge();
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'agy' });
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-t139',
      workspaceRoot: ws,
      snapshot: artifact.snapshot,
      dispatchBridge: makeStubDispatchBridge(bridge),
    });

    const res = await executeCodemode({
      tools: toolsApi as unknown as Record<string, unknown>,
      code: `
        const peers = await tools.list_peers({ scope: 'all' });
        const direct = await tools.send_to_peer({ target: 'peer-beta', message: 'Check contract', replyExpected: true });
        const cross = await tools.dispatch_cross_conversation({ targetPartnerId: 'ext-specialist', message: 'Audit API', waitForReply: true, timeoutMs: 15000 });
        return { peers, direct, cross };
      `,
    });

    assert.equal(res.ok, true, res.error);
    const out = res.result as Record<string, Record<string, unknown>>;
    assert.equal(out.direct?.dispatched, true);
    assert.equal(out.direct?.mode, 'direct_peer');
    assert.equal(out.cross?.dispatched, true);
    assert.equal(out.cross?.replyText, 'ACK');
    assert.equal(calls.listPeers.length, 1);
    assert.equal(calls.sendToPeer.length, 1);
    assert.equal(calls.dispatchCrossConversation.length, 1);

    const noBridgeApi = createCodemodeToolsApi({
      partnerId: 'lead',
      conversationId: 'conv-t139-nobridge',
      workspaceRoot: ws,
      snapshot: artifact.snapshot,
      dispatchBridge: makeStubDispatchBridge(),
    });
    const failRes = await executeCodemode({
      tools: noBridgeApi as unknown as Record<string, unknown>,
      code: `return await tools.send_to_peer({ target: 'peer-beta', message: 'ping' });`,
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.error ?? '', UNAVAILABLE_RE);
  });

  it('exposes schemas via describeCodemodeTools and documents all 3 tools in CODEMODE_TOOL_DESCRIPTOR', () => {
    const names = ['list_peers', 'send_to_peer', 'dispatch_cross_conversation'] as const;
    const described = describeCodemodeTools({ names: [...names] });
    assert.equal(described.unknownNames, undefined);
    assert.equal(described.tools.length, 3);
    assert.deepEqual(described.tools.map((t) => t.name), [...names]);

    for (const toolName of names) {
      assert.match(CODEMODE_TOOL_DESCRIPTOR.description, new RegExp(`\\b${toolName}\\b`));
    }
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /DM-first/i);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /groupMembers.*allPartners.*dmConversationId/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /workflow_advance\(\{.*'completed'/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /allowed binaries:.*no python3/);
    const crossSchema = described.tools.find((t) => t.name === 'dispatch_cross_conversation');
    assert.match(crossSchema?.description ?? '', /DM-first/i);
    assert.match(crossSchema?.description ?? '', /omit targetConversationId/i);
  });
});
