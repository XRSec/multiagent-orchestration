/**
 * Purpose: Deterministic Node >= 22.18 unit and wiring tests for Track T40 sidebar independent 「群聊」 section.
 * Context: Tests sidebarGroupChats.ts, GroupChatsSection/ProjectGroupSection/SidebarPane/useHeroComposerState wiring, and file/function/CC limits.
 * Exports/Usage: Executed via `npm --prefix packages/web-ui run test`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:path, typescript, ../src/features/sidebar/index.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  GROUP_CHATS_COLLAPSED_STORAGE_KEY,
  filterAndSortGroupChats,
  isSidebarGroupChat,
  partitionGroupChatsAndSessions,
  readGroupChatsCollapsed,
  summarizeCollapsedGroupAttention,
  writeGroupChatsCollapsed,
} from '../src/features/sidebar/sidebarGroupChats.ts';
import { resolveHeroSubmissionSpec } from '../src/features/home/homeModel.ts';
import {
  createDefaultSidebarViewOptions,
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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(THIS_DIR, '..');

function makeMember(conversationId: string, partnerId: string, position = 0): ConversationMemberRecord {
  return { conversationId, partnerId, harness: 'agy', role: position === 0 ? 'lead' : 'specialist', position, lastSeenSeq: 0 };
}

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  const members = overrides.members ?? [makeMember(overrides.id, 'p1', 0), makeMember(overrides.id, 'p2', 1)];
  return {
    kind: 'group',
    title: `Group ${overrides.id}`,
    replyMode: 'mentioned',
    cwd: '/repo/alpha',
    keepAlive: true,
    members,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-05T08:00:00Z',
    ...overrides,
  };
}

function makeMessage(
  convId: string,
  seq: number,
  createdAt: string,
  senderKind: 'user' | 'partner' = 'partner',
): ChatMessageRecord {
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

function makeTurn(convId: string, partnerId: string, status: ActivePartnerTurn['status'] = 'running'): ActivePartnerTurn {
  return {
    daemonSessionId: `ds-${convId}`,
    turnId: `t-${convId}-${partnerId}`,
    partnerId,
    conversationId: convId,
    threadId: null,
    status,
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls: {},
    toolCallOrder: [],
    startedAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:00:00Z',
  };
}

function makeManagedRun(convId: string, runId: string, status: ManagedHarnessRunRecord['status']): ManagedHarnessRunRecord {
  return {
    runId,
    parentConversationId: convId,
    parentThreadId: null,
    parentPartnerId: 'p1',
    daemonSessionId: `ds-${convId}`,
    externalSessionId: null,
    harness: 'claude-code',
    role: 'reviewer',
    title: 'Review diff',
    cwd: '/repo/alpha',
    resolvedModel: 'claude-sonnet-4',
    modelSource: 'harness-default',
    effortLevel: 'medium',
    permissionMode: 'default',
    status,
    brokerManaged: true,
    prompt: 'check diff',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: '2026-12-08T01:00:00Z',
    updatedAt: '2026-12-08T01:01:00Z',
    completedAt: null,
    durationMs: null,
  };
}

function makeTicket(convId: string, requestId: string, status: PermissionTicketRecord['status'] = 'pending'): PermissionTicketRecord {
  return {
    requestId,
    daemonSessionId: `ds-${convId}`,
    conversationId: convId,
    threadId: null,
    partnerId: 'p1',
    toolName: 'run_command',
    summary: 'ls',
    options: [{ optionId: 'allow', name: 'Allow' }],
    status,
    createdAt: '2026-12-08T01:00:00Z',
  };
}

function baseOpts(patch: Partial<SidebarViewOptions> = {}): SidebarViewOptions {
  return { ...createDefaultSidebarViewOptions(), ...patch };
}

test('isSidebarGroupChat identifies multi-member non-dedicated group chats only', () => {
  assert.equal(isSidebarGroupChat(makeConv({ id: 'g2' })), true);
  assert.equal(
    isSidebarGroupChat(makeConv({ id: 'g1-legacy', kind: 'group', members: [makeMember('g1-legacy', 'p1', 0)] })),
    false,
  );
  assert.equal(isSidebarGroupChat(makeConv({ id: 'g0', kind: 'group', members: [] })), false);
  assert.equal(isSidebarGroupChat(makeConv({ id: 'dm2', kind: 'dm' })), false);
  assert.equal(isSidebarGroupChat(makeConv({ id: 'ded', kind: 'group', dedicatedPartnerId: 'p1' })), false);
});

test('partitionGroupChatsAndSessions strictly separates group chats from sessionConvs', () => {
  const g1 = makeConv({ id: 'g1' });
  const g2 = makeConv({ id: 'g2' });
  const legacySingle = makeConv({ id: 's1', kind: 'group', members: [makeMember('s1', 'p1', 0)] });
  const dm = makeConv({ id: 'dm1', kind: 'dm', members: [makeMember('dm1', 'p1', 0)] });

  const { groupChats, sessionConvs } = partitionGroupChatsAndSessions([g1, legacySingle, g2, dm]);
  assert.deepEqual(groupChats.map((c) => c.id), ['g1', 'g2']);
  assert.deepEqual(sessionConvs.map((c) => c.id), ['s1', 'dm1']);

  const groupIds = new Set(groupChats.map((c) => c.id));
  assert.equal(sessionConvs.some((c) => groupIds.has(c.id)), false);
});

test('filterAndSortGroupChats handles pinned-first, background toggle, filterStatus, and sortBy', () => {
  const gAlpha = makeConv({ id: 'g-a', title: 'Alpha 群', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-05T09:00:00Z' });
  const gBeta = makeConv({ id: 'g-b', title: 'Beta 群', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-05T11:00:00Z' });
  const gSameTitle = makeConv({ id: 'g-b2', title: 'Beta 群', createdAt: '2026-12-02T10:00:00Z', updatedAt: '2026-12-05T12:00:00Z' });
  const gBg = makeConv({ id: 'g-bg', title: 'Routine 群', meta: { background: true }, updatedAt: '2026-12-05T13:00:00Z' });

  const messagesByScope: Record<ScopeKey, ChatMessageRecord[]> = {
    [toScopeKey('g-a', null)]: [makeMessage('g-a', 1, '2026-12-05T14:00:00Z', 'partner')],
    [toScopeKey('g-b', null)]: [makeMessage('g-b', 1, '2026-12-05T10:00:00Z', 'user')],
  };
  const activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {
    [toScopeKey('g-b', null)]: { p1: makeTurn('g-b', 'p1', 'running') },
  };
  const managedHarnessesByConv: Record<string, ManagedHarnessRunRecord[]> = {
    'g-b2': [makeManagedRun('g-b2', 'run-1', 'running')],
  };
  const permissionsByConv: Record<string, PermissionTicketRecord[]> = {
    'g-bg': [makeTicket('g-bg', 'req-1', 'pending')],
  };

  const baseInput = {
    conversations: [gAlpha, gBeta, gSameTitle, gBg],
    pinnedIds: new Set<string>(['g-b']),
    activeConversationId: null,
    activeTurnsByScope,
    managedHarnessesByConv,
    permissionsByConv,
    messagesByScope,
    lastReadSeqByConv: { 'g-a': 0, 'g-b': 1 },
  };

  assert.deepEqual(
    filterAndSortGroupChats({ ...baseInput, options: baseOpts({ filterStatus: 'dm' }) }),
    [],
  );

  assert.deepEqual(
    filterAndSortGroupChats({ ...baseInput, options: baseOpts({ showBackgroundWorkspaces: false, sortBy: 'activity' }) }).map((c) => c.id),
    ['g-b', 'g-a', 'g-b2'],
  );

  assert.deepEqual(
    filterAndSortGroupChats({ ...baseInput, options: baseOpts({ filterStatus: 'group', showBackgroundWorkspaces: true, sortBy: 'created' }) }).map((c) => c.id),
    ['g-b', 'g-b2', 'g-a', 'g-bg'],
  );

  assert.deepEqual(
    filterAndSortGroupChats({ ...baseInput, options: baseOpts({ filterStatus: 'active', showBackgroundWorkspaces: false }) }).map((c) => c.id),
    ['g-b', 'g-b2'],
  );

  assert.deepEqual(
    filterAndSortGroupChats({ ...baseInput, options: baseOpts({ filterStatus: 'unread', showBackgroundWorkspaces: false }) }).map((c) => c.id),
    ['g-a'],
  );

  assert.deepEqual(
    filterAndSortGroupChats({
      ...baseInput,
      pinnedIds: new Set<string>(),
      options: baseOpts({ showBackgroundWorkspaces: false, sortBy: 'title' }),
    }).map((c) => c.id),
    ['g-a', 'g-b2', 'g-b'],
  );
});

test('summarizeCollapsedGroupAttention aggregates unreadCount, runningCount (turns + managed), and awaitingCount', () => {
  const g1 = makeConv({ id: 'g1' });
  const g2 = makeConv({ id: 'g2' });
  const g3 = makeConv({ id: 'g3' });

  const summary = summarizeCollapsedGroupAttention([g1, g2, g3], {
    activeConversationId: 'g3',
    activeTurnsByScope: {
      [toScopeKey('g1', null)]: { p1: makeTurn('g1', 'p1', 'running') },
    },
    managedHarnessesByConv: {
      g2: [makeManagedRun('g2', 'r2', 'running')],
      g3: [makeManagedRun('g3', 'r3', 'completed')],
    },
    permissionsByConv: {
      g1: [makeTicket('g1', 'p-1', 'pending'), makeTicket('g1', 'p-2', 'selected')],
      g2: [makeTicket('g2', 'p-3', 'pending')],
    },
    messagesByScope: {
      [toScopeKey('g1', null)]: [
        makeMessage('g1', 1, '2026-12-08T01:00:00Z', 'user'),
        makeMessage('g1', 2, '2026-12-08T01:01:00Z', 'partner'),
        makeMessage('g1', 3, '2026-12-08T01:02:00Z', 'partner'),
      ],
      [toScopeKey('g2', null)]: [makeMessage('g2', 4, '2026-12-08T01:03:00Z', 'partner')],
      [toScopeKey('g3', null)]: [makeMessage('g3', 5, '2026-12-08T01:04:00Z', 'partner')],
    },
    lastReadSeqByConv: { g1: 1, g2: 0, g3: 0 },
  });

  assert.deepEqual(summary, { unreadCount: 3, runningCount: 2, awaitingCount: 2 });
});

test('readGroupChatsCollapsed and writeGroupChatsCollapsed persist via storage safely', () => {
  assert.equal(GROUP_CHATS_COLLAPSED_STORAGE_KEY, 'mbot.sidebarGroupChatsCollapsed.v1');
  assert.equal(readGroupChatsCollapsed(null), false);
  assert.equal(readGroupChatsCollapsed(undefined), false);
  writeGroupChatsCollapsed(true, null);

  const backing = new Map<string, string>();
  const mockStorage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
  };

  assert.equal(readGroupChatsCollapsed(mockStorage), false);
  writeGroupChatsCollapsed(true, mockStorage);
  assert.equal(backing.get(GROUP_CHATS_COLLAPSED_STORAGE_KEY), '1');
  assert.equal(readGroupChatsCollapsed(mockStorage), true);

  writeGroupChatsCollapsed(false, mockStorage);
  assert.equal(backing.get(GROUP_CHATS_COLLAPSED_STORAGE_KEY), '0');
  assert.equal(readGroupChatsCollapsed(mockStorage), false);
});

function makePartner(partnerId: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name: partnerId,
    description: `Partner ${partnerId}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha-test',
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

test('resolveHeroSubmissionSpec and buildHeroCreateAndSendPayload map 1-member to dm and 2+ members to group', () => {
  const partners = [makePartner('default'), makePartner('reviewer')];
  const baseSpecInput = {
    engineOverride: null,
    partners,
    defaultHarness: 'agy' as const,
    modelOverride: null,
    effortLevel: 'high' as const,
    ultracode: false,
  };

  const dmSpec = resolveHeroSubmissionSpec({ ...baseSpecInput, selectedPartnerIds: ['default'] });
  assert.equal(dmSpec.members.length, 1);

  const groupSpec = resolveHeroSubmissionSpec({ ...baseSpecInput, selectedPartnerIds: ['default', 'reviewer'] });
  assert.equal(groupSpec.members.length, 2);

  const heroSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/home/useHeroComposerState.ts'), 'utf8');
  assert.match(heroSrc, /export function buildHeroCreateAndSendPayload\(/);
  assert.match(heroSrc, /const isGroup = spec\.members\.length >= 2;/);
  assert.match(heroSrc, /kind:\s*isGroup \? \('group' as const\) : \('dm' as const\)/);
  assert.match(heroSrc, /replyMode:\s*isGroup \? selection\.replyMode : \('all' as const\)/);
});

test('source wiring: useHeroComposerState, SidebarPane, GroupChatsSection, and ProjectGroupSection satisfy T40 contract', () => {
  const heroSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/home/useHeroComposerState.ts'), 'utf8');
  assert.match(
    heroSrc,
    /kind:\s*(?:\(isGroup\s*\?\s*'group'\s*:\s*'dm'\)|isGroup\s*\?\s*\('group'\s+as\s+const\)\s*:\s*\('dm'\s+as\s+const\))/,
  );

  const sidebarSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/SidebarPane.tsx'), 'utf8');
  const idxPartners = sidebarSrc.indexOf('<PartnersRosterSection');
  const idxGroupChats = sidebarSrc.indexOf('<GroupChatsSection');
  const idxPinned = sidebarSrc.indexOf('<PinnedConversationsSection');
  const idxProjects = sidebarSrc.indexOf('<ProjectGroupsSection');
  assert.ok(idxPartners >= 0 && idxGroupChats > idxPartners && idxPinned > idxGroupChats && idxProjects > idxPinned);
  assert.match(sidebarSrc, /partitionPinnedConversations\(groupState\.sessionConvs/);
  assert.match(sidebarSrc, /discoverSidebarProjects\(groupState\.sessionConvs/);
  assert.match(sidebarSrc, /hasGroupChatsAbove=\{groupChats\.length > 0\}/);

  const groupSectionSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/GroupChatsSection.tsx'), 'utf8');
  assert.match(groupSectionSrc, /Users/);
  assert.match(groupSectionSrc, /Plus/);
  assert.match(groupSectionSrc, /群聊/);
  assert.match(groupSectionSrc, /CollapsedGroupStatusBadge/);
  assert.match(groupSectionSrc, /listProps\.searchQuery\.trim\(\)\.length\s*===\s*0/);

  const groupCssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/sidebarGroupChats.css'), 'utf8');
  assert.match(groupCssSrc, /mbot-group-chats-header/);
  assert.match(groupCssSrc, /@media\s*\(max-width:\s*640px\)/);

  const projectSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/ProjectGroupSection.tsx'), 'utf8');
  assert.match(projectSrc, /hasGroupChatsAbove\?:\s*boolean/);
  assert.match(projectSrc, /if\s*\(\s*hasGroupChatsAbove\s*\)\s*return null;/);

  const indexSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/sidebar/index.ts'), 'utf8');
  assert.match(indexSrc, /GroupChatsSection/);
  assert.match(indexSrc, /sidebarGroupChats\.ts/);
});

function countLines(text: string): number {
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function calcCyclomaticComplexity(node: ts.Node): number {
  let cc = 1;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isWhileStatement(n) ||
      ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
      ts.isCatchClause(n) || (ts.isCaseClause(n))
    ) {
      cc += 1;
    } else if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      cc += 1;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return cc;
}

test('T40 owned source files respect <= 500 lines, <= 50L per function, and CC <= 10', () => {
  const ownedFiles = [
    'src/features/sidebar/sidebarGroupChats.ts',
    'src/features/sidebar/GroupChatsSection.tsx',
    'src/features/sidebar/sidebarGroupChats.css',
    'src/features/sidebar/SidebarPane.tsx',
    'src/features/sidebar/ProjectGroupSection.tsx',
    'src/features/sidebar/index.ts',
    'src/features/home/useHeroComposerState.ts',
  ];
  for (const rel of ownedFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lines = countLines(src);
    assert.ok(lines <= 500, `${rel} must be <= 500 lines (got ${lines})`);
    if (rel.endsWith('.css')) continue;

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkFn = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) && n.body) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
        const fnLines = end - start + 1;
        const fnName = n.name?.text ?? '<anonymous>';
        assert.ok(fnLines <= 50, `${rel}:${fnName} must be <= 50 lines (got ${fnLines})`);
        const cc = calcCyclomaticComplexity(n);
        assert.ok(cc <= 10, `${rel}:${fnName} must have CC <= 10 (got ${cc})`);
      }
      ts.forEachChild(n, checkFn);
    };
    ts.forEachChild(sf, checkFn);
  }
});
