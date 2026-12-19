// Purpose: Exercise effort controls with CDP touch, mouse, and keyboard input.
// Context: Mounts the real picker, footer, and Smart Route editor against loopback mocks.
// Prerequisites: Local Chrome or Chromium, Node with WebSocket, and web-ui esbuild.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const cap = { engine: 'claude-code', providerId: 'fixture-relay', available: true, isOrchestrator: false, supportsUltracode: true };
const catalog = [
  { ...cap, id: 'fixture/basic', name: 'A basic model', effortLevels: ['low', 'medium', 'high'] },
  { ...cap, id: 'fixture/astra', name: 'Astra fixture', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
];
const providers = [{ id: 'fixture-relay', name: 'Fixture relay', providerKind: 'anthropic-compatible' }];
const catalogSnapshot = { models: catalog, agyModes: [], fetchedAt: '', fromCache: true };
const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './src/styles/tokens.css';
import './src/styles/global.css';
import './src/features/settings/smartRoutes.css';
import { i18n } from './src/i18n/index.ts';
import { createDaemonClient } from './src/api/daemonClient.ts';
import { daemonStore, getDaemonStoreNavCapability } from './src/store/daemonStore.ts';
import { UnifiedModelSelector } from './src/features/model-selector/UnifiedModelSelector.tsx';
import { SmartRouteEditor } from './src/features/settings/SmartRouteEditor.tsx';
import { EffortSlider } from './src/features/model-selector/EffortSlider.tsx';

const catalog = ${JSON.stringify(catalog)};
const providers = ${JSON.stringify(providers)};
const mode = new URLSearchParams(location.search).get('mode');
const cold = mode === 'cold';
const route = { id: 'fixture', name: 'Fixture route', strategy: 'ordered', createdAt: '', updatedAt: '', sources: [
  { engine: 'agy', modelId: 'fixture/offline', effortLevel: 'medium' },
  { engine: 'claude-code', providerId: providers[0].id, modelId: catalog[1].id, effortLevel: 'high' },
] };
const client = createDaemonClient(location.origin);
daemonStore.upsertSmartRoute = async (...args) => (await client.upsertSmartRoute(...args)).route;
const nav = getDaemonStoreNavCapability(daemonStore);
daemonStore.loadClaudeProviders = async () => {
  const snapshot = await client.listClaudeProviders();
  nav.setState((state) => ({ ...state, claudeProviders: snapshot.providers, activeClaudeProviderId: snapshot.activeProviderId }));
  return snapshot;
};
window.visitProviders = async () => {
  const [snapshot] = await Promise.all([client.getModelsCatalog(false), daemonStore.loadClaudeProviders()]);
  nav.setState((state) => ({ ...state, modelsCatalog: snapshot }));
};
const modelsCatalog = cold ? await client.getModelsCatalog(false) : ${JSON.stringify(catalogSnapshot)};
nav.setState((state) => ({ ...state, modelsCatalog, smartRoutes: [route],
  ...(cold ? {} : { claudeProviders: providers, activeClaudeProviderId: providers[0].id }),
  settings: { ...state.settings, defaultHarness: 'claude-code', defaultStartupModel: catalog[1].id },
}));

function Fixture() {
  const id = mode === 'normal' ? catalog[1].id : mode === 'route' ? 'route:fixture' : null;
  const [model, setModel] = useState(id);
  const [effort, setEffort] = useState('high');
  const [editor, setEditor] = useState(true);
  const [saved, setSaved] = useState(route);
  if (mode === 'scroll') return <div style={{ minHeight: 1800, padding: '120px 16px 0' }}>
    <EffortSlider levels={catalog[1].effortLevels} value={effort} onChange={(level) => { window.effort = level; setEffort(level); }} />
  </div>;
  if (mode === 'editor') return <>
    <button id="reopen" onClick={() => setEditor(true)}>Reopen</button>
    <SmartRouteEditor open={editor} editingRoute={saved} catalog={catalog} providers={providers}
      onSaved={(next) => { setSaved(next); setEditor(false); }} onClose={() => setEditor(false)} onDeleted={() => {}} />
  </>;
  return <div style={{ margin: '64px 16px' }}>
    <UnifiedModelSelector engine="claude-code" modelId={model} effortLevel={effort} placement="bottom" compact
      onChange={async (patch) => {
        const result = await client.updateConversationRuntimeConfig('fixture', {
          harness: patch.engine, modelOverride: patch.modelId, effortLevel: patch.effortLevel, ultracode: patch.ultracode,
        });
        setModel(result.modelOverride); setEffort(result.effortLevel);
      }} />
  </div>;
}
await i18n.changeLanguage('en-US');
createRoot(document.getElementById('root')).render(<Fixture />);
`;

type Point = { x: number; y: number };
type EffortRequest = { modelOverride: string | null; effortLevel: string; harness: string; ultracode: boolean };

async function startFixture(t: TestContext) {
  const { outputFiles } = await build({
    absWorkingDir: root, stdin: { contents: fixture, resolveDir: root, loader: 'tsx' },
    outdir: '.', write: false, bundle: true, format: 'esm', jsx: 'automatic',
  });
  const script = outputFiles.find((file) => file.path.endsWith('.js'))!.contents;
  const css = outputFiles.find((file) => file.path.endsWith('.css'))!.contents;
  const runtime: EffortRequest[] = [];
  const routeEdits: { sources: { modelId: string; effortLevel: string }[] }[] = [];
  const reads: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/fixture.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script); return; }
    if (req.url === '/fixture.css') { res.writeHead(200, { 'Content-Type': 'text/css' }).end(css); return; }
    if (req.method === 'GET' && req.url?.startsWith('/api/')) {
      reads.push(req.url);
      const data = req.url === '/api/models/catalog' ? catalogSnapshot : { providers, activeProviderId: providers[0].id };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, data }));
      return;
    }
    if (req.url?.startsWith('/api/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const isRuntime = req.url.endsWith('/runtime');
      if (isRuntime) runtime.push(body);
      else routeEdits.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, data: isRuntime ? body : { route: { ...body, updatedAt: 'saved' } } }));
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>');
  });
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { url: `http://127.0.0.1:${address.port}`, runtime, routeEdits, reads };
}

