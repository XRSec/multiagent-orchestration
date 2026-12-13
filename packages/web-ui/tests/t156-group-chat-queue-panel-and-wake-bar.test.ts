/**
 * Purpose: Unit, SSR, CSS hygiene, and AST complexity tests for Track T156 (group queue panel & GroupWakeBar dedup).
 * Context: Runs directly under Node >= 22.18 type stripping with registerHooks and zero localhost socket binding.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/t156-group-chat-queue-panel-and-wake-bar.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { daemonStore } from '../src/store/daemonStore.ts';
import type {
  ConversationQueueItem,
  ConversationRecord,
  GroupWakeRecord,
  RegisteredPartnerRecord,
} from '../src/types/index.ts';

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

function makeConversation(
  id: string,
  kind: 'dm' | 'group',
  memberIds: string[],
  dedicatedPartnerId?: string | null,
): ConversationRecord {
  return {
    id,
    kind,
    title: `Conv ${id}`,
    replyMode: kind === 'group' ? 'mentioned' : 'all',
    cwd: '/repo',
    keepAlive: true,
    dedicatedPartnerId: dedicatedPartnerId ?? null,
    members: memberIds.map((partnerId, idx) => ({
      conversationId: id,
      partnerId,
      harness: 'agy',
      role: idx === 0 ? 'lead' : 'specialist',
      position: idx,
      lastSeenSeq: 0,
    })),
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

function makePartner(partnerId: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId,
    name,
    description: `${name} desc`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: [],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: 'sha',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

function makeQueueItem(overrides: Partial<ConversationQueueItem> & { messageId: string; recipientId: string }): ConversationQueueItem {
  return {
    conversationId: 'conv-group',
    threadId: null,
    senderId: 'user',
    text: 'Queued follow-up',
    deliveryMode: 'queue',
    position: 0,
    createdAt: '2026-12-13T10:00:00.000Z',
    updatedAt: '2026-12-13T10:00:00.000Z',
    ...overrides,
  };
}

function makeWake(overrides: Partial<GroupWakeRecord> & { partnerId: string }): GroupWakeRecord {
  return {
    conversationId: 'conv-group',
    threadId: null,
    latestUserMessageId: 'u-1',
    count: 1,
    latestContentPreview: 'Sync peer architecture findings across the blackboard',
    updatedAt: '2026-12-13T10:01:00.000Z',
    ...overrides,
  };
}

type StreamListener = (event: MessageEvent<string>) => void;

class MockSseSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private readonly listeners = new Map<string, StreamListener[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: StreamListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  close(): void {
    this.readyState = 2;
  }
}

function createStoreMockFetch(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
): typeof globalThis.fetch {
  const jsonOk = (data: unknown) =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  return async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/health') return jsonOk({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: partners.length });
    if (pathname === '/api/partners') return jsonOk(partners);
    if (pathname === '/api/conversations') return jsonOk(convs);
    if (pathname === '/api/permissions/pending' || pathname === '/api/routines' || pathname === '/api/smart-routes') return jsonOk([]);
    if (pathname === '/api/imports/scan') return jsonOk({ candidates: [] });
    if (pathname === '/api/models') return jsonOk({ models: [] });
    if (pathname === '/api/engines/status') return jsonOk({ engines: [] });
    if (pathname === '/api/settings') return jsonOk({});
    if (pathname.endsWith('/messages')) return jsonOk({ messages: [], hasMore: false });
    if (pathname.endsWith('/queue')) return jsonOk({ items: [] });
    if (pathname.endsWith('/group-wake')) return jsonOk({ wakes: [] });
    if (pathname.endsWith('/managed-harnesses')) return jsonOk({ runs: [] });
    if (pathname.endsWith('/workflow')) return jsonOk({ workflow: null });
    if (pathname.endsWith('/threads') || pathname.endsWith('/handoffs')) return jsonOk([]);
    const convMatch = /^\/api\/conversations\/([^/]+)$/.exec(pathname);
    if (convMatch) {
      const found = convs.find((c) => c.id === decodeURIComponent(convMatch[1]));
      if (found) return jsonOk({ ...found, pendingPermissions: [], activeTurns: [] });
    }
    return jsonOk({});
  };
}

async function mountMockDaemonStore(
  convs: ConversationRecord[],
  partners: RegisteredPartnerRecord[],
  cleanup: (fn: () => void) => void,
): Promise<MockSseSource> {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
  let capturedSse: MockSseSource | null = null;
  cleanup(() => {
    daemonStore.disconnectSse();
    globalThis.fetch = origFetch;
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
  });
  globalThis.fetch = createStoreMockFetch(convs, partners);
  (globalThis as { EventSource?: unknown }).EventSource = class extends MockSseSource {
    constructor(url: string) {
      super(url);
      capturedSse = this;
    }
  };
  await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');
  assert.ok(capturedSse, 'Expected daemonStore bootstrap to instantiate mock EventSource');
  return capturedSse;
}

function computeCyclomaticComplexity(fnNode: ts.Node): number {
  let cc = 1;
  const visit = (node: ts.Node): void => {
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node)
    ) {
      cc += 1;
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      cc += 1;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fnNode, visit);
  return cc;
}

test('shouldShowComposerQueuePanel enables queue tray for both DM and multi-member group chats when itemCount > 0', async () => {
  ensureTsxHooks();
  const { isQueueItemPreviewExpandable, shouldShowComposerQueuePanel } = await import('../src/features/composer/ComposerQueuePanel.tsx');

  const convGroup = makeConversation('conv-group', 'group', ['alpha', 'beta']);
  const convDm = makeConversation('conv-dm', 'dm', ['alpha']);
  const convDedicated = makeConversation('conv-dedicated', 'group', ['alpha'], 'alpha');

  assert.equal(shouldShowComposerQueuePanel(convGroup, 1), true);
  assert.equal(shouldShowComposerQueuePanel(convGroup, 3), true);
  assert.equal(shouldShowComposerQueuePanel(convGroup, 0), false);

  assert.equal(shouldShowComposerQueuePanel(convDm, 1), true);
  assert.equal(shouldShowComposerQueuePanel(convDm, 0), false);

  assert.equal(shouldShowComposerQueuePanel(convDedicated, 2), true);
  assert.equal(shouldShowComposerQueuePanel(null, 1), true);
  assert.equal(shouldShowComposerQueuePanel(undefined, 0), false);

  assert.equal(isQueueItemPreviewExpandable('Short prompt'), false);
  assert.equal(isQueueItemPreviewExpandable('   '), false);
  assert.equal(isQueueItemPreviewExpandable('Line 1\nLine 2'), true);
  assert.equal(isQueueItemPreviewExpandable('a'.repeat(85)), true);
});

test('filterDeduplicatedGroupWakes removes wakes covered by queuedItemsByScope and preserves peer wakes', async () => {
  ensureTsxHooks();
  const { filterDeduplicatedGroupWakes } = await import('../src/features/composer/GroupWakeBar.tsx');

  const wAlpha = makeWake({ partnerId: 'alpha', count: 2, latestContentPreview: 'Alpha queued overlap' });
  const wBeta = makeWake({ partnerId: 'beta', count: 1, latestContentPreview: 'Beta blackboard wake' });
  const wGamma = makeWake({ partnerId: 'gamma', count: 3, latestContentPreview: 'Gamma peer wake' });

  const queued = [
    makeQueueItem({ messageId: 'q-1', recipientId: 'alpha', text: 'Task for alpha' }),
    makeQueueItem({ messageId: 'q-2', recipientId: 'alpha', text: 'Second task for alpha' }),
  ];

  assert.deepEqual(filterDeduplicatedGroupWakes([], queued), []);
  assert.deepEqual(filterDeduplicatedGroupWakes([wAlpha, wBeta], []).map((w) => w.partnerId), ['alpha', 'beta']);
  assert.deepEqual(
    filterDeduplicatedGroupWakes([wAlpha, wBeta, wGamma], queued).map((w) => w.partnerId),
    ['beta', 'gamma'],
  );
});

test('Group chat SSR renders full ComposerQueuePanel with partner badges/actions and deduplicated GroupWakeBar with preview toggle', async (t) => {
  ensureTsxHooks();
  const convGroup = makeConversation('conv-group', 'group', ['alpha', 'beta', 'gamma']);
  const partners = [
    makePartner('alpha', 'Architect Alpha'),
    makePartner('beta', 'Reviewer Beta'),
    makePartner('gamma', 'Builder Gamma'),
  ];
  const sse = await mountMockDaemonStore([convGroup], partners, (fn) => t.after(fn));

  sse.emit('queue_updated', {
    seq: 20,
    conversationId: 'conv-group',
    threadId: null,
    timestamp: '2026-12-13T10:02:00.000Z',
    payload: {
      type: 'queue_updated',
      conversationId: 'conv-group',
      threadId: null,
      items: [
        makeQueueItem({
          messageId: 'q-1',
          recipientId: 'alpha',
          position: 0,
          text: 'Line 1: review architecture\nLine 2: check full queue preview expand button',
        }),
        makeQueueItem({
          messageId: 'q-2',
          recipientId: 'alpha',
          position: 1,
          text: 'Follow up with @alpha',
        }),
      ],
    },
  });

  sse.emit('group_wake_updated', {
    seq: 21,
    conversationId: 'conv-group',
    threadId: null,
    timestamp: '2026-12-13T10:02:01.000Z',
    payload: {
      type: 'group_wake_updated',
      conversationId: 'conv-group',
      threadId: null,
      wakes: [
        makeWake({ partnerId: 'alpha', count: 2, latestContentPreview: 'Should be deduplicated' }),
        makeWake({ partnerId: 'beta', count: 1, latestContentPreview: 'Peer blackboard message awaiting sync' }),
        makeWake({ partnerId: 'gamma', count: 1, latestContentPreview: '   ' }),
      ],
    },
  });

  const [{ createElement }, { renderToStaticMarkup }, { ComposerQueuePanel }, { GroupWakeBar }] = await Promise.all([
    import('react'),
    import('react-dom/server'),
    import('../src/features/composer/ComposerQueuePanel.tsx'),
    import('../src/features/composer/GroupWakeBar.tsx'),
  ]);

  const queueHtml = renderToStaticMarkup(createElement(ComposerQueuePanel, { conversationId: 'conv-group', threadId: null }));
  assert.match(queueHtml, /data-testid="composer-queue-panel"/);
  assert.match(queueHtml, /待发送队列 · 2/);
  assert.match(queueHtml, /aria-label="收起待发送队列"/);
  assert.match(queueHtml, /data-testid="queue-item-partner-badge">@Architect Alpha/);
  assert.match(queueHtml, /data-testid="queue-item-expand-btn"/);
  assert.match(queueHtml, /aria-label="编辑排队消息"/);
  assert.match(queueHtml, /aria-label="上移排队消息"/);
  assert.match(queueHtml, /aria-label="下移排队消息"/);
  assert.match(queueHtml, /引导/);
  assert.match(queueHtml, /aria-label="删除排队消息"/);

  const wakeHtml = renderToStaticMarkup(createElement(GroupWakeBar, { conversationId: 'conv-group', threadId: null }));
  assert.match(wakeHtml, /data-testid="group-wake-bar"/);
  assert.equal(wakeHtml.includes('data-partner-id="alpha"'), false, 'alpha wake should be deduplicated against queuedItemsByScope');
  assert.match(wakeHtml, /data-partner-id="beta"/);
  assert.match(wakeHtml, /data-partner-id="gamma"/);
  assert.match(wakeHtml, /Reviewer Beta 有新消息待同步/);
  assert.match(wakeHtml, /data-testid="group-wake-preview-toggle"/);
  assert.match(wakeHtml, /展开预览/);
  assert.match(wakeHtml, /立即引导/);
  assert.match(wakeHtml, /取消/);
});

test('T156 owned files pass CSS hygiene, line ceiling (<=500L), function ceiling (<=50L), CC (<=10), and D7 path cleanliness', () => {
  const webRoot = path.resolve(import.meta.dirname, '..');
  const ownedCssFiles = [
    'src/features/composer/composerQueue.css',
    'src/features/composer/groupWakeBar.css',
  ];
  const ownedTsFiles = [
    'src/features/composer/ComposerQueuePanel.tsx',
    'src/features/composer/GroupWakeBar.tsx',
  ];

  for (const rel of ownedCssFiles) {
    const css = fs.readFileSync(path.join(webRoot, rel), 'utf8');
    assert.equal(/backdrop-filter/i.test(css), false, `${rel} must have zero backdrop-filter`);
    assert.equal(css.includes('/Users/'), false, `${rel} must not contain machine paths`);
    const lines = css.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);
  }

  for (const rel of ownedTsFiles) {
    const abs = path.join(webRoot, rel);
    const src = fs.readFileSync(abs, 'utf8');
    assert.equal(src.includes('/Users/'), false, `${rel} must not contain machine paths`);
    const lines = src.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeded 500 lines (${lines})`);

    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = end - start + 1;
        assert.ok(fnLines <= 50, `${rel}:${start + 1} function exceeded 50 lines (${fnLines})`);
        const cc = computeCyclomaticComplexity(node);
        assert.ok(cc <= 10, `${rel}:${start + 1} cyclomatic complexity exceeded 10 (${cc})`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
});
