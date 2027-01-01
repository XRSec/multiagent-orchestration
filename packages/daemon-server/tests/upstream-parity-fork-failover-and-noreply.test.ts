/**
 * Purpose: Regression tests for Claude empty-fork cold-reopen fallback, AGY ToS/AI-credits pseudo-success, punctuation-glued NO_REPLY stripping, and Claude mid-response stream drop failover.
 * Context: Verifies upstream parity fixes across claude-fork-resume-fallback, claude-native-fork, scope-session-lifecycle, agy-account-failover, completed-reply, and managed-route-failover.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/upstream-parity-fork-failover-and-noreply.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { PartnerOrchestrationHub, type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type {
  CompiledPartnerArtifact,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import type { ManagedHarnessRunRecord, SmartRouteRecord } from '../src/contracts.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { buildScopeKey, DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import {
  classifyAgyAccountError,
  extractStandalonePseudoSuccessAgyError,
  recordPassiveAgyAccountFailure,
} from '../src/orchestrator/agy-account-failover.ts';
import {
  hasClaudeTranscriptFile,
  recordPendingClaudeFork,
  resolvePendingClaudeForkLaunchOverride,
} from '../src/orchestrator/claude-fork-resume-fallback.ts';
import { cleanReply } from '../src/orchestrator/completed-reply.ts';
import { ConversationHistoryService, type ConversationHistoryServiceOptions } from '../src/orchestrator/conversation-history-service.ts';
import { detectManagedAgyRecoverableError } from '../src/orchestrator/managed-harness-failover.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { nextManagedRouteSource, recoverableManagedFailure } from '../src/orchestrator/managed-route-failover.ts';
import { openAndPersistScopeSession, type OpenAndPersistScopeSessionDeps } from '../src/orchestrator/scope-session-lifecycle.ts';

function createTempFixture(t: TestContext) {
  const store = new DaemonSqliteStore(':memory:');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-upstream-parity-'));
  const cwd = path.join(tmpDir, 'workspace');
  const claudeConfigDir = path.join(tmpDir, 'claude-config');
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const now = new Date().toISOString();
  const conversationId = 'conv-parent';
  store.createConversation({
    id: conversationId,
    title: 'Parent',
    kind: 'dm',
    cwd,
    keepAlive: false,
    replyMode: 'all',
    members: [{ conversationId, partnerId: 'lead', role: 'lead', harness: 'claude-code', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });
  return { store, tmpDir, cwd, claudeConfigDir, conversationId };
}

function makeFakeArtifact(partnerId: string): CompiledPartnerArtifact {
  return {
    partnerId,
    harness: 'claude-code',
    compiledFilePath: '/tmp/fake-partner.md',
    subagentSpec: {
      name: partnerId,
      description: 'Test partner',
      model: 'pro',
      systemPrompt: 'You are a test partner.',
    },
    snapshot: {
      partnerId,
      runtimeEpochSha256: 'sha256-test',
      allowedNativeTools: [],
      resolvedMcpServers: [],
      skillIds: [],
    },
  } as unknown as CompiledPartnerArtifact;
}

describe('P0: CC empty fork cold-reopen fallback', () => {
  it('detects non-empty Claude transcript files via encoded cwd and direct project subdir scan', (t) => {
    const { cwd, claudeConfigDir } = createTempFixture(t);
    const sessionId = '11111111-2222-3333-4444-555555555555';

    // projects dir does not exist yet
    assert.equal(hasClaudeTranscriptFile(sessionId, cwd, claudeConfigDir), false);
    assert.equal(hasClaudeTranscriptFile('../escape', cwd, claudeConfigDir), false);

    // empty 0-byte jsonl does not count as materialized
    const encodedDir = path.join(claudeConfigDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(encodedDir, { recursive: true });
    const transcriptPath = path.join(encodedDir, `${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, '');
    assert.equal(hasClaudeTranscriptFile(sessionId, cwd, claudeConfigDir), false);

    // non-empty jsonl at encoded cwd returns true
    fs.writeFileSync(transcriptPath, '{"type":"user","message":{"content":"hi"}}\n');
    assert.equal(hasClaudeTranscriptFile(sessionId, cwd, claudeConfigDir), true);

    // direct child dir scan finds transcript even if cwd encoding differs
    const altSessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const altDir = path.join(claudeConfigDir, 'projects', '-other-encoded-project-dir');
    fs.mkdirSync(altDir, { recursive: true });
    fs.writeFileSync(path.join(altDir, `${altSessionId}.jsonl`), '{"type":"assistant"}\n');
    assert.equal(hasClaudeTranscriptFile(altSessionId, '/non-matching/cwd', claudeConfigDir), true);
  });

  it('persists pendingClaudeFork on native CC fork and no-ops safely on minimal mock stores', async (t) => {
    const { store, conversationId, cwd } = createTempFixture(t);
    const board = new GroupBlackboardStore(store.db);
    const epochs = new EpochStore(store.db);
    const msg = store.appendMessage({
      conversationId,
      streamSeq: 1,
      senderId: 'lead',
      senderKind: 'partner',
      content: 'latest answer',
    }).message;

    const sessionPool = {
      orchestration: new PartnerOrchestrationHub(),
      blackboardStore: board,
      listConversationSessions: () => [{
        partnerId: 'lead',
        threadId: null,
        harness: 'claude-code',
        handle: { externalSessionId: 'parent-cc-sess' },
      }],
      async ensureScopeSession() {
        return { harness: 'claude-code', handle: { externalSessionId: 'fork-cc-sess', getState: () => ({ state: 'idle' }) } };
      },
      async closeScopeSession() {},
      clearScopeExternalSessionBinding() {},
    };
    const history = new ConversationHistoryService({
      store,
      sessionPool,
      blackboard: { epochStore: epochs },
      snapshotStore: new TurnSnapshotStore(store.db),
      snapshotService: {},
      emitStreamEvent() {},
    } as unknown as ConversationHistoryServiceOptions);

    const forked = await history.forkConversation(conversationId, { targetMessageId: msg.id });
    assert.equal(forked.forkStrategy, 'native-latest');
    const saved = store.getConversation(forked.conversation.id);
    assert.deepEqual(saved?.meta?.pendingClaudeFork, {
      forkSessionId: 'fork-cc-sess',
      parentSessionId: 'parent-cc-sess',
      partnerId: 'lead',
      cwd,
    });

    // Minimal mock store without updateConversation / updateConversationMeta never throws
    assert.doesNotThrow(() => recordPendingClaudeFork({}, 'conv-any', {
      forkSessionId: 'f1',
      parentSessionId: 'p1',
      partnerId: 'lead',
      cwd,
    }));
  });

  it('falls back to --resume <parentId> --fork-session --session-id <forkId> on cold reopen until child transcript materializes', async (t) => {
    const { store, cwd, claudeConfigDir } = createTempFixture(t);
    const board = new GroupBlackboardStore(store.db);
    const forkConvId = 'conv-forked';
    const now = new Date().toISOString();
    const forkId = '22222222-3333-4444-5555-666666666666';
    const parentId = '99999999-8888-7777-6666-555555555555';

    store.createConversation({
      id: forkConvId,
      title: 'Forked',
      kind: 'dm',
      cwd,
      keepAlive: false,
      replyMode: 'all',
      members: [{ conversationId: forkConvId, partnerId: 'lead', role: 'lead', harness: 'claude-code', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    recordPendingClaudeFork(store, forkConvId, { forkSessionId: forkId, parentSessionId: parentId, partnerId: 'lead', cwd });
    const persisted = store.upsertPartnerScopeSession({
      scopeKey: buildScopeKey(forkConvId, null, 'lead'),
      conversationId: forkConvId,
      threadId: null,
      partnerId: 'lead',
      harness: 'claude-code',
      daemonSessionId: 'old-daemon-sess',
      externalSessionId: forkId,
      agyAccountId: null,
      runtimeEpochSha256: 'sha256-test',
      updatedAt: now,
    });

    // Unit guard checks on resolvePendingClaudeForkLaunchOverride
    assert.equal(resolvePendingClaudeForkLaunchOverride({
      store, conversationId: forkConvId, partnerId: 'lead', harness: 'agy',
      resumeExternalSessionId: forkId, cwd, claudeConfigDir,
    }), undefined);
    assert.equal(resolvePendingClaudeForkLaunchOverride({
      store, conversationId: forkConvId, partnerId: 'lead', harness: 'claude-code',
      resumeExternalSessionId: forkId, cwd, forceFresh: true, claudeConfigDir,
    }), undefined);
    assert.equal(resolvePendingClaudeForkLaunchOverride({
      store, conversationId: forkConvId, partnerId: 'lead', harness: 'claude-code',
      resumeExternalSessionId: forkId, cwd, explicitLaunchOverride: { forkSession: true }, claudeConfigDir,
    }), undefined);

    const openRequests: OpenPartnerSessionRequest[] = [];
    const buildDeps = (): OpenAndPersistScopeSessionDeps => ({
      input: { conversationId: forkConvId, threadId: null, partnerId: 'lead', harness: 'claude-code', cwd },
      scopeKey: buildScopeKey(forkConvId, null, 'lead'),
      effectiveCwd: cwd,
      syncedArtifact: makeFakeArtifact('lead'),
      launchSpec: undefined,
      persisted,
      lease: { action: 'reuse_hot_lease' },
      forceFreshInput: false,
      permissionPolicy: undefined,
      effectiveConvConfig: undefined,
      routeEffortLevel: undefined,
      partnerRecord: undefined,
      binaryPathOverride: undefined,
      extraEnv: { CLAUDE_CONFIG_DIR: claudeConfigDir },
      registry: { partnersRootDir: cwd, statePartnersDir: cwd } as unknown as OpenAndPersistScopeSessionDeps['registry'],
      runtimeMcpHost: {
        bindSession: async () => ({ token: 'tok', grant: { name: 'mbot-runtime', transport: 'http', url: 'http://127.0.0.1:0' } }),
      } as unknown as OpenAndPersistScopeSessionDeps['runtimeMcpHost'],
      blackboardStore: board,
      store,
      openHandle: async (_harness, req) => {
        openRequests.push(req);
        return {
          sessionId: req.daemonSessionId!,
          externalSessionId: req.forkExternalSessionId ?? req.resumeExternalSessionId ?? 'fresh-id',
        } as unknown as HarnessSessionHandle;
      },
    });

    // Cold reopen #1: child .jsonl is absent -> re-forks from parent with reserved forkId
    await openAndPersistScopeSession(buildDeps());
    assert.equal(openRequests.length, 1);
    assert.equal(openRequests[0].resumeExternalSessionId, parentId);
    assert.equal(openRequests[0].forkSession, true);
    assert.equal(openRequests[0].forkExternalSessionId, forkId);
    assert.ok(store.getConversation(forkConvId)?.meta?.pendingClaudeFork, 'pendingClaudeFork retained while transcript is absent');

    // Simulate Claude materializing <forkId>.jsonl after first turn
    const projectDir = path.join(claudeConfigDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${forkId}.jsonl`), '{"type":"user","message":{"content":"hello"}}\n');

    // Cold reopen #2: child .jsonl exists -> normal --resume <forkId>, pendingClaudeFork cleared
    await openAndPersistScopeSession(buildDeps());
    assert.equal(openRequests.length, 2);
    assert.equal(openRequests[1].resumeExternalSessionId, forkId);
    assert.equal(openRequests[1].forkSession, undefined);
    assert.equal(openRequests[1].forkExternalSessionId, undefined);
    assert.equal(store.getConversation(forkConvId)?.meta?.pendingClaudeFork, undefined);
  });

  it('clears pendingClaudeFork and falls back fresh if parent resume also fails on cold reopen', async (t) => {
    const { store, cwd, claudeConfigDir } = createTempFixture(t);
    const board = new GroupBlackboardStore(store.db);
    const forkConvId = 'conv-forked-stale-parent';
    const now = new Date().toISOString();
    const forkId = '33333333-3333-4444-5555-666666666666';
    const parentId = '44444444-8888-7777-6666-555555555555';

    store.createConversation({
      id: forkConvId, title: 'Stale Parent', kind: 'dm', cwd, keepAlive: false, replyMode: 'all',
      members: [{ conversationId: forkConvId, partnerId: 'lead', role: 'lead', harness: 'claude-code', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    recordPendingClaudeFork(store, forkConvId, { forkSessionId: forkId, parentSessionId: parentId, partnerId: 'lead', cwd });
    const persisted = store.upsertPartnerScopeSession({
      scopeKey: buildScopeKey(forkConvId, null, 'lead'),
      conversationId: forkConvId, threadId: null, partnerId: 'lead', harness: 'claude-code',
      daemonSessionId: 'old', externalSessionId: forkId, agyAccountId: null, runtimeEpochSha256: 'sha256-test', updatedAt: now,
    });

    const attempts: OpenPartnerSessionRequest[] = [];
    await openAndPersistScopeSession({
      input: { conversationId: forkConvId, threadId: null, partnerId: 'lead', harness: 'claude-code', cwd },
      scopeKey: buildScopeKey(forkConvId, null, 'lead'),
      effectiveCwd: cwd,
      syncedArtifact: makeFakeArtifact('lead'),
      launchSpec: undefined,
      persisted,
      lease: { action: 'reuse_hot_lease' },
      forceFreshInput: false,
      permissionPolicy: undefined,
      effectiveConvConfig: undefined,
      routeEffortLevel: undefined,
      partnerRecord: undefined,
      binaryPathOverride: undefined,
      extraEnv: { CLAUDE_CONFIG_DIR: claudeConfigDir },
      registry: { partnersRootDir: cwd, statePartnersDir: cwd } as unknown as OpenAndPersistScopeSessionDeps['registry'],
      runtimeMcpHost: {
        bindSession: async () => ({ token: 'tok', grant: { name: 'mbot-runtime', transport: 'http', url: 'http://127.0.0.1:0' } }),
      } as unknown as OpenAndPersistScopeSessionDeps['runtimeMcpHost'],
      blackboardStore: board,
      store,
      openHandle: async (_harness, req) => {
        attempts.push(req);
        if (attempts.length === 1) throw new Error('No conversation found with session ID');
        return { sessionId: req.daemonSessionId!, externalSessionId: 'brand-new-cc' } as unknown as HarnessSessionHandle;
      },
    });

    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].resumeExternalSessionId, parentId);
    assert.equal(attempts[0].forkSession, true);
    assert.equal(attempts[1].resumeExternalSessionId, undefined);
    assert.equal(attempts[1].forkSession, undefined);
    assert.equal(attempts[1].forkExternalSessionId, undefined);
    assert.equal(store.getConversation(forkConvId)?.meta?.pendingClaudeFork, undefined);
  });
});

describe('P1: AGY pseudo-success ToS suspension and AI Credits exhaustion', () => {
  it('classifies AI credits exhaustion and ToS disabled notices with expected cooldown durations', () => {
    assert.deepEqual(
      classifyAgyAccountError('Your AI credits balance is too low to process this request.'),
      { kind: 'cooldown', cooldownMs: 15 * 60_000 },
    );
    assert.deepEqual(
      classifyAgyAccountError('This service has been disabled in this account for violation of Terms of Service.'),
      { kind: 'cooldown', cooldownMs: 6 * 60 * 60_000 },
    );
    assert.deepEqual(
      classifyAgyAccountError('Submit Appeal: https://antigravity.google.com/appeal'),
      { kind: 'cooldown', cooldownMs: 6 * 60 * 60_000 },
    );
  });

  it('extracts standalone AI credits and 3-line ToS notices without false-matching quoted prose', () => {
    const creditsReply = '⚠ Your AI credits balance is too low. Please top up to continue.';
    assert.match(extractStandalonePseudoSuccessAgyError(creditsReply) ?? '', /AI credits balance is too low/i);

    const tosNotice = [
      '⚠ This service has been disabled in this account for violation of Terms of Service.',
      'Please submit an appeal if you believe this is a mistake.',
      'Submit Appeal: https://antigravity.google.com/appeal',
    ].join('\n');
    const extractedTos = extractStandalonePseudoSuccessAgyError(tosNotice);
    assert.ok(extractedTos);
    assert.match(extractedTos, /violation of Terms of Service/i);
    assert.match(extractedTos, /antigravity\.google\.com\/appeal/i);

    // Managed AGY detector also catches the 3-line ToS notice on turn_completed
    const managedErr = detectManagedAgyRecoverableError(
      { harness: 'agy', textBuffer: tosNotice },
      { kind: 'turn_completed', seq: 1, sessionId: 's', partnerId: 'p', turnId: 't', timestamp: '', stopReason: 'end_turn' },
    );
    assert.ok(managedErr);
    assert.deepEqual(classifyAgyAccountError(managedErr), { kind: 'cooldown', cooldownMs: 6 * 60 * 60_000 });

    // Passive failure recording applies the 6-hour cooldown
    const cooldownCalls: Array<{ accountId: string; ms: number; reason: string }> = [];
    const fakePool = {
      recordPassiveAccountError: () => ({ cooledDown: false }),
      markAccountCooldown: (accountId: string, ms: number, reason: string) => cooldownCalls.push({ accountId, ms, reason }),
      markAccountVerificationRequired: () => {},
    } as unknown as Parameters<typeof recordPassiveAgyAccountFailure>[0];
    assert.equal(recordPassiveAgyAccountFailure(fakePool, 'acct-tos', extractedTos), true);
    assert.equal(cooldownCalls.length, 1);
    assert.equal(cooldownCalls[0].ms, 6 * 60 * 60_000);

    // Quoted prose without leading ⚠ must never trigger
    const quotedProse = 'If you see "This service has been disabled in this account for violation of Terms of Service", visit https://antigravity.google.com/appeal.';
    assert.equal(extractStandalonePseudoSuccessAgyError(quotedProse), null);

    // Long mixed prose (> 450 chars) starting with ⚠ must never trigger
    const longProse = `⚠ Important note:\n${'Explanation paragraph. '.repeat(25)}\nReference: https://antigravity.google.com/appeal`;
    assert.ok(longProse.length > 450);
    assert.equal(extractStandalonePseudoSuccessAgyError(longProse), null);

    // Unrelated multi-line warning starting with ⚠ must never trigger
    assert.equal(extractStandalonePseudoSuccessAgyError('⚠ Heads up\nPlease inspect package.json before deploying.'), null);
  });
});

describe('P1: cleanReply punctuation-glued trailing NO_REPLY stripping', () => {
  it('strips leading and trailing whitespace or punctuation-glued NO_REPLY markers', () => {
    assert.equal(cleanReply(' NO_REPLY\nNO_REPLY完成'), '完成');
    assert.equal(cleanReply('NO_REPLY'), '');
    assert.equal(cleanReply('hello  NO_REPLY'), 'hello');
    assert.equal(cleanReply('hello\nNO_REPLY\nNO_REPLY  '), 'hello');
    assert.equal(cleanReply('done.NO_REPLY'), 'done.');
    assert.equal(cleanReply('完成。NO_REPLY'), '完成。');
    assert.equal(cleanReply('done!NO_REPLY'), 'done!');
    assert.equal(cleanReply('done?NO_REPLY'), 'done?');
    assert.equal(cleanReply('完成！NO_REPLY'), '完成！');
    assert.equal(cleanReply('完成？NO_REPLY'), '完成？');
    assert.equal(cleanReply('step1;NO_REPLY'), 'step1;');
    assert.equal(cleanReply('步骤一；NO_REPLY'), '步骤一；');
    assert.equal(cleanReply('(ok)NO_REPLY'), '(ok)');
    assert.equal(cleanReply('（完成）NO_REPLY'), '（完成）');
    assert.equal(cleanReply('[ok]NO_REPLY'), '[ok]');
    assert.equal(cleanReply('【完成】NO_REPLY'), '【完成】');
    assert.equal(cleanReply('"done"NO_REPLY'), '"done"');
    assert.equal(cleanReply('“完成”NO_REPLY'), '“完成”');
    assert.equal(cleanReply('done.NO_REPLY NO_REPLY'), 'done.');
    assert.equal(cleanReply('Result is `ok`.NO_REPLY'), 'Result is `ok`.');
    assert.equal(cleanReply('```ts\nconst x = 1;\n```\nNO_REPLY'), '```ts\nconst x = 1;\n```');
  });

  it('preserves identifiers, inline code spans, and fenced code blocks', () => {
    assert.equal(cleanReply('NO_REPLY_CONFIG'), 'NO_REPLY_CONFIG');
    assert.equal(cleanReply('FOO_NO_REPLY'), 'FOO_NO_REPLY');
    assert.equal(cleanReply('done.NO_REPLY_FLAG'), 'done.NO_REPLY_FLAG');
    assert.equal(cleanReply('valueNO_REPLY'), 'valueNO_REPLY');
    assert.equal(cleanReply('Use `NO_REPLY`'), 'Use `NO_REPLY`');
    assert.equal(cleanReply('Use `NO_REPLY` to stay silent.'), 'Use `NO_REPLY` to stay silent.');
    assert.equal(cleanReply('See `done.NO_REPLY'), 'See `done.NO_REPLY');
    assert.equal(cleanReply('```ts\nconst marker = "NO_REPLY";\n```'), '```ts\nconst marker = "NO_REPLY";\n```');
    assert.equal(cleanReply('```ts\ndone.NO_REPLY'), '```ts\ndone.NO_REPLY');
  });
});

describe('P2: Claude mid-response stream drop failover', () => {
  it('classifies mid-response stream drops as STREAM_INTERRUPTED while ignoring explicit aborts', () => {
    assert.deepEqual(
      recoverableManagedFailure({ code: 'TURN_ERROR', message: 'API Error: Server error mid-response' }),
      { code: 'STREAM_INTERRUPTED', message: 'API Error: Server error mid-response' },
    );
    assert.deepEqual(
      recoverableManagedFailure({ code: 'CLI_ERROR', message: 'Connection closed mid-response' }),
      { code: 'STREAM_INTERRUPTED', message: 'Connection closed mid-response' },
    );
    assert.equal(
      recoverableManagedFailure({ code: 'ABORTED', message: 'Connection closed mid-response (aborted)' }),
      null,
    );
  });

  it('fails over managed Smart Route runs on mid-response stream drops to the next source', async (t) => {
    const { store, cwd, conversationId } = createTempFixture(t);
    const route: SmartRouteRecord = {
      id: 'stream-drop-route',
      name: 'Stream Drop Route',
      strategy: 'ordered',
      sources: [
        { engine: 'claude-code', providerId: 'prov-a', modelId: 'claude-a' },
        { engine: 'claude-code', providerId: 'prov-b', modelId: 'claude-b' },
      ],
      updatedAt: 'now',
    };

    // Direct unit check on nextManagedRouteSource with STREAM_INTERRUPTED
    const directNext = nextManagedRouteSource(
      {
        routeId: route.id,
        routeSourceKey: 'claude-code:prov-a:claude-a',
        modelSource: 'explicit',
        requestedModel: `route:${route.id}`,
      } as ManagedHarnessRunRecord,
      { code: 'STREAM_INTERRUPTED', message: 'API Error: Server error mid-response' },
      new Set<string>(),
      [route],
    );
    assert.equal(directNext?.providerId, 'prov-b');
    assert.equal(directNext?.resolvedModel, 'claude-b');

    // End-to-end ManagedHarnessManager failover on mid-response error
    const managedStore = new ManagedHarnessStore(store.db);
    const opens: OpenPartnerSessionRequest[] = [];
    let attempt = 0;
    const broker = {
      async openSession(request: OpenPartnerSessionRequest) {
        opens.push(request);
        const myAttempt = ++attempt;
        const sessionId = request.daemonSessionId!;
        let send: (ev: NormalizedTurnEvent) => void = () => {};
        let seq = 0;
        const emit = (payload: Record<string, unknown>) => send({
          ...payload, sessionId, turnId: `t-${myAttempt}`, partnerId: 'worker',
          timestamp: new Date().toISOString(), seq: ++seq,
        } as NormalizedTurnEvent);
        return {
          sessionId,
          externalSessionId: `ext-${myAttempt}`,
          async close() {},
          subscribe(fn: typeof send) { send = fn; return () => {}; },
          async sendPrompt(input: { text: string }) {
            emit({ kind: 'turn_started', promptText: input.text });
            if (myAttempt === 1) {
              emit({ kind: 'turn_error', code: 'TURN_ERROR', message: 'API Error: Server error mid-response' });
              return { turnId: `t-${myAttempt}` };
            }
            emit({ kind: 'text_delta', delta: 'recovered after mid-response drop' });
            emit({ kind: 'turn_completed', stopReason: 'end_turn' });
            return { turnId: `t-${myAttempt}` };
          },
        };
      },
    } as unknown as SessionRunnerBrokerClient;

    const manager = new ManagedHarnessManager({
      managedStore,
      sqliteStore: store,
      workspaceRoot: cwd,
      getSmartRoutes: () => [route],
      getBrokerClient: async () => broker,
      emitStreamEvent(ev) { return { seq: 1, timestamp: new Date().toISOString(), ...ev }; },
    });
    t.after(() => manager.closeAll({ shutdownSessions: true }));

    const run = await manager.spawnManagedHarness({
      parentConversationId: conversationId,
      parentPartnerId: 'lead',
      prompt: 'survive stream drop',
      routeId: route.id,
      wait: true,
      timeoutMs: 5000,
    });
    assert.equal(run.status, 'completed');
    assert.equal(run.providerId, 'prov-b');
    assert.equal(run.finalOutput, 'recovered after mid-response drop');
    assert.deepEqual(opens.map((o) => o.modelOverride), ['claude-a', 'claude-b']);
  });
});
