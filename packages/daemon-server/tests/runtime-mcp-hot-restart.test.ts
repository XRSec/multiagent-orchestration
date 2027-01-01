/**
 * Purpose: End-to-end hot-restart tests for fixed-path :port/mcp/runtime/:token mounting and lazy session rebinding.
 * Context: Verifies deterministic rt_<24hex> tokens, URL continuity across restarts, lazy tools/call rebinding, single-flight dedup, and 404 handling.
 * Exports/Usage: Executed via `node --test tests/runtime-mcp-hot-restart.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  createMbotDaemon,
  deriveRuntimeSessionToken,
  type MbotDaemon,
} from '../src/index.ts';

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

function setupWorkspace() {
  const workspaceRoot = makeTempDir('mbot-runtime-hot-restart-');
  const partnersRootDir = path.join(workspaceRoot, 'partners');
  const stateDir = path.join(workspaceRoot, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.db');
  const partnerDir = path.join(partnersRootDir, 'lead-dev');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'lead-dev',
      name: 'Lead Dev',
      description: 'Test partner',
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'You are Lead Dev.\n');
  return { workspaceRoot, partnersRootDir, stateDir, dbPath };
}

function createFakeAdapter(): {
  adapter: HarnessAdapter;
  opened: Array<{ sessionId: string; runtimeMcpUrl?: string }>;
} {
  const opened: Array<{ sessionId: string; runtimeMcpUrl?: string }> = [];
  let seq = 0;
  const adapter: HarnessAdapter = {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `sess_rt_${++seq}`;
      const runtimeGrant = request.artifact.snapshot.resolvedMcpServers.find((m) => m.name === 'mbot-runtime');
      const runtimeMcpUrl = runtimeGrant?.spec.type === 'http' ? runtimeGrant.spec.url : undefined;
      opened.push({ sessionId, runtimeMcpUrl });
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let state: 'idle' | 'closed' = 'idle';
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: request.artifact.harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: request.artifact.harness,
          cwd: request.cwd,
          state,
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
  return { adapter, opened };
}

function startDaemonInstance(
  paths: { workspaceRoot: string; partnersRootDir: string; stateDir: string; dbPath: string },
  adapter: HarnessAdapter,
  port: number,
): MbotDaemon {
  return createMbotDaemon({
    ...paths,
    brokerMode: 'in-process',
    adapters: { agy: adapter, 'claude-code': adapter },
    autoStartScheduler: false,
    webUiDistDir: false,
    port,
  });
}

async function postRpc(url: string, method: string, params?: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  const body = (await res.json()) as {
    jsonrpc: string;
    id: string | number | null;
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { code: number; message: string };
  };
  return { status: res.status, body };
}

describe('Runtime MCP fixed-mount & hot-restart lazy rebinding', () => {
  it('derives deterministic rt_* tokens, keeps URL across restarts, lazy-rebinds tools/call with single-flight dedup, and 404s unknown tokens', async () => {
    const paths = setupWorkspace();
    const { adapter, opened } = createFakeAdapter();
    const convId = 'conv_hot_rebind';
    const partnerId = 'lead-dev';
    const expectedToken = deriveRuntimeSessionToken(convId, partnerId);
    assert.match(expectedToken, /^rt_[0-9a-f]{24}$/);

    // (a) Daemon1: external mode, fixed mount URL, persist conversation + scope session + blackboard entry
    const daemon1 = startDaemonInstance(paths, adapter, 0);
    let fixedPort = 0;
    let runtimeUrl = '';
    try {
      const addr1 = await daemon1.start();
      fixedPort = addr1.port;
      assert.equal(daemon1.service.sessionPool.runtimeMcpHost.isExternalMode, true);

      await daemon1.service.createConversation({
        id: convId,
        kind: 'dm',
        title: 'Hot Rebind Room',
        cwd: paths.workspaceRoot,
        members: [{ partnerId, role: 'lead' }],
      });
      daemon1.service.blackboardStore.appendEntry({
        conversationId: convId,
        actorId: partnerId,
        summary: 'survived-hot-restart',
      });
      await daemon1.service.sessionPool.ensureScopeSession({
        conversationId: convId,
        threadId: null,
        partnerId,
        harness: 'agy',
        cwd: paths.workspaceRoot,
      });

      const binding = daemon1.service.sessionPool.runtimeMcpHost.getBinding(partnerId, convId);
      assert.ok(binding && binding.effectiveSpec.type === 'http');
      runtimeUrl = `${addr1.baseUrl}/mcp/runtime/${expectedToken}`;
      assert.equal(binding.effectiveSpec.url, runtimeUrl);
      assert.equal(opened[0]?.runtimeMcpUrl, runtimeUrl);
      assert.ok(daemon1.service.store.getPartnerScopeSession(convId, null, partnerId));
    } finally {
      await daemon1.stop({ killSessions: false });
    }

    // (b)-(c)-(e) Daemon2 on exact same port & DB: URL matches, direct tools/call without initialize lazy-rebinds, ping/GET/DELETE & 404 work
    const daemon2 = startDaemonInstance(paths, adapter, fixedPort);
    try {
      const addr2 = await daemon2.start();
      assert.equal(addr2.port, fixedPort);
      assert.equal(`${addr2.baseUrl}/mcp/runtime/${expectedToken}`, runtimeUrl);
      assert.equal(daemon2.service.sessionPool.runtimeMcpHost.isExternalMode, true);

      const callRes = await postRpc(runtimeUrl, 'tools/call', {
        name: 'mbot_codemode',
        arguments: { code: 'return await tools.board_page({ limit: 5 });' },
      });
      assert.equal(callRes.status, 200);
      assert.equal(callRes.body.result?.isError, false);
      const page = JSON.parse(callRes.body.result?.content?.[0]?.text ?? '{}') as {
        entries: Array<{ summary: string }>;
      };
      assert.equal(page.entries[0]?.summary, 'survived-hot-restart');

      const pingRes = await postRpc(runtimeUrl, 'ping');
      assert.equal(pingRes.status, 200);
      assert.deepEqual(pingRes.body.result, {});

      const getRes = await fetch(runtimeUrl, { method: 'GET' });
      assert.equal(getRes.status, 405);

      const delRes = await fetch(runtimeUrl, { method: 'DELETE' });
      assert.equal(delRes.status, 204);

      for (const badToken of ['rt_000000000000000000000000', 'non-rt-token']) {
        const badUrl = `${addr2.baseUrl}/mcp/runtime/${badToken}`;
        const badRes = await postRpc(badUrl, 'tools/call', {
          name: 'mbot_codemode',
          arguments: { code: 'return 1;' },
        });
        assert.equal(badRes.status, 404);
        assert.equal(badRes.body.error?.code, -32001);
      }
    } finally {
      await daemon2.stop({ killSessions: false });
    }

    // (d) Daemon3 on same port & DB: 5 concurrent tools/call requests trigger bindSession exactly once (single-flight)
    const daemon3 = startDaemonInstance(paths, adapter, fixedPort);
    try {
      await daemon3.start();
      const host = daemon3.service.sessionPool.runtimeMcpHost;
      const origBind = host.bindSession.bind(host);
      let bindCalls = 0;
      host.bindSession = async (input) => {
        bindCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return origBind(input);
      };

      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          postRpc(runtimeUrl, 'tools/call', {
            name: 'mbot_codemode',
            arguments: { code: 'return (await tools.board_page({ limit: 5 })).entries[0].summary;' },
          }),
        ),
      );
      assert.equal(bindCalls, 1);
      for (const item of burst) {
        assert.equal(item.status, 200);
        assert.equal(item.body.result?.isError, false);
        assert.equal(item.body.result?.content?.[0]?.text, 'survived-hot-restart');
      }
    } finally {
      await daemon3.stop({ killSessions: true });
    }
  });
});
