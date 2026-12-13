/**
 * Purpose: Comprehensive verification suite for Track T104 Frontend (4-tier avatars, 24 built-in icons, SVG cutout collage, cropper, 4-tab picker, and surface wiring).
 * Context: Executes deterministically under Node >= 22.18 type stripping with TSX registerHooks and mock fetch (zero localhost socket binding).
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t104-avatar-picker-and-rendering.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { DaemonApiError } from '../src/api/daemonClient.ts';
import { deleteMediaImage, listMediaImages, uploadMediaImage } from '../src/api/mediaClient.ts';
import { serverProfilesStore } from '../src/store/serverProfilesStore.ts';
import type {
  ChatMessageRecord,
  ConversationRecord,
  ManagedMediaImageRecord,
  PartnerDetailRecord,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

let tsxHooksRegistered = false;
function ensureTsxHooks(): void {
  if (tsxHooksRegistered) return;
  tsxHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.css')) return { url: 'stub:css', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub:css') return { format: 'module', source: 'export default {};', shortCircuit: true };
      if (url.startsWith('file://') && url.endsWith('.tsx')) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8');
        const out = ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
          fileName: fileURLToPath(url),
        });
        return { format: 'module', source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

function withIsolatedStorage<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true });
  return Promise.resolve(fn()).finally(() => {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

function makePartner(overrides: Partial<RegisteredPartnerRecord> & { partnerId: string; name: string }): RegisteredPartnerRecord {
  return {
    description: `${overrides.name} desc`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha-1',
    updatedAt: '2026-12-11T10:00:00Z',
    ...overrides,
  };
}

function makeGroupConv(memberIds: readonly string[], meta?: ConversationRecord['meta']): ConversationRecord {
  const id = 'conv-t104-group';
  return {
    id,
    kind: 'group',
    title: 'MBot 核心开发群',
    replyMode: 'mentioned',
    cwd: '/repo/mbot',
    keepAlive: true,
    members: memberIds.map((partnerId, idx) => ({
      conversationId: id,
      partnerId,
      harness: idx % 2 === 0 ? 'agy' : 'claude-code',
      role: idx === 0 ? 'lead' : 'specialist',
      position: idx,
      lastSeenSeq: 0,
    })),
    meta,
    createdAt: '2026-12-11T10:00:00Z',
    updatedAt: '2026-12-11T10:00:00Z',
  };
}

const SAMPLE_HASH = 'a'.repeat(64);
const SAMPLE_MEDIA_URI = `mbot-media://blobs/${SAMPLE_HASH}.png`;

test('1. avatarValue parses 4 tiers, validates single-grapheme Emoji, resolves FNV-1a hues, and never leaks raw sentinels', async () => {
  const av = await import('../src/features/avatar/avatarValue.ts');

  assert.equal(av.BUILTIN_AVATAR_ICON_IDS.length, 24);
  assert.equal(av.AVATAR_HUES.length, 9);

  // Tier 1: managed media blob
  const pMedia = av.parseAvatarValue(SAMPLE_MEDIA_URI);
  assert.deepEqual(pMedia, {
    kind: 'media',
    uri: SAMPLE_MEDIA_URI,
    filename: `${SAMPLE_HASH}.png`,
    httpPath: `/api/media/blobs/${SAMPLE_HASH}.png`,
  });

  // Tier 2: built-in vector icon sentinel + default partnerId mapping
  const pIcon = av.parseAvatarValue('mbot://avatar/icon/rocket');
  assert.deepEqual(pIcon, { kind: 'icon', uri: 'mbot://avatar/icon/rocket', iconId: 'rocket' });
  const pDefaultPartner = av.parseAvatarValue(null, 'xhs-intel');
  assert.deepEqual(pDefaultPartner, { kind: 'icon', uri: 'mbot://avatar/icon/xiaohongshu', iconId: 'xiaohongshu' });
  assert.deepEqual(av.parseAvatarValue(undefined, 'default'), { kind: 'icon', uri: 'mbot://avatar/icon/mbot', iconId: 'mbot' });

  // Tier 3: single-grapheme Emoji
  assert.equal(av.isSingleGraphemeEmoji('🚀'), true);
  assert.equal(av.isSingleGraphemeEmoji('1️⃣'), true);
  assert.equal(av.isSingleGraphemeEmoji('🚀🔥'), false);
  assert.equal(av.isSingleGraphemeEmoji('mbot://avatar/icon/mbot'), false);
  assert.deepEqual(av.parseAvatarValue('🧠'), { kind: 'emoji', emoji: '🧠' });

  // Tier 4: invalid/unknown sentinels fall back safely to initial without leaking URI text
  assert.deepEqual(av.parseAvatarValue('mbot://avatar/icon/unknown-evil'), { kind: 'initial' });
  assert.deepEqual(av.parseAvatarValue('https://evil.example/avatar.png'), { kind: 'initial' });
  assert.equal(av.formatAvatarInitial('mbot://avatar/icon/x'), '?');

  // Deterministic FNV-1a hue
  const h1 = av.resolveAvatarHue('lead-code');
  const h2 = av.resolveAvatarHue('lead-code');
  assert.equal(h1, h2);
  assert.equal(av.resolveAvatarHue('lead-code', 'violet'), 'violet');
});

test('2. EntityAvatar SSR renders managed media, all 24 built-in vector icons, Emoji, and safe initial fallback', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { EntityAvatar }, { BUILTIN_AVATAR_ICON_IDS }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/avatar/EntityAvatar.tsx'),
    import('../src/features/avatar/avatarValue.ts'),
  ]);

  const mediaHtml = renderToStaticMarkup(
    createElement(EntityAvatar, { id: 'lead-code', name: 'Lead Code', avatar: SAMPLE_MEDIA_URI, avatarColor: 'blue', size: 'lg' }),
  );
  assert.match(mediaHtml, new RegExp(`<img[^>]+src="/api/media/blobs/${SAMPLE_HASH}\\.png"`));
  assert.match(mediaHtml, /var\(--mbot-avatar-blue-bg\)/);
  assert.equal(mediaHtml.includes('mbot-media://'), false);

  for (const iconId of BUILTIN_AVATAR_ICON_IDS) {
    const iconHtml = renderToStaticMarkup(
      createElement(EntityAvatar, { id: 'p-1', name: 'Partner', avatar: `mbot://avatar/icon/${iconId}`, size: 'md' }),
    );
    assert.match(iconHtml, /<svg[^>]+viewBox="0 0 24 24"/, `Expected SVG for ${iconId}`);
    assert.equal(iconHtml.includes('mbot://'), false, `Leaked mbot:// sentinel for ${iconId}`);
  }

  const emojiHtml = renderToStaticMarkup(
    createElement(EntityAvatar, { id: 'p-emoji', name: 'EmojiBot', avatar: '🦉', avatarColor: 'amber', size: 'sm' }),
  );
  assert.ok(emojiHtml.includes('🦉'));
  assert.match(emojiHtml, /var\(--mbot-avatar-amber-bg\)/);

  const fallbackHtml = renderToStaticMarkup(
    createElement(EntityAvatar, { id: 'custom-unknown', name: 'alpha', avatar: 'mbot://avatar/icon/not-registered', size: 'xs' }),
  );
  assert.ok(fallbackHtml.includes('>A<'));
  assert.equal(fallbackHtml.includes('mbot://'), false);
});

test('3. mediaAvatarCache resolves direct loopback URLs vs authenticated Bearer ObjectURLs and mediaClient handles 409 MEDIA_IN_USE', async () => {
  const {
    clearMediaAvatarCache,
    fetchAuthenticatedMediaUrl,
    mediaUriToHttpPath,
    resolveInitialMediaUrlState,
    shouldUseAuthenticatedBlobFetch,
  } = await import('../src/features/avatar/mediaAvatarCache.ts');

  assert.equal(mediaUriToHttpPath(SAMPLE_MEDIA_URI), `/api/media/blobs/${SAMPLE_HASH}.png`);
  assert.equal(mediaUriToHttpPath('mbot://avatar/icon/mbot'), null);

  await withIsolatedStorage(async () => {
    serverProfilesStore.reset();
    assert.equal(shouldUseAuthenticatedBlobFetch('http://127.0.0.1:4312'), false);
    const localInit = resolveInitialMediaUrlState(SAMPLE_MEDIA_URI, 'http://127.0.0.1:4312');
    assert.equal(localInit.needsAuthFetch, false);
    assert.equal(localInit.immediateSrc, `http://127.0.0.1:4312/api/media/blobs/${SAMPLE_HASH}.png`);

    const remoteProfile = serverProfilesStore.addProfile({
      name: 'Remote Mac',
      url: 'https://mbot.example.com',
      password: 'secret-pass-t104',
    });
    serverProfilesStore.setActiveServerId(remoteProfile.id);
    assert.equal(shouldUseAuthenticatedBlobFetch('https://mbot.example.com'), true);

    let fetchCount = 0;
    let capturedAuth = '';
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let revokedCount = 0;
    URL.createObjectURL = () => 'blob:mock-t104-1';
    URL.revokeObjectURL = () => { revokedCount += 1; };

    try {
      const mockFetch: typeof globalThis.fetch = async (_url, init) => {
        fetchCount += 1;
        capturedAuth = new Headers(init?.headers).get('Authorization') ?? '';
        return new Response(new Blob(['png-bytes'], { type: 'image/png' }), { status: 200 });
      };
      const [u1, u2] = await Promise.all([
        fetchAuthenticatedMediaUrl(`/api/media/blobs/${SAMPLE_HASH}.png`, { baseUrl: 'https://mbot.example.com', fetch: mockFetch }),
        fetchAuthenticatedMediaUrl(`/api/media/blobs/${SAMPLE_HASH}.png`, { baseUrl: 'https://mbot.example.com', fetch: mockFetch }),
      ]);
      assert.equal(u1, 'blob:mock-t104-1');
      assert.equal(u2, 'blob:mock-t104-1');
      assert.equal(fetchCount, 1);
      assert.equal(capturedAuth, 'Bearer secret-pass-t104');

      clearMediaAvatarCache();
      assert.equal(revokedCount, 1);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      serverProfilesStore.reset();
    }
  });

  // mediaClient REST envelope & 409 handling
  const sampleImg: ManagedMediaImageRecord = {
    hash: SAMPLE_HASH,
    ext: 'png',
    mimeType: 'image/png',
    bytes: 1234,
    width: 256,
    height: 256,
    label: 'shared-avatar',
    url: SAMPLE_MEDIA_URI,
    httpPath: `/api/media/blobs/${SAMPLE_HASH}.png`,
    refCount: 2,
    refs: [
      { refKind: 'partner-avatar', refId: 'default' },
      { refKind: 'group-avatar', refId: 'conv-1' },
    ],
    createdAt: '2026-12-11T10:00:00Z',
    lastAccessedAt: '2026-12-11T10:00:00Z',
  };
  const listed = await listMediaImages({
    baseUrl: 'http://127.0.0.1:4312',
    fetch: async () => new Response(JSON.stringify({ ok: true, data: { images: [sampleImg] } }), { status: 200 }),
  });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.refCount, 2);

  const uploaded = await uploadMediaImage(
    { dataBase64: 'iVBORw0KGgo=', label: 'test' },
    {
      baseUrl: 'http://127.0.0.1:4312',
      fetch: async () => new Response(JSON.stringify({ ok: true, data: { image: sampleImg, deduplicated: true } }), { status: 200 }),
    },
  );
  assert.equal(uploaded.deduplicated, true);

  await assert.rejects(
    () =>
      deleteMediaImage(SAMPLE_HASH, {
        baseUrl: 'http://127.0.0.1:4312',
        fetch: async () =>
          new Response(JSON.stringify({ ok: false, error: { code: 'MEDIA_IN_USE', message: 'Still referenced by 2 entities' } }), {
            status: 409,
          }),
      }),
    (err: unknown) => err instanceof DaemonApiError && err.status === 409 && err.code === 'MEDIA_IN_USE',
  );
});

test('4. GroupAvatar renders custom avatar when set and SVG luminance-mask cutout collage for 0/2/3/5 members when unset', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { GroupAvatar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/avatar/GroupAvatar.tsx'),
  ]);

  const partners: RegisteredPartnerRecord[] = [
    makePartner({ partnerId: 'default', name: 'MBot' }),
    makePartner({ partnerId: 'lead-code', name: 'Lead Code', avatar: 'mbot://avatar/icon/code', avatarColor: 'blue' }),
    makePartner({ partnerId: 'x-intel', name: 'X Intel', avatar: '🦉', avatarColor: 'amber' }),
    makePartner({ partnerId: 'rea', name: 'Rea' }),
    makePartner({ partnerId: 'aura', name: 'Aura' }),
  ];

  // Custom group avatar overrides member collage
  const customHtml = renderToStaticMarkup(
    createElement(GroupAvatar, {
      conversation: makeGroupConv(['default', 'lead-code'], { avatar: '🚀', avatarColor: 'violet' }),
      partners,
      size: 'lg',
    }),
  );
  assert.ok(customHtml.includes('🚀'));
  assert.equal(customHtml.includes('data-testid="group-avatar-collage"'), false);

  // 0 members fallback
  const emptyHtml = renderToStaticMarkup(
    createElement(GroupAvatar, { conversation: makeGroupConv([]), partners, size: 'md' }),
  );
  assert.match(emptyHtml, /<svg[^>]+viewBox="0 0 24 24"/);

  // 2 / 3 / 5 member SVG cutout collages
  for (const count of [2, 3, 5] as const) {
    const memberIds = partners.slice(0, count).map((p) => p.partnerId);
    const html = renderToStaticMarkup(
      createElement(GroupAvatar, { conversation: makeGroupConv(memberIds), partners, size: 'md' }),
    );
    assert.ok(html.includes('data-testid="group-avatar-collage"'));
    assert.ok(html.includes(`data-member-count="${count}"`));
    const maskMatches = html.match(/<mask id="mbot-ga-mask-/g) ?? [];
    assert.equal(maskMatches.length, count - 1, `Expected ${count - 1} cutout masks for ${count} members`);
  }
});

test('5. avatarCropModel geometry clamps pan/zoom cleanly and AvatarPickerDialog renders 4 tabs, library reuse, and reset', async () => {
  ensureTsxHooks();
  const [
    cropModel,
    { createElement },
    { renderToStaticMarkup },
    { AvatarPickerDialog, AVATAR_PICKER_TABS, resolveInitialPickerTab },
  ] = await Promise.all([
    import('../src/features/avatar/avatarCropModel.ts'),
    import('react'),
    import('react-dom/server'),
    import('../src/features/avatar/AvatarPickerDialog.tsx'),
  ]);

  // Crop math assertions
  assert.equal(cropModel.computeCoverScale(480, 240, 240), 1);
  const clampedAt1x = cropModel.clampCropOffset({ x: 999, y: -999, zoom: 1, naturalWidth: 480, naturalHeight: 240 });
  assert.deepEqual(clampedAt1x, { x: 120, y: 0 });
  const rect = cropModel.computeCanvasDrawRect({ offsetX: 0, offsetY: 0, zoom: 2, naturalWidth: 240, naturalHeight: 240 });
  assert.equal(rect.dw, 512);
  assert.equal(rect.dh, 512);
  assert.equal(rect.dx, -128);
  assert.equal(cropModel.computeZoomStep(1, -100), 1.15);
  assert.equal(cropModel.computeZoomStep(1, 100), 1);
  assert.equal(cropModel.validateAvatarImageFile({ size: 1024, type: 'image/png', name: 'a.png' }), null);
  assert.ok(cropModel.validateAvatarImageFile({ size: 1024, type: 'image/svg+xml', name: 'xss.svg' }) !== null);
  assert.ok(cropModel.validateAvatarImageFile({ size: 6 * 1024 * 1024, type: 'image/png', name: 'big.png' }) !== null);
  assert.equal(cropModel.stripDataUrlPrefix('data:image/png;base64,ABC123'), 'ABC123');

  // 4-tab picker SSR assertions (Partner mode & Group mode)
  assert.equal(AVATAR_PICKER_TABS.length, 4);
  assert.equal(resolveInitialPickerTab(SAMPLE_MEDIA_URI), 'library');
  assert.equal(resolveInitialPickerTab('🚀'), 'emoji');
  assert.equal(resolveInitialPickerTab('mbot://avatar/icon/code'), 'icons');

  const partnerPickerHtml = renderToStaticMarkup(
    createElement(AvatarPickerDialog, {
      open: true,
      mode: 'partner',
      entityId: 'lead-code',
      entityName: 'Lead Code',
      currentAvatar: 'mbot://avatar/icon/code',
      currentAvatarColor: 'blue',
      onClose: () => undefined,
      onApply: () => undefined,
    }),
  );
  for (const tab of AVATAR_PICKER_TABS) {
    assert.ok(partnerPickerHtml.includes(`data-testid="avatar-tab-${tab.id}"`));
    assert.ok(partnerPickerHtml.includes(tab.label));
  }
  assert.ok(partnerPickerHtml.includes('data-testid="avatar-icon-choice-mbot"'));
  assert.ok(partnerPickerHtml.includes('data-testid="avatar-hue-violet"'));
  assert.ok(partnerPickerHtml.includes('恢复默认'));

  const groupEmojiPickerHtml = renderToStaticMarkup(
    createElement(AvatarPickerDialog, {
      open: true,
      mode: 'group',
      entityId: 'conv-g1',
      entityName: '研发群',
      defaultTab: 'emoji',
      groupPreviewConversation: makeGroupConv(['default', 'lead-code']),
      partners: [makePartner({ partnerId: 'default', name: 'MBot' }), makePartner({ partnerId: 'lead-code', name: 'Lead Code' })],
      onClose: () => undefined,
      onApply: () => undefined,
    }),
  );
  assert.ok(groupEmojiPickerHtml.includes('恢复成员组合头像'));
  assert.ok(groupEmojiPickerHtml.includes('data-testid="avatar-tab-panel-emoji"'));
});

test('6. Partner/Group models and all Partner/Sidebar/Chat UI surfaces wire EntityAvatar & GroupAvatar consistently', async () => {
  ensureTsxHooks();
  const [
    { createElement },
    { renderToStaticMarkup },
    editorModel,
    { PartnerProfileSubpage },
    { GroupSettingsDrawer },
    { PartnersRosterSection },
    { ConversationRow },
    { ConversationHeaderBar },
    { MessageBubble },
  ] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/partners/partnerEditorModel.ts'),
    import('../src/features/partners/PartnerProfileSubpages.tsx'),
    import('../src/features/chat/GroupSettingsDrawer.tsx'),
    import('../src/features/sidebar/PartnersRosterSection.tsx'),
    import('../src/features/sidebar/ConversationRow.tsx'),
    import('../src/features/chat/ConversationHeaderBar.tsx'),
    import('../src/features/chat/MessageBubble.tsx'),
  ]);

  const detail: PartnerDetailRecord = {
    id: 'custom-bot',
    builtIn: false,
    readOnly: false,
    sourceOrigin: 'workspace',
    defaultHarness: 'agy',
    runtimeEpochSha256: 'sha',
    manifest: {
      id: 'custom-bot',
      name: 'Custom Bot',
      description: 'Helper',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
      avatar: 'mbot://avatar/icon/rocket',
      avatarColor: 'teal',
    },
    soulMarkdown: '# Soul',
    mcpConfig: { servers: {} },
    mountedSkills: [],
  };
  const draft = editorModel.detailToPartnerDraft(detail);
  assert.equal(draft.avatar, 'mbot://avatar/icon/rocket');
  assert.equal(draft.avatarColor, 'teal');
  const upsert = editorModel.draftToUpsertPartnerInput(draft, 'edit');
  assert.equal(upsert.avatar, 'mbot://avatar/icon/rocket');
  assert.equal(upsert.avatarColor, 'teal');

  const profileHtml = renderToStaticMarkup(
    createElement(PartnerProfileSubpage, { draft, readOnly: false, onPatch: () => undefined, onClone: () => undefined }),
  );
  assert.ok(profileHtml.includes('data-testid="partner-change-avatar-btn"'));
  assert.match(profileHtml, /var\(--mbot-avatar-teal-bg\)/);

  const partners = [
    makePartner({ partnerId: 'default', name: 'MBot' }),
    makePartner({ partnerId: 'custom-bot', name: 'Custom Bot', avatar: 'mbot://avatar/icon/rocket', avatarColor: 'teal' }),
  ];
  const groupConv = makeGroupConv(['default', 'custom-bot']);

  const gsHtml = renderToStaticMarkup(
    createElement(GroupSettingsDrawer, { open: true, docked: true, conversation: groupConv, partners, onClose: () => undefined }),
  );
  assert.ok(gsHtml.includes('data-testid="group-settings-change-avatar"'));
  assert.ok(gsHtml.includes('data-testid="group-avatar-collage"'));

  const rosterHtml = renderToStaticMarkup(
    createElement(PartnersRosterSection, {
      partners,
      collapsed: true,
      sidebarWidth: 268,
      searchQuery: '',
      activeNav: 'chat',
      activeConversationId: null,
      sortedConversations: [groupConv],
      activeTurnsByScope: {},
      permissionsByConv: {},
      messagesByScope: {},
      effectiveReadSeqByConv: {},
      onToggleCollapsed: () => undefined,
      onActivatePartner: () => undefined,
    }),
  );
  assert.ok(rosterHtml.includes('mbot-entity-avatar--strip'));

  const rowHtml = renderToStaticMarkup(
    createElement(ConversationRow, {
      conversation: groupConv,
      partners,
      preview: { text: 'Hi', timestamp: '2026-12-11T10:00:00Z' },
      runningSummary: null,
      attention: { isThinking: false, pendingPermissionCount: 0, unreadCount: 0 },
      selected: false,
      pinned: false,
      onSelect: () => undefined,
      onTogglePin: () => undefined,
      onMarkRead: () => undefined,
    }),
  );
  assert.ok(rowHtml.includes('data-testid="group-avatar-collage"'));

  const headerHtml = renderToStaticMarkup(createElement(ConversationHeaderBar, { conversation: groupConv }));
  assert.ok(headerHtml.includes('data-testid="conversation-header-bar"'));

  const msg: ChatMessageRecord = {
    id: 'msg-1',
    rowId: 1,
    streamSeq: 1,
    conversationId: groupConv.id,
    threadId: null,
    senderKind: 'partner',
    senderId: 'lead-code',
    content: 'Implemented avatar slice.',
    mentions: [],
    createdAt: '2026-12-11T10:00:00Z',
  };
  const bubbleHtml = renderToStaticMarkup(
    createElement(MessageBubble, { message: msg, conversationId: groupConv.id, threadId: null, senderLabel: 'Lead Code' }),
  );
  assert.ok(bubbleHtml.includes('mbot-entity-avatar'));
  assert.equal(bubbleHtml.includes('mbot://'), false);
});

test('7. CSS token parity (light & dark), zero backdrop-filter blur, <=500L/<=50L/CC<=10 AST, and D7 cleanliness hold', async () => {
  const { AVATAR_HUES } = await import('../src/features/avatar/avatarValue.ts');
  const tokensCss = readSrc('styles/tokens.css');
  const avatarCss = readSrc('features/avatar/avatar.css');
  const uploaderCss = readSrc('features/avatar/avatarUploader.css');

  assert.equal(/backdrop-filter\s*:/i.test(avatarCss), false, 'avatar.css must not use backdrop-filter');
  assert.equal(/backdrop-filter\s*:/i.test(uploaderCss), false, 'avatarUploader.css must not use backdrop-filter');

  const darkStart = tokensCss.indexOf("[data-theme='dark']");
  assert.ok(darkStart > 0);
  const lightBlock = tokensCss.slice(0, darkStart);
  const darkBlock = tokensCss.slice(darkStart);

  for (const hue of AVATAR_HUES) {
    assert.ok(lightBlock.includes(`--mbot-avatar-${hue}-bg:`), `Missing light bg token for ${hue}`);
    assert.ok(lightBlock.includes(`--mbot-avatar-${hue}-fg:`), `Missing light fg token for ${hue}`);
    assert.ok(darkBlock.includes(`--mbot-avatar-${hue}-bg:`), `Missing dark bg token for ${hue}`);
    assert.ok(darkBlock.includes(`--mbot-avatar-${hue}-fg:`), `Missing dark fg token for ${hue}`);
  }

  const varRefs = new Set<string>();
  for (const cssText of [avatarCss, uploaderCss]) {
    for (const match of cssText.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(?:,|\))/gi)) {
      varRefs.add(match[1]);
    }
  }
  for (const token of varRefs) {
    assert.ok(tokensCss.includes(`${token}:`), `avatar.css var(${token}) missing in tokens.css`);
    if (
      token.startsWith('--mbot-avatar-') ||
      token.startsWith('--bg-') ||
      token.startsWith('--text-') ||
      token.startsWith('--border-') ||
      token.startsWith('--status-') ||
      token.startsWith('--overlay-') ||
      token.startsWith('--focus-')
    ) {
      assert.ok(lightBlock.includes(`${token}:`), `avatar.css var(${token}) missing in light theme`);
      assert.ok(darkBlock.includes(`${token}:`), `avatar.css var(${token}) missing in dark theme`);
    }
  }

  const ownedFiles = [
    'types/media.ts',
    'api/mediaClient.ts',
    'features/avatar/avatarValue.ts',
    'features/avatar/mediaAvatarCache.ts',
    'features/avatar/builtinAvatarIcons.tsx',
    'features/avatar/EntityAvatar.tsx',
    'features/avatar/GroupAvatar.tsx',
    'features/avatar/avatarCropModel.ts',
    'features/avatar/avatarImageProcessor.ts',
    'features/avatar/AvatarCropCanvas.tsx',
    'features/avatar/AvatarPickerDialog.tsx',
    'features/avatar/avatar.css',
    'features/avatar/avatarUploader.css',
    'features/avatar/index.ts',
    'features/partners/partnerEditorModel.ts',
    'features/partners/PartnerProfileSubpages.tsx',
    'features/partners/CreatePartnerDialog.tsx',
    'features/partners/PartnerSettingsPanel.tsx',
    'features/partners/PartnerCard.tsx',
    'features/partners/PartnerRosterRail.tsx',
    'features/sidebar/PartnersRosterSection.tsx',
    'features/sidebar/ConversationRow.tsx',
    'features/chat/GroupSettingsDrawer.tsx',
    'features/chat/ConversationHeaderBadges.tsx',
    'features/chat/ConversationHeaderBar.tsx',
    'features/chat/MessageBubble.tsx',
    'features/chat/ActiveTurnTrajectory.tsx',
    'features/chat/GroupMemberPicker.tsx',
  ];

  const isFnNode = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
  const countCc = (fnNode: ts.Node): number => {
    let cc = 1;
    const visit = (n: ts.Node): void => {
      if (n !== fnNode && isFnNode(n)) return;
      if (
        ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) ||
        ts.isForOfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) ||
        ts.isCaseClause(n) || ts.isConditionalExpression(n) || ts.isCatchClause(n)
      ) cc += 1;
      else if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      ) cc += 1;
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fnNode, visit);
    return cc;
  };

  const touchedExistingFns = new Set([
    'resolveDraftFlags', 'buildUpsertMetadata', 'ProfileBasicCard', 'CreatePartnerFormBody',
    'PartnerHomeHeader', 'PartnerCardHeader', 'PartnerRailRowMeta', 'CollapsedPartnerStrip',
    'ExpandedPartnerRow', 'ConversationLeadGlyph', 'GroupAvatarRow', 'GroupBasicSection',
    'JoinedMemberRow', 'useGroupDrawerActions', 'GroupSettingsContent', 'GroupSettingsDrawer',
    'ConversationHeaderAvatar', 'MemberAvatarChips', 'MessageHeaderRow', 'MessageBubble',
    'PartnerTurnAvatar', 'PartnerTurnHeader', 'PickerPartnerRow',
  ]);
  const readFnName = (n: ts.Node): string | null => {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text;
    return null;
  };
  for (const rel of ownedFiles) {
    const src = readSrc(rel);
    const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
    assert.ok(lines <= 500, `${rel} exceeds 500L (${lines}L)`);
    assert.equal(src.includes(['', 'Users', ''].join('/')), false, `${rel} contains absolute home path`);
    if (rel === 'features/chat/MessageBubble.tsx') {
      assert.ok(lines <= 490, `MessageBubble.tsx must remain <= 490L (got ${lines}L)`);
    }
    if (rel.endsWith('.css')) continue;

    const isNewModule = rel.startsWith('features/avatar/') || rel.startsWith('api/mediaClient') || rel.startsWith('types/media');
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.ES2022, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkFns = (node: ts.Node): void => {
      assert.equal(ts.isEnumDeclaration(node), false, `${rel} uses forbidden TypeScript enum`);
      const fnName = isFnNode(node) ? readFnName(node) : null;
      if (isFnNode(node) && (isNewModule || (fnName !== null && touchedExistingFns.has(fnName)))) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        const fnLen = end - start + 1;
        const cc = countCc(node);
        assert.ok(fnLen <= 50, `${rel}:${start} (${fnName ?? 'anon'}) exceeds 50L (${fnLen}L)`);
        assert.ok(cc <= 10, `${rel}:${start} (${fnName ?? 'anon'}) exceeds CC<=10 (CC=${cc})`);
      }
      ts.forEachChild(node, checkFns);
    };
    ts.forEachChild(sf, checkFns);
  }
});