async function launchChrome(t: TestContext) {
  const binary = [process.env.MBOT_CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium'].find((candidate) => candidate && existsSync(candidate));
  assert.ok(binary, 'Chrome or Chromium must be installed');
  const profile = await mkdtemp(join(tmpdir(), 'mbot-a161-chrome-'));
  const chrome = spawn(binary, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--disable-background-networking', '--disable-extensions', '--no-first-run', 'about:blank']);
  const exited = new Promise((resolve) => chrome.once('close', resolve));
  t.after(async () => {
    chrome.kill();
    await exited;
    await rm(profile, { recursive: true, force: true });
  });
  const origin = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chrome startup timed out')), 8_000);
    chrome.once('error', (error) => { clearTimeout(timeout); reject(error); });
    chrome.stderr.on('data', (chunk) => {
      const match = /DevTools listening on ws:\/\/([^/]+)/.exec(String(chunk));
      if (match) { clearTimeout(timeout); resolve(`http://${match[1]}`); }
    });
  });
  const targets = await (await fetch(`${origin}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
  const socket = new WebSocket(targets.find((target) => target.type === 'page')!.webSocketDebuggerUrl);
  t.after(() => socket.close());
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return socket;
}

function attachCdp(socket: WebSocket) {
  let id = 0;
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (err: Error) => void }>();
  socket.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    const command = pending.get(msg.id);
    if (!command) return;
    pending.delete(msg.id);
    if (msg.error) command.reject(new Error(msg.error.message));
    else command.resolve(msg.result);
  });
  function send<T = unknown>(method: string, params: object = {}): Promise<T> {
    const commandId = ++id;
    return new Promise<T>((resolve, reject) => {
      pending.set(commandId, { resolve: (value) => resolve(value as T), reject });
      socket.send(JSON.stringify({ id: commandId, method, params }));
    });
  }
  async function evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await send<{ result: { value: T }; exceptionDetails?: unknown }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert.equal(exceptionDetails, undefined, expression);
    return result.value;
  }
  async function wait(expression: string) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (await evaluate(`Boolean(${expression})`)) return;
      await delay(50);
    }
    assert.fail(`Timed out waiting for ${expression}`);
  }
  return { evaluate, send, wait };
}

type Cdp = ReturnType<typeof attachCdp>;
const trigger = '.mbot-msel-trigger';
const dialog = '.mbot-msel-popover';
const stops = '.mbot-effort-stop';
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

async function stopPoints(cdp: Cdp) {
  return cdp.evaluate<Point[]>(`[...document.querySelectorAll('${stops}')].map((e) => {
    const r = e.querySelector('span').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })`);
}

async function touch(cdp: Cdp, type: string, point?: Point) {
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ ...point, id: 1 }] : [] });
}

async function key(cdp: Cdp, key: string, code: number) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: code });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
}

async function openPicker(cdp: Cdp, url: string, mode: string) {
  await cdp.send('Page.navigate', { url: `${url}/?mode=${mode}` });
  await cdp.wait(query(trigger));
  await cdp.evaluate(`${query(trigger)}.click()`);
  await cdp.wait(query(dialog));
  return stopPoints(cdp);
}

async function assertSaved(cdp: Cdp, requests: EffortRequest[], expected: EffortRequest, index: number) {
  await cdp.wait(`!!${query(dialog)}`);
  const stopIndex = ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(expected.effortLevel);
  await cdp.wait(`document.querySelectorAll('${stops}')[${stopIndex}]?.getAttribute('aria-pressed') === 'true'`);
  for (let attempt = 0; attempt < 60 && !requests[index]; attempt += 1) await delay(30);
  assert.deepEqual(requests[index], expected);
}

test('real Chrome effort controls', async (t) => {
  const fixture = await startFixture(t);
  const cdp = attachCdp(await launchChrome(t));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });

  for (const [mode, modelOverride] of [['normal', 'fixture/astra'], ['route', 'route:fixture'], ['fallback', null]] as const) {
    await t.test(`mobile ${mode}: drag both ways, tap, and reopen`, async () => {
      const { runtime } = fixture;
      const start = runtime.length;
      const points = await openPicker(cdp, fixture.url, mode);
      assert.equal(points.length, 5);
      await touch(cdp, 'touchStart', points[2]);
      for (const point of points.slice(3)) await touch(cdp, 'touchMove', point);
      await cdp.wait(`document.querySelectorAll('${stops}')[4].getAttribute('aria-pressed') === 'true'`);
      assert.equal(runtime.length, start);
      await touch(cdp, 'touchEnd');
      const expected = { modelOverride, harness: 'claude-code', effortLevel: 'max', ultracode: false };
      await assertSaved(cdp, runtime, expected, start);
      await touch(cdp, 'touchStart', points[4]);
      for (const point of points.slice(0, 4).reverse()) await touch(cdp, 'touchMove', point);
      await touch(cdp, 'touchEnd');
      await assertSaved(cdp, runtime, { ...expected, effortLevel: 'low' }, start + 1);
      await touch(cdp, 'touchStart', points[3]);
      await touch(cdp, 'touchEnd');
      await assertSaved(cdp, runtime, { ...expected, effortLevel: 'xhigh' }, start + 2);
      await key(cdp, 'Escape', 27);
      await cdp.wait(`!${query(dialog)}`);
      await cdp.evaluate(`${query(trigger)}.click()`);
      await cdp.wait(`document.querySelectorAll('${stops}')[3]?.getAttribute('aria-pressed') === 'true'`);
    });
  }

  await t.test('the first chat picker shows custom models and catalog effort before visiting providers', async () => {
    const start = fixture.reads.length;
    const providerPath = '/api/engines/claude/providers';
    await openPicker(cdp, fixture.url, 'cold');
    const hasModel = `[...document.querySelectorAll('${dialog} [role="option"]')].some((row) => row.textContent.includes('Astra fixture'))`;
    await cdp.wait(hasModel);
    assert.equal((await stopPoints(cdp)).length, catalog[1].effortLevels.length);
    assert.deepEqual(fixture.reads.slice(start), ['/api/models/catalog', providerPath]);
    await cdp.evaluate('window.visitProviders()');
    assert.deepEqual(fixture.reads.slice(start + 2), ['/api/models/catalog', providerPath]);
    assert.equal(await cdp.evaluate(hasModel), true);
    assert.equal((await stopPoints(cdp)).length, catalog[1].effortLevels.length);
  });

  await t.test('mobile vertical scroll and pointer cancellation leave effort unchanged', async () => {
    await cdp.send('Page.navigate', { url: `${fixture.url}/?mode=scroll` });
    await cdp.wait(query(stops));
    const points = await stopPoints(cdp);
    await touch(cdp, 'touchStart', points[2]);
    await touch(cdp, 'touchMove', points[4]);
    await touch(cdp, 'touchCancel');
    assert.equal(await cdp.evaluate('window.effort ?? null'), null);
    await touch(cdp, 'touchStart', points[2]);
    for (const dy of [16, 42, 85]) await touch(cdp, 'touchMove', { x: points[2].x, y: points[2].y - dy });
    await touch(cdp, 'touchEnd');
    await cdp.wait('scrollY > 0');
    assert.equal(await cdp.evaluate('window.effort ?? null'), null);
  });

  await t.test('desktop mouse and keyboard work in the picker', async () => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1150, height: 900, mobile: false, deviceScaleFactor: 1 });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    const points = await openPicker(cdp, fixture.url, 'normal');
    const start = fixture.runtime.length;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...points[2], button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...points[4], buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...points[4], button: 'left', clickCount: 1 });
    const expected = { modelOverride: 'fixture/astra', harness: 'claude-code', effortLevel: 'max', ultracode: false };
    await assertSaved(cdp, fixture.runtime, expected, start);
    await cdp.evaluate(`document.querySelectorAll('${stops}')[4].focus()`);
    await key(cdp, 'ArrowLeft', 37);
    await assertSaved(cdp, fixture.runtime, { ...expected, effortLevel: 'xhigh' }, start + 1);
  });

  await t.test('a candidate effort persists with its route order and other candidate effort', async () => {
    await cdp.send('Page.navigate', { url: `${fixture.url}/?mode=editor` });
    const select = '.mbot-sr-ordered-row:nth-child(2) select.mbot-sr-effort-select';
    await cdp.wait(query(select));
    assert.deepEqual(await cdp.evaluate(`[...${query(select)}.options].map((o) => o.value)`), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
    await cdp.evaluate(`${query(select)}.focus()`);
    await key(cdp, 'ArrowDown', 40);
    await cdp.wait(`${query(select)}.value === 'xhigh'`);
    await cdp.evaluate(`${query('.mbot-sr-editor-footer__right button:last-child')}.click()`);
    await cdp.wait(`!${query(select)}`);
    assert.deepEqual(fixture.routeEdits[0].sources.map(({ modelId, effortLevel }) => ({ modelId, effortLevel })), [
      { modelId: 'fixture/offline', effortLevel: 'medium' }, { modelId: 'fixture/astra', effortLevel: 'xhigh' },
    ]);
    await cdp.evaluate(`${query('#reopen')}.click()`);
    await cdp.wait(`${query(select)}?.value === 'xhigh'`);
  });
});
