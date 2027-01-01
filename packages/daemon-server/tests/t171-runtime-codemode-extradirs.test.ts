/**
 * Purpose: Regression suite for Wave 2B (A-171): wiring conversation extraDirs into RuntimeMcpHost, scope lifecycle, lazy rebind, and scout readonly bindings.
 * Context: Verifies run_readonly_cmd permits linked workspace extraDirs, denies unlinked siblings and symlink escapes, preserves Expected signature hints, and survives lazy rebind.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t171-runtime-codemode-extradirs.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, ../src/orchestrator/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDefaultBuiltInArtifact, executeCodemode } from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { GroupBlackboardStore } from '../src/blackboard/index.ts';
import { CapabilityRegistryService } from '../src/capabilities/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  MbotDaemonService,
  RuntimeMcpHost,
  createBlackboardReader,
  deriveRuntimeSessionToken,
} from '../src/orchestrator/index.ts';
import { normalizeRuntimeExtraDirs } from '../src/orchestrator/runtime-mcp-host.ts';
import { createRuntimeMcpLazyResolver } from '../src/orchestrator/runtime-mcp-rebind.ts';
import {
  attachScoutReadonlyBinding,
  buildScoutReadonlyToolsApi,
} from '../src/orchestrator/scout-readonly-binding.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function callMcpCodemode(url: string, code: string): Promise<{
  status: number;
  isError?: boolean;
  text: string;
}> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mbot_codemode', arguments: { code } },
    }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  return {
    status: res.status,
    isError: body.result?.isError,
    text: body.result?.content?.[0]?.text ?? body.error?.message ?? '',
  };
}

function createFakeAdapter(harness: HarnessId): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? request.sessionId ?? `sess-${harness}`;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const listeners = new Set<(e: never) => void>();
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          return { turnId: input.turnId ?? 'turn-1' };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'closed'; },
        async close() { state = 'closed'; listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener as (e: never) => void);
          return () => listeners.delete(listener as (e: never) => void);
        },
      };
    },
  };
}

function createPartnerFixture(partnersRootDir: string, partnerId: string): void {
  const dir = path.join(partnersRootDir, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name: partnerId,
      description: `${partnerId} test partner`,
      defaultHarness: 'claude-code',
      modelTier: 'pro',
      nativeTools: ['Read', 'Grep'],
      mcpServers: [],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${partnerId}.`, 'utf8');
}

function createWorkspaceLayout() {
  const root = mkTempDir('mbot-t171-');
  const stateDir = path.join(root, 'state');
  const workspaceRoot = path.join(root, 'daemon-ws');
  const groupWorkspace = path.join(stateDir, 'workspaces', 'groups', 'conv_group');
  const linkedExtraDir = path.join(root, 'linked-repo');
  const unlinkedSibling = path.join(root, 'unlinked-sibling');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(groupWorkspace, { recursive: true });
  fs.mkdirSync(linkedExtraDir, { recursive: true });
  fs.mkdirSync(unlinkedSibling, { recursive: true });
  fs.writeFileSync(path.join(groupWorkspace, 'group-note.txt'), 'group-ok\n', 'utf8');
  fs.writeFileSync(path.join(linkedExtraDir, 'repo-file.txt'), 'linked-repo-ok\n', 'utf8');
  fs.writeFileSync(path.join(unlinkedSibling, 'secret.txt'), 'unlinked-secret\n', 'utf8');
  fs.symlinkSync(path.join(unlinkedSibling, 'secret.txt'), path.join(linkedExtraDir, 'escape-link.txt'));
  return { root, stateDir, workspaceRoot, groupWorkspace, linkedExtraDir, unlinkedSibling };
}

describe('A-171 runtime codemode extraDirs wiring', () => {
  it('normalizes extraDirs by expanding leading ~, resolving, filtering empties, and deduplicating', () => {
    const home = os.homedir();
    const relTarget = path.join('tmp', 'a171-rel');
    const normalized = normalizeRuntimeExtraDirs([
      '~',
      '~/projects/demo',
      path.join(home, 'projects', 'demo') + path.sep,
      '',
      '   ',
      relTarget,
      `./${relTarget}`,
    ]);
    assert.deepEqual(normalized, [
      path.resolve(home),
      path.resolve(home, 'projects', 'demo'),
      path.resolve(relTarget),
    ]);
  });

  it('allows run_readonly_cmd inside linked extraDirs, denies escapes/symlinks, and preserves signature hints through RuntimeMcpHost', async () => {
    const { stateDir, groupWorkspace, linkedExtraDir, unlinkedSibling } = createWorkspaceLayout();
    const sqliteStore = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqliteStore.close());
    const blackboardStore = new GroupBlackboardStore(sqliteStore.db);
    const capabilityRegistry = new CapabilityRegistryService(stateDir);
    const host = new RuntimeMcpHost({ capabilityRegistry, blackboardStore });
    cleanups.push(() => host.close());

    const artifact = createDefaultBuiltInArtifact({
      partnerId: 'lead-code',
      harness: 'claude-code',
      harnessModel: 'sonnet',
    });
    const bound = await host.bindSession({
      partnerId: 'lead-code',
      conversationId: 'conv-t171-bound',
      workspaceRoot: groupWorkspace,
      snapshot: artifact.snapshot,
      extraDirs: [linkedExtraDir, '', `${linkedExtraDir}/`],
    });
    const mcpUrl = bound.grant.spec.type === 'http' ? bound.grant.spec.url : '';
    assert.ok(mcpUrl, 'Expected HTTP mbot-runtime MCP URL');

    // Allowed inside isolated groupWorkspace and linkedExtraDir via executeCodemode + MbotRuntimeMcpServer
    const lsLinked = await callMcpCodemode(
      mcpUrl,
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(linkedExtraDir)}] });`,
    );
    assert.equal(lsLinked.status, 200);
    assert.equal(lsLinked.isError, false);
    assert.match(lsLinked.text, /repo-file\.txt/);

    const catLinked = await executeCodemode({
      code: `return await tools.run_readonly_cmd({ command: "cat", args: ["repo-file.txt"], cwd: ${JSON.stringify(linkedExtraDir)} });`,
      tools: bound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(catLinked.ok, true);
    assert.match((catLinked.result as { stdout: string }).stdout, /linked-repo-ok/);

    // Denied: unlinked sibling dir & symlink inside extraDir pointing outside
    const siblingDenied = await callMcpCodemode(
      mcpUrl,
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(unlinkedSibling)}] });`,
    );
    assert.equal(siblingDenied.status, 200);
    assert.equal(siblingDenied.isError, true);
    assert.match(siblingDenied.text, /\[READONLY_CLI_DENIED\]/);

    const symlinkDenied = await callMcpCodemode(
      mcpUrl,
      `return await tools.run_readonly_cmd({ command: "cat", args: ["escape-link.txt"], cwd: ${JSON.stringify(linkedExtraDir)} });`,
    );
    assert.equal(symlinkDenied.status, 200);
    assert.equal(symlinkDenied.isError, true);
    assert.match(symlinkDenied.text, /\[READONLY_CLI_DENIED\]/);

    // End-to-end sandbox error hint via RuntimeMcpHost HTTP /mcp/:token
    for (const badCode of [
      'return await tools.run_readonly_cmd("git status");',
      'return await tools.run_readonly_cmd({ cmd: "git" });',
    ]) {
      const hintRes = await callMcpCodemode(mcpUrl, badCode);
      assert.equal(hintRes.status, 200);
      assert.equal(hintRes.isError, true);
      assert.match(hintRes.text, /\[READONLY_CLI_DENIED\]/);
      assert.ok(
        hintRes.text.includes('Expected signature: run_readonly_cmd({ command, args?, cwd?, timeoutMs? })'),
        `Expected signature hint in: ${hintRes.text}`,
      );
    }
  });

  it('wires conversation meta.extraDirs through scope-session-lifecycle, DB fallback, and missing-session lazy rebind', async () => {
    const { root, stateDir, workspaceRoot, groupWorkspace, linkedExtraDir, unlinkedSibling } = createWorkspaceLayout();
    const partnersRootDir = path.join(root, 'partners');
    createPartnerFixture(partnersRootDir, 'lead-coord');

    const service = new MbotDaemonService({
      workspaceRoot,
      partnersRootDir,
      stateDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': createFakeAdapter('claude-code'), agy: createFakeAdapter('agy') },
    });
    cleanups.push(() => service.close());
    await service.reloadPartners();

    const conv = await service.createConversation({
      id: 'conv_group',
      kind: 'group',
      title: 'Isolated Group With Linked Repo',
      cwd: groupWorkspace,
      meta: { extraDirs: [linkedExtraDir] },
      members: [{ partnerId: 'lead-coord', role: 'lead' }],
    });

    await service.sessionPool.ensureScopeSession({
      conversationId: conv.id,
      threadId: null,
      partnerId: 'lead-coord',
      harness: 'claude-code',
      cwd: groupWorkspace,
    });
    const binding = service.sessionPool.runtimeMcpHost.getBinding('lead-coord', conv.id, null);
    assert.ok(binding && binding.effectiveSpec.type === 'http');

    // Live bound scope session permits extraDir and denies unlinked sibling
    const liveOk = await callMcpCodemode(
      binding.effectiveSpec.url,
      `return await tools.run_readonly_cmd({ command: "cat", args: ["repo-file.txt"], cwd: ${JSON.stringify(linkedExtraDir)} });`,
    );
    assert.equal(liveOk.isError, false);
    assert.match(liveOk.text, /linked-repo-ok/);

    const liveDenied = await callMcpCodemode(
      binding.effectiveSpec.url,
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(unlinkedSibling)}] });`,
    );
    assert.equal(liveDenied.isError, true);
    assert.match(liveDenied.text, /\[READONLY_CLI_DENIED\]/);

    // Simulate hot restart: fresh RuntimeMcpHost with lazy resolver preserves extraDirs
    const restartedHost = new RuntimeMcpHost({
      capabilityRegistry: service.capabilityRegistry,
      blackboardStore: service.blackboardStore,
    });
    cleanups.push(() => restartedHost.close());
    restartedHost.setLazySessionResolver(
      createRuntimeMcpLazyResolver({
        store: service.store,
        registry: service.sessionPool.registry,
        runtimeMcpHost: restartedHost,
        workspaceRoot,
      }),
    );
    const baseUrl = await restartedHost.ensureStarted();
    const token = deriveRuntimeSessionToken(conv.id, 'lead-coord', null);
    const rebindOk = await callMcpCodemode(
      `${baseUrl}/${token}`,
      `return await tools.run_readonly_cmd({ command: "cat", args: ["repo-file.txt"], cwd: ${JSON.stringify(linkedExtraDir)} });`,
    );
    assert.equal(rebindOk.status, 200);
    assert.equal(rebindOk.isError, false);
    assert.match(rebindOk.text, /linked-repo-ok/);

    const rebindDenied = await callMcpCodemode(
      `${baseUrl}/${token}`,
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(unlinkedSibling)}] });`,
    );
    assert.equal(rebindDenied.isError, true);
    assert.match(rebindDenied.text, /\[READONLY_CLI_DENIED\]/);

    // RuntimeMcpHost resolveConversationExtraDirs option + DB fallback without explicit extraDirs
    const artifact = await service.sessionPool.compilePartner('lead-coord', 'claude-code', groupWorkspace);
    const dbFallbackBound = await restartedHost.bindSession({
      partnerId: 'lead-coord',
      conversationId: conv.id,
      workspaceRoot: groupWorkspace,
      snapshot: artifact.snapshot,
    });
    const fallbackExec = await executeCodemode({
      code: `return await tools.run_readonly_cmd({ command: "cat", args: ["repo-file.txt"], cwd: ${JSON.stringify(linkedExtraDir)} });`,
      tools: dbFallbackBound.tools as unknown as Record<string, unknown>,
    });
    assert.equal(fallbackExec.ok, true);
    assert.match((fallbackExec.result as { stdout: string }).stdout, /linked-repo-ok/);
  });

  it('enforces extraDirs boundaries and signature hints in scout read-only bindings', async () => {
    const { stateDir, groupWorkspace, linkedExtraDir, unlinkedSibling } = createWorkspaceLayout();
    const sqliteStore = new DaemonSqliteStore(':memory:');
    cleanups.push(() => sqliteStore.close());
    const blackboardStore = new GroupBlackboardStore(sqliteStore.db);
    const capabilityRegistry = new CapabilityRegistryService(stateDir);
    const host = new RuntimeMcpHost({ capabilityRegistry, blackboardStore });
    cleanups.push(() => host.close());

    const scoutTools = buildScoutReadonlyToolsApi({
      workspaceRoot: groupWorkspace,
      cwd: groupWorkspace,
      extraDirs: [linkedExtraDir],
      conversationId: 'conv-scout-171',
      blackboard: createBlackboardReader(blackboardStore),
    });

    const okRes = await executeCodemode({
      code: `return await tools.run_readonly_cmd({ command: "cat", args: ["repo-file.txt"], cwd: ${JSON.stringify(linkedExtraDir)} });`,
      tools: scoutTools as unknown as Record<string, unknown>,
    });
    assert.equal(okRes.ok, true);
    assert.match((okRes.result as { stdout: string }).stdout, /linked-repo-ok/);

    const badSig = await executeCodemode({
      code: 'return await tools.run_readonly_cmd("git status");',
      tools: scoutTools as unknown as Record<string, unknown>,
    });
    assert.equal(badSig.ok, false);
    assert.match(badSig.error ?? '', /\[READONLY_CLI_DENIED\]/);
    assert.ok(
      (badSig.error ?? '').includes('Expected signature: run_readonly_cmd({ command, args?, cwd?, timeoutMs? })'),
    );

    const attached = await attachScoutReadonlyBinding({
      runtimeMcpHost: host,
      runId: 'run-scout-171',
      conversationId: 'conv-scout-171',
      workspaceRoot: groupWorkspace,
      cwd: groupWorkspace,
      extraDirs: [linkedExtraDir],
      artifact: createDefaultBuiltInArtifact({ partnerId: 'lo-scout', harness: 'claude-code', harnessModel: 'sonnet' }),
    });
    cleanups.push(() => attached.unbind());
    const grant = attached.artifact.snapshot.resolvedMcpServers.find((g) => g.name === 'mbot-runtime');
    assert.ok(grant && grant.spec.type === 'http');

    const httpDenied = await callMcpCodemode(
      grant.spec.url,
      `return await tools.run_readonly_cmd({ command: "ls", args: [${JSON.stringify(unlinkedSibling)}] });`,
    );
    assert.equal(httpDenied.isError, true);
    assert.match(httpDenied.text, /\[READONLY_CLI_DENIED\]/);
  });
});
