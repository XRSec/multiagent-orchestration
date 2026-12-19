/**
 * Purpose: Bundle the E-382 search fixture with the real App and store.
 * Context: The browser suite uses the probe to inspect scoped history and drafts.
 * Exports/Usage: compileFixtureBundle writes to the caller's temporary directory.
 * Prerequisites: Node.js and the Web UI esbuild dependency.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

function fixtureImports(): string {
  const p = (rel: string) => JSON.stringify(path.join(WEB_UI_SRC, rel));
  return `
import ${p('styles/tokens.css')};
import ${p('styles/global.css')};
import ${p('styles/mobileShell.css')};
import ${p('features/chat/chat.css')};
import ${p('features/chat/chatSearch.css')};
import ${p('features/chat/conversationHeader.css')};
import ${p('features/composer/composer.css')};
import ${p('features/sidebar/sidebar.css')};
import ${p('features/threads-cards/threadsCards.css')};
import ${p('features/workspace-hub/workspaceHub.css')};
import { createRoot } from 'react-dom/client';
import { initUiI18n } from ${p('i18n/index.ts')};
import { App } from ${p('App.tsx')};
import { daemonStore } from ${p('store/daemonStore.ts')};
import { toScopeKey } from ${p('types/index.ts')};

`;
}

function buildFixtureEntrySource(): string {
  return `${fixtureImports()}
window.__SEARCH_PROBE__ = {
  selectConversation: (id) => daemonStore.selectConversation(id),
  openThread: (cid, tid) => daemonStore.openThread(cid, tid),
  setDraft: (cid, tid, text) => daemonStore.setDraft(cid, tid, text),
  getDraft: (cid, tid) => daemonStore.getState().draftsByScope[toScopeKey(cid, tid ?? null)] ?? '',
  setDaemonBaseUrl: (url) => daemonStore.setDaemonBaseUrl(url),
  getSnapshot: () => {
    const s = daemonStore.getState();
    return {
      activeNav: s.activeNav,
      activeConversationId: s.activeConversationId,
      activeThreadId: s.activeThreadId,
      daemonBaseUrl: s.daemonBaseUrl,
      connectionStatus: s.connectionStatus,
      convCount: s.conversations.length,
      loadedCount: s.activeConversationId ? (s.messagesByScope[toScopeKey(s.activeConversationId, s.activeThreadId)]?.length ?? 0) : 0,
    };
  },
  getHighlightCounts: () => {
    if (typeof CSS === 'undefined' || !CSS.highlights) return { all: 0, active: 0 };
    return {
      all: CSS.highlights.get('mbot-chat-search')?.size ?? 0,
      active: CSS.highlights.get('mbot-chat-search-active')?.size ?? 0,
    };
  },
  isMessageRevealedInStream: (msgId) => {
    const el = document.querySelector('[data-message-id="' + msgId + '"]');
    if (!el) return false;
    const stream = el.closest('.mbot-chat-stream');
    const er = el.getBoundingClientRect();
    if (er.width <= 0 || er.height <= 0) return false;
    if (!stream) return true;
    const sr = stream.getBoundingClientRect();
    return er.bottom > sr.top && er.top < sr.bottom;
  },
};

initUiI18n();
createRoot(document.getElementById('root')).render(<App />);
window.__MBOT_READY__ = true;
`;
}

export async function compileFixtureBundle(tempDir: string): Promise<{ html: string; js: string; css: string }> {
  const require = createRequire(import.meta.url);
  const esbuild = require(path.join(WEB_UI_ROOT, 'node_modules/esbuild/lib/main.js')) as {
    build: (opts: Record<string, unknown>) => Promise<void>;
    stop?: () => Promise<void>;
  };
  const entryPath = path.join(tempDir, 'entry.tsx');
  const outJs = path.join(tempDir, 'bundle.js');
  const outCss = path.join(tempDir, 'bundle.css');
  fs.writeFileSync(entryPath, buildFixtureEntrySource(), 'utf8');
  try {
    await esbuild.build({
      entryPoints: [entryPath], bundle: true, format: 'esm', jsx: 'automatic',
      outfile: outJs, nodePaths: [path.join(WEB_UI_ROOT, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"development"' },
    });
  } finally {
    await esbuild.stop?.();
  }
  const html = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<link rel="stylesheet" href="/bundle.css" /></head><body><div id="root"></div>',
    '<script>localStorage.setItem("mbot.daemonBaseUrl", window.location.origin);</script>',
    '<script type="module" src="/bundle.js"></script></body></html>',
  ].join('');
  return { html, js: fs.readFileSync(outJs, 'utf8'), css: fs.readFileSync(outCss, 'utf8') };
}
