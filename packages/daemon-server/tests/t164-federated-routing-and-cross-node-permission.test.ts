/**
 * Purpose: Comprehensive unit & integration tests for Track T164 bidirectional @partner@node routing and cross-node permission guard.
 * Context: Verifies qualified mention parsing, collision disambiguation, <group_roster> cache-boundary safety,
 *          Zero Trajectory Leak summary sanitization, Downgrade-to-Ask ticket tagging, Host<->Peer execution, and maxHops=2 relay.
 * Exports/Usage: Run via `node --experimental-strip-types --test packages/daemon-server/tests/t164-federated-routing-and-cross-node-permission.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, node:sqlite, @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { PROMPT_CACHE_BOUNDARY } from '@multiagent/agent-bridge';
import type { DaemonStreamEnvelope, RegisteredPartnerRecord } from '../src/contracts.ts';
import { buildScopeKey, DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import {
  buildFederatedGroupRosterBlock,
  classifyToolMutationRisk,
  CrossNodeTurnContextRegistry,
  crossNodeTurnRegistry,
  decorateCrossNodePermissionTicket,
  FederationPeerManager,
  FederationService,
  FederationStore,
  getFederationAttachmentForFacade,
  getFederationServiceForFacade,
  injectFederatedRosterAfterCacheBoundary,
  NodeIdentityStore,
  resolveEffectiveCrossNodePermissionPolicy,
  resolveFederatedMentionTargets,
  sanitizeFederationProcessSummary,
} from '../src/federation/index.ts';
import { createDaemonHttpServer } from '../src/http/daemon-http-server.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import {
  extractMemberPartnerMentions,
  extractPartnerMentions,
  parseQualifiedMentions,
  resolveEffectivePostMessageMentions,
} from '../src/orchestrator/mention-parser.ts';
import { createScopeTurnEventHandler, type ScopeTurnTarget } from '../src/orchestrator/scope-turn-handler.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  assert.ok(predicate(), 'Timed out waiting for federated condition.');
}

function seedPartnerDir(partnersRoot: string, partnerId: string, name: string): void {
  const dir = path.join(partnersRoot, partnerId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: partnerId,
      name,
      description: `${name} test partner`,
      defaultHarness: 'agy',
      modelTier: 'inherit',
      nativeTools: [],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${name}\nTest partner instructions.\n`);
}

function createScriptedFederationAdapter(
  onPrompt: (input: { partnerId: string; text: string; emit: (ev: Record<string, unknown>) => void }) => string | Promise<string>,
): HarnessAdapter {
  let seqBase = 0;
  return {
    id: 'agy',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const partnerId = request.artifact.partnerId;
      const sessionId = request.daemonSessionId ?? `inproc-fed-${++seqBase}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      const emit = (partial: Record<string, unknown>): void => {
        const ev = { ...partial, seq: ++seq, sessionId, partnerId, timestamp: new Date().toISOString() } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(ev);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId,
        harness: 'agy',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness: 'agy',
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendPrompt(input): Promise<{ turnId: string }> {
          const turnId = input.turnId ?? `turn-${++seqBase}`;
          state = 'running';
          activeTurnId = turnId;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          setTimeout(() => {
            void (async () => {
              try {
                const reply = await onPrompt({ partnerId, text: input.text, emit });
                if (reply) emit({ kind: 'text_delta', turnId, delta: reply });
                state = 'idle';
                activeTurnId = undefined;
                emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn' });
              } catch (err) {
                state = 'idle';
                activeTurnId = undefined;
                emit({ kind: 'turn_error', turnId, code: 'SCRIPT_ERR', message: err instanceof Error ? err.message : String(err) });
              }
            })();
          }, 15);
          return { turnId };
        },
        async steer() {
          return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          state = 'closed';
          listeners.clear();
        },
      };
    },
  };
}

describe('T164 Mention Parser (@partner@node vs emails & code blocks)', () => {
  it('parses qualified @partner@nodeAlias and @partner@nodeId tokens cleanly', () => {
    const tokens = parseQualifiedMentions(
      'Ping @lead-code@alice, @Reviewer@node_a1b2c3d4e5f6, and bare @helper. End with @qa@bob.',
    );
    assert.deepEqual(
      tokens.map((t) => ({ raw: t.raw, partnerId: t.partnerId, nodeQualifier: t.nodeQualifier })),
      [
        { raw: '@lead-code@alice', partnerId: 'lead-code', nodeQualifier: 'alice' },
        { raw: '@Reviewer@node_a1b2c3d4e5f6', partnerId: 'reviewer', nodeQualifier: 'node_a1b2c3d4e5f6' },
        { raw: '@helper', partnerId: 'helper', nodeQualifier: undefined },
        { raw: '@qa@bob', partnerId: 'qa', nodeQualifier: 'bob' },
      ],
    );
  });

  it('ignores email addresses, domain-style @user@example.com, inline backticks, and code fences', () => {
    const sample = [
      'Contact user@example.com or @admin@corp.example.org for access.',
      'Do not wake `@lead-code@alice` inside backticks.',
      '```ts',
      'const x = "@lead-code@bob";',
      '```',
      '~~~md',
      '@architect@host',
      '~~~',
      'Actually wake @lead-code@host only.',
    ].join('\n');

    const tokens = parseQualifiedMentions(sample);
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0]?.partnerId, 'lead-code');
    assert.equal(tokens[0]?.nodeQualifier, 'host');

    assert.deepEqual(extractPartnerMentions(sample), ['lead-code']);
    assert.deepEqual(
      extractMemberPartnerMentions(sample, [{ partnerId: 'lead-code', name: 'Lead Code' }]),
      ['lead-code'],
    );
    assert.deepEqual(
      resolveEffectivePostMessageMentions(sample, undefined, [{ partnerId: 'lead-code', name: 'Lead Code' }]),
      ['lead-code'],
    );
  });
});

describe('T164 Federated Routing, Roster & Zero Trajectory Leak Sanitizer', () => {
  const hostNodeId = 'node_host00000001';
  const aliceNodeId = 'node_alice0000002';
  const bobNodeId = 'node_bob000000003';
  const peers = [
    {
      peerNodeId: aliceNodeId,
      displayName: 'Alice Mac',
      nodeAlias: 'alice',
      publicKeyPem: 'pk-alice',
      crossNodePolicy: 'downgrade_to_ask' as const,
      status: 'active' as const,
      online: true,
      joinedAt: '2026-12-14T00:00:00.000Z',
      lastSeenAt: '2026-12-14T00:00:00.000Z',
    },
    {
      peerNodeId: bobNodeId,
      displayName: 'Bob Linux',
      nodeAlias: 'bob',
      publicKeyPem: 'pk-bob',
      crossNodePolicy: 'read_only_only' as const,
      status: 'active' as const,
      online: true,
      joinedAt: '2026-12-14T00:00:00.000Z',
      lastSeenAt: '2026-12-14T00:00:00.000Z',
    },
  ];
  const localMembers = [
    { partnerId: 'lead-code', name: 'Host Lead Code', role: 'lead' },
    { partnerId: 'host-only', name: 'Host Only', role: 'specialist' },
  ];
  const remoteAgents = [
    {
      roomId: 'room_1',
      ownerNodeId: aliceNodeId,
      partnerId: 'lead-code',
      partnerName: 'Alice Lead Code',
      online: true,
      mountedAt: '2026-12-14T00:00:00.000Z',
    },
    {
      roomId: 'room_1',
      ownerNodeId: bobNodeId,
      partnerId: 'lead-code',
      partnerName: 'Bob Lead Code',
      online: true,
      mountedAt: '2026-12-14T00:00:00.000Z',
    },
    {
      roomId: 'room_1',
      ownerNodeId: aliceNodeId,
      partnerId: 'alice-qa',
      partnerName: 'Alice QA',
      online: true,
      mountedAt: '2026-12-14T00:00:00.000Z',
    },
  ];

  it('disambiguates colliding @lead-code@host vs @lead-code@alice vs @lead-code@nodeId and detects bare ambiguity', () => {
    const bareCollision = resolveFederatedMentionTargets({
      content: 'Ask @lead-code to review',
      localNodeId: hostNodeId,
      localNodeAlias: 'host',
      localMembers,
      remoteAgents,
      peers,
    });
    assert.deepEqual(bareCollision.localTargets, []);
    assert.deepEqual(bareCollision.remoteTargets, []);
    assert.equal(bareCollision.ambiguous.length, 1);
    assert.equal(bareCollision.ambiguous[0]?.candidates.length, 3);

    const preferLocal = resolveFederatedMentionTargets({
      content: 'Ask @lead-code to review',
      localNodeId: hostNodeId,
      localNodeAlias: 'host',
      localMembers,
      remoteAgents,
      peers,
      preferLocalOnBareCollision: true,
    });
    assert.deepEqual(preferLocal.localTargets, ['lead-code']);
    assert.equal(preferLocal.ambiguous.length, 0);

    const hostQualified = resolveFederatedMentionTargets({
      content: 'Ask @lead-code@host and @alice-qa',
      explicitMentions: ['lead-code', 'alice-qa'],
      localNodeId: hostNodeId,
      localNodeAlias: 'host',
      localMembers,
      remoteAgents,
      peers,
    });
    assert.deepEqual(hostQualified.localTargets, ['lead-code']);
    assert.deepEqual(hostQualified.remoteTargets.map((r) => `${r.partnerId}@${r.ownerNodeAlias}`), ['alice-qa@alice']);

    const bobByNodeId = resolveFederatedMentionTargets({
      content: `Check @lead-code@${bobNodeId}`,
      localNodeId: hostNodeId,
      localNodeAlias: 'host',
      localMembers,
      remoteAgents,
      peers,
    });
    assert.deepEqual(bobByNodeId.localTargets, []);
    assert.equal(bobByNodeId.remoteTargets.length, 1);
    assert.equal(bobByNodeId.remoteTargets[0]?.ownerNodeId, bobNodeId);
    assert.equal(bobByNodeId.remoteTargets[0]?.ownerNodeAlias, 'bob');
  });

  it('formats <group_roster> with ownerNode tags and injects strictly post-PROMPT_CACHE_BOUNDARY', () => {
    const roster = buildFederatedGroupRosterBlock({
      localNodeId: hostNodeId,
      localNodeAlias: 'host',
      localDisplayName: 'XR Host',
      localMembers,
      remoteAgents,
      peers,
    });
    assert.ok(roster.includes('<group_roster>'));
    assert.ok(roster.includes('ownerNode="host" [local: XR Host]'));
    assert.ok(roster.includes('@lead-code@alice'));
    assert.ok(roster.includes('[remote: Alice Mac@alice]'));
    assert.ok(roster.includes('[remote: Bob Linux@bob]'));

    const staticPrefix = `Static System Prompt\n${PROMPT_CACHE_BOUNDARY}`;
    const injected = injectFederatedRosterAfterCacheBoundary(`${staticPrefix}\nDynamic footer`, roster);
    assert.ok(injected.startsWith(staticPrefix));
    assert.ok(injected.indexOf('<group_roster>') > injected.indexOf(PROMPT_CACHE_BOUNDARY));
  });

  it('sanitizeFederationProcessSummary enforces Zero Trajectory Leak (max 8 basenames/short cmds, zero secrets)', () => {
    const raw = {
      filesRead: Array.from({ length: 12 }, (_, idx) => `/var/secret/project/src/file-${idx}.ts`),
      commandsRun: [
        'npm test',
        'cat /var/tmp/secret/credentials.json',
        'echo 1', 'echo 2', 'echo 3', 'echo 4', 'echo 5', 'echo 6', 'echo 7', 'echo 8',
      ],
      label: 'Checking   federated   build',
      thinking: 'INTERNAL_THOUGHT_MUST_NOT_LEAK',
      fileContent: 'SECRET_API_KEY=123456',
      arguments: { patch: 'secret diff' },
      toolCalls: [{ toolName: 'read_file', output: 'raw secret' }],
    };

    const sanitized = sanitizeFederationProcessSummary(raw);
    assert.ok(sanitized);
    assert.deepEqual(Object.keys(sanitized).sort(), ['commandsRun', 'filesRead', 'label']);
    assert.equal(sanitized.filesRead?.length, 8);
    assert.equal(sanitized.filesRead?.[0], 'file-0.ts');
    assert.equal(sanitized.commandsRun?.length, 8);
    assert.equal(sanitized.label, 'Checking federated build');
    const serialized = JSON.stringify(sanitized);
    assert.ok(!serialized.includes('INTERNAL_THOUGHT_MUST_NOT_LEAK'));
    assert.ok(!serialized.includes('SECRET_API_KEY'));
    assert.ok(!serialized.includes('/var/secret/project'));
  });
});

describe('T164 CrossNodePermissionGuard & ScopeTurnHandler Ticket Tagging', () => {
  it('classifies tool mutation risk and resolves local vs cross-node policies symmetrically', () => {
    for (const ro of ['read_file', 'list_dir', 'grep', 'search', 'view_file', 'mcp__docs__search_docs']) {
      assert.equal(classifyToolMutationRisk(ro), 'read_only', `${ro} should be read_only`);
    }
    for (const mut of ['write_file', 'edit_file', 'apply_patch', 'run_command', 'bash', 'shell', 'exec', 'delete_file', 'remove_file', 'git_commit', 'mcp__db__drop_table']) {
      assert.equal(classifyToolMutationRisk(mut), 'mutating', `${mut} should be mutating`);
    }

    const localBypass = resolveEffectiveCrossNodePermissionPolicy({
      callerNodeId: 'node_local',
      localNodeId: 'node_local',
      peerTrustPolicy: 'downgrade_to_ask',
      conversationPermissionMode: 'bypass',
    });
    assert.equal(localBypass.isCrossNode, false);
    assert.equal(localBypass.effectivePolicy, 'local_passthrough');
    assert.equal(localBypass.shouldDowngradeTool('write_file'), 'allow');
    assert.equal(localBypass.shouldDowngradeTool('run_command'), 'allow');

    const remoteDowngrade = resolveEffectiveCrossNodePermissionPolicy({
      callerNodeId: 'node_remote',
      localNodeId: 'node_local',
      peerTrustPolicy: 'downgrade_to_ask',
      conversationPermissionMode: 'bypass',
    });
    assert.equal(remoteDowngrade.isCrossNode, true);
    assert.equal(remoteDowngrade.effectivePolicy, 'downgrade_to_ask');
    assert.equal(remoteDowngrade.shouldDowngradeTool('read_file'), 'allow');
    assert.equal(remoteDowngrade.shouldDowngradeTool('write_file'), 'ask');
    assert.equal(remoteDowngrade.shouldDowngradeTool('run_command'), 'ask');

    const remoteReadOnly = resolveEffectiveCrossNodePermissionPolicy({
      callerNodeId: 'node_remote',
      localNodeId: 'node_local',
      peerTrustPolicy: 'read_only_only',
      conversationPermissionMode: 'bypass',
    });
    assert.equal(remoteReadOnly.effectivePolicy, 'read_only_only');
    assert.equal(remoteReadOnly.shouldDowngradeTool('read_file'), 'allow');
    assert.equal(remoteReadOnly.shouldDowngradeTool('edit_file'), 'deny');

    const remoteTrusted = resolveEffectiveCrossNodePermissionPolicy({
      callerNodeId: 'node_remote',
      localNodeId: 'node_local',
      peerTrustPolicy: 'trust_peer',
      conversationPermissionMode: 'default',
    });
    assert.equal(remoteTrusted.effectivePolicy, 'trust_peer');
    assert.equal(remoteTrusted.shouldDowngradeTool('write_file'), 'allow');
  });

  it('tags pending permission tickets in scope-turn-handler with [跨机触发 · 来自 ...] and crossNodeTrigger', () => {
    const store = new DaemonSqliteStore(':memory:');
    const now = new Date().toISOString();
    store.upsertPartner({
      partnerId: 'lead-code', name: 'Lead Code', description: 'test', defaultHarness: 'agy',
      modelTier: 'inherit', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'ep1', updatedAt: now,
    });
    store.createConversation({
      id: 'conv_perm', kind: 'group', title: 'Perm Test', replyMode: 'mentioned', cwd: os.tmpdir(),
      keepAlive: true, members: [{ conversationId: 'conv_perm', partnerId: 'lead-code', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      archivedAt: null, trashedAt: null, createdAt: now, updatedAt: now,
    });

    const scopeKey = buildScopeKey('conv_perm', null, 'lead-code');
    crossNodeTurnRegistry.register(scopeKey, {
      callerNodeId: 'node_alice_123',
      callerDisplayName: 'Alice',
      callerNodeAlias: 'alice',
      peerTrustPolicy: 'downgrade_to_ask',
    });

    const emitted: DaemonStreamEnvelope[] = [];
    const handler = createScopeTurnEventHandler({
      store,
      emitStreamEvent: (input) => {
        const env: DaemonStreamEnvelope = { seq: emitted.length + 1, conversationId: input.conversationId, threadId: input.threadId, timestamp: input.timestamp ?? now, payload: input.payload };
        emitted.push(env);
        return env;
      },
      appendChatMessage: (input) => store.appendMessage({ ...input, streamSeq: store.getLatestStreamSeq() + 1 }),
      onTurnSettled: () => {},
    });

    const fakeTarget = {
      scopeKey,
      conversationId: 'conv_perm',
      threadId: null,
      partnerId: 'lead-code',
      harness: 'agy' as const,
      handle: { sessionId: 'sess_1', getState: () => ({ latestSeq: 1 }) } as unknown as ScopeTurnTarget['handle'],
      activeTurn: null,
    };

    try {
      handler(fakeTarget, {
        seq: 1,
        sessionId: 'sess_1',
        turnId: 'turn_1',
        partnerId: 'lead-code',
        timestamp: now,
        kind: 'permission_requested',
        requestId: 'req_cross_1',
        toolName: 'write_file',
        summary: 'Write src/app.ts',
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      });

      const persisted = store.getPermissionTicket('req_cross_1');
      assert.ok(persisted);
      assert.equal(persisted.summary, '[跨机触发 · 来自 Alice] Write src/app.ts');

      const sseTicketEv = emitted.find((e) => e.payload.type === 'permission_ticket');
      assert.ok(sseTicketEv && sseTicketEv.payload.type === 'permission_ticket');
      const tagged = sseTicketEv.payload.ticket as typeof persisted & { crossNodeTrigger?: { callerNodeId: string; callerDisplayName: string; callerNodeAlias?: string } };
      assert.equal(tagged.summary, '[跨机触发 · 来自 Alice] Write src/app.ts');
      assert.deepEqual(tagged.crossNodeTrigger, {
        callerNodeId: 'node_alice_123',
        callerDisplayName: 'Alice',
        callerNodeAlias: 'alice',
      });

      const localReg = new CrossNodeTurnContextRegistry();
      const idempotent = decorateCrossNodePermissionTicket(scopeKey, tagged, crossNodeTurnRegistry);
      assert.equal(idempotent.summary, '[跨机触发 · 来自 Alice] Write src/app.ts');
      const unflagged = decorateCrossNodePermissionTicket(scopeKey, { ...persisted, summary: 'Local edit' }, localReg);
      assert.equal(unflagged.summary, 'Local edit');
    } finally {
      crossNodeTurnRegistry.clear(scopeKey);
      store.close();
    }
  });
});

describe('T164 FederationService Bidirectional Host<->Peer Execution & Relay Integration', () => {
  it('supports Host<->Peer invite/join, colliding @lead-code@alice wake, idempotent dispatchId, Peer submit forwarding, and maxHops=2 relay', async () => {
    const hostRoot = makeTempDir('t164-host-');
    const peerRoot = makeTempDir('t164-peer-');
    const hostPartners = path.join(hostRoot, 'partners');
    const peerPartners = path.join(peerRoot, 'partners');
    const hostWorkspace = path.join(hostRoot, 'workspace');
    const peerWorkspace = path.join(peerRoot, 'workspace');
    fs.mkdirSync(hostWorkspace, { recursive: true });
    fs.mkdirSync(peerWorkspace, { recursive: true });

    seedPartnerDir(hostPartners, 'host-lead', 'Host Lead');
    seedPartnerDir(hostPartners, 'lead-code', 'Host Lead Code');
    seedPartnerDir(peerPartners, 'peer-coder', 'Peer Coder');
    seedPartnerDir(peerPartners, 'lead-code', 'Alice Lead Code');

    const hostPrompts: Array<{ partnerId: string; text: string }> = [];
    const peerPrompts: Array<{ partnerId: string; text: string }> = [];

    const hostDaemon = new MbotDaemonService({
      dbPath: path.join(hostRoot, 'daemon.sqlite'),
      stateDir: path.join(hostRoot, 'state'),
      partnersRootDir: hostPartners,
      workspaceRoot: hostWorkspace,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedFederationAdapter(({ partnerId, text }) => {
          hostPrompts.push({ partnerId, text });
          if (partnerId === 'host-lead' && text.includes('START_RELAY_CHAIN')) {
            return '@peer-coder@alice please inspect hop 1';
          }
          if (partnerId === 'host-lead' && text.includes('hop 2/2')) {
            return '@peer-coder@alice this hop 3 must be blocked by maxHops=2';
          }
          return `Host ${partnerId} ack`;
        }),
      },
    });

    const peerDaemon = new MbotDaemonService({
      dbPath: path.join(peerRoot, 'daemon.sqlite'),
      stateDir: path.join(peerRoot, 'state'),
      partnersRootDir: peerPartners,
      workspaceRoot: peerWorkspace,
      brokerMode: 'in-process',
      adapters: {
        agy: createScriptedFederationAdapter(({ partnerId, text }) => {
          peerPrompts.push({ partnerId, text });
          return `Peer ${partnerId} handled`;
        }),
      },
    });

    const hostServer = createDaemonHttpServer(hostDaemon, { host: '127.0.0.1', port: 0, stateDir: path.join(hostRoot, 'state') });
    const hostAddr = await hostServer.start();
    const hostAtt = getFederationAttachmentForFacade(hostDaemon)!;
    hostAtt.identityStore.updateIdentity({ displayName: 'XR Host', nodeAlias: 'host' });

    const peerStateDir = path.join(peerRoot, 'state');
    const peerIdentity = new NodeIdentityStore({ stateDir: peerStateDir, displayName: 'Alice Peer', nodeAlias: 'alice' });
    const peerFedStore = new FederationStore({ db: peerDaemon.store.db });
    const peerManager = new FederationPeerManager({
      facade: peerDaemon,
      identityStore: peerIdentity,
      federationStore: peerFedStore,
      stateDir: peerStateDir,
      minBackoffMs: 50,
      maxBackoffMs: 200,
    });
    const hostFedService = getFederationServiceForFacade(hostDaemon)!;
    const peerWakePolicies: string[] = [];
    const peerFedService = new FederationService({
      facade: peerDaemon,
      identityStore: peerIdentity,
      federationStore: peerFedStore,
      peerManager,
      maxHops: 2,
      executeLocalAgentWake: async ({ wake, effectivePolicy, reportProgress }) => {
        peerPrompts.push({ partnerId: wake.targetPartnerId, text: wake.promptText });
        peerWakePolicies.push(`${wake.targetPartnerId}:${effectivePolicy.effectivePolicy}:${effectivePolicy.shouldDowngradeTool('write_file')}`);
        reportProgress({
          status: 'streaming',
          textDelta: 'working...',
          processSummary: { filesRead: ['/var/tmp/secret/main.ts'], commandsRun: ['npm test'], label: 'Inspecting code' },
        });
        if (wake.targetPartnerId === 'peer-coder' && wake.promptText.includes('hop 1/2')) {
          return {
            replyText: '@host-lead@host finished hop 1, handing back for hop 2',
            processSummary: { filesRead: ['/var/tmp/secret/main.ts'], label: 'Peer hop 1 done' },
          };
        }
        return {
          replyText: `Peer ${wake.targetPartnerId} completed cleanly`,
          processSummary: { filesRead: ['/var/tmp/secret/app.ts'], commandsRun: ['node -v'], label: 'Done' },
        };
      },
    }).wire();

    try {
      const conv = await hostDaemon.createConversation({
        id: 'conv_fed_t164',
        kind: 'group',
        title: 'Federated Mesh Room',
        replyMode: 'mentioned',
        cwd: hostWorkspace,
        permissionMode: 'bypass',
        members: [
          { partnerId: 'host-lead', harness: 'agy', role: 'lead' },
          { partnerId: 'lead-code', harness: 'agy', role: 'specialist' },
        ],
      });

      const inviteRes = await fetch(`${hostAddr.baseUrl}/api/federation/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: conv.id, hostUrl: hostAddr.baseUrl }),
      });
      const inviteJson = (await inviteRes.json()) as { ok: boolean; data: { inviteToken: string; room: { roomId: string } } };
      assert.equal(inviteRes.status, 201);
      assert.ok(inviteJson.ok);

      await peerDaemon.reloadPartners();
      await peerManager.joinRoom({
        inviteTokenOrUrl: inviteJson.data.inviteToken,
        mountPartnerIds: ['peer-coder', 'lead-code'],
        trustPolicy: 'downgrade_to_ask',
        cwd: peerWorkspace,
      });

      // 1. Colliding @lead-code@alice routes strictly to Peer's lead-code (not Host's) with downgrade_to_ask enforced.
      const hostStreamEvents: DaemonStreamEnvelope[] = [];
      const unsubHost = hostDaemon.subscribeStream((env) => hostStreamEvents.push(env), { conversationId: conv.id });
      try {
        await hostDaemon.postMessage({
          conversationId: conv.id,
          content: 'Please ask @lead-code@alice to audit the diff',
        });

        await waitForCondition(() =>
          hostDaemon.listMessages({ conversationId: conv.id }).some((m) => m.senderKind === 'partner' && m.senderId === 'lead-code'),
        );
      } finally {
        unsubHost();
      }

      assert.equal(hostPrompts.filter((p) => p.partnerId === 'lead-code').length, 0);
      assert.equal(peerPrompts.filter((p) => p.partnerId === 'lead-code').length, 1);
      assert.ok(peerWakePolicies.includes('lead-code:downgrade_to_ask:ask'));
      assert.ok(hostStreamEvents.some((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'tool_call_update'));

      const hostReplyMsg = hostDaemon.listMessages({ conversationId: conv.id }).find((m) => m.senderKind === 'partner' && m.senderId === 'lead-code')!;
      assert.equal((hostReplyMsg.meta?.actor as Record<string, unknown>)?.isLocalHost, false);
      assert.equal((hostReplyMsg.meta?.federation as Record<string, unknown>)?.ownerNodeAlias, 'alice');
      assert.deepEqual(((hostReplyMsg.meta?.federation as Record<string, unknown>)?.processSummary as Record<string, unknown>)?.filesRead, ['app.ts']);

      // Idempotent agent_reply deduplication by dispatchId.
      const peerSummary = hostAtt.federationStore.getPeer(inviteJson.data.room.roomId, peerIdentity.getPublicIdentity().nodeId)!;
      const roomRec = hostAtt.federationStore.getRoomByRoomId(inviteJson.data.room.roomId)!;
      const dupDispatchId = (hostReplyMsg.meta?.federation as Record<string, unknown>).dispatchId as string;
      const countBeforeDup = hostDaemon.listMessages({ conversationId: conv.id }).length;
      await hostFedService.handleInboundAgentReply({
        room: roomRec,
        peer: peerSummary,
        envelope: {
          protocol: 'federation/v1',
          envelopeId: 'env_dup',
          senderNodeId: peerSummary.peerNodeId,
          sentAt: new Date().toISOString(),
          nonce: 'nonce_dup',
          signature: 'sig',
          type: 'agent_reply',
          roomId: roomRec.roomId,
          conversationId: conv.id,
          dispatchId: dupDispatchId,
          partnerId: 'lead-code',
          partnerName: 'Alice Lead Code',
          content: 'DUPLICATE_MUST_BE_IGNORED',
        },
      });
      assert.equal(hostDaemon.listMessages({ conversationId: conv.id }).length, countBeforeDup);

      // 2. Peer human postMessage forwards message_submit to Host instead of creating divergent local sequence.
      const peerLocalCountBefore = peerDaemon.listMessages({ conversationId: conv.id }).length;
      const peerPost = await peerDaemon.postMessage({
        conversationId: conv.id,
        content: '@host-lead please confirm deployment',
      });
      assert.ok(peerPost.userMessage.id.startsWith('pending_'));
      assert.equal(peerDaemon.listMessages({ conversationId: conv.id }).length, peerLocalCountBefore);

      await waitForCondition(() =>
        peerDaemon.listMessages({ conversationId: conv.id }).some((m) => m.senderKind === 'partner' && m.senderId === 'host-lead'),
      );
      const peerMirroredHuman = peerDaemon.listMessages({ conversationId: conv.id }).find((m) => m.content.includes('@host-lead please confirm deployment'))!;
      assert.equal((peerMirroredHuman.meta?.actor as Record<string, unknown>)?.isLocalHost, true);

      // 3. Cross-node PartnerMentionRelay maxHops = 2 cap (hop 0 host -> hop 1 peer -> hop 2 host -> hop 3 peer BLOCKED).
      const peerCountBeforeRelay = peerPrompts.filter((p) => p.partnerId === 'peer-coder').length;
      const hostCountBeforeRelay = hostPrompts.filter((p) => p.partnerId === 'host-lead').length;
      await hostDaemon.postMessage({
        conversationId: conv.id,
        content: '@host-lead START_RELAY_CHAIN',
      });

      await waitForCondition(() =>
        hostDaemon.listMessages({ conversationId: conv.id }).some((m) => m.content.includes('hop 3 must be blocked')),
      );
      await sleep(150);
      // Peer-coder must have been woken ONLY once (at hop 1), NOT at hop 3.
      assert.equal(peerPrompts.filter((p) => p.partnerId === 'peer-coder').length, peerCountBeforeRelay + 1);
      // Host-lead ran twice (hop 0 start + hop 2 relay from peer-coder).
      assert.equal(hostPrompts.filter((p) => p.partnerId === 'host-lead').length, hostCountBeforeRelay + 2);
    } finally {
      peerFedService.dispose();
      peerManager.disposeAll();
      await hostServer.stop();
      await peerDaemon.close({ shutdownSessions: true });
      await hostDaemon.close({ shutdownSessions: true });
    }
  });
});
