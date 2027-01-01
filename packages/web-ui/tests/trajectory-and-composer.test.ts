/**
 * Purpose: Unit tests for trajectoryModel, markdownParser, sidebarSelectors, and composerModel pure helpers.
 * Context: Verifies Antigravity micro-trajectory grouping, safe markdown parsing, thread-isolated sidebar sorting, and checklist caps.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, feature pure model modules under ../src/features/.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTrajectoryGroups,
  describeStepCall,
  describeSubagentCall,
  formatDurationMs,
  formatThoughtDuration,
  formatToolOutputPreview,
  formatWorkedSummaryLabel,
  hasSubagentGroupFailure,
  hasTrajectoryContent,
  isSubagentGroupActive,
  isSuppressedPartnerMessage,
  parseMessageTrajectoryMeta,
  resolveTrajectoryDurationMs,
  summarizeStepGroup,
} from '../src/features/chat/trajectoryModel.ts';
import { isSafeMarkdownHref, parseInlineSpans, parseMarkdownBlocks } from '../src/features/chat/markdownParser.ts';
import {
  getConversationPreview,
  sortConversationsByMainActivity,
} from '../src/features/sidebar/sidebarSelectors.ts';
import {
  extractCwdBasename,
  filterImportCandidates,
  formatImportSourceBadge,
  formatStepCountLabel,
} from '../src/features/sidebar/importSessionModel.ts';
import {
  MAX_CHECKLIST_ROWS,
  buildLiveChecklistState,
  extractMentionsFromText,
} from '../src/features/composer/composerModel.ts';
import {
  normalizeHistoricalToolCall,
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationRecord,
  type ImportCandidateSummary,
  type NormalizedToolCall,
  type RegisteredPartnerRecord,
} from '../src/types/index.ts';

function makeCall(overrides: Partial<NormalizedToolCall>): NormalizedToolCall {
  return {
    toolCallId: 'tc-1',
    canonicalName: 'read_file',
    kind: 'native',
    toolName: 'read_file',
    arguments: {},
    status: 'completed',
    ...overrides,
  };
}

test('trajectoryModel groups steps vs subagents, preserves failure state, and formats durations', () => {
  const calls: NormalizedToolCall[] = [
    makeCall({ toolCallId: 'c1', canonicalName: 'read_file', toolName: 'read_file', arguments: { Path: '/a/b.ts' } }),
    makeCall({ toolCallId: 'c2', canonicalName: 'run_command', toolName: 'run_command', arguments: { CommandLine: 'npm test' }, status: 'failed' }),
    makeCall({ toolCallId: 'c3', canonicalName: 'invoke_subagent', toolName: 'invoke_subagent', arguments: { AgentName: 'scout' }, status: 'running' }),
    makeCall({ toolCallId: 'c4', canonicalName: 'invoke_subagent', toolName: 'invoke_subagent', arguments: { AgentName: 'verifier' }, status: 'completed' }),
    makeCall({ toolCallId: 'c5', canonicalName: 'mcp_docs_search', toolName: 'search', kind: 'mcp', serverName: 'docs' }),
  ];

  const groups = buildTrajectoryGroups(calls);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].kind, 'steps');
  assert.equal(groups[0].status, 'failed');
  assert.equal(groups[0].hasFailure, true);
  assert.equal(groups[0].summary, 'Ran 1 command, read 1 file');

  assert.equal(groups[1].kind, 'subagents');
  assert.equal(groups[1].calls.length, 2);
  assert.equal(groups[1].status, 'running');
  assert.equal(groups[1].hasActive, true);

  assert.equal(groups[2].kind, 'steps');
  assert.equal(summarizeStepGroup([calls[4]]), '1 MCP call (docs · search)');
  assert.equal(formatThoughtDuration('2026-12-02T10:00:00.000Z', '2026-12-02T10:00:12.400Z'), '12.4s');
  assert.equal(formatThoughtDuration('2026-12-02T10:00:00.000Z', '2026-12-02T10:02:05.000Z'), '2m 5s');
});

test('markdownParser parses structured blocks and rejects unsafe href schemes', () => {
  const md = [
    '# Heading',
    '',
    'Visit [Docs](https://example.com) or [XSS](javascript:alert(1)).',
    '',
    '| Key | Val |',
    '| :--- | ---: |',
    '| `id` | **42** |',
    '',
    '```ts',
    'const x = 1;',
    '```',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0]?.type, 'heading');
  assert.equal(blocks[1]?.type, 'paragraph');
  if (blocks[1]?.type === 'paragraph') {
    const linkSpan = blocks[1].spans.find((s) => s.type === 'link');
    assert.deepEqual(linkSpan, { type: 'link', label: 'Docs', href: 'https://example.com' });
    assert.equal(blocks[1].spans.some((s) => s.type === 'link' && s.label === 'XSS'), false);
    assert.equal(blocks[1].spans.some((s) => s.type === 'text' && s.text === 'XSS'), true);
  }
  assert.equal(blocks[2]?.type, 'table');
  assert.equal(blocks[3]?.type, 'code');

  assert.equal(isSafeMarkdownHref('https://mbot.local/a'), true);
  assert.equal(isSafeMarkdownHref('mailto:dev@example.com'), true);
  assert.equal(isSafeMarkdownHref('/relative/path'), true);
  assert.equal(isSafeMarkdownHref('javascript:alert(1)'), false);
  assert.equal(isSafeMarkdownHref('data:text/html,<script>'), false);
});

test('parseInlineSpans auto-links bare URLs with underscores and preserves intra-word underscores', () => {
  const url = 'http://example.local:7026/?conv=conv_de6a82cb&msg=msg_cbaa4bec';
  const spansWithCjk = parseInlineSpans(`${url}帮我看一下`);
  assert.deepEqual(spansWithCjk, [
    { type: 'link', label: url, href: url },
    { type: 'text', text: '帮我看一下' },
  ]);

  const spansWithPunct = parseInlineSpans(`看(${url})。`);
  assert.deepEqual(spansWithPunct, [
    { type: 'text', text: '看(' },
    { type: 'link', label: url, href: url },
    { type: 'text', text: ')。' },
  ]);

  const intraWord = parseInlineSpans('保留 conv_de6a82cb_msg_cbaa4bec 与 my__var__name 下划线，但 _斜体_ 和 __加粗__ 仍生效');
  assert.deepEqual(intraWord, [
    { type: 'text', text: '保留 conv_de6a82cb_msg_cbaa4bec 与 my__var__name 下划线，但 ' },
    { type: 'italic', text: '斜体' },
    { type: 'text', text: ' 和 ' },
    { type: 'bold', text: '加粗' },
    { type: 'text', text: ' 仍生效' },
  ]);
});

test('parseInlineSpans preserves nested code inside italic/bold, safe file:/// & mbot:// links, and nested list levels', () => {
  const note = '*(注：发现 `SHA256SUMS.txt` 中因匹配 `cslite-agent-*` 与 `*.ipk` 重叠所致。)*';
  const noteSpans = parseInlineSpans(note);
  assert.equal(noteSpans.length, 1);
  assert.equal(noteSpans[0]?.type, 'italic');
  if (noteSpans[0]?.type === 'italic') {
    const codeTexts = (noteSpans[0].children ?? []).filter((c) => c.type === 'code').map((c) => c.text);
    assert.deepEqual(codeTexts, ['SHA256SUMS.txt', 'cslite-agent-*', '*.ipk']);
  }

  const boldCode = parseInlineSpans('完成 **`v1.3.3`** 发布');
  assert.equal(boldCode[1]?.type, 'bold');
  if (boldCode[1]?.type === 'bold') {
    assert.deepEqual(boldCode[1].children, [{ type: 'code', text: 'v1.3.3' }]);
  }

  const fileLink = parseInlineSpans('执行 [0003_device_tombstones.sql](file:///workspace/Cslite/0003_device_tombstones.sql)');
  assert.deepEqual(fileLink[1], {
    type: 'link',
    label: '0003_device_tombstones.sql',
    href: 'file:///workspace/Cslite/0003_device_tombstones.sql',
  });
  assert.equal(isSafeMarkdownHref('file:///workspace/app.ts'), true);
  assert.equal(isSafeMarkdownHref('mbot://chat/conv_1?msg=msg_1'), true);
  assert.equal(isSafeMarkdownHref('mbot://avatar/icon/code'), false);

  const nestedList = parseMarkdownBlocks(['- Top', '  - Level 1', '    - Level 2', '- Back to Top'].join('\n'));
  assert.equal(nestedList.length, 1);
  assert.equal(nestedList[0]?.type, 'list');
  if (nestedList[0]?.type === 'list') {
    assert.deepEqual(nestedList[0].itemLevels, [0, 1, 2, 0]);
  }
});

test('sidebarSelectors sort by main activity ignoring thread updates and format group speaker previews', () => {
  const partners: RegisteredPartnerRecord[] = [
    {
      partnerId: 'alpha',
      name: 'Alpha审计官',
      description: 'Auditor',
      defaultHarness: 'agy',
      modelTier: 'flash',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'abc',
      updatedAt: '2026-12-02T10:00:00Z',
    },
  ];
  const convA: ConversationRecord = {
    id: 'conv-a',
    kind: 'group',
    title: 'Group A',
    replyMode: 'mentioned',
    cwd: '/repo',
    keepAlive: true,
    members: [],
    createdAt: '2026-12-02T09:00:00Z',
    updatedAt: '2026-12-02T10:00:00Z',
  };
  const convB: ConversationRecord = {
    id: 'conv-b',
    kind: 'dm',
    title: 'DM B',
    replyMode: 'all',
    cwd: '/repo',
    keepAlive: true,
    members: [{ conversationId: 'conv-b', partnerId: 'alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-02T09:00:00Z',
    updatedAt: '2026-12-02T10:05:00Z',
  };

  const messagesByScope: Record<string, ChatMessageRecord[]> = {
    [toScopeKey('conv-a', null)]: [
      {
        rowId: 1,
        id: 'm1',
        streamSeq: 1,
        conversationId: 'conv-a',
        threadId: null,
        senderKind: 'partner',
        senderId: 'alpha',
        content: 'Root update',
        mentions: [],
        createdAt: '2026-12-02T10:02:00Z',
      },
      {
        rowId: 2,
        id: 'm2',
        streamSeq: 2,
        conversationId: 'conv-a',
        threadId: null,
        senderKind: 'partner',
        senderId: 'alpha',
        content: 'NO_REPLY',
        mentions: [],
        createdAt: '2026-12-02T10:09:00Z',
      },
    ],
    [toScopeKey('conv-a', 'thread-1')]: [
      {
        rowId: 3,
        id: 'm3',
        streamSeq: 3,
        conversationId: 'conv-a',
        threadId: 'thread-1',
        senderKind: 'partner',
        senderId: 'alpha',
        content: 'Thread reply',
        mentions: [],
        createdAt: '2026-12-02T12:00:00Z',
      },
    ],
  };

  const sorted = sortConversationsByMainActivity([convA, convB], messagesByScope);
  assert.deepEqual(sorted.map((c) => c.id), ['conv-b', 'conv-a']);
  const previewA = getConversationPreview(convA, messagesByScope, partners);
  assert.equal(previewA.text, 'Alpha审计官：Root update');
});

test('composerModel extracts @mentions including @all and caps live checklist at 7 rows', () => {
  const members = ['alpha', 'beta'];
  assert.deepEqual(extractMentionsFromText('ask @beta and @all plus @ghost', members), ['beta', 'alpha']);
  assert.deepEqual(extractMentionsFromText('email dev@beta.com should not trigger', members), []);

  const toolCalls: Record<string, NormalizedToolCall> = {};
  const toolCallOrder: string[] = [];
  for (let i = 1; i <= 9; i += 1) {
    const id = `tc-${i}`;
    toolCallOrder.push(id);
    toolCalls[id] = makeCall({
      toolCallId: id,
      canonicalName: `step_${i}`,
      toolName: `step_${i}`,
      status: i <= 7 ? 'completed' : 'running',
    });
  }

  const runningTurn: ActivePartnerTurn = {
    daemonSessionId: 'ds-1',
    turnId: 't-1',
    partnerId: 'alpha',
    conversationId: 'c1',
    threadId: null,
    status: 'running',
    textBuffer: '',
    thinkingBuffer: '',
    toolCalls,
    toolCallOrder,
    startedAt: '2026-12-02T10:00:00Z',
    updatedAt: '2026-12-02T10:00:05Z',
  };

  const live = buildLiveChecklistState([runningTurn], []);
  assert.equal(live.visible, true);
  assert.equal(live.rows.length, MAX_CHECKLIST_ROWS);
  assert.equal(live.completedSteps, 7);
  assert.equal(live.totalSteps, 9);
  assert.equal(live.rows.filter((r) => r.status === 'running').length, 2);

  const settledTurn: ActivePartnerTurn = { ...runningTurn, status: 'completed' };
  const settled = buildLiveChecklistState([settledTurn], []);
  assert.equal(settled.visible, false);
  assert.deepEqual(settled.rows, []);
});

test('parseMessageTrajectoryMeta parses historical 100+ step trajectories with subagents and update_steps', () => {
  assert.equal(parseMessageTrajectoryMeta(undefined), null);
  assert.equal(parseMessageTrajectoryMeta({ trajectory: null }), null);

  const syntheticCalls: unknown[] = [];
  for (let i = 0; i < 60; i += 1) {
    syntheticCalls.push({
      toolCallId: `r-${i}`,
      canonicalName: 'read_file',
      kind: 'native',
      toolName: 'read_file',
      arguments: { Path: `/workspace/mbot/file-${i}.ts` },
      status: 'completed',
    });
  }
  syntheticCalls.push(
    {
      toolCallId: 'sub-1',
      canonicalName: 'define_subagent',
      toolName: 'define_subagent',
      arguments: { Name: 'lo-scout' },
    },
    {
      toolCallId: 'sub-2',
      canonicalName: 'invoke_subagent',
      toolName: 'invoke_subagent',
      arguments: { AgentName: 'lo-implementer' },
      status: 'completed',
    },
    {
      toolCallId: 'sub-3',
      canonicalName: 'swarm',
      toolName: 'swarm',
      arguments: { role: 'verifier' },
      status: 'completed',
    },
    {
      toolCallId: 'plan-1',
      canonicalName: 'update_steps',
      toolName: 'update_steps',
      arguments: { Steps: [{ step: 'Scan' }, { step: 'Verify' }] },
      status: 'completed',
    },
  );
  for (let i = 0; i < 45; i += 1) {
    syntheticCalls.push({
      toolCallId: `e-${i}`,
      canonicalName: 'edit_file',
      kind: 'native',
      toolName: 'edit_file',
      arguments: { Path: `/workspace/mbot/mod-${i}.ts` },
      status: 'completed',
    });
  }

  const parsed = parseMessageTrajectoryMeta({
    trajectory: {
      thinking: 'Investigated workspace modules and dispatched subagents.',
      durationMs: 92_400,
      model: 'gemini-2.5-pro',
      stepCount: 109,
      toolCalls: syntheticCalls,
    },
  });

  assert.ok(parsed);
  assert.equal(parsed.toolCalls.length, 109);
  assert.equal(hasTrajectoryContent(parsed), true);
  assert.equal(resolveTrajectoryDurationMs(parsed), 92_400);
  assert.equal(formatDurationMs(92_400), '1m 32s');

  const groups = buildTrajectoryGroups(parsed.toolCalls);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].kind, 'steps');
  assert.equal(groups[0].calls.length, 60);
  assert.equal(groups[1].kind, 'subagents');
  assert.equal(groups[1].calls.length, 3);
  assert.equal(groups[2].kind, 'steps');
  assert.equal(groups[2].calls.length, 46);
  assert.equal(describeStepCall(parsed.toolCalls[63]).label, 'update_steps · 2 steps');

  const baseMsg: ChatMessageRecord = {
    rowId: 10,
    id: 'm-traj-only',
    streamSeq: 10,
    conversationId: 'c1',
    threadId: null,
    senderKind: 'partner',
    senderId: 'alpha',
    content: '',
    mentions: [],
    meta: { trajectory: { thinking: 'Checked', toolCalls: [] } },
    createdAt: '2026-12-02T12:00:00Z',
  };
  assert.equal(isSuppressedPartnerMessage(baseMsg), false);
  assert.equal(isSuppressedPartnerMessage({ ...baseMsg, meta: undefined }), true);
  assert.equal(isSuppressedPartnerMessage({ ...baseMsg, content: 'NO_REPLY' }), true);
});

test('importSessionModel formats sources, cwd basenames, and filters candidates', () => {
  assert.deepEqual(formatImportSourceBadge('antigravity'), { label: 'Antigravity', tone: 'accent' });
  assert.deepEqual(formatImportSourceBadge('antigravity-cli'), { label: 'Antigravity', tone: 'accent' });
  assert.deepEqual(formatImportSourceBadge('claude-code'), { label: 'Claude', tone: 'thinking' });
  assert.equal(extractCwdBasename('/workspace/multiagent-orchestration/'), 'multiagent-orchestration');
  assert.equal(extractCwdBasename('C:\\repos\\mbot\\'), 'mbot');
  assert.equal(formatStepCountLabel(1), '1 step');
  assert.equal(formatStepCountLabel(104), '104 steps');

  const candidates: ImportCandidateSummary[] = [
    {
      source: 'antigravity',
      externalId: 'agy-1',
      title: 'Fix daemon SSE replay',
      cwd: '/workspace/mbot',
      detectedAgent: 'global-assistant',
      model: 'gemini-2.5-pro',
      stepCount: 42,
      updatedAt: '2026-12-02T12:00:00Z',
      alreadyImported: true,
      importedConversationId: 'conv-1',
    },
    {
      source: 'claude-code',
      externalId: 'cc-2',
      title: 'Web UI polish',
      cwd: '/workspace/web',
      detectedAgent: null,
      model: 'claude-sonnet-4-5',
      stepCount: 15,
      updatedAt: '2026-12-02T11:00:00Z',
      alreadyImported: false,
    },
  ];

  assert.equal(filterImportCandidates(candidates, '', 'all').length, 2);
  assert.equal(filterImportCandidates(candidates, '', 'claude-code').length, 1);
  assert.equal(filterImportCandidates(candidates, 'default', 'all')[0]?.externalId, 'cc-2');
  assert.equal(filterImportCandidates(candidates, 'gemini', 'all')[0]?.externalId, 'agy-1');
});

test('normalizeHistoricalToolCall preserves nested subagent trajectory and trajectoryModel summarizes it', () => {
  const normalized = normalizeHistoricalToolCall(
    {
      toolCallId: 'sub-dispatch-1',
      canonicalName: 'invoke_subagent',
      toolName: 'invoke_subagent',
      arguments: { Role: 'fallback-role', Model: 'fallback-model', Prompt: 'fallback prompt' },
      status: 'completed',
      output: 'raw output',
      subagent: {
        agentId: 'agent-42',
        subagentType: 'lo-worker',
        description: 'Implement nested subagent tree rendering',
        model: 'claude-sonnet-4-5',
        status: 'failed',
        durationMs: 12_400,
        thinking: 'Checked existing types before editing.',
        finalOutput: 'Handoff failed on lint check',
        toolCalls: [
          {
            toolCallId: 'child-1',
            canonicalName: 'read_file',
            toolName: 'read_file',
            arguments: { Path: '/repo/a.ts' },
            status: 'completed',
            output: 'file contents',
          },
          {
            toolCallId: 'child-2',
            canonicalName: 'mcp:nmem:search',
            toolName: 'search',
            arguments: { query: 'subagent' },
            status: 'failed',
            output: { error: 'timeout' },
          },
        ],
      },
    },
    0,
  );

  assert.ok(normalized);
  assert.ok(normalized.subagent);
  assert.equal(normalized.subagent.agentId, 'agent-42');
  assert.equal(normalized.subagent.subagentType, 'lo-worker');
  assert.equal(normalized.subagent.model, 'claude-sonnet-4-5');
  assert.equal(normalized.subagent.status, 'failed');
  assert.equal(normalized.subagent.durationMs, 12_400);
  assert.equal(normalized.subagent.toolCalls?.length, 2);
  assert.equal(normalized.subagent.toolCalls?.[1]?.kind, 'mcp');
  assert.equal(normalized.subagent.toolCalls?.[1]?.serverName, 'nmem');
  assert.equal(normalized.subagent.toolCalls?.[1]?.output, '{"error":"timeout"}');

  const summary = describeSubagentCall(normalized);
  assert.equal(summary.roleLabel, 'lo-worker');
  assert.equal(summary.modelLabel, 'claude-sonnet-4-5');
  assert.equal(summary.status, 'failed');
  assert.equal(summary.promptPreview, 'Implement nested subagent tree rendering');
  assert.equal(summary.outputPreview, 'Handoff failed on lint check');
  assert.equal(summary.durationMs, 12_400);
  assert.equal(summary.childToolCount, 2);

  assert.equal(hasSubagentGroupFailure([normalized]), true);
  assert.equal(isSubagentGroupActive([normalized]), false);

  const groups = buildTrajectoryGroups([normalized]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.kind, 'subagents');
  assert.equal(groups[0]?.status, 'failed');
  assert.equal(groups[0]?.hasFailure, true);

  const runningSubagent = normalizeHistoricalToolCall(
    {
      toolCallId: 'sub-dispatch-2',
      canonicalName: 'agent',
      toolName: 'agent',
      status: 'completed',
      subagent: { status: 'running', subagentType: 'lo-scout' },
    },
    1,
  );
  assert.ok(runningSubagent);
  assert.equal(isSubagentGroupActive([runningSubagent]), true);
  assert.equal(buildTrajectoryGroups([runningSubagent])[0]?.status, 'running');
});

test('formatWorkedSummaryLabel formats positive durations and falls back to Worked', () => {
  assert.equal(formatWorkedSummaryLabel(7_000), 'Worked for 7.0s');
  assert.equal(formatWorkedSummaryLabel(92_400), 'Worked for 1m 32s');
  assert.equal(formatWorkedSummaryLabel(0), 'Worked');
  assert.equal(formatWorkedSummaryLabel(-500), 'Worked');
  assert.equal(formatWorkedSummaryLabel(Number.NaN), 'Worked');
  assert.equal(
    formatWorkedSummaryLabel(undefined, '2026-12-03T10:00:00.000Z', '2026-12-03T10:00:07.500Z'),
    'Worked for 7.5s',
  );
  assert.equal(
    formatWorkedSummaryLabel(undefined, '2026-12-03T10:00:07.500Z', '2026-12-03T10:00:07.500Z'),
    'Worked',
  );
  assert.equal(formatWorkedSummaryLabel(undefined, 'bad-date', '2026-12-03T10:00:07.500Z'), 'Worked');
  assert.equal(formatWorkedSummaryLabel(), 'Worked');
});

test('formatToolOutputPreview suppresses empty JSON containers while preserving real outputs', () => {
  assert.equal(formatToolOutputPreview(undefined), '');
  assert.equal(formatToolOutputPreview(null), '');
  assert.equal(formatToolOutputPreview({}), '');
  assert.equal(formatToolOutputPreview([]), '');
  assert.equal(formatToolOutputPreview('{}'), '');
  assert.equal(formatToolOutputPreview(' { \n } '), '');
  assert.equal(formatToolOutputPreview('[]'), '');
  assert.equal(formatToolOutputPreview({ output: '', stderr: '' }), '');
  assert.equal(formatToolOutputPreview({ content: [] }), '');
  assert.equal(formatToolOutputPreview([{ type: 'text', text: '   ' }]), '');

  assert.equal(formatToolOutputPreview('Edited 1 block'), 'Edited 1 block');
  assert.equal(formatToolOutputPreview({ stdout: 'ok\n', stderr: 'warn' }), 'ok\nwarn');
  assert.equal(formatToolOutputPreview([{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }]), 'line1\nline2');
  assert.equal(formatToolOutputPreview({ ok: true }), '{\n  "ok": true\n}');
  assert.equal(formatToolOutputPreview({ count: 0 }), '{\n  "count": 0\n}');

  const parsedSub = normalizeHistoricalToolCall(
    {
      toolCallId: 'sub-edit',
      canonicalName: 'invoke_subagent',
      toolName: 'invoke_subagent',
      status: 'completed',
      subagent: {
        status: 'completed',
        toolCalls: [{ toolCallId: 'c1', canonicalName: 'edit_file', toolName: 'edit_file', status: 'completed', output: {} }],
      },
    },
    0,
  );
  assert.equal(parsedSub?.subagent?.toolCalls?.[0]?.output, undefined);
});

