/**
 * Purpose: Unit tests for Cmd+F in-conversation search model and macOS narrow-window Overlay traffic-light clearance.
 * Context: Verifies case-insensitive/CJK search, wrap-around stepping, shortcut exclusions, and 78px traffic-light padding in mobileShell/sidebarPeek.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/chat-search-and-narrow-titlebar.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, ../src/features/chat/chatSearchModel.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findConversationSearchMatches,
  shouldInterceptChatFindShortcut,
  stepSearchMatchIndex,
} from '../src/features/chat/chatSearchModel.ts';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

test('findConversationSearchMatches finds case-insensitive ASCII & CJK matches and counts occurrences', () => {
  const messages = [
    { id: 'm1', content: 'Hello World, hello again!' },
    { id: 'm2', content: '检查 Screen Remote 的远程解锁功能' },
    { id: 'm3', content: 'No match here' },
    { id: 'm4', content: 'HELLO from m4' },
  ];

  const ascii = findConversationSearchMatches(messages, 'hello');
  assert.equal(ascii.totalOccurrences, 3);
  assert.deepEqual(ascii.matches, [
    { messageId: 'm1', occurrenceCount: 2 },
    { messageId: 'm4', occurrenceCount: 1 },
  ]);

  const cjk = findConversationSearchMatches(messages, '远程解锁');
  assert.equal(cjk.totalOccurrences, 1);
  assert.deepEqual(cjk.matches, [{ messageId: 'm2', occurrenceCount: 1 }]);

  assert.deepEqual(findConversationSearchMatches(messages, '   '), { query: '', matches: [], totalOccurrences: 0 });
});

test('stepSearchMatchIndex wraps around forward and backward cleanly', () => {
  assert.equal(stepSearchMatchIndex(0, 3, 1), 1);
  assert.equal(stepSearchMatchIndex(2, 3, 1), 0);
  assert.equal(stepSearchMatchIndex(0, 3, -1), 2);
  assert.equal(stepSearchMatchIndex(-1, 3, -1), 2);
  assert.equal(stepSearchMatchIndex(0, 0, 1), -1);
});

test('shouldInterceptChatFindShortcut intercepts Cmd+F / Ctrl+F in chat and skips terminal/file-viewer', () => {
  assert.equal(shouldInterceptChatFindShortcut({ key: 'f', metaKey: true }), true);
  assert.equal(shouldInterceptChatFindShortcut({ key: 'F', ctrlKey: true }), true);
  assert.equal(shouldInterceptChatFindShortcut({ key: 'f', metaKey: true, shiftKey: true }), false);
  assert.equal(shouldInterceptChatFindShortcut({ key: 'k', metaKey: true }), false);
  assert.equal(
    shouldInterceptChatFindShortcut({
      key: 'f',
      metaKey: true,
      target: { closest: (sel: string) => (sel.includes('.xterm') ? {} : null) },
    }),
    false,
  );
});

test('sidebarPeek.css preserves 78px macOS Overlay traffic-light clearance in narrow .mbot-shell--mobile layout', () => {
  const css = fs.readFileSync(path.join(SRC_DIR, 'features/sidebar/sidebarPeek.css'), 'utf8');
  assert.ok(css.includes(":root[data-desktop-titlebar='overlay'] .mbot-shell--mobile .mbot-conv-header"));
  assert.ok(css.includes(":root[data-desktop-titlebar='overlay'] .mbot-shell--mobile .mbot-mobile-topbar"));
  assert.ok(css.includes(":root[data-desktop-titlebar='overlay'] .mbot-shell--mobile .mbot-sidebar-header"));
  assert.match(css, /padding-left:\s*78px/);
});

test('narrow desktop sidebar wires mouse-only hover-peek on menu button, left edge, and aside', () => {
  const hookSrc = fs.readFileSync(path.join(SRC_DIR, 'features/sidebar/useMobileHoverPeek.ts'), 'utf8');
  assert.match(hookSrc, /pointerType === 'mouse'/);
  const headerSrc = fs.readFileSync(path.join(SRC_DIR, 'features/chat/ConversationHeaderBar.tsx'), 'utf8');
  assert.match(headerSrc, /hoverOpenMobileSidebar/);
  const appSrc = fs.readFileSync(path.join(SRC_DIR, 'App.tsx'), 'utf8');
  assert.match(appSrc, /mobile-sidebar-peek-edge/);
  assert.match(appSrc, /scheduleCloseMobileSidebar/);
});

test('formatSkillDisplayTitle and removeInlineSkillFromDraft format /skill chips cleanly and remove tokens safely', async () => {
  const { formatSkillDisplayTitle, removeInlineSkillFromDraft } = await import('../src/features/composer/composerSkills.ts');
  assert.equal(formatSkillDisplayTitle({ id: 'agent-first-docs', name: 'agent-first-docs' }), 'Agent First Docs');
  assert.equal(formatSkillDisplayTitle({ id: 'agent-first-docs', name: 'Agent-First 文档规范' }), 'Agent-First 文档规范');
  assert.equal(removeInlineSkillFromDraft('请用 /agent-first-docs 生成群聊记忆', 'agent-first-docs'), '请用 生成群聊记忆');
  assert.equal(removeInlineSkillFromDraft('/agent-first-docs', 'agent-first-docs'), '');
  const stripSrc = fs.readFileSync(path.join(SRC_DIR, 'features/composer/ComposerLinkRefStrip.tsx'), 'utf8');
  assert.equal(stripSrc.includes('composer-skill-chip-'), false);
  assert.match(stripSrc, /composer-quote-chip/);
  const composerBarSrc = fs.readFileSync(path.join(SRC_DIR, 'features/composer/ComposerBar.tsx'), 'utf8');
  const heroComposerSrc = fs.readFileSync(path.join(SRC_DIR, 'features/home/HeroComposer.tsx'), 'utf8');
  assert.match(composerBarSrc, /<ComposerRichEditor/);
  assert.match(heroComposerSrc, /<ComposerRichEditor/);
});
