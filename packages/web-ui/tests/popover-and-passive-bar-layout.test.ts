/**
 * Purpose: Regression tests for desktop UnifiedModelSelector body portaling and Passive Models responsive grid alignment.
 * Context: Guards against drawer/card popover clipping (PartnerModelSubpage) and staggered select inflation (SmartRoutes).
 * Exports/Usage: Run via `npm --prefix packages/web-ui run test`.
 * Prerequisites: Node >= 22.18.0, Chrome/Chromium for the browser geometry subtest, and web-ui esbuild.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { computeDesktopPopoverPosition } from '../src/features/model-selector/useAnchoredModelPopover.ts';

const testDir = dirname(fileURLToPath(import.meta.url));
const webUiRoot = resolve(testDir, '..');
const readSrc = (rel: string): string => readFileSync(resolve(webUiRoot, 'src', rel), 'utf8');

test('computeDesktopPopoverPosition right-aligns, clamps horizontally, and auto-flips vertically', () => {
  const inDrawer = computeDesktopPopoverPosition({
    anchorRect: { top: 136, bottom: 172, left: 1030, right: 1256 },
    popupWidth: 448,
    placement: 'bottom',
    align: 'right',
    viewportWidth: 1280,
    viewportHeight: 860,
  });
  assert.deepEqual(inDrawer, { left: 808, top: 180, bottom: 'auto', maxHeight: 672 });

  const clampedLeft = computeDesktopPopoverPosition({
    anchorRect: { top: 100, bottom: 132, left: -120, right: 40 },
    popupWidth: 448,
    placement: 'bottom',
    align: 'left',
    viewportWidth: 1280,
    viewportHeight: 860,
  });
  assert.equal(clampedLeft.left, 8);
  assert.equal(clampedLeft.top, 140);

  const flipUp = computeDesktopPopoverPosition({
    anchorRect: { top: 690, bottom: 724, left: 900, right: 1200 },
    popupWidth: 448,
    placement: 'bottom',
    align: 'right',
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(flipUp.top, 'auto');
  assert.equal(flipUp.bottom, 118); // 800 - 690 + 8
  assert.equal(flipUp.maxHeight, 674);

  const flipDown = computeDesktopPopoverPosition({
    anchorRect: { top: 60, bottom: 92, left: 800, right: 1100 },
    popupWidth: 448,
    placement: 'top',
    align: 'right',
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(flipDown.bottom, 'auto');
  assert.equal(flipDown.top, 100);
});

test('structural guards keep cards unclipped, drawer picker portaled/right-aligned, and passive bar responsive', () => {
  const partnerModelCss = readSrc('features/partners/partnerModel.css');
  const partnerModelTsx = readSrc('features/partners/PartnerModelSubpage.tsx');
  const selectorTsx = readSrc('features/model-selector/UnifiedModelSelector.tsx');
  const smartRoutesCss = readSrc('features/settings/smartRoutes.css');

  const cardBody = partnerModelCss.match(/\.mbot-pmodel-card\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(cardBody, /overflow\s*:\s*hidden/i);
  assert.match(partnerModelCss, /\.mbot-pmodel-card__head\s*\{[^}]*border-radius:/);
  assert.doesNotMatch(partnerModelCss, /\.mbot-pmodel-page\s+\.mbot-sr-passive-controls\s*\{/);

  assert.match(partnerModelTsx, /placement="bottom"\s+align="right"/);
  assert.match(selectorTsx, /props\.portal\s*\?\?\s*props\.portalAboveTrigger\s*\?\?\s*true/);

  assert.match(smartRoutesCss, /\.mbot-sr-partner-passive-bar\s*\{[^}]*container-type:\s*inline-size;/);
  assert.match(smartRoutesCss, /\.mbot-sr-passive-select\s*\{[^}]*width:\s*182px;/);
  assert.match(smartRoutesCss, /@container\s*\(max-width:\s*630px\)/);
  assert.match(smartRoutesCss, /@container\s*\(max-width:\s*500px\)/);
});

function resolveChromeBinary(): string | undefined {
  return [
    process.env.MBOT_CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((candidate) => Boolean(candidate && existsSync(candidate)));
}

test('headless Chrome renders unclipped PartnerModelSubpage popover and aligned SmartRoutes passive controls', async (t: TestContext) => {
  const binary = resolveChromeBinary();
  if (!binary) {
    t.skip('No local Chromium/Chrome binary available');
    return;
  }

  const catalog = [
    {
      id: 'cpa/gpt-6.3-astra', name: 'GPT-6.3 Astra', engine: 'claude-code', providerId: 'cpa', providerName: 'CPA',
      available: true, isOrchestrator: false, supportsUltracode: true, effortLevels: ['low', 'medium', 'high'],
    },
  ];
  const partnerDetail = {
    id: 'quant-lead', name: '量化投研总监', defaultHarness: 'claude-code', registered: true, source: 'bundled',
    manifest: {
      id: 'quant-lead', name: '量化投研总监', description: 'quant', modelTier: 'inherit', defaultHarness: 'claude-code',
      defaultModel: 'cpa/gpt-6.3-astra', defaultEffort: 'high', ultracode: false, nativeTools: [], skills: [],
      passiveModels: { agy: null, 'claude-code': null },
    },
    soulMarkdown: '', mcpConfig: { servers: {} },
  };
  const partners = [
    {
      partnerId: 'quant-lead', name: '量化投研总监', role: 'Lead', defaultHarness: 'claude-code',
      defaultModel: 'cpa/gpt-6.3-astra', defaultEffort: 'high', registered: true, mainAgent: true, subagent: true,
      source: 'bundled', modelTier: 'inherit',
    },
  ];

  const entrySource = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles/tokens.css';
    import './src/styles/global.css';
    import './src/styles/components.css';
    import './src/features/settings/settings.css';
    import './src/features/settings/enginesSettings.css';
    import './src/features/settings/claudeProvider.css';
    import './src/features/settings/smartRoutes.css';
    import './src/features/partners/partnerDrawer.css';
    import './src/features/partners/partnerModel.css';
    import { i18n } from './src/i18n/index.ts';
    import { daemonStore, getDaemonStoreNavCapability } from './src/store/daemonStore.ts';
    import { PartnerModelSubpage } from './src/features/partners/PartnerModelSubpage.tsx';
    import { SmartRoutesDefaultsSection } from './src/features/settings/SmartRoutesDefaultsSection.tsx';
    import { detailToPartnerDraft } from './src/features/partners/partnerEditorModel.ts';

    const detail = ${JSON.stringify(partnerDetail)};
    const nav = getDaemonStoreNavCapability(daemonStore);
    nav.setState((s) => ({
      ...s,
      partners: ${JSON.stringify(partners)},
      partnerDetailsById: { 'quant-lead': detail },
      claudeProviders: [{ id: 'cpa', name: 'CPA', providerKind: 'anthropic-compatible', enabled: true, configured: true }],
      activeClaudeProviderId: 'cpa',
      modelsCatalog: { models: ${JSON.stringify(catalog)}, agyModes: [], fetchedAt: '', fromCache: true },
      enginesStatus: { ...s.enginesStatus, agy: { installed: true, authenticated: true, accounts: [] }, 'claude-code': { installed: true, authenticated: true } },
      settings: { ...s.settings, defaultHarness: 'claude-code', defaultStartupModel: 'cpa/gpt-6.3-astra', defaultPassiveModels: null },
    }));

    const mode = new URLSearchParams(location.search).get('mode') || 'drawer';
    function App() {
      const [draft, setDraft] = useState(() => detailToPartnerDraft(detail));
      if (mode === 'drawer') {
        return (
          <div className="mbot-drawer-scrim" style={{ justifyContent: 'flex-end', position: 'fixed', inset: 0 }}>
            <aside className="mbot-drawer-panel mbot-partner-drawer-panel" style={{ height: '100vh' }}>
              <div className="mbot-partner-drawer__body">
                <PartnerModelSubpage partnerId="quant-lead" draft={draft} readOnly={false} onPatch={(p) => setDraft((d) => ({ ...d, ...p }))} />
              </div>
            </aside>
          </div>
        );
      }
      return (
        <div className="mbot-settings-overlay">
          <div className="mbot-settings-body">
            <div className="mbot-settings-nav" />
            <div className="mbot-settings-main mbot-settings-main--split">
              <div className="mbot-settings-content mbot-settings-content--split">
                <div className="mbot-providers-split">
                  <div className="mbot-providers-rail" />
                  <div className="mbot-providers-detail">
                    <div className="mbot-pd-pane mbot-sr-pane">
                      <SmartRoutesDefaultsSection onFeedback={() => {}} onError={() => {}} />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }
    await i18n.changeLanguage('zh-CN');
    createRoot(document.getElementById('root')).render(<App />);
  `;

  const { outputFiles } = await build({
    absWorkingDir: webUiRoot,
    stdin: { contents: entrySource, resolveDir: webUiRoot, loader: 'tsx' },
    outdir: '.', write: false, bundle: true, format: 'esm', jsx: 'automatic',
  });
  const js = outputFiles.find((f) => f.path.endsWith('.js'))!.contents;
  const css = outputFiles.find((f) => f.path.endsWith('.css'))!.contents;
  const server = createServer((req, res) => {
    if (req.url === '/b.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(js); return; }
    if (req.url === '/b.css') { res.writeHead(200, { 'Content-Type': 'text/css' }).end(css); return; }
    if (req.url?.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"data":{}}'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<meta charset="utf-8"><link rel="stylesheet" href="/b.css"><div id="root"></div><script type="module" src="/b.js"></script>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };

  const profile = await mkdtemp(join(tmpdir(), 'mbot-popover-layout-'));
  const chrome = spawn(binary, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank']);
  const exited = new Promise((r) => chrome.once('close', r));
  t.after(async () => { chrome.kill('SIGKILL'); await exited; await rm(profile, { recursive: true, force: true }).catch(() => {}); });

  const wsBase = await new Promise<string>((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome startup timed out')), 8000);
    chrome.stderr.on('data', (chunk) => {
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(String(chunk));
      if (m) { clearTimeout(timer); resolveUrl(m[1].replace('ws://', 'http://').split('/devtools')[0]); }
    });
  });
  const list = await (await fetch(`${wsBase}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
  const ws = new WebSocket(list.find((x) => x.type === 'page')!.webSocketDebuggerUrl);
  t.after(() => ws.close());
  await new Promise<void>((r) => ws.addEventListener('open', () => r(), { once: true }));
  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(String(ev.data));
    const entry = m.id ? pending.get(m.id) : undefined;
    if (!entry) return;
    pending.delete(m.id);
    if (m.error) entry.reject(new Error(m.error.message));
    else entry.resolve(m.result);
  });
  const cdp = (method: string, params: object = {}) => new Promise<Record<string, unknown>>((resolveCmd, rejectCmd) => {
    const id = ++seq;
    pending.set(id, { resolve: (v) => resolveCmd(v as Record<string, unknown>), reject: rejectCmd });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJson = async <T,>(expression: string): Promise<T> => {
    const r = await cdp('Runtime.evaluate', { expression, returnByValue: true }) as { result: { value: T } };
    return r.result.value;
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/?mode=drawer` });
  await delay(450);
  await evalJson(`document.querySelector('[data-testid="unified-model-selector"] button').click()`);
  await delay(150);
  const drawer = await evalJson<{ parent: string; overflow: string; pop: { left: number; right: number; bottom: number }; trig: { right: number } }>(
    `(() => {
      const p = document.querySelector('.mbot-msel-popover');
      const card = document.querySelector('.mbot-pmodel-card');
      const trig = document.querySelector('[data-testid="unified-model-selector"] button');
      const pr = p.getBoundingClientRect();
      const tr = trig.getBoundingClientRect();
      return { parent: p.parentElement.tagName, overflow: getComputedStyle(card).overflow, pop: { left: pr.left, right: pr.right, bottom: pr.bottom }, trig: { right: tr.right } };
    })()`,
  );
  assert.equal(drawer.parent, 'BODY');
  assert.notEqual(drawer.overflow, 'hidden');
  assert.ok(drawer.pop.left >= 8 && drawer.pop.right <= 1272 && drawer.pop.bottom <= 852);
  assert.ok(Math.abs(drawer.pop.right - drawer.trig.right) <= 2);

  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/?mode=smartroutes` });
  await delay(450);
  for (const width of [1050, 1280, 1440]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false });
    await delay(150);
    const pills = await evalJson<Array<{ pillW: number; left: number; right: number; selW: number }>>(
      `[...document.querySelectorAll('.mbot-sr-partner-passive-bar .mbot-sr-passive-pill')].slice(0, 2).map((el) => {
        const r = el.getBoundingClientRect();
        const s = el.querySelector('select').getBoundingClientRect();
        return { pillW: r.width, left: r.left, right: r.right, selW: s.width };
      })`,
    );
    assert.equal(pills.length, 2);
    if (width === 1050) assert.ok(Math.abs(pills[0].left - pills[1].left) <= 1 && Math.abs(pills[0].right - pills[1].right) <= 1);
    if (width === 1280) assert.ok(Math.abs(pills[0].pillW - pills[1].pillW) <= 1);
    if (width === 1440) assert.ok(pills[1].pillW - pills[1].selW <= 90, `Claude pill ${pills[1].pillW}px bloated beyond select ${pills[1].selW}px`);
  }
});
