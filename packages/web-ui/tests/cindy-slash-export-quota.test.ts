/**
 * Purpose: Unit tests for Cindy-inspired /slash command palette, Markdown conversation export, and QuotaBar helpers.
 * Context: Verifies pure DOM-free models under Node >= 22.18 ESM type-stripping without React or browser globals.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/cindy-slash-export-quota.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and node:test / node:assert/strict.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_SLASH_COMMANDS,
  detectActiveSlashQuery,
  filterSlashCommands,
} from '../src/features/composer/composerModel.ts';
import {
  buildConversationExportFilename,
  formatConversationMarkdown,
} from '../src/features/chat/conversationExport.ts';
import type { ChatMessageRecord, ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

test('composer slash command detection and filtering', () => {
  assert.equal(COMPOSER_SLASH_COMMANDS.length, 5);
  assert.deepEqual(
    COMPOSER_SLASH_COMMANDS.map((c) => c.command),
    ['/compact', '/learn', '/export', '/clear', '/btw'],
  );

  assert.deepEqual(detectActiveSlashQuery('/', 1), { query: '', triggerIndex: 0 });
  assert.deepEqual(detectActiveSlashQuery('/co', 3), { query: 'co', triggerIndex: 0 });
  assert.equal(detectActiveSlashQuery('hello /compact', 14), null);
  assert.equal(detectActiveSlashQuery('/compact extra', 14), null);
  assert.equal(detectActiveSlashQuery('/compact', 0), null);

  assert.equal(filterSlashCommands(COMPOSER_SLASH_COMMANDS, '').length, 5);
  assert.deepEqual(
    filterSlashCommands(COMPOSER_SLASH_COMMANDS, '黑板').map((c) => c.id),
    ['compact', 'learn'],
  );
  assert.deepEqual(
    filterSlashCommands(COMPOSER_SLASH_COMMANDS, 'exp').map((c) => c.id),
    ['export'],
  );
  assert.deepEqual(
    filterSlashCommands(COMPOSER_SLASH_COMMANDS, 'cl').map((c) => c.id),
    ['clear'],
  );
  assert.deepEqual(
    filterSlashCommands(COMPOSER_SLASH_COMMANDS, 'bt').map((c) => c.id),
    ['btw'],
  );
});

test('conversation Markdown export includes metadata, partner labels, timestamps, and optional tool summary', () => {
  const conversation: Pick<ConversationRecord, 'id' | 'title' | 'kind' | 'cwd' | 'members'> = {
    id: 'conv-export-1',
    title: '架构评审: Web UI / 导出',
    kind: 'group',
    cwd: '/Users/dev/mbot',
    members: [
      { conversationId: 'conv-export-1', partnerId: 'architect', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 2 },
    ],
  };
  const partners: RegisteredPartnerRecord[] = [
    {
      partnerId: 'architect',
      name: '架构师',
      description: 'System architect',
      defaultHarness: 'agy',
      modelTier: 'pro',
      allowedTools: [],
      skills: [],
      mcpServers: [],
      runtimeEpochSha256: 'sha',
      updatedAt: '2026-12-03T10:00:00.000Z',
    },
  ];
  const messages: ChatMessageRecord[] = [
    {
      rowId: 2,
      id: 'm2',
      streamSeq: 2,
      conversationId: 'conv-export-1',
      threadId: null,
      senderKind: 'partner',
      senderId: 'architect',
      content: '已完成审查并给出建议。',
      mentions: [],
      createdAt: '2026-12-03T10:01:00.000Z',
      meta: {
        trajectory: {
          toolCalls: [
            { toolCallId: 'tc-1', toolName: 'read_file', canonicalName: 'read_file', kind: 'read', status: 'completed', arguments: {} },
          ],
        },
      },
    },
    {
      rowId: 1,
      id: 'm1',
      streamSeq: 1,
      conversationId: 'conv-export-1',
      threadId: null,
      senderKind: 'user',
      senderId: 'user',
      content: '请帮我检查导出格式。',
      mentions: ['architect'],
      createdAt: '2026-12-03T10:00:00.000Z',
    },
  ];

  const withTools = formatConversationMarkdown({
    conversation,
    messages,
    partners,
    exportedAt: '2026-12-03T10:05:00.000Z',
  });
  assert.match(withTools, /^# 架构评审: Web UI \/ 导出/m);
  assert.match(withTools, /参与伙伴: 架构师 \(`architect`, agy\)/);
  assert.match(withTools, /### 用户 · 2026-12-03 10:00:00/);
  assert.match(withTools, /### 架构师 \(@architect\) · 2026-12-03 10:01:00/);
  assert.match(withTools, /> 工具调用 \(1\): `read_file` \(完成\)/);
  assert.ok(withTools.indexOf('### 用户') < withTools.indexOf('### 架构师'));

  const withoutTools = formatConversationMarkdown({
    conversation,
    messages,
    partners,
    includeToolCalls: false,
  });
  assert.doesNotMatch(withoutTools, /工具调用/);

  assert.equal(buildConversationExportFilename('架构评审: Web UI / 导出', 'conv-export-1'), '架构评审-Web-UI-导出.md');
  assert.equal(buildConversationExportFilename('   ', 'conv-export-1'), 'conversation-conv-exp.md');
});

test('conversation Markdown export handles empty messages and system messages gracefully', () => {
  const conversation: Pick<ConversationRecord, 'id' | 'title' | 'kind' | 'cwd' | 'members'> = {
    id: 'conv-empty-1',
    title: '空会话',
    kind: 'dm',
    cwd: '',
    members: [],
  };
  const emptyMd = formatConversationMarkdown({
    conversation,
    messages: [],
    exportedAt: '2026-12-03T10:05:00.000Z',
  });
  assert.match(emptyMd, /^# 空会话/m);
  assert.match(emptyMd, /- 类型: 单聊协作/);
  assert.match(emptyMd, /_暂无消息记录_/);
});
