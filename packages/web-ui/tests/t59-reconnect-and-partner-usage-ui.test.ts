/**
 * Purpose: Comprehensive verification suite for Track T59 SSE reconnect reliability, relocated reconnect button, and Partner/Subagent usage UI.
 * Context: Tests bounded timeouts, non-deadlocking probes, infinite capped backoff, stuck 'connecting' rescue, UI button relocation, and UsagePartnerTable SSR.
 * Exports/Usage: Run via `node --test packages/web-ui/tests/t59-reconnect-and-partner-usage-ui.test.ts` or `npm run verify`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createDaemonClient, type DaemonApiClient } from '../src/api/daemonClient.ts';
import { createInitialDaemonState, type DaemonState } from '../src/store/daemonState.ts';
import { createSseController, type EventSourceLike } from '../src/store/daemonSse.ts';
import { createDaemonStore, daemonStore } from '../src/store/daemonStore.ts';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  type DaemonHealthSnapshot,
  type UsageSummarySnapshot,
} from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '..', 'src');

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

class MockEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 0;
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) { this.url = url; }
  addEventListener(): void {}
  emitOpen(): void { this.readyState = 1; this.onopen?.({}); }
  emitError(): void { this.onerror?.({}); }
  close(): void { this.closed = true; this.readyState = 2; }
}

function makeHealth(): DaemonHealthSnapshot {
  return {
    ok: true,
    keepDaemonAlive: true,
    daemonPid: 55101,
    activeSessions: 1,
    latestSeq: 20,
    partnerCount: 2,
    version: '0.5.9',
    logPath: '/tmp/mbot/logs/daemon.log',
    broker: { enabled: true, healthy: true, status: 'running', pid: 55102, activeSessions: 1, url: 'http://127.0.0.1:4311' },
  };
}

function makeMockClient(overrides: Partial<DaemonApiClient> = {}): DaemonApiClient {
  const unimpl = async () => { throw new Error('unimplemented'); };
  return {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: (afterSeq) => `http://127.0.0.1:4310/api/events?afterSeq=${afterSeq ?? 0}`,
    getHealth: async () => makeHealth(),
    listPartners: async () => [],
    reloadPartners: async () => [],
    setPartnerDefaultHarness: unimpl,
    listConversations: async () => [],
    createConversation: unimpl,
    getConversation: unimpl,
    listThreads: async () => [],
    createThread: unimpl,
    listMessages: async () => [],
    postMessage: unimpl,
    steerSession: async () => ({ outcome: 'injected' }),
    abortSession: async () => ({ aborted: true }),
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: async () => ({ deleted: true }),
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
    ...overrides,
  };
}

describe('T59 Part A: Bounded health timeout & bulletproof SSE reconnect', () => {
  it('aborts hanging getHealth() via AbortController timeoutMs instead of hanging forever', async () => {
    let sawAbort = false;
    const hangingFetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new Error('aborted'));
        });
      });

    const client = createDaemonClient('http://127.0.0.1:4310', { fetch: hangingFetch });
    const start = Date.now();
    await assert.rejects(() => client.getHealth({ timeoutMs: 35 }), /timed out/i);
    assert.equal(sawAbort, true, 'Expected fetch AbortSignal to be aborted on timeout');
    assert.ok(Date.now() - start < 1000, 'Expected fast timeout resolution');
  });

  it('unblocks hanging health probe without deadlocking probing=true and reschedules retry automatically', async () => {
    let state: DaemonState = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
    const setState = (updater: (prev: DaemonState) => DaemonState) => { state = updater(state); };
    const sources: MockEventSource[] = [];
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    let probeCallCount = 0;

    const client = makeMockClient({
      getHealth: () => {
        probeCallCount += 1;
        if (probeCallCount === 1) return new Promise<DaemonHealthSnapshot>(() => {}); // Never resolves
        return Promise.resolve(makeHealth());
      },
    });

    const sse = createSseController(
      () => client,
      () => state,
      setState,
      (url) => { const es = new MockEventSource(url); sources.push(es); return es; },
      {
        probeTimeoutMs: 40,
        healthTimeoutMs: 30,
        scheduleTimeout: (fn, ms) => {
          scheduled.push({ fn, ms });
          return scheduled.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeoutFn: () => {},
      },
    );

    sse.connectSse(0);
    sources[0]!.emitError();
    assert.equal(state.connectionStatus, 'reconnecting');
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.ms, 1000);

    // Fire 1st backoff -> hangs -> probeTimeoutMs unblocks -> transitions to offline & schedules 2nd retry
    scheduled[0]!.fn();
    await new Promise((r) => setTimeout(r, 85));
    assert.equal(probeCallCount, 1);
    assert.equal(state.connectionStatus, 'offline');
    assert.match(state.lastError ?? '', /timed out/i);
    assert.equal(scheduled.length, 2, 'Must reschedule after timed-out probe');
    assert.equal(scheduled[1]!.ms, 2000);

    // Fire 2nd backoff -> succeeds -> opens new EventSource (probing was NOT stuck true!)
    scheduled[1]!.fn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(probeCallCount, 2);
    assert.equal(sources.length, 2);
    sources[1]!.emitOpen();
    assert.equal(state.connectionStatus, 'connected');
    sse.disconnectSse();
  });

  it('never stops retrying across repeated consecutive failures with capped backoff [1s, 2s, 4s, 8s, 15s]', async () => {
    let state: DaemonState = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
    const setState = (updater: (prev: DaemonState) => DaemonState) => { state = updater(state); };
    const sources: MockEventSource[] = [];
    const scheduled: Array<{ fn: () => void; ms: number }> = [];

    const client = makeMockClient({
      getHealth: async () => { throw new Error('ECONNREFUSED'); },
    });

    const sse = createSseController(
      () => client,
      () => state,
      setState,
      (url) => { const es = new MockEventSource(url); sources.push(es); return es; },
      {
        scheduleTimeout: (fn, ms) => {
          scheduled.push({ fn, ms });
          return scheduled.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeoutFn: () => {},
      },
    );

    sse.connectSse(0);
    sources[0]!.emitError();

    const observedDelays: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const next = scheduled[i];
      assert.ok(next, `Expected retry #${i + 1} to be scheduled`);
      observedDelays.push(next.ms);
      next.fn();
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.deepEqual(observedDelays, [1000, 2000, 4000, 8000, 15000, 15000, 15000]);
    assert.equal(scheduled.length, 8, 'Must keep scheduling retries indefinitely');
    sse.disconnectSse();
  });

  it('rescues a wedged connecting state on recovery signal (online/focus) and supports immediate reconnectNow()', async (t) => {
    const listeners = new Map<string, Set<() => void>>();
    const origWindow = (globalThis as { window?: unknown }).window;
    const origDocument = (globalThis as { document?: unknown }).document;
    t.after(() => {
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
      if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDocument;
    });

    (globalThis as { window?: unknown }).window = {
      addEventListener(type: string, fn: () => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };

    let fakeNow = 10_000;
    let state: DaemonState = createInitialDaemonState({ daemonBaseUrl: 'http://127.0.0.1:4310' });
    const setState = (updater: (prev: DaemonState) => DaemonState) => { state = updater(state); };
    const sources: MockEventSource[] = [];
    let healthChecks = 0;
    const client = makeMockClient({
      getHealth: async () => {
        healthChecks += 1;
        return makeHealth();
      },
    });

    const sse = createSseController(
      () => client,
      () => state,
      setState,
      (url) => { const es = new MockEventSource(url); sources.push(es); return es; },
      {
        stuckConnectingMs: 6_000,
        now: () => fakeNow,
        scheduleTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimeoutFn: () => {},
      },
    );

    sse.connectSse(0);
    assert.equal(state.connectionStatus, 'connecting');
    assert.equal(sources.length, 1);

    // Before 6s elapsed, recovery signal should NOT disturb a fresh handshake
    fakeNow = 12_000;
    for (const fn of listeners.get('online') ?? []) fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(healthChecks, 0);

    // After > 6s stuck in connecting, 'online' signal rescues it and opens fresh EventSource
    fakeNow = 17_000;
    for (const fn of listeners.get('online') ?? []) fn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(healthChecks, 1);
    assert.equal(sources.length, 2);
    assert.equal(sources[0]!.closed, true);

    // Verify daemonStore.reconnectNow() facade works on createDaemonStore
    let storeHealthCalls = 0;
    const storeSources: MockEventSource[] = [];
    const store = createDaemonStore({
      initialBaseUrl: 'http://127.0.0.1:4310',
      createClient: () =>
        makeMockClient({
          getHealth: async () => {
            storeHealthCalls += 1;
            return makeHealth();
          },
        }),
      createEventSource: (url) => {
        const es = new MockEventSource(url);
        storeSources.push(es);
        return es;
      },
    });
    await store.reconnectNow();
    assert.ok(storeHealthCalls >= 1);
    assert.equal(storeSources.length, 1);
    storeSources[0]!.emitOpen();
    assert.equal(store.getState().connectionStatus, 'connected');
    store.disconnectSse();
    sse.disconnectSse();
  });
});

describe('T59 Part A UI & Part B Partner/Subagent Usage UI', () => {
  it('places daemon-reconnect-btn on the Status row, removes 立即重连 from DaemonAdvancedUrlPanel, and wires offline pill click', async (t) => {
    ensureTsxHooks();
    const origFetch = globalThis.fetch;
    const origEventSource = (globalThis as { EventSource?: unknown }).EventSource;
    t.after(() => {
      daemonStore.disconnectSse();
      globalThis.fetch = origFetch;
      if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource;
      else (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
    });
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: { code: 'OFFLINE', message: 'offline' } }), { status: 503 });
    (globalThis as { EventSource?: unknown }).EventSource = MockEventSource;
    await daemonStore.setDaemonBaseUrl('http://127.0.0.1:4310');

    const [{ createElement }, { renderToStaticMarkup }, { DaemonSettingsSection }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/DaemonSettingsSection.tsx'),
    ]);

    const html = renderToStaticMarkup(createElement(DaemonSettingsSection));
    assert.ok(html.includes('data-testid="daemon-reconnect-btn"'), 'Expected daemon-reconnect-btn on Status row');
    assert.ok(html.includes('立即重连'), 'Expected 立即重连 label when daemon is offline');
    assert.equal(html.includes('data-testid="daemon-advanced-panel"'), false, 'Advanced panel collapsed by default');

    const daemonSectionSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/settings/DaemonSettingsSection.tsx'), 'utf8');
    const advStart = daemonSectionSrc.indexOf('function DaemonAdvancedUrlPanel');
    const advEnd = daemonSectionSrc.indexOf('interface DaemonPrimaryGroupProps');
    assert.ok(advStart >= 0 && advEnd > advStart);
    const advSource = daemonSectionSrc.slice(advStart, advEnd);
    assert.equal(advSource.includes('立即重连'), false, 'DaemonAdvancedUrlPanel must NOT contain 立即重连');

    const footerSrc = fs.readFileSync(path.join(WEB_UI_SRC, 'features/sidebar/SidebarFooterBar.tsx'), 'utf8');
    assert.match(footerSrc, /connectionStatus === 'offline'.*reconnectNow\(\)/);
  });

  it('renders 按伙伴 first in UsageBreakdownTable with subagent ratio strip and expandable subagent role rows', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { UsageBreakdownTable }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/settings/usage/UsageBreakdownTable.tsx'),
    ]);

    const summary: UsageSummarySnapshot = {
      generatedAt: '2026-12-08T12:00:00.000Z',
      timeZone: 'UTC',
      todayDay: '2026-12-08',
      window: '30d',
      scope: 'all',
      providerFilter: 'all',
      resolution: 'day',
      totals: {
        totalTokens: 1_520_000,
        inputTokens: 200_000,
        cacheReadTokens: 1_100_000,
        cacheCreationTokens: 80_000,
        outputTokens: 140_000,
        reasoningTokens: 20_000,
        unpricedTokens: 0,
        sessions: 14,
        records: 90,
        costUsd: 8.5,
        cacheSavingsUsd: 3.2,
        cacheHitRate: 0.797,
        todayTokens: 320_000,
        todayCostUsd: 1.8,
      },
      subagentTotals: {
        directTokens: 320_000,
        subagentTokens: 1_200_000,
        directCostUsd: 1.9,
        subagentCostUsd: 6.6,
        directSessions: 3,
        subagentSessions: 11,
        subagentTokenShare: 1_200_000 / 1_520_000,
      },
      streak: { currentDays: 5, longestDays: 10 },
      providers: [],
      series: [],
      heatmap: [],
      partners: [
        {
          partnerId: 'lead-orchestrator',
          partnerName: 'Lead Orchestrator',
          totalTokens: 1_400_000,
          tokenShare: 1_400_000 / 1_520_000,
          costUsd: 7.8,
          costShare: 7.8 / 8.5,
          cacheHitRate: 0.81,
          sessions: 13,
          records: 82,
          inputTokens: 180_000,
          cacheReadTokens: 1_020_000,
          cacheCreationTokens: 70_000,
          outputTokens: 130_000,
          directTokens: 200_000,
          directCostUsd: 1.2,
          directSessions: 2,
          subagentTokens: 1_200_000,
          subagentCostUsd: 6.6,
          subagentSessions: 11,
          subagentTokenShare: 1_200_000 / 1_400_000,
          subagents: [
            {
              role: 'lo-implementer',
              kind: 'native',
              sessions: 8,
              records: 60,
              inputTokens: 110_000,
              cacheReadTokens: 700_000,
              cacheCreationTokens: 50_000,
              outputTokens: 90_000,
              totalTokens: 950_000,
              tokenShare: 950_000 / 1_400_000,
              cacheHitRate: 0.814,
              costUsd: 5.1,
              costShare: 5.1 / 7.8,
            },
            {
              role: 'spawn_harness',
              kind: 'managed',
              sessions: 3,
              records: 15,
              inputTokens: 30_000,
              cacheReadTokens: 180_000,
              cacheCreationTokens: 10_000,
              outputTokens: 30_000,
              totalTokens: 250_000,
              tokenShare: 250_000 / 1_400_000,
              cacheHitRate: 0.818,
              costUsd: 1.5,
              costShare: 1.5 / 7.8,
            },
          ],
        },
        {
          partnerId: '__unassigned__',
          partnerName: '外部 / 未归属会话',
          isUnassigned: true,
          totalTokens: 120_000,
          tokenShare: 120_000 / 1_520_000,
          costUsd: 0.7,
          costShare: 0.7 / 8.5,
          cacheHitRate: 0.65,
          sessions: 1,
          records: 8,
          inputTokens: 20_000,
          cacheReadTokens: 80_000,
          cacheCreationTokens: 10_000,
          outputTokens: 10_000,
          directTokens: 120_000,
          directCostUsd: 0.7,
          directSessions: 1,
          subagentTokens: 0,
          subagentCostUsd: 0,
          subagentSessions: 0,
          subagentTokenShare: 0,
          subagents: [],
        },
      ],
      models: [],
      accounts: [],
      days: [],
      scanStats: { scannedFiles: 14, cacheHits: 14, rescannedFiles: 0, skippedFiles: 0, durationMs: 2.1 },
    };

    const html = renderToStaticMarkup(
      createElement(UsageBreakdownTable, {
        summary,
        metric: 'tokens',
        defaultExpandedPartnerIds: ['lead-orchestrator'],
      }),
    );

    assert.ok(html.indexOf('按伙伴') < html.indexOf('按模型'), '按伙伴 tab must be first');
    assert.ok(html.includes('data-testid="usage-partner-table"'));
    assert.ok(html.includes('data-testid="usage-subagent-ratio-bar"'));
    assert.ok(html.includes('Lead Orchestrator'));
    assert.ok(html.includes('title="lead-orchestrator"'));
    assert.equal(html.includes('@lead-orchestrator'), false);
    assert.ok(html.includes('主会话 200K (2) · 子代理 1.20M (11)'));
    assert.ok(html.includes('data-testid="usage-subagent-row-lead-orchestrator-native-lo-implementer"'));
    assert.ok(html.includes('lo-implementer'));
    assert.ok(html.includes('>原生<'));
    assert.ok(html.includes('data-testid="usage-subagent-row-lead-orchestrator-managed-spawn_harness"'));
    assert.ok(html.includes('spawn_harness'));
    assert.ok(html.includes('>托管<'));
    assert.ok(html.includes('外部 / 未归属会话'));
    assert.ok(html.includes('>未归属<'));

    // CSS custom property validation for usageSettings.css
    const tokensCss = fs.readFileSync(path.join(WEB_UI_SRC, 'styles/tokens.css'), 'utf8');
    const definedVars = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]!));
    const usageCss = fs.readFileSync(path.join(WEB_UI_SRC, 'features/settings/usage/usageSettings.css'), 'utf8');
    const missing = [...usageCss.matchAll(/var\((--[a-z0-9-]+)/gi)].map((m) => m[1]!).filter((v) => !definedVars.has(v));
    assert.deepEqual(missing, [], `Undefined CSS variables: ${missing.join(', ')}`);
  });
});
