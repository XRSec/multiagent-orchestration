/**
 * Purpose: Unit, TSX render, and hygiene tests for Track T123 Cmd+K FTS5 search client & Paseo Archived tab (#13053).
 * Context: Executes directly under Node >= 22.18 `node --test` (with registerHooks for .tsx) and `node --import tsx --test`.
 * Exports/Usage: Executed via `node --test tests/t123-cmdk-fts-search-and-archived-tab.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { hasNonEmptySearchQuery, searchDaemon, type SearchHit } from '../src/api/searchClient.ts';
import { daemonStore } from '../src/store/daemonStore.ts';
import type { ConversationRecord, RegisteredPartnerRecord } from '../src/types/index.ts';
import { buildCommandPaletteEntries } from '../src/features/sidebar/sidebarShortcutsModel.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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

function makePartner(id: string, name: string): RegisteredPartnerRecord {
  return {
    partnerId: id, name, description: `${name} desc`, defaultHarness: 'agy', modelTier: 'flash',
    allowedTools: ['read'], skills: [], mcpServers: [], runtimeEpochSha256: 'sha', updatedAt: '2026-12-12T00:00:00.000Z',
  };
}

function makeConversation(
  id: string,
  title: string,
  opts: { updatedAt: string; archivedAt?: string | null; trashedAt?: string | null; cwd?: string },
): ConversationRecord {
  return {
    id, kind: 'group', title, replyMode: 'all', cwd: opts.cwd ?? '/workspace/mbot', keepAlive: true,
    members: [{ conversationId: id, partnerId: 'p-arch', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: opts.updatedAt,
    archivedAt: opts.archivedAt ?? null, trashedAt: opts.trashedAt ?? null,
  };
}

describe('T123 searchClient', () => {
  it('short-circuits empty and punctuation-only queries with zero fetch calls', async () => {
    assert.equal(hasNonEmptySearchQuery(''), false);
    assert.equal(hasNonEmptySearchQuery('   ---   !! '), false);
    assert.equal(hasNonEmptySearchQuery('café'), true);
    assert.equal(hasNonEmptySearchQuery('中文'), true);

    let fetchCount = 0;
    const mockFetch = (async () => {
      fetchCount += 1;
      throw new Error('should not be called');
    }) as unknown as typeof globalThis.fetch;

    const res = await searchDaemon({ baseUrl: 'http://127.0.0.1:4321', query: '  ... ', fetchImpl: mockFetch });
    assert.deepEqual(res, { query: '  ... ', hits: [], tookMs: 0 });
    assert.equal(fetchCount, 0);
  });

  it('calls GET /api/search with query params and AbortSignal and unwraps hits', async () => {
    let seenUrl = '';
    const controller = new AbortController();
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      assert.equal(init?.signal, controller.signal);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            query: 'fts5',
            tookMs: 2.5,
            hits: [{ kind: 'message', id: 'm1', conversationId: 'c1', title: 'Alpha', snippet: 'FTS5 match', updatedAt: '2026-12-12T00:00:00.000Z', routePath: '/chat/c1' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof globalThis.fetch;

    const data = await searchDaemon({ baseUrl: 'http://127.0.0.1:4321/', query: 'fts5', scope: 'messages', limit: 15, signal: controller.signal, fetchImpl: mockFetch });
    assert.match(seenUrl, /^http:\/\/127\.0\.0\.1:4321\/api\/search\?/);
    assert.match(seenUrl, /q=fts5/);
    assert.match(seenUrl, /scope=messages/);
    assert.equal(data.hits.length, 1);
    assert.equal(data.hits[0]?.routePath, '/chat/c1');
  });
});

describe('T123 CommandPalette helpers, Archived tab & SSR render', () => {
  it('merges and deduplicates remote FTS5 hits while respecting > and @ prefixes', async () => {
    ensureTsxHooks();
    const { mergePaletteWithSearchHits, stripPaletteSearchPrefix } = await import('../src/features/sidebar/commandPaletteHelpers.tsx');
    assert.deepEqual(stripPaletteSearchPrefix('> black'), { mode: 'actions', query: 'black' });
    assert.deepEqual(stripPaletteSearchPrefix('@ arch'), { mode: 'partners', query: 'arch' });
    assert.deepEqual(stripPaletteSearchPrefix('# alpha'), { mode: 'conversations', query: 'alpha' });

    const convs = [makeConversation('c-1', 'Alpha Team', { updatedAt: '2026-12-12T00:00:00.000Z' })];
    const local = buildCommandPaletteEntries({ conversations: convs, partners: [makePartner('p-arch', '架构师')], activeConversationId: 'c-1' });
    const remoteHits: SearchHit[] = [
      { kind: 'conversation', id: 'c-1', conversationId: 'c-1', title: 'Alpha Team', snippet: '/workspace/mbot', updatedAt: '2026-12-12T00:00:00.000Z', routePath: '/chat/c-1' },
      { kind: 'message', id: 'm-9', conversationId: 'c-1', title: 'Alpha Team', snippet: 'Matched message body', updatedAt: '2026-12-12T00:01:00.000Z', routePath: '/chat/c-1' },
      { kind: 'affair', id: 'a-73', conversationId: 'c-1', title: 'A-73 Search', snippet: 'Cmd+K FTS5', updatedAt: '2026-12-12T00:02:00.000Z', routePath: '/chat/c-1' },
    ];

    const merged = mergePaletteWithSearchHits(local, remoteHits, 'Search');
    assert.equal(merged.filter((e) => e.conversationId === 'c-1' && e.section === 'conversations').length, 1);
    assert.ok(merged.some((e) => e.section === 'messages' && e.id === 'search:message:m-9'));
    assert.ok(merged.some((e) => e.section === 'blackboard' && e.id === 'search:affair:a-73'));

    const actionMode = mergePaletteWithSearchHits(local, remoteHits, '> Search');
    assert.equal(actionMode.some((e) => e.section === 'messages'), false);
  });

  it('filters archived conversations with accent folding and restores via daemonStore', async () => {
    ensureTsxHooks();
    const { filterArchivedConversations, restoreArchivedConversation } = await import('../src/features/sidebar/commandPaletteArchived.tsx');
    const partners = [makePartner('p-arch', '架构师')];
    const conversations = [
      makeConversation('c-act', 'Active Chat', { updatedAt: '2026-12-12T10:00:00.000Z' }),
      makeConversation('c-arch-1', 'Café Retrospective', { updatedAt: '2026-12-10T10:00:00.000Z', archivedAt: '2026-12-11T10:00:00.000Z' }),
      makeConversation('c-arch-2', 'Older Archive', { updatedAt: '2026-12-09T10:00:00.000Z', archivedAt: '2026-12-09T12:00:00.000Z' }),
      makeConversation('c-trash', 'Trashed', { updatedAt: '2026-12-12T11:00:00.000Z', archivedAt: '2026-12-12T11:00:00.000Z', trashedAt: '2026-12-12T11:05:00.000Z' }),
    ];

    const allArch = filterArchivedConversations(conversations, '', partners);
    assert.deepEqual(allArch.map((c) => c.id), ['c-arch-1', 'c-arch-2']);
    assert.deepEqual(filterArchivedConversations(conversations, 'cafe', partners).map((c) => c.id), ['c-arch-1']);

    const origSetArchived = daemonStore.setConversationArchived;
    const calls: Array<{ id: string; archived: boolean }> = [];
    (daemonStore as { setConversationArchived: typeof origSetArchived }).setConversationArchived = async (id, archived) => {
      calls.push({ id, archived });
      return null;
    };
    try {
      const ok = await restoreArchivedConversation('c-arch-1', false);
      assert.equal(ok, true);
      assert.deepEqual(calls, [{ id: 'c-arch-1', archived: false }]);
    } finally {
      (daemonStore as { setConversationArchived: typeof origSetArchived }).setConversationArchived = origSetArchived;
    }
  });

  it('renders CommandPaletteDialog with 全部/归档 tabs and CommandPaletteArchivedList actions', async () => {
    ensureTsxHooks();
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { CommandPaletteDialog } = await import('../src/features/sidebar/CommandPaletteDialog.tsx');
    const { CommandPaletteArchivedList } = await import('../src/features/sidebar/commandPaletteArchived.tsx');

    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { activeElement: null };
    try {
      const dialogHtml = renderToStaticMarkup(React.createElement(CommandPaletteDialog, { open: true, onClose: () => {} }));
      assert.match(dialogHtml, /data-testid="command-palette-dialog"/);
      assert.match(dialogHtml, /data-testid="cmdk-tab-all"/);
      assert.match(dialogHtml, /data-testid="cmdk-tab-archived"/);

      const archHtml = renderToStaticMarkup(
        React.createElement(CommandPaletteArchivedList, {
          listRef: { current: null },
          conversations: [makeConversation('c-a1', 'Archived Alpha', { updatedAt: '2026-12-10T00:00:00.000Z', archivedAt: '2026-12-11T00:00:00.000Z' })],
          partners: [makePartner('p-arch', '架构师')],
          activeIndex: 0, busyId: null, hasQuery: false,
          onHover: () => {}, onView: () => {}, onRestore: () => {},
        }),
      );
      assert.match(archHtml, /data-testid="cmdk-archived-view-c-a1"/);
      assert.match(archHtml, /data-testid="cmdk-archived-restore-c-a1"/);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('adheres to line-count budgets for all T123 web-ui source files', () => {
    const targets: ReadonlyArray<[string, number]> = [
      ['src/api/searchClient.ts', 100],
      ['src/features/sidebar/CommandPaletteDialog.tsx', 450],
      ['src/features/sidebar/commandPaletteHelpers.tsx', 380],
      ['src/features/sidebar/commandPaletteArchived.tsx', 180],
    ];
    for (const [rel, max] of targets) {
      const lines = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8').split('\n').length;
      assert.ok(lines <= max, `${rel} exceeded ${max} lines (${lines})`);
    }
  });
});
