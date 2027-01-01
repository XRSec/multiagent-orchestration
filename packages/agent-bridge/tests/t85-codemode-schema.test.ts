/**
 * Purpose: Unit and MCP integration tests for Track T85 Part A.1 codemode self-describing tool schemas.
 * Context: Verifies CODEMODE_TOOL_DESCRIPTOR signatures, CODEMODE_TOOL_SCHEMAS coverage, and tools.describe_tools() via CodemodeToolsApi and MbotRuntimeMcpServer.
 * Exports/Usage: Executed via `node --test packages/agent-bridge/tests/t85-codemode-schema.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  CODEMODE_TOOL_SCHEMAS,
  MbotRuntimeMcpServer,
  createCodemodeToolsApi,
  describeCodemodeTools,
  type PartnerRuntimeSnapshot,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

function createDummySnapshot(partnerId = 'default'): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: 'sha-soul',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'sha-epoch',
    createdAt: '2026-12-10T00:00:00.000Z',
  };
}

const EXPECTED_BUILT_IN_TOOLS = [
  'board_read',
  'board_affairs_patch',
  'board_digest_upsert',
  'board_digest_patch',
  'board_digests',
  'board_page',
  'board_search',
  'board_raw',
  'board_compact',
  'workflow_activate',
  'workflow_advance',
  'workflow_control',
  'dispatch_job',
  'manage_job',
  'ask_lead',
  'reply_lead',
  'answer_worker',
  'acquire_verify_lock',
  'release_verify_lock',
  'spawn_harness',
  'wait_harness',
  'list_harnesses',
  'read_harness',
  'steer_harness',
  'abort_harness',
  'run_readonly_cmd',
  'describe_tools',
] as const;

describe('T85 Part A.1 codemode self-describing schemas', () => {
  it('documents exact blackboard write & describe_tools signatures in CODEMODE_TOOL_DESCRIPTOR', () => {
    const desc = CODEMODE_TOOL_DESCRIPTOR.description;
    for (const token of [
      'board_affairs_patch(',
      'patches:',
      'action:',
      'board_digest_upsert(',
      'scopeType?:',
      'keyId?',
      'prefix?:',
      'board_digest_patch(',
      'board_digests(',
      'describe_tools({ names? })',
      'board_page(',
      'board_search(',
      'board_raw(',
      'peer_activity(',
      'send_to_peer(',
      'list_peers(',
    ]) {
      assert.ok(desc.includes(token), `CODEMODE_TOOL_DESCRIPTOR missing token: ${token}`);
    }
  });

  it('exports CODEMODE_TOOL_SCHEMAS covering all built-in tools.* methods', () => {
    for (const toolName of EXPECTED_BUILT_IN_TOOLS) {
      const schema = CODEMODE_TOOL_SCHEMAS[toolName];
      assert.ok(schema, `Missing schema for ${toolName}`);
      assert.equal(schema.name, toolName);
      assert.ok(schema.signature.startsWith(`${toolName}(`), `Bad signature for ${toolName}`);
      assert.ok(schema.description.length > 0, `Empty description for ${toolName}`);
      assert.equal(schema.inputSchema.type, 'object');
    }

    const affairsProps = (CODEMODE_TOOL_SCHEMAS.board_affairs_patch.inputSchema as {
      properties: Record<string, { items?: { properties?: Record<string, unknown>; required?: string[] } }>;
      required?: string[];
    });
    assert.deepEqual(affairsProps.required, ['patches']);
    assert.ok(affairsProps.properties.patches?.items?.properties?.action);
    assert.deepEqual(affairsProps.properties.patches?.items?.required, ['action']);
  });

  it('filters, deduplicates, and reports unknownNames via describeCodemodeTools', () => {
    const all = describeCodemodeTools();
    assert.ok(all.tools.length >= EXPECTED_BUILT_IN_TOOLS.length);
    assert.equal(all.unknownNames, undefined);

    const filtered = describeCodemodeTools({
      names: [' board_affairs_patch ', 'board_digest_upsert', 'board_affairs_patch', 'nonexistent_tool'],
    });
    assert.deepEqual(
      filtered.tools.map((t) => t.name),
      ['board_affairs_patch', 'board_digest_upsert'],
    );
    assert.deepEqual(filtered.unknownNames, ['nonexistent_tool']);
  });

  it('exposes tools.describe_tools() on CodemodeToolsApi and inside MbotRuntimeMcpServer sandbox', async () => {
    const toolsApi = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-t85',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('default'),
    });

    assert.ok(toolsApi.describe_tools);
    const direct = await toolsApi.describe_tools({ names: ['board_digest_patch', 'describe_tools'] });
    assert.deepEqual(
      direct.tools.map((t) => t.name),
      ['board_digest_patch', 'describe_tools'],
    );

    const server = new MbotRuntimeMcpServer({ tools: toolsApi });
    const { url } = await server.start();
    cleanupQueue.push(() => server.close());

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'mbot_codemode',
          arguments: { code: 'return await tools.describe_tools({ names: ["board_affairs_patch"] });' },
        },
      }),
    });
    const payload = (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(payload.result.isError, false);
    const parsed = JSON.parse(payload.result.content[0]!.text) as { tools: Array<{ name: string; signature: string }> };
    assert.equal(parsed.tools.length, 1);
    assert.equal(parsed.tools[0]?.name, 'board_affairs_patch');
    assert.ok(parsed.tools[0]?.signature.includes('patches'));
  });
});
