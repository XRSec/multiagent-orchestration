/**
 * Purpose: Unit tests for Phase 8 bridge contracts and codemode tools.peer_activity delegation/fallback.
 * Context: Verifies SessionRole, DistillMode, TurnUsageMetrics, PeerActivityItem exports and BlackboardReader.peerActivity wiring.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  DISTILL_MODES,
  DistillModeSchema,
  MbotRuntimeMcpServer,
  PeerActivityItemSchema,
  SESSION_ROLES,
  SessionRoleSchema,
  TurnUsageMetricsSchema,
  createCodemodeToolsApi,
  type BlackboardReader,
  type DistillMode,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
  type PartnerRuntimeSnapshot,
  type PeerActivityItem,
  type PeerActivityQueryParams,
  type SessionRole,
  type TurnUsageMetrics,
} from '../src/index.ts';
import * as contractsBarrel from '../src/contracts.ts';

function createTestSnapshot(partnerId = 'partner-a'): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: 'soul-sha',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'epoch-sha',
    createdAt: '2026-12-04T00:00:00.000Z',
  };
}

describe('Phase 8 contracts and tools.peer_activity', () => {
  it('exports SessionRole, DistillMode, TurnUsageMetrics, and PeerActivityItem contracts and schemas', () => {
    assert.deepEqual(SESSION_ROLES, ['primary', 'companion_distiller', 'subagent', 'routine', 'ephemeral']);
    assert.deepEqual(DISTILL_MODES, ['auto', 'off']);
    assert.equal(contractsBarrel.SessionRoleSchema, SessionRoleSchema);
    assert.equal(contractsBarrel.DistillModeSchema, DistillModeSchema);
    assert.equal(contractsBarrel.TurnUsageMetricsSchema, TurnUsageMetricsSchema);
    assert.equal(contractsBarrel.PeerActivityItemSchema, PeerActivityItemSchema);

    const role: SessionRole = SessionRoleSchema.parse('companion_distiller');
    const mode: DistillMode = DistillModeSchema.parse('auto');
    const usage: TurnUsageMetrics = TurnUsageMetricsSchema.parse({
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 100,
      totalContextTokens: 2200,
    });
    const peerItem: PeerActivityItem = PeerActivityItemSchema.parse({
      partnerId: 'partner-b',
      conversationId: 'conv-b',
      cwd: '/repo/project',
      latestEntrySeq: 7,
      fact: 'Updated DB schema for session_epochs',
      inferredIntent: 'Prepare rolling epoch persistence',
      touchedFiles: ['packages/daemon-server/src/db/blackboard-schema.ts'],
      rawMessageId: 'msg-42',
      createdAt: '2026-12-04T01:00:00.000Z',
    });

    const completedWithUsage: NormalizedTurnEvent = {
      seq: 1,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      partnerId: 'partner-a',
      timestamp: '2026-12-04T01:00:01.000Z',
      kind: 'turn_completed',
      stopReason: 'end_turn',
      usage,
    };
    const completedWithoutUsage: NormalizedTurnEvent = {
      seq: 2,
      sessionId: 'sess-1',
      turnId: 'turn-2',
      partnerId: 'partner-a',
      timestamp: '2026-12-04T01:00:02.000Z',
      kind: 'turn_completed',
      stopReason: 'end_turn',
    };
    assert.equal(completedWithUsage.kind, 'turn_completed');
    assert.equal(completedWithoutUsage.kind, 'turn_completed');
    assert.equal(role, 'companion_distiller');
    assert.equal(mode, 'auto');
    assert.equal(peerItem.latestEntrySeq, 7);

    const openReqWithRole: Pick<OpenPartnerSessionRequest, 'cwd' | 'sessionRole'> = {
      cwd: '/repo/project',
      sessionRole: role,
    };
    assert.equal(openReqWithRole.sessionRole, 'companion_distiller');
  });

  it('delegates tools.peer_activity to BlackboardReader.peerActivity with default excludeConversationId', async () => {
    const recordedCalls: PeerActivityQueryParams[] = [];
    const sampleItems: PeerActivityItem[] = [
      {
        partnerId: 'partner-b',
        conversationId: 'conv-b',
        cwd: '/repo/project',
        latestEntrySeq: 12,
        fact: 'Refactored auth middleware',
        inferredIntent: null,
        touchedFiles: ['src/auth.ts'],
        rawMessageId: null,
        createdAt: '2026-12-04T02:00:00.000Z',
      },
    ];
    const reader: BlackboardReader = {
      async page() { return { entries: [] }; },
      async search() { return { entries: [] }; },
      async raw() { return null; },
      peerActivity(params) {
        recordedCalls.push(params);
        return sampleItems;
      },
    };

    const tools = createCodemodeToolsApi({
      partnerId: 'partner-a',
      conversationId: 'conv-a',
      workspaceRoot: os.tmpdir(),
      snapshot: createTestSnapshot('partner-a'),
      blackboard: reader,
    });

    const first = await tools.peer_activity({ cwd: '/repo/project', limit: 5 });
    assert.deepEqual(first, { items: sampleItems });
    assert.deepEqual(recordedCalls[0], {
      cwd: '/repo/project',
      excludeConversationId: 'conv-a',
      limit: 5,
    });

    const second = await tools.peer_activity({
      partnerId: 'partner-b',
      excludeConversationId: 'conv-custom',
    });
    assert.deepEqual(second, { items: sampleItems });
    assert.deepEqual(recordedCalls[1], {
      partnerId: 'partner-b',
      excludeConversationId: 'conv-custom',
    });
  });

  it('gracefully returns empty items when blackboard or peerActivity is omitted and exposes peer_activity in MbotRuntimeMcpServer', async () => {
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /peer_activity/);

    const toolsWithoutBoard = createCodemodeToolsApi({
      partnerId: 'partner-a',
      conversationId: 'conv-a',
      workspaceRoot: os.tmpdir(),
      snapshot: createTestSnapshot('partner-a'),
    });
    assert.deepEqual(await toolsWithoutBoard.peer_activity({ cwd: '/repo/project' }), { items: [] });

    const minimalReader: BlackboardReader = {
      async page() { return { entries: [] }; },
      async search() { return { entries: [] }; },
      async raw() { return null; },
    };
    const toolsMinimalBoard = createCodemodeToolsApi({
      partnerId: 'partner-a',
      conversationId: 'conv-a',
      workspaceRoot: os.tmpdir(),
      snapshot: createTestSnapshot('partner-a'),
      blackboard: minimalReader,
    });
    assert.deepEqual(await toolsMinimalBoard.peer_activity({}), { items: [] });

    const asyncReader: BlackboardReader = {
      async page() { return { entries: [] }; },
      async search() { return { entries: [] }; },
      async raw() { return null; },
      async peerActivity() {
        return [
          {
            partnerId: 'partner-c',
            conversationId: 'conv-c',
            cwd: '/repo/project',
            latestEntrySeq: 3,
            fact: 'Added peer_activity test',
            touchedFiles: ['tests/peer.test.ts'],
            createdAt: '2026-12-04T03:00:00.000Z',
          },
        ];
      },
    };
    const toolsAsync = createCodemodeToolsApi({
      partnerId: 'partner-a',
      conversationId: 'conv-a',
      workspaceRoot: os.tmpdir(),
      snapshot: createTestSnapshot('partner-a'),
      blackboard: asyncReader,
    });
    const server = new MbotRuntimeMcpServer({ tools: toolsAsync });
    const { url } = await server.start();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'mbot_codemode',
            arguments: { code: 'return await tools.peer_activity({ cwd: "/repo/project" });' },
          },
        }),
      });
      const json = (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      assert.equal(json.result.isError, false);
      const payload = JSON.parse(json.result.content[0]!.text) as { items: PeerActivityItem[] };
      assert.equal(payload.items.length, 1);
      assert.equal(payload.items[0]?.partnerId, 'partner-c');
    } finally {
      await server.close();
    }
  });
});
