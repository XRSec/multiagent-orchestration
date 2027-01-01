/**
 * Purpose: Unit and integration tests for built-in partner-authorized mbot-control codemode tools.
 * Context: Verifies PartnerManifestSchema.mbotControlEnabled, authorization matrix, forbidden errors, and MbotRuntimeMcpServer execution.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { afterEach, describe, it } from 'node:test';
import {
  CODEMODE_TOOL_DESCRIPTOR,
  MBOT_CONTROL_FORBIDDEN_CODE,
  MbotRuntimeMcpServer,
  PartnerManifestSchema,
  createCodemodeControlTools,
  createCodemodeToolsApi,
  isMbotControlAuthorized,
  type MbotControlBridge,
  type PartnerRuntimeSnapshot,
} from '../src/index.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop();
    if (fn) await fn();
  }
});

interface RecordedControlCalls {
  calls: Array<{ method: string; arg?: unknown }>;
  bridge: MbotControlBridge;
}

function createMockControlBridge(): RecordedControlCalls {
  const calls: Array<{ method: string; arg?: unknown }> = [];
  const bridge: MbotControlBridge = {
    async listPartners() {
      calls.push({ method: 'listPartners' });
      return [{ id: 'default' }, { id: 'research-auditor' }];
    },
    async getPartner(input) {
      calls.push({ method: 'getPartner', arg: input });
      return { id: input.partnerId, name: 'Test Partner' };
    },
    async upsertPartner(input) {
      calls.push({ method: 'upsertPartner', arg: input });
      return { ok: true, mode: input.mode, partnerId: input.partnerId ?? input.partner.id };
    },
    async deletePartner(input) {
      calls.push({ method: 'deletePartner', arg: input });
      return { ok: true, deleted: input.partnerId };
    },
    async getSettings() {
      calls.push({ method: 'getSettings' });
      return { defaultHarness: 'claude-code', hasToken: true };
    },
    async updateSettings(input) {
      calls.push({ method: 'updateSettings', arg: input });
      return { ok: true, updatedKeys: Object.keys(input.patch) };
    },
    async listSmartRoutes() {
      calls.push({ method: 'listSmartRoutes' });
      return [{ id: 'route-1', partnerId: 'research-auditor' }];
    },
    async dispatchConversation(input) {
      calls.push({ method: 'dispatchConversation', arg: input });
      return { ok: true, conversationId: input.conversationId ?? 'conv-new' };
    },
    async getStatus(input) {
      calls.push({ method: 'getStatus', arg: input });
      return { ok: true, status: 'idle', ...input };
    },
  };
  return { calls, bridge };
}

function createDummySnapshot(partnerId: string): PartnerRuntimeSnapshot {
  return {
    partnerId,
    harness: 'claude-code',
    soulSha256: 'sha-soul',
    allowedNativeTools: ['Read'],
    resolvedSkills: [],
    resolvedMcpServers: [],
    runtimeEpochSha256: 'sha-epoch',
    createdAt: '2026-12-07T00:00:00.000Z',
  };
}

async function postJsonRpc(
  url: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await res.json()) as Record<string, unknown>;
}

describe('mbot-control codemode tools', () => {
  it('validates PartnerManifestSchema.mbotControlEnabled optional boolean', () => {
    const base = {
      id: 'research-auditor',
      name: 'Research Auditor',
      description: 'Audits research',
      nativeTools: ['Read'],
      mcpServers: [],
    };
    assert.equal(PartnerManifestSchema.parse(base).mbotControlEnabled, undefined);
    assert.equal(PartnerManifestSchema.parse({ ...base, mbotControlEnabled: true }).mbotControlEnabled, true);
    assert.equal(PartnerManifestSchema.parse({ ...base, mbotControlEnabled: false }).mbotControlEnabled, false);
  });

  it('enforces authorization matrix for default, custom, explicit override, and managed child harnesses', () => {
    assert.equal(isMbotControlAuthorized({ partnerId: 'default' }), true);
    assert.equal(isMbotControlAuthorized({ partnerId: 'default-agy' }), true);
    assert.equal(isMbotControlAuthorized({ partnerId: 'default-claude' }), true);
    assert.equal(isMbotControlAuthorized({ partnerId: '  Default-AGY  ' }), true);

    assert.equal(isMbotControlAuthorized({ partnerId: 'default', mbotControlEnabled: false }), false);
    assert.equal(isMbotControlAuthorized({ partnerId: 'research-auditor' }), false);
    assert.equal(isMbotControlAuthorized({ partnerId: 'research-auditor', mbotControlEnabled: true }), true);

    assert.equal(isMbotControlAuthorized({ partnerId: 'default', isManagedChild: true }), false);
    assert.equal(
      isMbotControlAuthorized({ partnerId: 'default', mbotControlEnabled: true, isManagedChild: true }),
      false,
    );
    assert.equal(
      isMbotControlAuthorized({ partnerId: 'research-auditor', mbotControlEnabled: true, isManagedChild: true }),
      false,
    );
  });

  it('rejects all 9 control methods with [MBOT_CONTROL_FORBIDDEN] when unauthorized and delegates when authorized', async () => {
    const { calls, bridge } = createMockControlBridge();
    const denied = createCodemodeControlTools({ partnerId: 'research-auditor', bridge });
    await assert.rejects(() => denied.mbot_list_partners(), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(() => denied.mbot_get_partner({ partnerId: 'default' }), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(
      () => denied.mbot_upsert_partner({ mode: 'create', partner: { id: 'x' } }),
      /\[MBOT_CONTROL_FORBIDDEN\]/,
    );
    await assert.rejects(() => denied.mbot_delete_partner({ partnerId: 'x' }), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(() => denied.mbot_get_settings(), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(() => denied.mbot_update_settings({ patch: {} }), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(() => denied.mbot_list_smart_routes(), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(() => denied.mbot_dispatch_conversation({ message: 'hi' }), /\[MBOT_CONTROL_FORBIDDEN\]/);
    await assert.rejects(() => denied.mbot_get_status(), /\[MBOT_CONTROL_FORBIDDEN\]/);
    assert.equal(calls.length, 0);

    const managedBlocked = createCodemodeControlTools({
      partnerId: 'default',
      mbotControlEnabled: true,
      isManagedChild: true,
      bridge,
    });
    await assert.rejects(() => managedBlocked.mbot_list_partners(), /\[MBOT_CONTROL_FORBIDDEN\]/);

    const missingBridge = createCodemodeControlTools({ partnerId: 'default' });
    await assert.rejects(() => missingBridge.mbot_list_partners(), /\[MBOT_CONTROL_UNAVAILABLE\]/);

    const allowed = createCodemodeControlTools({ partnerId: 'default', bridge });
    assert.deepEqual(await allowed.mbot_list_partners(), [{ id: 'default' }, { id: 'research-auditor' }]);
    assert.deepEqual(await allowed.mbot_get_partner({ partnerId: 'default' }), { id: 'default', name: 'Test Partner' });
    await allowed.mbot_upsert_partner({ mode: 'edit', partnerId: 'p1', partner: { name: 'P1' } });
    await allowed.mbot_delete_partner({ partnerId: 'p1' });
    await allowed.mbot_get_settings();
    await allowed.mbot_update_settings({ patch: { defaultHarness: 'agy' } });
    await allowed.mbot_list_smart_routes();
    await allowed.mbot_dispatch_conversation({ message: 'Run audit', partnerId: 'research-auditor' });
    await allowed.mbot_get_status({ conversationId: 'conv-1' });
    assert.equal(calls.length, 9);
    assert.equal(MBOT_CONTROL_FORBIDDEN_CODE, '[MBOT_CONTROL_FORBIDDEN]');
  });

  it('wires control tools into CodemodeToolsApi without exposing respond_permission and runs via MbotRuntimeMcpServer', async () => {
    const { bridge } = createMockControlBridge();
    const defaultApi = createCodemodeToolsApi({
      partnerId: 'default',
      conversationId: 'conv-ctrl-1',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('default'),
      controlBridge: bridge,
    });
    assert.equal('respond_permission' in defaultApi, false);

    const customDeniedApi = createCodemodeToolsApi({
      partnerId: 'research-auditor',
      conversationId: 'conv-ctrl-2',
      workspaceRoot: os.tmpdir(),
      snapshot: createDummySnapshot('research-auditor'),
      controlBridge: bridge,
    });

    const server = new MbotRuntimeMcpServer();
    const { url } = await server.start();
    cleanupQueue.push(() => server.close());
    server.registerSession('tok-default', defaultApi);
    server.registerSession('tok-custom', customDeniedApi);

    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /mbot_list_partners/);
    assert.match(CODEMODE_TOOL_DESCRIPTOR.description, /\[MBOT_CONTROL_FORBIDDEN\]/);

    const listResp = (await postJsonRpc(`${url}/tok-default`, 'tools/list')) as {
      result: { tools: Array<{ description: string }> };
    };
    assert.match(listResp.result.tools[0]?.description ?? '', /mbot_dispatch_conversation/);

    const okCall = (await postJsonRpc(`${url}/tok-default`, 'tools/call', {
      name: 'mbot_codemode',
      arguments: { code: 'return await tools.mbot_list_partners();' },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(okCall.result.isError, false);
    assert.match(okCall.result.content[0]?.text ?? '', /research-auditor/);

    const deniedCall = (await postJsonRpc(`${url}/tok-custom`, 'tools/call', {
      name: 'mbot_codemode',
      arguments: { code: 'return await tools.mbot_get_settings();' },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(deniedCall.result.isError, true);
    assert.match(deniedCall.result.content[0]?.text ?? '', /\[MBOT_CONTROL_FORBIDDEN\]/);
  });
});
