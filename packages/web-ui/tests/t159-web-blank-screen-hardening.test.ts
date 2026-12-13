/**
 * Purpose: Verification tests for Track T159 (A-110): 3-in-1 Web UI blank-screen elimination.
 * Context: Covers atomic dist/ promotion & N-1 retention, isolated verify outDir, static-ui-handler ENOENT/nosniff, WorkbenchErrorBoundary, and modulePreloadSelfHeal.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t159-web-blank-screen-hardening.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM, react, react-dom/server, typescript, ../../scripts/*, ../../packages/daemon-server/src/http/static-ui-handler.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createStaticUiHandler } from '../../daemon-server/src/http/static-ui-handler.ts';
import {
  SELF_HEAL_COOLDOWN_MS,
  SELF_HEAL_STORAGE_KEY,
  buildCacheBustUrl,
  installModulePreloadSelfHeal,
  triggerSelfHealReload,
  type StorageLike,
} from '../src/utils/modulePreloadSelfHeal.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_UI_ROOT, '..', '..');

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

const tempDirs: string[] = [];
function mkTempDir(prefix = 't159-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function countLines(content: string): number {
  if (!content) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
}

function invokeStaticHandler(
  handler: ReturnType<typeof createStaticUiHandler>,
  pathname: string,
  method = 'GET',
): { handled: boolean; statusCode: number; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {};
  let body = '';
  const res = {
    statusCode: 0,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
  } as unknown as http.ServerResponse;
  const req = { method, url: pathname } as http.IncomingMessage;
  const handled = handler(req, res, pathname);
  return { handled, statusCode: res.statusCode, headers, body };
}

describe('T159 Pillar 1: Atomic Web UI build & isolated verify outDir', () => {
  it('promotes dist.staging atomically, retains N-1 hashed assets, prunes N-2 stale assets, and cleans staging', async () => {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'build-web-ui-atomic.mjs');
    const scriptSrc = fs.readFileSync(scriptPath, 'utf8');
    assert.ok(countLines(scriptSrc) <= 140, `build-web-ui-atomic.mjs exceeded 140L (${countLines(scriptSrc)})`);

    const atomicMod = (await import(pathToFileURL(scriptPath).href)) as {
      extractReferencedAssets: (html: string) => Set<string>;
      promoteStagingBuild: (opts: { stagingDir: string; distDir: string }) => { retained: string[]; pruned: string[] };
    };

    const root = mkTempDir('t159-atomic-');
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'dist.staging');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(stagingDir, 'assets'), { recursive: true });

    // Simulate N-2 stale asset + N-1 active dist
    fs.writeFileSync(path.join(distDir, 'assets', 'index-OLD22222.js'), 'stale-n-2');
    fs.writeFileSync(path.join(distDir, 'assets', 'index-PREV1111.js'), 'active-n-1-js');
    fs.writeFileSync(path.join(distDir, 'assets', 'index-PREV1111.css'), 'active-n-1-css');
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-PREV1111.css"></head><body><script type="module" src="/assets/index-PREV1111.js"></script></body></html>',
    );

    // Build N into dist.staging
    fs.writeFileSync(path.join(stagingDir, 'assets', 'index-NEXT3333.js'), 'next-n-js');
    fs.writeFileSync(path.join(stagingDir, 'assets', 'index-NEXT3333.css'), 'next-n-css');
    fs.writeFileSync(path.join(stagingDir, 'favicon.ico'), 'ico-bytes');
    fs.writeFileSync(
      path.join(stagingDir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-NEXT3333.css"></head><body><script type="module" src="/assets/index-NEXT3333.js"></script></body></html>',
    );

    const refs = atomicMod.extractReferencedAssets(fs.readFileSync(path.join(stagingDir, 'index.html'), 'utf8'));
    assert.deepEqual([...refs].sort(), ['index-NEXT3333.css', 'index-NEXT3333.js']);

    const res = atomicMod.promoteStagingBuild({ stagingDir, distDir });
    assert.deepEqual(res.pruned, ['index-OLD22222.js']);
    assert.equal(fs.existsSync(stagingDir), false, 'dist.staging must be cleaned up');
    assert.equal(fs.existsSync(path.join(distDir, 'assets', 'index-OLD22222.js')), false, 'N-2 asset must be pruned');
    assert.equal(fs.existsSync(path.join(distDir, 'assets', 'index-PREV1111.js')), true, 'N-1 JS asset must be retained');
    assert.equal(fs.existsSync(path.join(distDir, 'assets', 'index-PREV1111.css')), true, 'N-1 CSS asset must be retained');
    assert.equal(fs.existsSync(path.join(distDir, 'assets', 'index-NEXT3333.js')), true, 'N JS asset must exist');
    assert.equal(fs.existsSync(path.join(distDir, 'assets', 'index-NEXT3333.css')), true, 'N CSS asset must exist');
    assert.equal(fs.readFileSync(path.join(distDir, 'favicon.ico'), 'utf8'), 'ico-bytes');
    assert.match(fs.readFileSync(path.join(distDir, 'index.html'), 'utf8'), /index-NEXT3333\.js/);
    assert.equal(
      fs.readdirSync(distDir).some((f) => f.includes('.tmp-')),
      false,
      'no temp files may remain in dist/',
    );
  });

  it('wires verify-all.mjs web-ui:build:vite to isolated .vite-verify-dist and gitignores staging/verify dirs', async () => {
    const verifyMod = (await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'verify-all.mjs')).href)) as {
      buildVerifyPlan: (opts?: { repoRoot?: string; listTests?: (dir: string) => string[] }) => {
        stage1: Array<{ id: string; args: string[] }>;
      };
    };
    const plan = verifyMod.buildVerifyPlan({ repoRoot: REPO_ROOT, listTests: () => ['tests/a.test.ts'] });
    const viteStep = plan.stage1.find((s) => s.id === 'web-ui:build:vite');
    assert.ok(viteStep, 'web-ui:build:vite step id must stay intact for t102');
    assert.deepEqual(viteStep.args.slice(1), ['build', '--outDir', '.vite-verify-dist']);

    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\.vite-verify-dist$/m);
    assert.match(gitignore, /^dist\.staging$/m);

    const webUiPkg = JSON.parse(fs.readFileSync(path.join(WEB_UI_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.equal(webUiPkg.scripts?.build, 'tsc --noEmit && node ../../scripts/build-web-ui-atomic.mjs');
  });
});

describe('T159 Pillar 1b: static-ui-handler ENOENT race, nosniff, and /assets/* 404 hardening', () => {
  it('sets X-Content-Type-Options: nosniff, never falls back missing /assets/* to HTML, and handles ENOENT cleanly', () => {
    const tmpDist = mkTempDir('t159-static-');
    fs.mkdirSync(path.join(tmpDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><html><body>OK</body></html>');
    const assetFile = path.join(tmpDist, 'assets', 'chunk-AaBb1234.js');
    fs.writeFileSync(assetFile, 'export const ok = 1;');

    const handler = createStaticUiHandler(tmpDist);
    const htmlRes = invokeStaticHandler(handler, '/');
    assert.equal(htmlRes.handled, true);
    assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');

    const assetRes = invokeStaticHandler(handler, '/assets/chunk-AaBb1234.js');
    assert.equal(assetRes.handled, true);
    assert.equal(assetRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(assetRes.headers['cache-control'], 'public, max-age=31536000, immutable');

    for (const missingAsset of ['/assets/missing-1234abcd.js', '/assets/no-ext-chunk', '/assets', '/assets/']) {
      const missRes = invokeStaticHandler(handler, missingAsset);
      assert.equal(missRes.handled, false, `${missingAsset} must return 404 (false), never SPA HTML`);
    }

    // Simulate transient ENOENT race between statSync and readFileSync
    const origReadFileSync = fs.readFileSync;
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((
      target: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (target === assetFile) {
        const err = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        throw err;
      }
      return (origReadFileSync as (...a: unknown[]) => Buffer).apply(fs, [target, ...rest]);
    }) as typeof fs.readFileSync;
    try {
      const raceRes = invokeStaticHandler(handler, '/assets/chunk-AaBb1234.js');
      assert.equal(raceRes.handled, false, 'transient ENOENT must return false cleanly without throwing');
    } finally {
      (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = origReadFileSync;
    }
  });
});

describe('T159 Pillar 2: Dual-layer WorkbenchErrorBoundary & clean CSS', () => {
  it('renders solid recovery card with retry/reload actions and resets on retry or resetKey change', async () => {
    ensureTsxHooks();
    const { WorkbenchErrorBoundary, formatBoundaryErrorSummary } = (await import(
      pathToFileURL(path.join(WEB_UI_ROOT, 'src/components/ui/WorkbenchErrorBoundary.tsx')).href
    )) as typeof import('../src/components/ui/WorkbenchErrorBoundary.tsx');

    assert.equal(formatBoundaryErrorSummary(new TypeError('Cannot read properties')), 'TypeError: Cannot read properties');
    assert.deepEqual(WorkbenchErrorBoundary.getDerivedStateFromError(new Error('boom')), {
      error: new Error('boom'),
    });

    const healthyHtml = renderToStaticMarkup(
      createElement(
        WorkbenchErrorBoundary,
        { scope: 'workspace', resetKey: 'chat:c1' },
        createElement('div', { className: 'ok-pane' }, 'Healthy'),
      ),
    );
    assert.match(healthyHtml, /Healthy/);

    let resetCalled = 0;
    const instance = new WorkbenchErrorBoundary({
      scope: 'workspace',
      resetKey: 'chat:c1',
      onReset: () => {
        resetCalled += 1;
      },
      children: createElement('div', null, 'Recovered'),
    });
    const setStateCalls: Array<Partial<{ error: Error | null }>> = [];
    instance.setState = ((partial: Partial<{ error: Error | null }>) => {
      setStateCalls.push(partial);
      instance.state = { ...instance.state, ...partial };
    }) as typeof instance.setState;

    instance.state = { error: new Error('virtualizer exploded') };
    const fallbackHtml = renderToStaticMarkup(instance.render() as React.ReactElement);
    assert.match(fallbackHtml, /data-scope="workspace"/);
    assert.match(fallbackHtml, /Error: virtualizer exploded/);
    assert.match(fallbackHtml, /重试渲染/);
    assert.match(fallbackHtml, /刷新页面/);

    // Switching conversation/nav resetKey automatically clears error
    instance.componentDidUpdate({
      scope: 'workspace',
      resetKey: 'chat:c0',
      children: null,
    });
    assert.equal(instance.state.error, null);
    assert.equal(setStateCalls.length, 1);

    // Retry button resets state and calls onReset
    instance.state = { error: new Error('again') };
    (instance as unknown as { handleRetry: () => void }).handleRetry();
    assert.equal(instance.state.error, null);
    assert.equal(resetCalled, 1);

    const cssSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/components/ui/errorBoundary.css'), 'utf8');
    assert.doesNotMatch(cssSrc, /backdrop-filter/i);
    assert.match(cssSrc, /var\(--bg-elevated/);

    const uiIndex = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/components/ui/index.ts'), 'utf8');
    assert.match(uiIndex, /WorkbenchErrorBoundary/);

    const mainSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/main.tsx'), 'utf8');
    assert.match(mainSrc, /<WorkbenchErrorBoundary scope="root">\s*<RemoteLoginGate>\s*<App \/>\s*<\/RemoteLoginGate>\s*<\/WorkbenchErrorBoundary>/);
    assert.match(mainSrc, /rootEl\.dataset\.mbotMounted\s*=\s*'true'/);

    const appSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/App.tsx'), 'utf8');
    assert.ok(countLines(appSrc) <= 460, `App.tsx exceeded 460L (${countLines(appSrc)})`);
    assert.match(appSrc, /workspaceResetKey\s*=\s*`\$\{s\.activeNav\}:\$\{s\.activeConversationId \?\? 'home'\}`/);
    assert.match(appSrc, /<WorkbenchErrorBoundary scope="workspace" resetKey=\{workspaceResetKey\}>\s*<ChatWorkspace/);
    assert.match(appSrc, /<WorkbenchErrorBoundary scope="workspace" resetKey=\{workspaceResetKey\}>\s*<FullscreenSettingsLayer/);
  });
});

describe('T159 Pillar 3: modulePreloadSelfHeal cooldown, private-mode storage safety, and BFCache', () => {
  it('enforces single reload per 15s cooldown, ignores icon errors, handles private storage throws, and detects empty BFCache', () => {
    const store = new Map<string, string>();
    const storage: StorageLike = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v); },
    };

    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeWin = {
      location: { href: 'https://mbot.local/chat/c1?foo=1' },
      sessionStorage: storage,
      addEventListener(type: string, fn: (ev: Event) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(fn);
      },
      removeEventListener(type: string, fn: (ev: Event) => void) {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as EventTarget & { location: { href: string } };

    let rootChildrenCount = 0;
    const fakeDoc = {
      getElementById: (id: string) => (id === 'root' ? { children: { length: rootChildrenCount } } : null),
    };

    let nowMs = 100_000;
    const reloads: string[] = [];
    const cleanup = installModulePreloadSelfHeal({
      targetWindow: fakeWin,
      targetDocument: fakeDoc,
      storage,
      now: () => nowMs,
      replaceUrl: (next) => { reloads.push(next); },
    });

    try {
      // 1. vite:preloadError triggers first reload
      let prevented = false;
      for (const fn of listeners.get('vite:preloadError') ?? []) {
        fn({ preventDefault() { prevented = true; } } as unknown as Event);
      }
      assert.equal(prevented, true);
      assert.equal(reloads.length, 1);
      assert.match(reloads[0], /_mbot_heal=100000/);
      assert.equal(store.get(SELF_HEAL_STORAGE_KEY), '100000');

      // 2. Within 15s cooldown, subsequent script/pageshow errors are suppressed
      nowMs += 5_000;
      for (const fn of listeners.get('error') ?? []) {
        fn({ target: { tagName: 'SCRIPT', src: '/assets/index-abc.js' } } as unknown as Event);
      }
      assert.equal(reloads.length, 1);

      // 3. Non-critical link[rel=icon] error never triggers reload even after cooldown
      nowMs += SELF_HEAL_COOLDOWN_MS + 1;
      for (const fn of listeners.get('error') ?? []) {
        fn({ target: { tagName: 'LINK', rel: 'icon', href: '/favicon.ico' } } as unknown as Event);
      }
      assert.equal(reloads.length, 1);

      // 4. BFCache wake with non-empty #root does NOT reload
      rootChildrenCount = 1;
      for (const fn of listeners.get('pageshow') ?? []) {
        fn({ persisted: true } as unknown as Event);
      }
      assert.equal(reloads.length, 1);

      // 5. BFCache wake with empty #root AFTER cooldown DOES reload
      rootChildrenCount = 0;
      for (const fn of listeners.get('pageshow') ?? []) {
        fn({ persisted: true } as unknown as Event);
      }
      assert.equal(reloads.length, 2);
    } finally {
      cleanup();
    }

    // 6. Private-mode storage throwing SecurityError falls back safely to URL param cooldown
    const throwingStorage: StorageLike = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
    };
    const privateReloads: string[] = [];
    const first = triggerSelfHealReload({
      targetWindow: { location: { href: 'https://mbot.local/' } } as unknown as EventTarget & { location: { href: string } },
      storage: throwingStorage,
      now: () => 200_000,
      replaceUrl: (next) => { privateReloads.push(next); },
    });
    assert.equal(first, true);
    assert.equal(privateReloads.length, 1);

    const secondWithinCooldown = triggerSelfHealReload({
      targetWindow: { location: { href: buildCacheBustUrl('https://mbot.local/', 200_000) } } as unknown as EventTarget & {
        location: { href: string };
      },
      storage: throwingStorage,
      now: () => 205_000,
      replaceUrl: (next) => { privateReloads.push(next); },
    });
    assert.equal(secondWithinCooldown, false);

    // 7. index.html contains inline fallback with mbot.bootSelfHeal.v1 and mbotMounted beacon check
    const indexHtml = fs.readFileSync(path.join(WEB_UI_ROOT, 'index.html'), 'utf8');
    assert.match(indexHtml, /mbot\.bootSelfHeal\.v1/);
    assert.match(indexHtml, /mbotMounted/);
  });
});
