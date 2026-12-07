/**
 * Purpose: Deterministic Node >= 22.18 unit tests for Track T15 sidebar grouping, sorting, filtering, persistence, and AST size limits.
 * Context: Tests sidebarViewOptions.ts, sidebarViewGrouping.ts, and line/function limits across all T15 owned source files.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui run test`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, typescript, ../src/features/sidebar/sidebarViewOptions.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  SIDEBAR_VIEW_OPTIONS_STORAGE_KEY,
  createDefaultSidebarViewOptions,
  discoverSidebarProjects,
  filterSortAndGroupConversations,
  focusOnlySidebarProject,
  getSidebarViewOptions,
  hasActiveSidebarFilters,
  isBackgroundConversation,
  normalizeSidebarViewOptions,
  readStoredSidebarViewOptions,
  resetSidebarViewOptions,
  resolveConversationStatusBucket,
  showAllSidebarProjects,
  toggleHiddenProjectKey,
  updateSidebarViewOptions,
  type SidebarViewOptions,
} from '../src/features/sidebar/sidebarViewOptions.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationMemberRecord,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type PermissionTicketRecord,
  type RegisteredPartnerRecord,
  type ScopeKey,
} from '../src/types/index.ts';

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

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: `${name} desc`,
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${partnerId}`,
    updatedAt: '2026-12-05T10:00:00Z',
  };
}

function makeMember(conversationId: string, partnerId: string, role: 'lead' | 'specialist' = 'lead', position = 0): ConversationMemberRecord {
  return { conversationId, partnerId, harness: 'agy', role, position, lastSeenSeq: 0 };
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    kind: 'group',
    title: `Conv ${overrides.id}`,
    replyMode: 'mentioned',
    cwd: '/repo/alpha',
    keepAlive: true,
    members: [makeMember(overrides.id, 'p1', 'lead', 0)],
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-05T08:00:00Z',
    ...overrides,
  };
}

function makeMessage(convId: string, seq: number, createdAt: string, senderKind: 'user' | 'partner' = 'partner'): ChatMessageRecord {
  return {
    rowId: seq,
    id: `${convId}-m-${seq}`,
    streamSeq: seq,
    conversationId: convId,
    threadId: null,
    senderKind,
    senderId: senderKind === 'user' ? 'user' : 'p1',
    content: `msg ${seq}`,
    mentions: [],
    createdAt,
  };
}

test('resolveConversationStatusBucket enforces awaiting > running > unread > idle priority', () => {
  assert.equal(
    resolveConversationStatusBucket({
      attention: { pendingPermissionCount: 1, isThinking: true, unreadCount: 3 },
      hasRunningSubagents: true,
    }),
    'awaiting',
  );
  assert.equal(
    resolveConversationStatusBucket({
      attention: { pendingPermissionCount: 0, isThinking: true, unreadCount: 2 },
      hasRunningSubagents: false,
    }),
    'running',
  );
  assert.equal(
    resolveConversationStatusBucket({
      attention: { pendingPermissionCount: 0, isThinking: false, unreadCount: 2 },
      hasRunningSubagents: true,
    }),
    'running',
  );
  assert.equal(
    resolveConversationStatusBucket({
      attention: { pendingPermissionCount: 0, isThinking: false, unreadCount: 1 },
      hasRunningSubagents: false,
    }),
    'unread',
  );
  assert.equal(
    resolveConversationStatusBucket({
      attention: { pendingPermissionCount: 0, isThinking: false, unreadCount: 0 },
      hasRunningSubagents: false,
    }),
    'idle',
  );
});

test('status grouping orders awaiting > running (including managed subagents) > unread > idle and hides empty groups', () => {
  const cAwait = makeConv({ id: 'c-await', updatedAt: '2026-12-05T08:00:00Z' });
  const cSub = makeConv({ id: 'c-sub', updatedAt: '2026-12-05T09:00:00Z' });
  const cIdle = makeConv({ id: 'c-idle', updatedAt: '2026-12-05T10:00:00Z' });

  const permissionsByConv: Record<string, PermissionTicketRecord[]> = {
    'c-await': [{
      requestId: 'req-1', daemonSessionId: 'ds-1', conversationId: 'c-await', threadId: null,
      partnerId: 'p1', toolName: 'bash', summary: 'run', options: [], status: 'pending', createdAt: '2026-12-05T08:00:00Z',
    }],
  };
  const managedHarnessesByConv: Record<string, ManagedHarnessRunRecord[]> = {
    'c-sub': [{
      runId: 'run-1', parentConversationId: 'c-sub', parentThreadId: null, parentPartnerId: 'p1',
      daemonSessionId: 'ds-1', externalSessionId: null,
      harness: 'claude-code', role: 'scout', title: 'scan', prompt: 'scan', cwd: '/repo/alpha',
      resolvedModel: 'claude-sonnet-4-5', modelSource: 'explicit', effortLevel: 'medium', permissionMode: 'default',
      status: 'running', brokerManaged: true, thinkingBuffer: '', textBuffer: '', toolCalls: [],
      finalOutput: null, errorMessage: null, contextTokens: 0,
      startedAt: '2026-12-05T09:00:00Z', updatedAt: '2026-12-05T09:01:00Z', completedAt: null, durationMs: null,
    }],
  };

  const groups = filterSortAndGroupConversations({
    conversations: [cIdle, cSub, cAwait],
    options: { ...createDefaultSidebarViewOptions(), groupBy: 'status' },
    partners: [],
    messagesByScope: {},
    activeTurnsByScope: {},
    managedHarnessesByConv,
    permissionsByConv,
    effectiveReadSeqByConv: {},
    activeConversationId: null,
  });

  assert.deepEqual(groups.map((g) => g.statusBucket), ['awaiting', 'running', 'idle']);
  assert.deepEqual(groups.map((g) => g.groupLabel), ['待审批', '运行中', '空闲']);
  assert.equal(groups[0]?.conversations[0]?.id, 'c-await');
  assert.equal(groups[1]?.conversations[0]?.id, 'c-sub');
  assert.equal(groups[2]?.conversations[0]?.id, 'c-idle');
});

test('project, partner, time (with injectable nowMs), and none groupBy modes work accurately', () => {
  const partners = [makePartner('p1', 'Alice'), makePartner('p2', 'Bob')];
  const nowMs = Date.parse('2026-12-05T15:00:00Z');
  const cToday = makeConv({ id: 'c1', cwd: '/work/proj-a', updatedAt: '2026-12-05T12:00:00Z', members: [makeMember('c1', 'p1', 'lead', 0)] });
  const cWeek = makeConv({
    id: 'c2', cwd: '/work/proj-b', updatedAt: '2026-12-02T12:00:00Z',
    members: [makeMember('c2', 'p1', 'specialist', 0), makeMember('c2', 'p2', 'specialist', 1)],
  });
  const cEarly = makeConv({
    id: 'c3', cwd: '/work/proj-b', updatedAt: '2026-11-20T12:00:00Z',
    members: [makeMember('c3', 'p2', 'lead', 0), makeMember('c3', 'p1', 'specialist', 1)],
  });

  const baseInput = {
    conversations: [cEarly, cWeek, cToday],
    partners,
    messagesByScope: {},
    activeTurnsByScope: {},
    permissionsByConv: {},
    effectiveReadSeqByConv: {},
    activeConversationId: null,
    nowMs,
  };

  const byProject = filterSortAndGroupConversations({ ...baseInput, options: { ...createDefaultSidebarViewOptions(), groupBy: 'project' } });
  assert.deepEqual(byProject.map((g) => [g.groupLabel, g.conversations.map((c) => c.id)]), [
    ['proj-a', ['c1']],
    ['proj-b', ['c2', 'c3']],
  ]);

  const byPartner = filterSortAndGroupConversations({ ...baseInput, options: { ...createDefaultSidebarViewOptions(), groupBy: 'partner' } });
  assert.deepEqual(byPartner.map((g) => g.groupLabel), ['Alice', '多伙伴群聊', 'Bob']);

  const byTime = filterSortAndGroupConversations({ ...baseInput, options: { ...createDefaultSidebarViewOptions(), groupBy: 'time' } });
  assert.deepEqual(byTime.map((g) => [g.groupLabel, g.conversations.map((c) => c.id)]), [
    ['今天', ['c1']],
    ['近 7 天', ['c2']],
    ['更早', ['c3']],
  ]);

  const byNone = filterSortAndGroupConversations({ ...baseInput, options: { ...createDefaultSidebarViewOptions(), groupBy: 'none' } });
  assert.equal(byNone.length, 1);
  assert.equal(byNone[0]?.kind, 'none');
  assert.deepEqual(byNone[0]?.conversations.map((c) => c.id), ['c1', 'c2', 'c3']);
});

test('sortBy supports activity, created, and zh-CN title sorting', () => {
  const c1 = makeConv({ id: 'c1', title: '乙任务', createdAt: '2026-12-03T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z' });
  const c2 = makeConv({ id: 'c2', title: '甲任务', createdAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T08:00:00Z' });
  const c3 = makeConv({ id: 'c3', title: '丙任务', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-04T09:00:00Z' });
  const messagesByScope: Record<ScopeKey, ChatMessageRecord[]> = {
    [toScopeKey('c3', null)]: [makeMessage('c3', 1, '2026-12-05T11:00:00Z')],
  };

  const runSort = (sortBy: SidebarViewOptions['sortBy']) =>
    filterSortAndGroupConversations({
      conversations: [c1, c2, c3],
      options: { ...createDefaultSidebarViewOptions(), groupBy: 'none', sortBy },
      partners: [],
      messagesByScope,
      activeTurnsByScope: {},
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeConversationId: null,
    })[0]?.conversations.map((c) => c.id);

  assert.deepEqual(runSort('activity'), ['c3', 'c2', 'c1']);
  assert.deepEqual(runSort('created'), ['c2', 'c1', 'c3']);
  assert.deepEqual(runSort('title'), ['c3', 'c2', 'c1']);
});

test('filterStatus, hiddenProjectKeys, and showBackgroundWorkspaces filter accurately', () => {
  const cDmRunning = makeConv({ id: 'dm-run', kind: 'dm', cwd: '/repo/one' });
  const cGroupUnread = makeConv({ id: 'grp-unread', kind: 'group', cwd: '/repo/two' });
  const cRoutine = makeConv({ id: 'rtn-1', kind: 'group', cwd: '/repo/one', title: '[Routine] Daily', meta: { routineId: 'r1' } });
  const cBg = makeConv({ id: 'bg-1', kind: 'group', cwd: '/repo/one', meta: { background: true } });

  assert.equal(isBackgroundConversation(cRoutine), true);
  assert.equal(isBackgroundConversation(cBg), true);
  assert.equal(isBackgroundConversation(cDmRunning), false);

  const activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {
    [toScopeKey('dm-run', null)]: {
      t1: {
        daemonSessionId: 'ds-1', turnId: 't1', conversationId: 'dm-run', threadId: null, partnerId: 'p1',
        status: 'running', textBuffer: '', thinkingBuffer: '', toolCallOrder: [], toolCalls: {},
        startedAt: '2026-12-05T10:00:00Z', updatedAt: '2026-12-05T10:00:00Z',
      },
    },
  };
  const messagesByScope: Record<ScopeKey, ChatMessageRecord[]> = {
    [toScopeKey('grp-unread', null)]: [makeMessage('grp-unread', 5, '2026-12-05T10:00:00Z', 'partner')],
  };

  const runFilter = (patch: Partial<SidebarViewOptions>) =>
    filterSortAndGroupConversations({
      conversations: [cDmRunning, cGroupUnread, cRoutine, cBg],
      options: { ...createDefaultSidebarViewOptions(), groupBy: 'none', ...patch },
      partners: [],
      messagesByScope,
      activeTurnsByScope,
      permissionsByConv: {},
      effectiveReadSeqByConv: {},
      activeConversationId: null,
    })[0]?.conversations.map((c) => c.id) ?? [];

  assert.deepEqual(runFilter({ filterStatus: 'active' }), ['dm-run']);
  assert.deepEqual(runFilter({ filterStatus: 'unread' }), ['grp-unread']);
  assert.deepEqual(runFilter({ filterStatus: 'dm' }), ['dm-run']);
  assert.deepEqual(runFilter({ filterStatus: 'group' }), ['grp-unread', 'rtn-1', 'bg-1']);
  assert.deepEqual(runFilter({ showBackgroundWorkspaces: false }), ['grp-unread', 'dm-run']);
  assert.deepEqual(runFilter({ hiddenProjectKeys: ['/repo/one'] }), ['grp-unread']);

  const discovered = discoverSidebarProjects([cDmRunning, cGroupUnread]);
  assert.deepEqual(discovered.map((d) => [d.projectKey, d.count]), [['/repo/one', 1], ['/repo/two', 1]]);
});

test('localStorage round-trip, malformed JSON fallback, project focus helpers, and reset defaults', async () => {
  assert.equal(readStoredSidebarViewOptions().groupBy, 'project');

  await withIsolatedLocalStorage(() => {
    globalThis.localStorage.setItem(SIDEBAR_VIEW_OPTIONS_STORAGE_KEY, '{broken-json');
    const recovered = readStoredSidebarViewOptions();
    assert.deepEqual(recovered, createDefaultSidebarViewOptions());
    assert.equal(hasActiveSidebarFilters(recovered), false);

    const updated = updateSidebarViewOptions({
      groupBy: 'status',
      sortBy: 'title',
      filterStatus: 'unread',
      titleDisplay: 'preview',
      display: { showTime: false, showArchived: false },
      showBackgroundWorkspaces: false,
    });
    assert.equal(updated.groupBy, 'status');
    assert.equal(updated.display.showTime, false);
    assert.equal(updated.display.showProgress, true);
    assert.equal(hasActiveSidebarFilters(updated), true);

    const persisted = JSON.parse(globalThis.localStorage.getItem(SIDEBAR_VIEW_OPTIONS_STORAGE_KEY) ?? '{}');
    assert.equal(persisted.groupBy, 'status');
    assert.deepEqual(getSidebarViewOptions(), updated);

    const toggled = toggleHiddenProjectKey('/repo/a');
    assert.deepEqual(toggled.hiddenProjectKeys, ['/repo/a']);
    const focused = focusOnlySidebarProject('/repo/b', ['/repo/a', '/repo/b', '/repo/c']);
    assert.deepEqual(focused.hiddenProjectKeys, ['/repo/a', '/repo/c']);
    const shownAll = showAllSidebarProjects();
    assert.deepEqual(shownAll.hiddenProjectKeys, []);

    const reset = resetSidebarViewOptions();
    assert.deepEqual(reset, createDefaultSidebarViewOptions());
    assert.equal(hasActiveSidebarFilters(reset), false);

    const normalizedInvalid = normalizeSidebarViewOptions({
      groupBy: 'bad', sortBy: 123, filterStatus: 'nope', titleDisplay: null, display: { showTime: 'yes' },
    });
    assert.deepEqual(normalizedInvalid, createDefaultSidebarViewOptions());
  });
});

test('all T15 owned source files satisfy <= 500 lines and <= 50 lines per function', () => {
  const sidebarDir = path.resolve(import.meta.dirname, '../src/features/sidebar');
  const ownedFiles = [
    'sidebarViewOptions.ts',
    'sidebarViewGrouping.ts',
    'SidebarViewOptionsMenu.tsx',
    'sidebarViewOptions.css',
    'ProjectGroupSection.tsx',
    'ConversationRow.tsx',
    'SidebarPane.tsx',
    'sidebarProjectGroups.ts',
  ];

  for (const fileName of ownedFiles) {
    const filePath = path.join(sidebarDir, fileName);
    const content = fs.readFileSync(filePath, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${fileName} exceeded 500 lines (${lineCount})`);

    if (!fileName.endsWith('.ts') && !fileName.endsWith('.tsx')) continue;
    const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node)) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const fnLines = end - start + 1;
        const name = (node as { name?: ts.PropertyName }).name?.getText(sf) ?? `arrow@${start}`;
        assert.ok(fnLines <= 50, `${fileName} function ${name} is ${fnLines} lines (> 50)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
