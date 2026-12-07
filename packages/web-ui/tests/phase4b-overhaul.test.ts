/**
 * Purpose: Phase 4B unit and contract tests for historical trajectories, session imports, launch badges, and persisted layout prefs.
 * Context: Runs directly under Node >= 22.18 type stripping without DOM dependencies.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/types/index.ts, ../src/api/importNormalizers.ts, ../src/store/daemonStore.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  crossMarkImportedCandidates,
  formatDisplayPath,
  normalizeImportScanResult,
} from '../src/api/importNormalizers.ts';
import {
  buildTrajectoryGroups,
  isSuppressedPartnerMessage,
  summarizeStepGroup,
  summarizeSubagentCluster,
} from '../src/features/chat/trajectoryModel.ts';
import {
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  createDaemonStore,
  deriveCollaborationTitle,
  type EventSourceLike,
} from '../src/store/daemonStore.ts';
import {
  extractHistoricalTrajectory,
  resolveBrokerHealth,
  resolveConversationLaunchInfo,
  toScopeKey,
  type ChatMessageRecord,
  type ConversationRecord,
  type RegisteredPartnerRecord,
} from '../src/types/index.ts';

class IdleEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
}

function withIsolatedLocalStorage<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  return Promise.resolve(fn()).finally(() => {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function makePartner(partnerId: string, defaultHarness: 'agy' | 'claude-code' = 'agy'): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId,
    description: `Partner ${partnerId}`,
    defaultHarness,
    modelTier: 'inherit',
    allowedTools: ['read_file'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${partnerId}`,
    updatedAt: '2026-12-02T12:00:00Z',
  };
}

function makeConversation(
  id: string,
  partnerId: string,
  harness: 'agy' | 'claude-code' = 'agy',
  meta?: Record<string, unknown>,
): ConversationRecord {
  return {
    id,
    kind: 'dm',
    title: `Session ${id}`,
    replyMode: 'all',
    cwd: '/workspace/mbot',
    keepAlive: true,
    members: [{ conversationId: id, partnerId, harness, role: 'lead', position: 0, lastSeenSeq: 0 }],
    ...(meta ? { meta } : {}),
    createdAt: '2026-12-02T11:00:00Z',
    updatedAt: '2026-12-02T12:00:00Z',
  };
}

function makeHistoricalMessage(content: string, meta?: Record<string, unknown>): ChatMessageRecord {
  return {
    rowId: 1,
    id: 'msg-hist-1',
    streamSeq: 1,
    conversationId: 'conv-1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-orchestrator',
    content,
    mentions: [],
    ...(meta ? { meta } : {}),
    createdAt: '2026-12-02T12:01:00Z',
  };
}

function buildStubClient(overrides: Partial<DaemonApiClient>): DaemonApiClient {
  const unimpl = async () => {
    throw new Error('unexpected call');
  };
  return {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: () => 'http://127.0.0.1:4310/api/events',
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 2 }),
    listPartners: async () => [makePartner('default-agy'), makePartner('lead-orchestrator')],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => [],
    createConversation: unimpl,
    getConversation: unimpl,
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: unimpl,
    abortSession: unimpl,
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: unimpl,
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
    ...overrides,
  };
}

test('extractHistoricalTrajectory normalizes thinking, subagent clusters, command/read steps, and preserves empty-prose tool turns', () => {
  const emptyProseToolMsg = makeHistoricalMessage('', {
    trajectory: {
      thinking: 'Decomposing Wave 2 work across subagents.',
      startedAt: '2026-12-02T12:00:00.000Z',
      completedAt: '2026-12-02T12:00:14.500Z',
      stepCount: 7,
      model: 'gemini-pro-orchestrator',
      agentName: 'lead-orchestrator',
      toolCalls: [
        { toolCallId: 't1', toolName: 'run_command', arguments: '{"CommandLine":"git status"}', status: 'pending' },
        { toolCallId: 't2', toolName: 'read_file', arguments: { Path: '/workspace/mbot/App.tsx' }, status: 'completed' },
        { toolCallId: 't3', toolName: 'read_file', arguments: { Path: '/workspace/mbot/index.ts' }, status: 'completed' },
        { toolCallId: 't4', toolName: 'define_subagent', arguments: { Name: 'lo-scout' }, status: 'completed' },
        { toolCallId: 't5', toolName: 'define_subagent', arguments: { Name: 'lo-verifier' }, status: 'completed' },
        { toolCallId: 't6', toolName: 'invoke_subagent', arguments: { AgentName: 'lo-scout', model: 'flash' }, status: 'completed' },
        { toolCallId: 't7', canonicalName: 'mcp:docs:lookup', toolName: 'lookup', arguments: { q: 'sse' } },
      ],
    },
  });

  assert.equal(isSuppressedPartnerMessage(emptyProseToolMsg), false);
  assert.equal(isSuppressedPartnerMessage(makeHistoricalMessage('')), true);

  const hist = extractHistoricalTrajectory(emptyProseToolMsg);
  assert.ok(hist);
  assert.equal(hist.durationMs, 14_500);
  assert.equal(hist.stepCount, 7);
  assert.equal(hist.agentSlug, 'lead-orchestrator');
  assert.equal(hist.toolCalls[0]?.status, 'completed');
  assert.equal(hist.toolCalls[6]?.kind, 'mcp');
  assert.equal(hist.toolCalls[6]?.serverName, 'docs');

  const groups = buildTrajectoryGroups(hist.toolCalls);
  assert.equal(groups.length, 3);
  assert.equal(groups[0]?.kind, 'steps');
  if (groups[0]?.kind === 'steps') assert.equal(groups[0].summary, 'Ran 1 command, read 2 files');
  assert.equal(groups[1]?.kind, 'subagents');
  if (groups[1]?.kind === 'subagents') {
    assert.equal(summarizeSubagentCluster(groups[1].calls, false), 'Defined 2 subagents · Started 1 subagent');
    assert.equal(summarizeSubagentCluster(groups[1].calls.slice(2), false), 'Started 1 subagent');
  }
  assert.equal(summarizeStepGroup(hist.toolCalls.slice(0, 5)), 'Defined 2 subagents, ran 1 command, read 2 files');
});

test('normalizeImportScanResult and crossMarkImportedCandidates group sources and mark imported sessions', () => {
  assert.equal(formatDisplayPath('/home/dev/workspace/mbot/'), '~/workspace/mbot');
  const rawScan = [
    {
      source: 'antigravity',
      externalId: 'b72a43f6-7f51-4008-967d-bd0cf8f58622',
      title: 'Orchestrator Architecture',
      cwd: '/home/dev/workspace/mbot',
      detectedAgent: 'lead-orchestrator',
      model: 'gemini-pro-orchestrator',
      stepCount: 269,
      updatedAt: '2026-12-02T11:30:00Z',
      alreadyImported: false,
    },
    {
      source: 'antigravity',
      externalId: '7514d656-e1ee-4b5f-9f4f-d09b5ccd0e81',
      title: 'Default AGY Swarm',
      cwd: '/home/dev/workspace/mbot',
      detectedAgent: null,
      model: 'gemini-4-carbon-medium',
      stepCount: 84,
      updatedAt: '2026-12-02T12:15:00Z',
      alreadyImported: false,
    },
  ];

  const scan = normalizeImportScanResult(rawScan);
  assert.equal(scan.candidates.length, 2);
  assert.equal(scan.candidates[0]?.externalId, '7514d656-e1ee-4b5f-9f4f-d09b5ccd0e81');
  assert.equal(scan.candidates[0]?.useDefaultAgent, true);
  assert.equal(scan.candidates[1]?.useDefaultAgent, false);
  assert.equal(scan.candidates[1]?.displayPath, '~/workspace/mbot');
  assert.equal(scan.sources[0]?.count, 2);

  const existing = [
    makeConversation('conv-existing-orch', 'lead-orchestrator', 'agy', {
      importedFrom: { source: 'antigravity', externalId: 'b72a43f6-7f51-4008-967d-bd0cf8f58622' },
    }),
  ];
  const crossed = crossMarkImportedCandidates(scan, existing);
  const matched = crossed.candidates.find((c) => c.externalId.startsWith('b72a43f6'));
  assert.equal(matched?.alreadyImported, true);
  assert.equal(matched?.importedConversationId, 'conv-existing-orch');
});

test('daemonStore.importSessions imports batch candidates, refreshes scan, and opens first imported conversation', async () => {
  await withIsolatedLocalStorage(async () => {
    const conversations: ConversationRecord[] = [];
    const scan = normalizeImportScanResult([
      {
        source: 'antigravity',
        externalId: '7514d656',
        title: 'Relay Session',
        cwd: '/workspace/mbot',
        detectedAgent: null,
        model: 'gemini-4-carbon-medium',
        stepCount: 40,
        updatedAt: '2026-12-02T12:00:00Z',
        alreadyImported: false,
      },
    ]);
    const client = buildStubClient({
      scanImportCatalog: async () => crossMarkImportedCandidates(scan, conversations),
      listConversations: async () => [...conversations],
      executeImports: async () => {
        const imported = makeConversation('conv-relay-1', 'default-agy', 'agy', {
          importedFrom: { source: 'antigravity', externalId: '7514d656' },
        });
        conversations.push(imported);
        return {
          importedConversationIds: [imported.id],
          items: [{ key: 'antigravity::7514d656', externalId: '7514d656', conversationId: imported.id, status: 'imported' }],
        };
      },
    });

    const store = createDaemonStore({ createClient: () => client, createEventSource: (u) => new IdleEventSource(u) });
    const ids = await store.importSessions(scan.candidates, { openFirst: true });
    assert.deepEqual(ids, ['conv-relay-1']);
    assert.equal(store.getState().activeConversationId, 'conv-relay-1');
    assert.equal(store.getState().importScan?.candidates[0]?.alreadyImported, true);
  });
});

test('daemonStore.createAndSend creates hero conversation with <= 48 char title and dispatches initial prompt', async () => {
  await withIsolatedLocalStorage(async () => {
    const conversations: ConversationRecord[] = [];
    const postedMessages: Array<{ conversationId: string; content: string; mentions?: string[] }> = [];
    const client = buildStubClient({
      listConversations: async () => [...conversations],
      createConversation: async (input) => {
        const created: ConversationRecord = {
          id: 'conv-hero-group',
          kind: input.kind,
          title: input.title,
          replyMode: input.replyMode ?? 'mentioned',
          cwd: input.cwd,
          keepAlive: true,
          members: input.members.map((m, idx) => ({
            conversationId: 'conv-hero-group', partnerId: m.partnerId, harness: m.harness ?? 'agy', role: m.role ?? 'specialist', position: idx, lastSeenSeq: 0,
          })),
          createdAt: '2026-12-02T12:10:00Z',
          updatedAt: '2026-12-02T12:10:00Z',
        };
        conversations.unshift(created);
        return created;
      },
      postMessage: async (input) => {
        postedMessages.push({ conversationId: input.conversationId, content: input.content, mentions: input.mentions });
        return {
          userMessage: { ...makeHistoricalMessage(input.content), senderKind: 'user', senderId: 'user', conversationId: input.conversationId },
          dispatches: [],
        };
      },
    });

    const store = createDaemonStore({ createClient: () => client, createEventSource: (u) => new IdleEventSource(u) });
    const created = await store.createAndSend({
      content: '@lead-orchestrator Audit Phase 4B layout tokens and verify responsive sidebar width constraints across viewports',
      cwd: '/workspace/mbot',
      members: [{ partnerId: 'lead-orchestrator', role: 'lead' }, { partnerId: 'default-agy', role: 'specialist' }],
      mentions: ['lead-orchestrator'],
    });
    assert.equal(created.kind, 'group');
    assert.equal(created.replyMode, 'mentioned');
    assert.equal(created.title.length <= 48, true);
    assert.equal(postedMessages.length, 1);
    assert.equal(store.getState().messagesByScope[toScopeKey('conv-hero-group', null)]?.length, 1);
  });
});

test('resolveConversationLaunchInfo resolves Default Agent, custom --agent slug, and Claude Code badges', () => {
  const partners = [makePartner('default-agy', 'agy'), makePartner('lead-orchestrator', 'agy'), makePartner('default-claude', 'claude-code')];

  const defaultConv = makeConversation('c-def', 'default-agy', 'agy');
  const defaultMsg = makeHistoricalMessage('Done', {
    importedFrom: { source: 'antigravity', externalId: '7514d656' },
    trajectory: { model: 'gemini-4-carbon-medium', agentName: null, toolCalls: [] },
  });
  const defaultBadge = resolveConversationLaunchInfo(defaultConv, partners, [defaultMsg]);
  assert.equal(defaultBadge.agentFlagLabel, 'Default Agent');
  assert.equal(defaultBadge.isCustomAgent, false);
  assert.equal(defaultBadge.modelLabel, 'gemini-4-carbon-medium');
  assert.equal(defaultBadge.importSourceLabel, 'Antigravity');

  const customConv = makeConversation('c-orch', 'lead-orchestrator', 'agy');
  const customMsg = makeHistoricalMessage('Done', {
    importedFrom: { source: 'antigravity', externalId: 'b72a43f6' },
    trajectory: { model: 'gemini-pro-orchestrator', agentName: 'lead-orchestrator', toolCalls: [] },
  });
  const customBadge = resolveConversationLaunchInfo(customConv, partners, [customMsg]);
  assert.equal(customBadge.agentFlagLabel, '--agent lead-orchestrator');
  assert.equal(customBadge.isCustomAgent, true);
  assert.equal(customBadge.modelLabel, 'gemini-pro-orchestrator');

  const claudeBadge = resolveConversationLaunchInfo(makeConversation('c-cc', 'default-claude', 'claude-code'), partners);
  assert.equal(claudeBadge.agentFlagLabel, 'Claude Code');
  assert.equal(resolveBrokerHealth({ ok: true, keepDaemonAlive: true, activeSessions: 1, latestSeq: 5, partnerCount: 3 }).healthy, true);
  assert.equal(deriveCollaborationTitle('   # Heading line that exceeds forty-eight characters when left untrimmed   ').length <= 48, true);
});

test('daemonStore persists sidebarCollapsed, clamped sidebarWidth, and pinnedConversationIds across instances', async () => {
  await withIsolatedLocalStorage(async () => {
    const storeA = createDaemonStore({ createClient: () => buildStubClient({}), createEventSource: (u) => new IdleEventSource(u) });
    storeA.setSidebarCollapsed(true);
    storeA.setSidebarWidth(999);
    storeA.togglePinConversation('c-orch');
    storeA.togglePinConversation('c-def');
    assert.equal(storeA.getState().sidebarWidth, SIDEBAR_WIDTH_MAX);
    storeA.setSidebarWidth(100);
    assert.equal(storeA.getState().sidebarWidth, SIDEBAR_WIDTH_MIN);

    const storeB = createDaemonStore({ createClient: () => buildStubClient({}), createEventSource: (u) => new IdleEventSource(u) });
    assert.equal(storeB.getState().sidebarCollapsed, true);
    assert.equal(storeB.getState().sidebarWidth, SIDEBAR_WIDTH_MIN);
    assert.deepEqual(storeB.getState().pinnedConversationIds, ['c-def', 'c-orch']);

    storeB.openNewCollaborationHome();
    assert.equal(storeB.getState().activeNav, 'chat');
    assert.equal(storeB.getState().activeConversationId, null);
  });
});
