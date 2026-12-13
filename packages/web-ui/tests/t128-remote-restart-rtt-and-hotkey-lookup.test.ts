/**
 * Purpose: Unit, SSR, and AST budget tests for Track T128 (Wave 6A).
 * Context: Verifies daemonReconnect restart grace window, remote connection path + RTT badges, and interactive HotkeyLookupDialog.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t128-remote-restart-rtt-and-hotkey-lookup.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), React 19, react-dom/server, typescript, node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import {
  DEFAULT_RESTART_GRACE_WINDOW_MS,
  RECONNECT_BACKOFF_MS,
  RESTART_GRACE_BACKOFF_MS,
  computeReconnectDelayMs,
  createReconnectCoordinator,
} from '../src/store/daemonReconnect.ts';
import { createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import {
  classifyRttLatency,
  describeRemoteConnectionPath,
  type RemoteServerProbeResult,
} from '../src/features/settings/remote/remoteServersModel.ts';
import {
  WORKBENCH_SHORTCUT_REGISTRY,
  filterShortcutsByQuery,
  formatKeyComboFromEvent,
  lookupShortcutsByCombo,
  normalizeKeyCombo,
} from '../src/features/settings/hotkeyLookupModel.ts';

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

function createMockTimers() {
  let nextId = 1;
  const scheduled: Array<{ id: number; ms: number; fn: () => void }> = [];
  return {
    scheduled,
    scheduleTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      scheduled.push({ id, ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => {
      const idx = scheduled.findIndex((item) => item.id === (id as unknown as number));
      if (idx >= 0) scheduled.splice(idx, 1);
    },
    async flushNext(): Promise<number | null> {
      const next = scheduled.shift();
      if (!next) return null;
      next.fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return next.ms;
    },
  };
}

describe('T128.1 daemonReconnect restart grace silent-wait/resume window', () => {
  it('computes fast restart backoff when inRestartGrace is true while preserving normal backoff', () => {
    assert.deepEqual(RECONNECT_BACKOFF_MS, [1000, 2000, 4000, 8000, 15000]);
    assert.deepEqual(RESTART_GRACE_BACKOFF_MS, [300, 600, 1200, 2000]);
    assert.equal(DEFAULT_RESTART_GRACE_WINDOW_MS, 12_000);

    assert.equal(computeReconnectDelayMs(0), 1000);
    assert.equal(computeReconnectDelayMs(4, false), 15000);
    assert.equal(computeReconnectDelayMs(-1, true), 300);
    assert.equal(computeReconnectDelayMs(0, true), 300);
    assert.equal(computeReconnectDelayMs(1, true), 600);
    assert.equal(computeReconnectDelayMs(2, true), 1200);
    assert.equal(computeReconnectDelayMs(3, true), 2000);
    assert.equal(computeReconnectDelayMs(9, true), 2000);
  });

  it('keeps connectionStatus at reconnecting without lastError during grace window and resumes on health ok', async () => {
    let nowMs = 1_000;
    const timers = createMockTimers();
    let healthShouldFail = true;
    let recoverCalls = 0;
    let state: DaemonState = {
      ...createInitialDaemonState({ daemonBaseUrl: 'http://100.64.0.9:4310' }),
      connectionStatus: 'reconnecting',
      lastError: null,
    };
    const setState = (updater: (prev: DaemonState) => DaemonState) => { state = updater(state); };
    const client = {
      getHealth: async () => {
        if (healthShouldFail) throw new Error('ECONNREFUSED');
        return { ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 10, partnerCount: 1 };
      },
    } as unknown as DaemonApiClient;

    const coord = createReconnectCoordinator(
      () => client,
      () => state,
      setState,
      async () => {
        recoverCalls += 1;
        state = { ...state, connectionStatus: 'connected', lastError: null };
      },
      { scheduleTimeout: timers.scheduleTimeout, clearTimeoutFn: timers.clearTimeoutFn, now: () => nowMs },
    );

    assert.equal(coord.isInRestartGraceWindow(), false);
    coord.enterRestartGraceWindow(5_000);
    assert.equal(coord.isInRestartGraceWindow(), true);

    coord.schedule();
    assert.equal(timers.scheduled[0]?.ms, 300);

    nowMs += 300;
    await timers.flushNext();
    assert.equal(state.connectionStatus, 'reconnecting');
    assert.equal(state.lastError, null);
    assert.equal(timers.scheduled[0]?.ms, 600);

    nowMs += 600;
    await timers.flushNext();
    assert.equal(state.connectionStatus, 'reconnecting');
    assert.equal(state.lastError, null);
    assert.equal(timers.scheduled[0]?.ms, 1200);

    healthShouldFail = false;
    nowMs += 1200;
    await timers.flushNext();
    assert.equal(recoverCalls, 1);
    assert.equal(coord.isInRestartGraceWindow(), false);
    assert.equal(state.connectionStatus, 'connected');
    coord.dispose();
  });

  it('resumes offline error reporting once the restart grace window expires', async () => {
    let nowMs = 10_000;
    const timers = createMockTimers();
    let state: DaemonState = {
      ...createInitialDaemonState({ daemonBaseUrl: 'http://100.64.0.9:4310' }),
      connectionStatus: 'reconnecting',
      lastError: null,
    };
    const client = {
      getHealth: async () => { throw new Error('daemon offline'); },
    } as unknown as DaemonApiClient;

    const coord = createReconnectCoordinator(
      () => client,
      () => state,
      (updater) => { state = updater(state); },
      async () => {},
      { scheduleTimeout: timers.scheduleTimeout, clearTimeoutFn: timers.clearTimeoutFn, now: () => nowMs },
    );

    coord.enterRestartGraceWindow(1_000);
    coord.schedule();
    assert.equal(timers.scheduled[0]?.ms, 300);

    nowMs += 1_500;
    assert.equal(coord.isInRestartGraceWindow(), false);
    await timers.flushNext();
    assert.equal(state.connectionStatus, 'offline');
    assert.equal(state.lastError, 'daemon offline');
    assert.equal(timers.scheduled[0]?.ms, 2000);
    coord.dispose();
  });
});

describe('T128.2 Remote connection path, RTT classification, and row badges', () => {
  it('classifies RTT latency into fast (<80ms), moderate (80-250ms), and slow (>250ms)', () => {
    const fast0 = classifyRttLatency(0);
    assert.equal(fast0.tier, 'fast');
    assert.equal(fast0.tone, 'ok');
    assert.match(fast0.label, /0ms/);

    const fast79 = classifyRttLatency(79);
    assert.equal(fast79.tier, 'fast');
    assert.equal(fast79.tone, 'ok');

    const mod80 = classifyRttLatency(80);
    assert.equal(mod80.tier, 'moderate');
    assert.equal(mod80.tone, 'warn');

    const mod250 = classifyRttLatency(250);
    assert.equal(mod250.tier, 'moderate');
    assert.equal(mod250.tone, 'warn');

    const slow251 = classifyRttLatency(251);
    assert.equal(slow251.tier, 'slow');
    assert.equal(slow251.tone, 'danger');
    assert.match(slow251.label, /251ms/);
  });

  it('describes local, LAN, Tailscale, and public remote connection paths accurately', () => {
    assert.equal(describeRemoteConnectionPath('http://localhost:4310').kind, 'local');
    assert.equal(describeRemoteConnectionPath('http://127.0.0.1:4310').kind, 'local');
    assert.equal(describeRemoteConnectionPath('http://[::1]:4310').kind, 'local');

    assert.equal(describeRemoteConnectionPath('http://192.168.1.42:4310').kind, 'lan');
    assert.equal(describeRemoteConnectionPath('http://10.0.0.8:4310').kind, 'lan');
    assert.equal(describeRemoteConnectionPath('http://172.16.2.10:4310').kind, 'lan');
    assert.equal(describeRemoteConnectionPath('http://172.31.255.1:4310').kind, 'lan');
    assert.equal(describeRemoteConnectionPath('http://studio.local:4310').kind, 'lan');

    assert.equal(describeRemoteConnectionPath('http://100.64.0.9:4310').kind, 'tailscale');
    assert.equal(describeRemoteConnectionPath('http://100.127.10.2:4310').kind, 'tailscale');
    assert.equal(describeRemoteConnectionPath('https://mac-mini.tail123.ts.net').kind, 'tailscale');

    const pubHttps = describeRemoteConnectionPath('https://mbot.example.com:8443');
    assert.equal(pubHttps.kind, 'remote');
    assert.equal(pubHttps.host, 'mbot.example.com:8443');
    assert.equal(describeRemoteConnectionPath('http://172.32.0.1:4310').kind, 'remote');
    assert.equal(describeRemoteConnectionPath('http://100.128.0.1:4310').kind, 'remote');
  });

  it('renders path and RTT badges in ActiveServerBanner and SavedServerRow while keeping backward compatibility', async () => {
    ensureTsxHooks();
    const { ActiveServerBanner, SavedServerRow } = await import('../src/features/settings/remote/RemoteServersRows.tsx');

    const profile = {
      id: 'srv-ts',
      name: 'Studio Tailscale',
      url: 'http://100.88.1.5:4310',
      password: 'pw',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    };

    const bannerNoRtt = renderToStaticMarkup(createElement(ActiveServerBanner, {
      activeProfile: profile,
      pureClient: false,
      connectedRemote: true,
      sameOriginConnected: false,
      canQuickSaveCurrent: false,
      effectiveBaseUrl: profile.url,
      connectionStatus: 'connected',
      switchingId: null,
      onSwitchLocal: () => undefined,
      onSaveCurrentOrigin: () => undefined,
    }));
    assert.match(bannerNoRtt, /data-testid="banner-connection-path"/);
    assert.match(bannerNoRtt, /Tailscale/);
    assert.doesNotMatch(bannerNoRtt, /data-testid="banner-rtt-badge"/);

    const bannerWithRtt = renderToStaticMarkup(createElement(ActiveServerBanner, {
      activeProfile: profile,
      pureClient: false,
      connectedRemote: true,
      sameOriginConnected: false,
      canQuickSaveCurrent: false,
      effectiveBaseUrl: profile.url,
      connectionStatus: 'connected',
      switchingId: null,
      probeLatencyMs: 42,
      onSwitchLocal: () => undefined,
      onSaveCurrentOrigin: () => undefined,
    }));
    assert.match(bannerWithRtt, /data-testid="banner-rtt-badge"/);
    assert.match(bannerWithRtt, /42ms/);

    const probe: RemoteServerProbeResult = {
      ok: true,
      status: 'authenticated',
      latencyMs: 145,
      version: '0.9.0',
      endpoint: '100.88.1.5:4310',
      message: '已认证 · v0.9.0 · 145ms',
    };
    const rowHtml = renderToStaticMarkup(createElement(SavedServerRow, {
      profile,
      isActive: true,
      testingId: null,
      switchingId: null,
      probeResult: probe,
      onTest: () => undefined,
      onSwitch: () => undefined,
      onEdit: () => undefined,
      onDelete: () => undefined,
    }));
    assert.match(rowHtml, /data-testid="server-path-srv-ts"/);
    assert.match(rowHtml, /Tailscale/);
    assert.match(rowHtml, /data-testid="server-rtt-srv-ts"/);
    assert.match(rowHtml, /145ms/);

    const rowWithProbePropHtml = renderToStaticMarkup(createElement(SavedServerRow, {
      profile: { ...profile, id: 'srv-lan', url: 'http://192.168.1.55:4310' },
      isActive: false,
      testingId: null,
      switchingId: null,
      probe: { ...probe, latencyMs: 310 },
      onTest: () => undefined,
      onSwitch: () => undefined,
      onEdit: () => undefined,
      onDelete: () => undefined,
    }));
    assert.match(rowWithProbePropHtml, /局域网 LAN/);
    assert.match(rowWithProbePropHtml, /310ms/);
  });
});

describe('T128.3 HotkeyLookupModel and HotkeyLookupDialog', () => {
  it('normalizes key combos, formats keyboard events, and looks up workbench shortcuts', () => {
    assert.ok(WORKBENCH_SHORTCUT_REGISTRY.length >= 8);
    assert.equal(normalizeKeyCombo(' cmd + k '), 'Mod+K');
    assert.equal(normalizeKeyCombo('shift + meta + n'), 'Mod+Shift+N');
    assert.equal(normalizeKeyCombo('ctrl+alt+f6'), 'Ctrl+Alt+F6');
    assert.equal(normalizeKeyCombo('escape'), 'Esc');

    assert.equal(formatKeyComboFromEvent({ key: 'Control', ctrlKey: true }), null);
    assert.equal(formatKeyComboFromEvent({ key: 'Meta', metaKey: true }), null);
    assert.equal(formatKeyComboFromEvent({ key: 'Shift', shiftKey: true }), null);

    const modK = formatKeyComboFromEvent({ key: 'k', metaKey: true });
    assert.equal(modK, 'Mod+K');
    assert.equal(lookupShortcutsByCombo(modK!)[0]?.id, 'command-palette');
    assert.equal(lookupShortcutsByCombo(formatKeyComboFromEvent({ key: 'k', ctrlKey: true })!)[0]?.id, 'command-palette');

    assert.equal(lookupShortcutsByCombo(formatKeyComboFromEvent({ key: ',', metaKey: true })!)[0]?.id, 'open-settings');
    assert.equal(lookupShortcutsByCombo(formatKeyComboFromEvent({ key: 'F6' })!)[0]?.id, 'focus-cycle-next');
    assert.equal(lookupShortcutsByCombo(formatKeyComboFromEvent({ key: 'Enter', metaKey: true })!)[0]?.id, 'send-message');
    assert.equal(lookupShortcutsByCombo(formatKeyComboFromEvent({ key: 'Escape' })!)[0]?.id, 'escape-close');
    assert.equal(lookupShortcutsByCombo(formatKeyComboFromEvent({ key: 'n', metaKey: true, shiftKey: true })!)[0]?.id, 'new-group');
    assert.equal(lookupShortcutsByCombo('Cmd+`').length, 0);
    assert.equal(lookupShortcutsByCombo('Ctrl+`')[0]?.id, 'toggle-terminal');

    assert.equal(filterShortcutsByQuery('').length, WORKBENCH_SHORTCUT_REGISTRY.length);
    assert.ok(filterShortcutsByQuery('command palette').some((s) => s.id === 'command-palette'));
    assert.ok(filterShortcutsByQuery('new group').some((s) => s.id === 'new-group'));
  });

  it('SSR renders HotkeyLookupDialog with capture box, search input, clear button, and category badges', async () => {
    ensureTsxHooks();
    const { HotkeyLookupDialog } = await import('../src/features/settings/HotkeyLookupDialog.tsx');

    const closedHtml = renderToStaticMarkup(createElement(HotkeyLookupDialog, { open: false, onClose: () => undefined }));
    assert.equal(closedHtml, '');

    const openHtml = renderToStaticMarkup(createElement(HotkeyLookupDialog, { open: true, onClose: () => undefined }));
    assert.match(openHtml, /data-testid="hotkey-lookup-dialog"/);
    assert.match(openHtml, /data-testid="hotkey-capture-box"/);
    assert.match(openHtml, /Press any key combination to look up/);
    assert.match(openHtml, /data-testid="hotkey-search-input"/);
    assert.match(openHtml, /data-testid="hotkey-lookup-clear-btn"/);
    assert.match(openHtml, /data-testid="hotkey-lookup-list"/);
    assert.match(openHtml, /data-testid="hotkey-row-command-palette"/);
  });

  it('enforces <=500L/<=50L budgets, erasableSyntaxOnly, and D7 cleanliness on all T128 source files', () => {
    const ownedFiles = [
      'src/store/daemonReconnect.ts',
      'src/features/settings/remote/remoteServersModel.ts',
      'src/features/settings/remote/RemoteServersRows.tsx',
      'src/features/settings/hotkeyLookupModel.ts',
      'src/features/settings/HotkeyLookupDialog.tsx',
    ];
    for (const rel of ownedFiles) {
      const abs = path.join(WEB_UI_ROOT, rel);
      const content = fs.readFileSync(abs, 'utf8');
      assert.doesNotMatch(content, /\/Users\//, `D7 violation in ${rel}`);
      assert.ok(content.split('\n').length <= 500, `${rel} exceeds 500 lines`);
      const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        assert.equal(ts.isEnumDeclaration(node), false, `Forbidden TS enum in ${rel}`);
        if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
          assert.ok(end - start + 1 <= 50, `${rel} function at line ${start + 1} has ${end - start + 1} lines (> 50)`);
        }
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(sf, visit);
    }
  });
});
