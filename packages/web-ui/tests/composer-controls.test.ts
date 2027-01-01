/**
 * Purpose: Unit tests for in-conversation permission mode resolution, lead harness resolution, and Steer/Queue send helpers.
 * Context: Verifies pure helpers in composerModel.ts without React or DOM globals.
 * Exports/Usage: Executed via `node --test tests/*.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/features/composer/composerModel.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectActiveMentionQuery,
  detectActiveSlashQuery,
  getSteerModeHint,
  insertTriggerTokenAtCursor,
  resolveComposerSendCopy,
  resolveConversationLeadHarness,
  resolveConversationPermissionMode,
} from '../src/features/composer/composerModel.ts';
import {
  MAX_IMAGE_ATTACHMENTS,
  appendScopedImageAttachments,
  clearScopedImageAttachments,
  getScopedImageAttachmentsState,
  isSupportedImageMimeType,
  parseClipboardImageFiles,
  readImageAttachment,
  removeScopedImageAttachment,
  resetImageAttachmentsStore,
  setScopedImageAttachmentsError,
  stripDataUrlPrefix,
} from '../src/features/composer/useImageAttachments.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';

function makePartner(overrides: Partial<RegisteredPartnerRecord> = {}): RegisteredPartnerRecord {
  return {
    partnerId: 'lead',
    name: 'Lead Partner',
    description: 'Lead partner',
    defaultHarness: 'agy',
    modelTier: 'inherit',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-03T00:00:00.000Z',
    defaultPermissionMode: 'accept-edits',
    ...overrides,
  };
}

function makeMember(
  overrides: Partial<ConversationRecord['members'][number]> = {},
): ConversationRecord['members'][number] {
  return {
    conversationId: 'conv-1',
    partnerId: 'lead',
    role: 'lead',
    harness: 'agy',
    position: 0,
    lastSeenSeq: 0,
    ...overrides,
  };
}

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-1',
    title: 'Test Conversation',
    kind: 'group',
    replyMode: 'mentioned',
    cwd: '/tmp/project',
    keepAlive: false,
    members: [makeMember()],
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

test('getSteerModeHint differentiates native claude-code steer vs fallback engines', () => {
  assert.equal(getSteerModeHint('claude-code'), '原生支持实时引导，直接注入当前生成');
  assert.equal(getSteerModeHint('agy'), '当前引擎不支持原生引导，将尝试插话或自动入队');
  assert.equal(getSteerModeHint(undefined), '当前引擎不支持原生引导，将尝试插话或自动入队');
});

test('resolveConversationPermissionMode respects runtimeConfig > legacy field > partner default > default', () => {
  const partner = makePartner({ defaultPermissionMode: 'accept-edits' });

  const withRuntimeOverride = makeConversation({
    permissionMode: 'auto',
    runtimeConfig: { permissionMode: 'bypass' },
  });
  assert.equal(resolveConversationPermissionMode(withRuntimeOverride, partner), 'bypass');

  const withLegacyField = makeConversation({ permissionMode: 'auto' });
  assert.equal(resolveConversationPermissionMode(withLegacyField, partner), 'auto');

  const withoutOverride = makeConversation({ runtimeConfig: { permissionMode: null } });
  assert.equal(resolveConversationPermissionMode(withoutOverride, partner), 'accept-edits');

  assert.equal(resolveConversationPermissionMode(withoutOverride, makePartner({ defaultPermissionMode: undefined })), 'default');
  assert.equal(resolveConversationPermissionMode(undefined, undefined), 'default');
});

test('resolveConversationLeadHarness resolves runtimeConfig > lead member > lead partner > agy', () => {
  const partners = [makePartner({ partnerId: 'lead', defaultHarness: 'claude-code' })];

  assert.equal(
    resolveConversationLeadHarness(makeConversation({ runtimeConfig: { harness: 'claude-code' } }), partners),
    'claude-code',
  );
  assert.equal(
    resolveConversationLeadHarness(makeConversation({ members: [makeMember({ harness: 'agy' })] }), partners),
    'agy',
  );
  const memberWithoutHarness = { ...makeMember(), harness: undefined } as unknown as ConversationRecord['members'][number];
  assert.equal(
    resolveConversationLeadHarness(makeConversation({ members: [memberWithoutHarness] }), partners),
    'claude-code',
  );
  assert.equal(resolveConversationLeadHarness(undefined, partners), 'agy');
});

test('resolveComposerSendCopy returns Cindy Steer and Queue labels when running', () => {
  assert.deepEqual(resolveComposerSendCopy(false, true, 'steer'), {
    sendLabel: '发送消息',
    enterHint: 'Enter 发送',
  });
  assert.deepEqual(resolveComposerSendCopy(true, true, 'steer'), {
    sendLabel: '引导/插话发送',
    enterHint: 'Enter 引导',
  });
  assert.deepEqual(resolveComposerSendCopy(true, false, 'queue'), {
    sendLabel: '排入队列发送',
    enterHint: 'Enter 入队',
  });
});

test('isSupportedImageMimeType and stripDataUrlPrefix validate and normalize image payloads', () => {
  assert.equal(MAX_IMAGE_ATTACHMENTS, 6);
  assert.equal(isSupportedImageMimeType('image/png'), true);
  assert.equal(isSupportedImageMimeType('image/jpeg'), true);
  assert.equal(isSupportedImageMimeType('image/webp'), true);
  assert.equal(isSupportedImageMimeType('image/gif'), true);
  assert.equal(isSupportedImageMimeType('image/svg+xml'), false);
  assert.equal(isSupportedImageMimeType('application/pdf'), false);

  assert.equal(stripDataUrlPrefix('data:image/png;base64,iVBORw0KGgo='), 'iVBORw0KGgo=');
  assert.equal(stripDataUrlPrefix('rawBase64Payload'), 'rawBase64Payload');
});

test('parseClipboardImageFiles extracts supported image files from items or files fallback', () => {
  assert.deepEqual(parseClipboardImageFiles(null), []);
  assert.deepEqual(parseClipboardImageFiles(undefined), []);

  const pngFile = { name: 'shot.png', type: 'image/png' } as unknown as File;
  const txtFile = { name: 'note.txt', type: 'text/plain' } as unknown as File;

  const fromItems = parseClipboardImageFiles({
    items: [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'text/plain', getAsFile: () => txtFile },
      { kind: 'file', type: 'image/png', getAsFile: () => pngFile },
    ],
    files: [txtFile],
  });
  assert.deepEqual(fromItems, [pngFile]);

  const webpFile = { name: 'anim.webp', type: 'image/webp' } as unknown as File;
  const fromFilesFallback = parseClipboardImageFiles({
    items: [],
    files: [txtFile, webpFile],
  });
  assert.deepEqual(fromFilesFallback, [webpFile]);
});

test('readImageAttachment reads supported blobs via FileReader without data: prefix and rejects unsupported types', async () => {
  const originalFileReader = globalThis.FileReader;
  class MockFileReader {
    result: string | ArrayBuffer | null = null;
    error: DOMException | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      this.result = `data:${blob.type};base64,QUJDRA==`;
      queueMicrotask(() => this.onload?.());
    }
  }
  globalThis.FileReader = MockFileReader as unknown as typeof FileReader;
  try {
    const validBlob = Object.assign(new Blob(['ABCD'], { type: 'image/png' }), { name: 'diagram.png' });
    const attachment = await readImageAttachment(validBlob);
    assert.equal(attachment.mimeType, 'image/png');
    assert.equal(attachment.name, 'diagram.png');
    assert.equal(attachment.dataBase64, 'QUJDRA==');
    assert.ok(attachment.id.length > 0);

    const invalidBlob = new Blob(['<svg/>'], { type: 'image/svg+xml' });
    await assert.rejects(() => readImageAttachment(invalidBlob), /不支持的图片格式/);
  } finally {
    globalThis.FileReader = originalFileReader;
  }
});

test('insertTriggerTokenAtCursor inserts @ with mention-boundary whitespace safety and clamps cursor', () => {
  // Empty string
  const emptyAt = insertTriggerTokenAtCursor('', 0, '@');
  assert.deepEqual(emptyAt, { nextText: '@', nextCursorPos: 1 });
  assert.deepEqual(detectActiveMentionQuery(emptyAt.nextText, emptyAt.nextCursorPos), { query: '', triggerIndex: 0 });

  // CJK prefix without trailing space -> prepends space
  const cjkAt = insertTriggerTokenAtCursor('请帮我', 3, '@');
  assert.deepEqual(cjkAt, { nextText: '请帮我 @', nextCursorPos: 5 });
  assert.deepEqual(detectActiveMentionQuery(cjkAt.nextText, cjkAt.nextCursorPos), { query: '', triggerIndex: 4 });

  // ASCII prefix without trailing space -> prepends space so detectActiveMentionQuery succeeds
  const asciiAt = insertTriggerTokenAtCursor('hello', 5, '@');
  assert.deepEqual(asciiAt, { nextText: 'hello @', nextCursorPos: 7 });
  assert.deepEqual(detectActiveMentionQuery(asciiAt.nextText, asciiAt.nextCursorPos), { query: '', triggerIndex: 6 });

  // Existing whitespace before cursor -> no extra space
  assert.deepEqual(insertTriggerTokenAtCursor('hello ', 6, '@'), { nextText: 'hello @', nextCursorPos: 7 });
  assert.deepEqual(insertTriggerTokenAtCursor('请帮我\n', 4, '@'), { nextText: '请帮我\n@', nextCursorPos: 5 });

  // Already ending with valid active @ -> keeps without duplicating
  assert.deepEqual(insertTriggerTokenAtCursor('@', 1, '@'), { nextText: '@', nextCursorPos: 1 });
  assert.deepEqual(insertTriggerTokenAtCursor('hello @', 7, '@'), { nextText: 'hello @', nextCursorPos: 7 });
  assert.deepEqual(insertTriggerTokenAtCursor('请帮我@', 4, '@'), { nextText: '请帮我@', nextCursorPos: 4 });

  // Invalid preceding char before @ (e.g. email/token foo@) -> inserts space + @
  assert.deepEqual(insertTriggerTokenAtCursor('foo@', 4, '@'), { nextText: 'foo@ @', nextCursorPos: 6 });

  // Mid-text cursor
  assert.deepEqual(insertTriggerTokenAtCursor('hello world', 5, '@'), { nextText: 'hello @ world', nextCursorPos: 7 });
  assert.deepEqual(insertTriggerTokenAtCursor('hello world', 6, '@'), { nextText: 'hello @world', nextCursorPos: 7 });

  // Out-of-range cursor clamping
  assert.deepEqual(insertTriggerTokenAtCursor('abc', -10, '@'), { nextText: '@abc', nextCursorPos: 1 });
  assert.deepEqual(insertTriggerTokenAtCursor('abc', 999, '@'), { nextText: 'abc @', nextCursorPos: 5 });
});

test('insertTriggerTokenAtCursor handles / for empty, whitespace-only, leading slash, and non-empty text', () => {
  const emptySlash = insertTriggerTokenAtCursor('', 0, '/');
  assert.deepEqual(emptySlash, { nextText: '/', nextCursorPos: 1 });
  assert.deepEqual(detectActiveSlashQuery(emptySlash.nextText, emptySlash.nextCursorPos), { query: '', triggerIndex: 0 });

  assert.deepEqual(insertTriggerTokenAtCursor('   \t', 2, '/'), { nextText: '/', nextCursorPos: 1 });
  assert.deepEqual(insertTriggerTokenAtCursor('/', 1, '/'), { nextText: '/', nextCursorPos: 1 });
  assert.deepEqual(insertTriggerTokenAtCursor('/compact', 1, '/'), { nextText: '/compact', nextCursorPos: 1 });
  assert.deepEqual(insertTriggerTokenAtCursor('hello', 5, '/'), { nextText: 'hello /', nextCursorPos: 7 });
  assert.deepEqual(insertTriggerTokenAtCursor('hello ', 6, '/'), { nextText: 'hello /', nextCursorPos: 7 });
});

test('HeroComposer and ComposerBar dock right-aligned UnifiedModelSelector next to Send and keep clean card layout', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const webUiSrc = path.resolve(testDir, '../src/features');

  const heroSrc = fs.readFileSync(path.join(webUiSrc, 'home/HeroComposer.tsx'), 'utf8');
  const heroStateSrc = fs.readFileSync(path.join(webUiSrc, 'home/useHeroComposerState.ts'), 'utf8');
  const homeCss = fs.readFileSync(path.join(webUiSrc, 'home/home.css'), 'utf8');
  const composerSrc = fs.readFileSync(path.join(webUiSrc, 'composer/ComposerBar.tsx'), 'utf8');
  const composerCss = fs.readFileSync(path.join(webUiSrc, 'composer/composer.css'), 'utf8');

  // HeroComposer: no standalone partner trigger/popover or segmented control; right toolbar docks UnifiedModelSelector + Send
  assert.equal(heroSrc.includes('HeroPartnerTrigger'), false);
  assert.equal(heroSrc.includes('PartnerGroupPopover'), false);
  assert.equal(heroSrc.includes('SegmentedControl'), false);
  const heroRightBlock = heroSrc.slice(heroSrc.indexOf('mbot-hero-toolbar__right'));
  assert.ok(heroRightBlock.includes('<UnifiedModelSelector'), 'HeroComposer must mount UnifiedModelSelector in right toolbar');
  assert.ok(heroRightBlock.includes('align="right"'), 'HeroComposer UnifiedModelSelector must set align="right"');
  assert.ok(heroRightBlock.includes('partnerPicker={partnerPicker}'), 'HeroComposer must wire partnerPicker into UnifiedModelSelector');
  assert.ok(heroRightBlock.includes('<ComposerSendButton'), 'HeroComposer right toolbar must place Send next to model selector');
  for (const field of ['mode:', 'selectedIds:', 'onModeChange:', 'onTogglePartner:', 'replyMode:', 'onReplyModeChange:']) {
    assert.ok(heroSrc.includes(field), `HeroComposer partnerPicker missing ${field}`);
  }
  assert.ok(heroStateSrc.includes('toggleGroupMember'), 'useHeroComposerState must expose toggleGroupMember');
  assert.ok(heroStateSrc.includes('setMode'), 'useHeroComposerState must expose setMode');

  // ComposerBar: model selector in .mbot-composer-actions with align="right" and NO partnerPicker, NO static Enter hint
  const metaBlock = composerSrc.slice(composerSrc.indexOf('function ComposerMetaRow'), composerSrc.indexOf('function ComposerFooter'));
  assert.equal(metaBlock.includes('ComposerRuntimeSelectorSlot'), false);
  const actionsBlock = composerSrc.slice(composerSrc.indexOf('mbot-composer-actions'));
  assert.ok(actionsBlock.includes('<ComposerRuntimeSelectorSlot'), 'ComposerBar must mount ComposerRuntimeSelectorSlot in .mbot-composer-actions');
  assert.ok(actionsBlock.includes('<ComposerSendButton'), 'ComposerBar must keep ComposerSendButton in .mbot-composer-actions');
  assert.equal(composerSrc.includes('mbot-composer-hint'), false);
  assert.equal(composerSrc.includes('partnerPicker'), false);
  assert.ok(composerSrc.includes('align="right"'), 'ComposerRuntimeSelectorSlot must set align="right"');

  // Unified min(880px, 100%) Hero width & 16px elevated composer cards
  assert.ok(homeCss.includes('max-width: min(880px, 100%)'), 'home.css must unify max-width at min(880px, 100%)');
  assert.ok(homeCss.includes('border-radius: 16px'), 'home.css must use 16px elevated card radius');
  assert.ok(composerCss.includes('border-radius: 16px'), 'composer.css must use 16px elevated card radius');
  assert.equal(composerCss.includes('.mbot-composer-hint'), false);

  for (const [label, content] of [
    ['HeroComposer.tsx', heroSrc],
    ['useHeroComposerState.ts', heroStateSrc],
    ['home.css', homeCss],
    ['ComposerBar.tsx', composerSrc],
    ['composer.css', composerCss],
  ] as const) {
    const lineCount = content.split('\n').length;
    assert.ok(lineCount <= 500, `${label} exceeded 500 lines (${lineCount})`);
  }
});

test('scoped image attachments stay isolated across conversations and threads without leaking', () => {
  resetImageAttachmentsStore();
  const scopeA = 'conv-a::root';
  const scopeB = 'conv-b::root';
  const threadA = 'conv-a::th-1';

  appendScopedImageAttachments(scopeA, [
    { id: 'img-1', name: 'one.png', mimeType: 'image/png', dataBase64: 'AAA=' },
    { id: 'img-2', name: 'two.png', mimeType: 'image/png', dataBase64: 'BBB=' },
  ]);
  setScopedImageAttachmentsError(scopeA, 'Too many');

  assert.equal(getScopedImageAttachmentsState(scopeA).attachments.length, 2);
  assert.equal(getScopedImageAttachmentsState(scopeA).error, 'Too many');
  assert.equal(getScopedImageAttachmentsState(scopeB).attachments.length, 0, 'switching to conv B must not inherit conv A images');
  assert.equal(getScopedImageAttachmentsState(scopeB).error, null);
  assert.equal(getScopedImageAttachmentsState(threadA).attachments.length, 0, 'thread scope must stay isolated from root scope');

  removeScopedImageAttachment(scopeA, 'img-1');
  assert.deepEqual(getScopedImageAttachmentsState(scopeA).attachments.map((i) => i.id), ['img-2']);
  assert.equal(getScopedImageAttachmentsState(scopeA).error, null);

  clearScopedImageAttachments(scopeA);
  assert.equal(getScopedImageAttachmentsState(scopeA).attachments.length, 0);

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const useComposerSrc = fs.readFileSync(path.resolve(testDir, '../src/features/composer/useComposerState.ts'), 'utf8');
  assert.match(useComposerSrc, /useImageAttachments\(scopeKey\)/);
  resetImageAttachmentsStore();
});
