/**
 * Purpose: Unit, store/client integration, and AST/UI contract tests for Track T18 IdleReleaseSettings & GeneralSettingsSection.
 * Context: Executes under Node >= 22.18 native type stripping without .tsx runtime loader dependencies.
 * Exports/Usage: Executed via `node --test tests/idle-release-settings-ui.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:http, node:path, typescript, ../src/types/index.ts, ../src/store/daemonStore.ts, ../src/api/daemonClient.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  IDLE_RELEASE_MAX_MINUTES,
  IDLE_RELEASE_MAX_RESIDENT,
  createDefaultWorkbenchSettings,
  mergeIdleReleaseSettings,
  mergeWorkbenchSettings,
  normalizeIdleReleaseSettings,
  normalizeWorkbenchSettings,
} from '../src/types/index.ts';
import { createDaemonStore, type EventSourceLike } from '../src/store/daemonStore.ts';
import { createDaemonClient, type DaemonApiClient } from '../src/api/daemonClient.ts';

const WEB_UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class NoopEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}

test('DEFAULT_IDLE_RELEASE_SETTINGS and createDefaultWorkbenchSettings expose frozen T18 defaults', () => {
  assert.deepEqual(DEFAULT_IDLE_RELEASE_SETTINGS, {
    primaryMinutes: 15,
    automatedMinutes: 3,
    companionMinutes: 5,
    maxIdleResident: 8,
  });
  const defaults = createDefaultWorkbenchSettings();
  assert.deepEqual(defaults.idleRelease, DEFAULT_IDLE_RELEASE_SETTINGS);
  assert.notEqual(defaults.idleRelease, DEFAULT_IDLE_RELEASE_SETTINGS);
});

test('normalizeIdleReleaseSettings and normalizeWorkbenchSettings clamp bounds, preserve 0, and fallback invalid values', () => {
  assert.deepEqual(normalizeIdleReleaseSettings(undefined), DEFAULT_IDLE_RELEASE_SETTINGS);
  assert.deepEqual(normalizeIdleReleaseSettings(null), DEFAULT_IDLE_RELEASE_SETTINGS);
  assert.deepEqual(normalizeIdleReleaseSettings('bad'), DEFAULT_IDLE_RELEASE_SETTINGS);
  assert.deepEqual(normalizeIdleReleaseSettings([]), DEFAULT_IDLE_RELEASE_SETTINGS);

  assert.deepEqual(
    normalizeIdleReleaseSettings({
      primaryMinutes: 0,
      automatedMinutes: 0,
      companionMinutes: 0,
      maxIdleResident: 0,
    }),
    {
      primaryMinutes: 0,
      automatedMinutes: 0,
      companionMinutes: 0,
      maxIdleResident: 0,
    },
  );

  assert.deepEqual(
    normalizeIdleReleaseSettings({
      primaryMinutes: 9999,
      automatedMinutes: 14.6,
      companionMinutes: 1440,
      maxIdleResident: 200,
    }),
    {
      primaryMinutes: IDLE_RELEASE_MAX_MINUTES,
      automatedMinutes: 15,
      companionMinutes: 1440,
      maxIdleResident: IDLE_RELEASE_MAX_RESIDENT,
    },
  );

  assert.deepEqual(
    normalizeIdleReleaseSettings({
      primaryMinutes: -5,
      automatedMinutes: Number.NaN,
      companionMinutes: Number.POSITIVE_INFINITY,
      maxIdleResident: '12',
    }),
    DEFAULT_IDLE_RELEASE_SETTINGS,
  );

  const normalizedWorkbench = normalizeWorkbenchSettings({
    defaultCwd: '/repo',
    idleRelease: { primaryMinutes: 60, maxIdleResident: 0 },
  });
  assert.deepEqual(normalizedWorkbench.idleRelease, {
    primaryMinutes: 60,
    automatedMinutes: 3,
    companionMinutes: 5,
    maxIdleResident: 0,
  });
});

test('mergeWorkbenchSettings and mergeIdleReleaseSettings support partial updates and preserve valid fields', () => {
  const base = createDefaultWorkbenchSettings();
  const step1 = mergeWorkbenchSettings(base, { idleRelease: { primaryMinutes: 30, companionMinutes: 0 } });
  assert.deepEqual(step1.idleRelease, {
    primaryMinutes: 30,
    automatedMinutes: 3,
    companionMinutes: 0,
    maxIdleResident: 8,
  });

  const step2 = mergeWorkbenchSettings(step1, { idleRelease: { maxIdleResident: 99, automatedMinutes: -1 } });
  assert.deepEqual(step2.idleRelease, {
    primaryMinutes: 30,
    automatedMinutes: 3,
    companionMinutes: 0,
    maxIdleResident: 64,
  });

  assert.deepEqual(mergeIdleReleaseSettings(step2.idleRelease, undefined), step2.idleRelease);
});

test('createDaemonClient GET/PUT /api/settings normalizes and round-trips idleRelease', async () => {
  let stored = createDefaultWorkbenchSettings();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        res.end(JSON.stringify({ ok: true, data: stored }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/settings') {
        const patch = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Parameters<typeof mergeWorkbenchSettings>[1];
        stored = mergeWorkbenchSettings(stored, patch);
        res.end(JSON.stringify({ ok: true, data: stored }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const client = createDaemonClient(`http://127.0.0.1:${port}`);
    const initial = await client.getSettings();
    assert.deepEqual(initial.idleRelease, DEFAULT_IDLE_RELEASE_SETTINGS);

    const updated = await client.updateSettings({
      idleRelease: { primaryMinutes: 90, automatedMinutes: 0, maxIdleResident: 16 },
    });
    assert.deepEqual(updated.idleRelease, {
      primaryMinutes: 90,
      automatedMinutes: 0,
      companionMinutes: 5,
      maxIdleResident: 16,
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('createDaemonStore persists partial idleRelease updates via saveSettings', async () => {
  const unimpl = async () => { throw new Error('unexpected'); };
  let persisted = createDefaultWorkbenchSettings();
  const stubClient: DaemonApiClient = {
    baseUrl: 'http://127.0.0.1:4310',
    buildEventsUrl: () => 'http://127.0.0.1:4310/api/events',
    getHealth: async () => ({ ok: true, keepDaemonAlive: true, activeSessions: 0, latestSeq: 1, partnerCount: 0 }),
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
    steerSession: unimpl,
    abortSession: unimpl,
    listPendingPermissions: async () => [],
    respondPermission: unimpl,
    createTaskHandoff: unimpl,
    listTaskHandoffs: async () => [],
    listRoutines: async () => [],
    createRoutine: unimpl,
    updateRoutine: unimpl,
    deleteRoutine: unimpl,
    triggerRoutineNow: unimpl,
    scanImports: async () => [],
    executeImport: unimpl,
    getSettings: async () => persisted,
    updateSettings: async (patch) => {
      persisted = mergeWorkbenchSettings(persisted, patch);
      return persisted;
    },
  };

  const store = createDaemonStore({ createClient: () => stubClient, createEventSource: (u) => new NoopEventSource(u) });
  await store.hydrateSettings();
  assert.deepEqual(store.getState().settings.idleRelease, DEFAULT_IDLE_RELEASE_SETTINGS);

  await store.saveSettings({ idleRelease: { primaryMinutes: 30, maxIdleResident: 12 } });
  assert.deepEqual(store.getState().settings.idleRelease, {
    primaryMinutes: 30,
    automatedMinutes: 3,
    companionMinutes: 5,
    maxIdleResident: 12,
  });

  await store.saveSettings({ idleRelease: { companionMinutes: 0 } });
  assert.deepEqual(store.getState().settings.idleRelease, {
    primaryMinutes: 30,
    automatedMinutes: 3,
    companionMinutes: 0,
    maxIdleResident: 12,
  });
});

test('IdleReleaseSettingsCard, DaemonSettingsDialogs, and DaemonSettingsSection satisfy UI contracts, AST <= 500L/<= 50L limits, and wiring', () => {
  const cardSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/IdleReleaseSettingsCard.tsx'), 'utf8');
  const dialogsSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/DaemonSettingsDialogs.tsx'), 'utf8');
  const daemonSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/DaemonSettingsSection.tsx'), 'utf8');
  const generalSrc = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/features/settings/GeneralSettingsSection.tsx'), 'utf8');

  const settingsZh = fs.readFileSync(path.join(WEB_UI_ROOT, 'src/i18n/locales/zh-CN/settings.json'), 'utf8');

  assert.equal(cardSrc.includes("t('idleRelease.title')"), true);
  assert.equal(cardSrc.includes("t('idleRelease.desc')"), true);
  assert.equal(settingsZh.includes('空闲会话回收'), true);
  assert.equal(settingsZh.includes('释放仅关闭后台空闲进程以节省内存，不丢失历史；下次发消息自动 Resume 续接。'), true);
  for (const needle of [
    'primaryMinutes',
    'automatedMinutes',
    'companionMinutes',
    'maxIdleResident',
    'buildIdleReleaseSelectOptions',
    'embedded',
  ]) {
    assert.equal(cardSrc.includes(needle), true, `Missing expected symbol: ${needle}`);
  }
  for (const zhNeedle of [
    '人工对话空闲释放',
    '15 分钟（推荐）',
    '永不自动释放 (0)',
    '自动化 / MCP 对话空闲释放',
    '3 分钟（推荐）',
    '1:1 伴生理解空闲释放',
    '5 分钟（推荐）',
    '常驻空闲进程上限 (LRU)',
    '8（推荐）',
    '不限制 (0)',
    '（自定义）',
  ]) {
    assert.equal(settingsZh.includes(zhNeedle), true, `Missing expected zh-CN i18n string: ${zhNeedle}`);
  }

  assert.equal(dialogsSrc.includes("from './IdleReleaseSettingsCard.tsx'"), true);
  assert.equal(dialogsSrc.includes('<IdleReleaseSettingsCard'), true);
  assert.equal(dialogsSrc.includes('embedded'), true);
  assert.equal(daemonSrc.includes('s.settings.idleRelease'), true);
  assert.equal(daemonSrc.includes('idleRelease: patch'), true);
  assert.equal(generalSrc.includes('IdleReleaseSettingsCard'), false);

  const ownedFiles = [
    'src/types/settings.ts',
    'src/features/settings/IdleReleaseSettingsCard.tsx',
    'src/features/settings/DaemonSettingsDialogs.tsx',
    'src/features/settings/DaemonSettingsSection.tsx',
    'src/features/settings/GeneralSettingsSection.tsx',
  ];

  for (const rel of ownedFiles) {
    const abs = path.join(WEB_UI_ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split('\n').length;
    assert.ok(lines <= 500, `${rel} exceeds 500 lines: ${lines}`);

    const sf = ts.createSourceFile(abs, content, ts.ScriptTarget.Latest, true, rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const checkNode = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
        const fnLines = end - start + 1;
        assert.ok(fnLines <= 50, `${rel} function at line ${start + 1} has ${fnLines} lines (> 50)`);
      }
      ts.forEachChild(node, checkNode);
    };
    ts.forEachChild(sf, checkNode);
  }
});
