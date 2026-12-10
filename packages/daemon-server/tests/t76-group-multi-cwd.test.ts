/**
 * Purpose: Unit and integration tests for Track T76 group multi-directory cwd, extraDirs persistence, session reset, and --add-dir passthrough.
 * Context: Verifies contracts-group-settings, ConversationMemberStore, GroupSettingsService, session-lease-helper, scope-session-lifecycle, and AGY/Claude spawn args.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t76-group-multi-cwd.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:http), @multiagent/agent-bridge, and @multiagent/daemon-server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  buildAgyAcpSpawnArgs,
  buildClaudeCodeSpawnArgs,
  type AcpSpawnSpec,
  type AcpTransport,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type CompiledPartnerArtifact,
  type HarnessAdapter,
  type HarnessId,
  type HarnessSessionHandle,
  type McpLifecycleManager,
  type NormalizedTurnEvent,
  type OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge';
import {
  DaemonSqliteStore,
  GroupSettingsError,
  MAX_GROUP_EXTRA_DIRS,
  UpdateGroupSettingsInputSchema,
  createMbotDaemon,
  normalizeExtraDirs,
  type ConversationRecord,
  type DaemonStreamEnvelope,
} from '../src/index.ts';
import { ConversationMemberStore } from '../src/db/conversation-member-store.ts';
import {
  buildScopeSessionRequest,
  expandTildePath,
  mergeConversationExtraDirs,
  resolveScopeCwd,
} from '../src/orchestrator/session-lease-helper.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writePartnerManifest(partnersRootDir: string, id: string, defaultHarness: HarnessId = 'agy'): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Test partner ${id}`,
      defaultHarness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createFakeCompiledArtifact(harness: HarnessId, addDirs?: string[]): CompiledPartnerArtifact {
  const now = new Date().toISOString();
  return {
    partnerId: 'alpha',
    harness,
    compiledFilePath: '/tmp/compiled/alpha.md',
    compiledSkillsDir: '/tmp/compiled/skills',
    systemPromptFile: harness === 'claude-code' ? '/tmp/compiled/alpha-prompt.md' : undefined,
    subagentSpec: {
      typeName: 'alpha',
      description: 'Test alpha',
      systemPrompt: 'You are alpha.',
      model: 'flash',
      enableWriteTools: true,
      enableMcpTools: true,
    },
    ...(addDirs ? { addDirs } : {}),
    snapshot: {
      partnerId: 'alpha',
      harness,
      soulSha256: 'sha256-soul',
      allowedNativeTools: ['read_file'],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'sha256-t76-test',
      createdAt: now,
    },
  };
}

function createCapturingHarness(
  harness: HarnessId,
  openedRequests: OpenPartnerSessionRequest[],
  closedSessions: string[],
): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openedRequests.push(request);
      const sessionId = `stub_${harness}_${request.artifact.partnerId}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let state: 'idle' | 'closed' = 'idle';
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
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
        async sendPrompt({ turnId, text }) {
          const id = turnId ?? `turn_${seq}`;
          const ts = new Date().toISOString();
          for (const listener of listeners) {
            listener({ seq: 1, kind: 'turn_started', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, promptText: text } as NormalizedTurnEvent);
            listener({ seq: 2, kind: 'text_delta', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, delta: 'ok' } as NormalizedTurnEvent);
            listener({ seq: 3, kind: 'turn_completed', sessionId, turnId: id, partnerId: request.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          }
          return { turnId: id };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() {
          state = 'closed';
          closedSessions.push(sessionId);
          listeners.clear();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw) as Record<string, unknown> });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSseReader(baseUrl: string): Promise<{ events: DaemonStreamEnvelope[]; close: () => void }> {
  return new Promise((resolve, reject) => {
    const events: DaemonStreamEnvelope[] = [];
    const req = http.get(new URL('/api/events', baseUrl), (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLines = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim());
          if (dataLines.length === 0) continue;
          events.push(JSON.parse(dataLines.join('\n')) as DaemonStreamEnvelope);
        }
      });
      resolve({
        events,
        close: () => {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

async function waitForEvent(
  events: readonly DaemonStreamEnvelope[],
  predicate: (ev: DaemonStreamEnvelope) => boolean,
  timeoutMs = 2000,
): Promise<DaemonStreamEnvelope> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = events.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for SSE event');
}

function readRepeatedFlagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      out.push(args[i + 1]!);
    }
  }
  return out;
}

function createNoopMcpLifecycleManager(): McpLifecycleManager {
  return {
    async preparePartnerSession(snapshot) {
      return {
        partnerId: snapshot.partnerId,
        activeBindings: [],
        blockedServers: [],
        async dispose() {},
      };
    },
  };
}

describe('Track T76 contracts and ConversationMemberStore multi-cwd persistence', () => {
  it('validates UpdateGroupSettingsInputSchema and normalizeExtraDirs edge cases', () => {
    assert.equal(MAX_GROUP_EXTRA_DIRS, 16);
    assert.deepEqual(
      normalizeExtraDirs(['  /dir/a  ', '', '  ', '/primary', '/dir/b', '/dir/a'], '  /primary '),
      ['/dir/a', '/dir/b'],
    );
    const overLimit = Array.from({ length: 20 }, (_, i) => `/dir/${i}`);
    assert.equal(normalizeExtraDirs(overLimit).length, MAX_GROUP_EXTRA_DIRS);

    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ cwd: '  /repo/main  ' }).success, true);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ extraDirs: [] }).success, true);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({ cwd: '   ' }).success, false);
    assert.equal(UpdateGroupSettingsInputSchema.safeParse({}).success, false);
  });

  it('persists cwd + meta.extraDirs, preserves other meta keys, cleans empty extraDirs, and re-normalizes on cwd change', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const memberStore = new ConversationMemberStore(store);
    const now = new Date().toISOString();

    store.createConversation({
      id: 'grp-meta',
      kind: 'group',
      title: 'Multi CWD Squad',
      replyMode: 'mentioned',
      cwd: '/workspace/primary',
      keepAlive: true,
      meta: {
        distillMode: 'auto',
        distillModeManualOff: false,
        muted: true,
        labelColor: 'amber',
      },
      members: [{ conversationId: 'grp-meta', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });

    // Reject empty trimmed cwd
    assert.throws(
      () => memberStore.updateGroupSettings('grp-meta', { cwd: '   ' }),
      (err: unknown) => err instanceof GroupSettingsError && err.status === 400 && err.code === 'VALIDATION_ERROR',
    );

    // Update cwd + extraDirs: deduplicates against nextCwd and duplicates, preserves existing meta keys
    const updated1 = memberStore.updateGroupSettings('grp-meta', {
      cwd: ' /workspace/next-primary ',
      extraDirs: [' /workspace/docs ', '/workspace/next-primary', '/workspace/shared', '/workspace/docs'],
    });
    assert.equal(updated1.cwd, '/workspace/next-primary');
    assert.deepEqual(updated1.meta, {
      distillMode: 'auto',
      distillModeManualOff: false,
      muted: true,
      labelColor: 'amber',
      extraDirs: ['/workspace/docs', '/workspace/shared'],
    });

    // Updating cwd alone re-normalizes existing meta.extraDirs against the new primary cwd
    const updated2 = memberStore.updateGroupSettings('grp-meta', {
      cwd: '/workspace/docs',
    });
    assert.equal(updated2.cwd, '/workspace/docs');
    assert.deepEqual(updated2.meta?.extraDirs, ['/workspace/shared']);
    assert.equal(updated2.meta?.labelColor, 'amber');

    // Clearing extraDirs removes the key cleanly while preserving other meta keys
    const cleared = memberStore.updateGroupSettings('grp-meta', { extraDirs: [] });
    assert.equal('extraDirs' in (cleared.meta ?? {}), false);
    assert.deepEqual(cleared.meta, {
      distillMode: 'auto',
      distillModeManualOff: false,
      muted: true,
      labelColor: 'amber',
    });
  });
});

describe('Track T76 HTTP PATCH group-settings, SSE, session reset, and runtime --add-dir', () => {
  it('updates cwd/extraDirs via HTTP, emits SSE, preserves meta, resets sessions only on directory change, and passes --add-dir on reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t76-http-'));
    tempDirs.push(root);
    const primaryA = path.join(root, 'primary-a');
    const primaryB = path.join(root, 'primary-b');
    const extraOne = path.join(root, 'extra-one');
    const extraTwo = path.join(root, 'extra-two');
    for (const dir of [primaryA, primaryB, extraOne, extraTwo]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    writePartnerManifest(partnersRootDir, 'alpha', 'agy');
    writePartnerManifest(partnersRootDir, 'beta', 'claude-code');

    const openedRequests: OpenPartnerSessionRequest[] = [];
    const closedSessions: string[] = [];
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      adapters: {
        agy: createCapturingHarness('agy', openedRequests, closedSessions),
        'claude-code': createCapturingHarness('claude-code', openedRequests, closedSessions),
      },
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    const sse = await openSseReader(addr.baseUrl);
    cleanups.push(() => sse.close());

    const createdRes = await httpJson(addr.baseUrl, 'POST', '/api/conversations', {
      kind: 'group',
      title: 'T76 Group',
      replyMode: 'all',
      cwd: primaryA,
      members: [
        { partnerId: 'alpha', role: 'lead' },
        { partnerId: 'beta', role: 'specialist' },
      ],
    });
    assert.equal(createdRes.status, 201);
    const groupId = (createdRes.json.data as ConversationRecord).id;

    // Seed pre-existing meta keys (muted, labelColor, distillMode)
    const metaPatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}`, {
      meta: { muted: true, labelColor: 'teal', distillMode: 'manual', distillModeManualOff: true },
    });
    assert.equal(metaPatch.status, 200);

    // Send a turn to open active sessions for alpha (agy) and beta (claude-code)
    const turn1 = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/messages`, {
      content: 'hello squad',
    });
    assert.equal(turn1.status, 200);
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).length, 2);
    assert.equal(openedRequests.length, 2);
    assert.equal(closedSessions.length, 0);

    // Title-only PATCH must NOT close active sessions
    const titlePatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/group-settings`, {
      title: 'T76 Group Renamed',
    });
    assert.equal(titlePatch.status, 200);
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).length, 2);
    assert.equal(closedSessions.length, 0);

    // PATCH cwd + extraDirs: deduplicates against cwd & duplicates, preserves meta, emits SSE, closes sessions
    const dirPatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/group-settings`, {
      cwd: primaryB,
      extraDirs: [extraOne, primaryB, extraTwo, extraOne],
    });
    assert.equal(dirPatch.status, 200);
    const patchedConv = dirPatch.json.data as ConversationRecord;
    assert.equal(patchedConv.cwd, primaryB);
    assert.deepEqual(patchedConv.meta, {
      origin: 'api',
      initiatorId: 'api-client',
      muted: true,
      labelColor: 'teal',
      distillMode: 'manual',
      distillModeManualOff: true,
      extraDirs: [extraOne, extraTwo],
    });
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).length, 0);
    assert.equal(closedSessions.length, 2);

    const sseDirEvent = await waitForEvent(
      sse.events,
      (ev) => ev?.payload?.type === 'conversation_upserted' && ev.payload.conversation.cwd === primaryB,
    );
    assert.equal(sseDirEvent.conversationId, groupId);

    // Verify persistence across GET read
    const getRes = await httpJson(addr.baseUrl, 'GET', `/api/conversations/${groupId}`);
    assert.equal(getRes.status, 200);
    const fetched = getRes.json.data as ConversationRecord;
    assert.equal(fetched.cwd, primaryB);
    assert.deepEqual(fetched.meta?.extraDirs, [extraOne, extraTwo]);

    // Same-value cwd/extraDirs PATCH must NOT close sessions after next turn opens them
    const turn2 = await httpJson(addr.baseUrl, 'POST', `/api/conversations/${groupId}/messages`, {
      content: 'turn after dir change',
    });
    assert.equal(turn2.status, 200);
    assert.equal(openedRequests.length, 4);
    const reopenedAlpha = openedRequests[2]!;
    const reopenedBeta = openedRequests[3]!;
    assert.equal(reopenedAlpha.cwd, primaryB);
    assert.equal(reopenedBeta.cwd, primaryB);
    assert.ok(reopenedAlpha.artifact.addDirs?.includes(extraOne));
    assert.ok(reopenedAlpha.artifact.addDirs?.includes(extraTwo));
    assert.deepEqual(reopenedBeta.artifact.addDirs, [extraOne, extraTwo]);

    const noopPatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/group-settings`, {
      cwd: primaryB,
      extraDirs: [extraOne, extraTwo, extraOne],
    });
    assert.equal(noopPatch.status, 200);
    assert.equal(closedSessions.length, 2);
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).length, 2);

    // Clearing extraDirs closes sessions and deletes extraDirs key from meta
    const clearPatch = await httpJson(addr.baseUrl, 'PATCH', `/api/conversations/${groupId}/group-settings`, {
      extraDirs: [],
    });
    assert.equal(clearPatch.status, 200);
    const clearedConv = clearPatch.json.data as ConversationRecord;
    assert.equal('extraDirs' in (clearedConv.meta ?? {}), false);
    assert.equal(clearedConv.meta?.muted, true);
    assert.equal(closedSessions.length, 4);
    assert.equal(daemon.service.sessionPool.listConversationSessions(groupId).length, 0);
  });

  it('expands tilde paths, merges conversation.meta.extraDirs into artifact.addDirs, and emits --add-dir for AGY and Claude Code', async () => {
    const home = os.homedir();
    assert.equal(expandTildePath('~'), home);
    assert.equal(expandTildePath('~/projects/app'), path.join(home, 'projects', 'app'));
    assert.equal(expandTildePath('~\\projects\\win'), path.join(home, 'projects\\win'));
    assert.equal(expandTildePath('  /tmp/plain  '), '/tmp/plain');
    assert.equal(resolveScopeCwd('~/projects/app'), path.resolve(path.join(home, 'projects', 'app')));

    const baseArtifact = createFakeCompiledArtifact('claude-code', ['/existing/dir']);
    const unchanged = mergeConversationExtraDirs(baseArtifact, '/workspace/main', {});
    assert.equal(unchanged, baseArtifact);

    const merged = mergeConversationExtraDirs(baseArtifact, '~/main-repo', {
      extraDirs: [
        '~/main-repo',
        `${path.join(home, 'main-repo')}/`,
        '/existing/dir',
        '   ',
        '~/extra-a',
        '/extra/b',
        '~/extra-a',
      ],
    });
    assert.deepEqual(merged.addDirs, [
      '/existing/dir',
      path.join(home, 'extra-a'),
      '/extra/b',
    ]);

    const req = buildScopeSessionRequest({
      input: { partnerId: 'alpha', cwd: '~/main-repo' },
      artifact: createFakeCompiledArtifact('agy', ['/runtime/proj']),
      launchSpec: undefined,
      resumeExternalSessionId: undefined,
      permissionPolicy: undefined,
      conversationMeta: { extraDirs: ['~/main-repo', '~/extra-docs', '/runtime/proj'] },
    });
    assert.equal(req.cwd, path.join(home, 'main-repo'));
    assert.deepEqual(req.artifact.addDirs, ['/runtime/proj', path.join(home, 'extra-docs')]);

    // Verify AGY spawn args include deduplicated --add-dir pairs
    const agyArgs = buildAgyAcpSpawnArgs('alpha', {
      addDirs: [' /dir/one ', '/dir/two', '/dir/one', ''],
    });
    assert.deepEqual(readRepeatedFlagValues(agyArgs, '--add-dir'), ['/dir/one', '/dir/two']);

    const agySpawnSpecs: AcpSpawnSpec[] = [];
    const agyAdapter = new AgyHarnessAdapter({
      mcpLifecycleManager: createNoopMcpLifecycleManager(),
      transportFactory: async (spec) => {
        agySpawnSpecs.push(spec);
        const transport: AcpTransport = {
          pid: 1001,
          async request<T>(method: string): Promise<T> {
            if (method === 'initialize') return {} as T;
            if (method === 'session/new') return { sessionId: 'agy-ext-1' } as T;
            return {} as T;
          },
          async notify() {},
          onNotification() { return () => {}; },
          onServerRequest() {},
          async close() {},
        };
        return transport;
      },
    });
    const agyHandle = await agyAdapter.openSession(req);
    cleanups.push(() => agyHandle.close());
    assert.deepEqual(readRepeatedFlagValues(agySpawnSpecs[0]!.args, '--add-dir'), [
      '/runtime/proj',
      path.join(home, 'extra-docs'),
    ]);

    // Verify Claude Code spawn args and ClaudeCodeHarnessAdapter emit deduplicated --add-dir pairs
    const ccDirectArgs = buildClaudeCodeSpawnArgs({
      systemPrompt: 'You are alpha.',
      allowedTools: ['read_file'],
      addDirs: [' /dir/one ', '/dir/two', '/dir/one', '   '],
    });
    assert.deepEqual(readRepeatedFlagValues(ccDirectArgs, '--add-dir'), ['/dir/one', '/dir/two']);

    const claudeSpawnSpecs: ClaudeSpawnSpec[] = [];
    const claudeAdapter = new ClaudeCodeHarnessAdapter({
      mcpLifecycleManager: createNoopMcpLifecycleManager(),
      transportFactory: async (spec) => {
        claudeSpawnSpecs.push(spec);
        const transport: ClaudeStreamTransport = {
          pid: 1002,
          async send() {},
          onFrame() { return () => {}; },
          onClose() { return () => {}; },
          async close() {},
        };
        return transport;
      },
    });
    const ccReqCustom = buildScopeSessionRequest({
      input: { partnerId: 'alpha', cwd: '~/main-repo' },
      artifact: createFakeCompiledArtifact('claude-code'),
      launchSpec: undefined,
      resumeExternalSessionId: undefined,
      permissionPolicy: undefined,
      conversationMeta: { extraDirs: ['~/extra-docs', '/shared/lib', '~/extra-docs'] },
    });
    const ccHandleCustom = await claudeAdapter.openSession(ccReqCustom);
    cleanups.push(() => ccHandleCustom.close());
    assert.deepEqual(readRepeatedFlagValues(claudeSpawnSpecs[0]!.args, '--add-dir'), [
      path.join(home, 'extra-docs'),
      '/shared/lib',
    ]);

    const ccHandleMain = await claudeAdapter.openSession({
      ...ccReqCustom,
      sessionMode: 'main-agent',
      useDefaultAgent: true,
    });
    cleanups.push(() => ccHandleMain.close());
    assert.deepEqual(readRepeatedFlagValues(claudeSpawnSpecs[1]!.args, '--add-dir'), [
      path.join(home, 'extra-docs'),
      '/shared/lib',
    ]);
  });

  it('ensureScopeSession resolves tilde cwd, reuses hot lease, and merges conversation.meta.extraDirs into openSession request', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t76-scope-'));
    tempDirs.push(root);
    const partnersRootDir = path.join(root, 'partners');
    const stateDir = path.join(root, '.mbot');
    writePartnerManifest(partnersRootDir, 'alpha', 'claude-code');

    const openedReqs: OpenPartnerSessionRequest[] = [];
    const closedSessions: string[] = [];
    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(stateDir, 'daemon.sqlite'),
      stateDir,
      partnersRootDir,
      workspaceRoot: root,
      brokerMode: 'in-process',
      adapters: {
        agy: createCapturingHarness('agy', openedReqs, closedSessions),
        'claude-code': createCapturingHarness('claude-code', openedReqs, closedSessions),
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const now = new Date().toISOString();
    daemon.service.store.createConversation({
      id: 'grp-tilde',
      kind: 'group',
      title: 'Tilde Group',
      replyMode: 'lead',
      cwd: '~/tilde-primary',
      keepAlive: true,
      meta: { extraDirs: ['~/tilde-primary', '~/tilde-extra', '/abs/extra'] },
      members: [{ conversationId: 'grp-tilde', partnerId: 'alpha', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });

    const launchArtifact = createFakeCompiledArtifact('claude-code', ['/compiled/add-dir']);
    const first = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: 'grp-tilde',
      threadId: null,
      partnerId: 'alpha',
      harness: 'claude-code',
      cwd: '~/tilde-primary',
      launchOverride: { artifact: launchArtifact, useDefaultAgent: false },
    });

    const expectedPrimary = path.join(os.homedir(), 'tilde-primary');
    assert.equal(openedReqs.length, 1);
    assert.equal(openedReqs[0]!.cwd, expectedPrimary);
    assert.deepEqual(openedReqs[0]!.artifact.addDirs, [
      '/compiled/add-dir',
      path.join(os.homedir(), 'tilde-extra'),
      '/abs/extra',
    ]);

    // Second ensureScopeSession with same tilde cwd reuses hot lease instead of reopening
    const second = await daemon.service.sessionPool.ensureScopeSession({
      conversationId: 'grp-tilde',
      threadId: null,
      partnerId: 'alpha',
      harness: 'claude-code',
      cwd: '~/tilde-primary',
      launchOverride: { artifact: launchArtifact, useDefaultAgent: false },
    });
    assert.equal(second.handle.sessionId, first.handle.sessionId);
    assert.equal(openedReqs.length, 1);
  });
});
