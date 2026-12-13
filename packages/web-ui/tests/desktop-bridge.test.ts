/**
 * Purpose: Unit tests for browser-safe Tauri desktopBridge helpers, storage defaults, and unfocused SSE notifications.
 * Context: Verifies desktop detection, IPC fallback safety, :4310 base URL defaults, and notification filtering without @tauri-apps/* deps.
 * Exports/Usage: Executed via `node --test tests/desktop-bridge.test.ts` or `npm --prefix packages/web-ui run verify`.
 * Prerequisites: Node >= 22.18.0, ../src/utils/desktopBridge.ts, ../src/store/storage.ts, ../src/store/daemonStore.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import { readStoredDaemonBaseUrl, writeStoredDaemonBaseUrl } from '../src/store/storage.ts';
import type { DaemonStreamEnvelope, RegisteredPartnerRecord } from '../src/types/index.ts';
import {
  DEFAULT_DESKTOP_DAEMON_URL,
  ensureDaemonRunning,
  getDesktopStatus,
  invokeDesktopCommand,
  isTauriDesktopRuntime,
  notifyDesktopForStreamEnvelope,
  notifyDesktopIfUnfocused,
  pickWorkspaceDirectory,
  resolveDefaultDaemonBaseUrl,
  restartDaemon,
  setKeepDaemonAlive,
  type DesktopWindowLike,
} from '../src/utils/desktopBridge.ts';

function createFakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}

function makePartner(partnerId: string, name: string): Pick<RegisteredPartnerRecord, 'partnerId' | 'name'> {
  return { partnerId, name };
}

function makeMessageEnvelope(overrides: {
  isReplay?: boolean;
  conversationId?: string;
  senderKind?: 'user' | 'partner' | 'system';
  senderId?: string;
  content?: string;
} = {}): DaemonStreamEnvelope {
  const conversationId = overrides.conversationId ?? 'conv-1';
  return {
    seq: 10,
    conversationId,
    threadId: null,
    timestamp: '2026-12-07T16:00:00Z',
    isReplay: overrides.isReplay,
    payload: {
      type: 'message_created',
      message: {
        rowId: 10,
        id: 'msg-10',
        streamSeq: 10,
        conversationId,
        threadId: null,
        senderKind: overrides.senderKind ?? 'partner',
        senderId: overrides.senderId ?? 'alpha',
        content: overrides.content ?? 'Task completed successfully.',
        mentions: [],
        createdAt: '2026-12-07T16:00:00Z',
      },
    },
  };
}

function makePermissionEnvelope(overrides: {
  isReplay?: boolean;
  conversationId?: string;
  status?: 'pending' | 'selected' | 'cancelled';
  toolName?: string;
  summary?: string;
  partnerId?: string;
} = {}): DaemonStreamEnvelope {
  const conversationId = overrides.conversationId ?? 'conv-1';
  return {
    seq: 11,
    conversationId,
    threadId: null,
    timestamp: '2026-12-07T16:00:01Z',
    isReplay: overrides.isReplay,
    payload: {
      type: 'permission_ticket',
      ticket: {
        requestId: 'req-1',
        daemonSessionId: 'ds-1',
        conversationId,
        threadId: null,
        partnerId: overrides.partnerId ?? 'alpha',
        toolName: overrides.toolName ?? 'run_command',
        summary: overrides.summary ?? 'Execute npm run verify',
        options: [{ optionId: 'allow', name: 'Allow' }],
        status: overrides.status ?? 'pending',
        createdAt: '2026-12-07T16:00:01Z',
      },
    },
  };
}

describe('desktopBridge runtime & URL resolution', () => {
  it('detects Tauri runtime only when Tauri markers or tauri origins are present', () => {
    assert.equal(isTauriDesktopRuntime(undefined), false);
    assert.equal(isTauriDesktopRuntime(null), false);
    assert.equal(isTauriDesktopRuntime({}), false);
    assert.equal(isTauriDesktopRuntime({ __TAURI_INTERNALS__: null, __TAURI__: null }), false);
    assert.equal(isTauriDesktopRuntime({ location: { protocol: 'http:', hostname: 'localhost' } }), false);

    assert.equal(isTauriDesktopRuntime({ __TAURI_INTERNALS__: {} }), true);
    assert.equal(isTauriDesktopRuntime({ __TAURI__: {} }), true);
    assert.equal(isTauriDesktopRuntime({ location: { protocol: 'tauri:', hostname: 'localhost' } }), true);
    assert.equal(isTauriDesktopRuntime({ location: { protocol: 'http:', hostname: 'tauri.localhost' } }), true);
    assert.equal(isTauriDesktopRuntime({ location: { protocol: 'https:', hostname: 'tauri.localhost' } }), true);
  });

  it('resolves default daemon URL based on stored value and runtime', () => {
    const tauriWin: DesktopWindowLike = { __TAURI_INTERNALS__: {} };
    const browserWin: DesktopWindowLike = { location: { protocol: 'http:', hostname: 'localhost' } };

    assert.equal(resolveDefaultDaemonBaseUrl(undefined, browserWin), '');
    assert.equal(resolveDefaultDaemonBaseUrl('   ', browserWin), '');
    assert.equal(resolveDefaultDaemonBaseUrl('  http://127.0.0.1:4999  ', browserWin), 'http://127.0.0.1:4999');

    assert.equal(resolveDefaultDaemonBaseUrl(undefined, tauriWin), DEFAULT_DESKTOP_DAEMON_URL);
    assert.equal(resolveDefaultDaemonBaseUrl('', tauriWin), DEFAULT_DESKTOP_DAEMON_URL);
    assert.equal(resolveDefaultDaemonBaseUrl('http://127.0.0.1:4555', tauriWin), 'http://127.0.0.1:4555');
  });

  it('wires storage and createDaemonStore default daemonBaseUrl in Tauri runtime', () => {
    const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    try {
      Object.defineProperty(globalThis, 'localStorage', { value: createFakeStorage(), configurable: true });
      Object.defineProperty(globalThis, 'window', {
        value: { __TAURI_INTERNALS__: {} },
        configurable: true,
      });

      assert.equal(readStoredDaemonBaseUrl(), DEFAULT_DESKTOP_DAEMON_URL);
      const tauriStore = createDaemonStore();
      assert.equal(tauriStore.getState().daemonBaseUrl, DEFAULT_DESKTOP_DAEMON_URL);

      writeStoredDaemonBaseUrl('http://127.0.0.1:4399/');
      assert.equal(readStoredDaemonBaseUrl(), 'http://127.0.0.1:4399');

      writeStoredDaemonBaseUrl('');
      assert.equal(readStoredDaemonBaseUrl(), DEFAULT_DESKTOP_DAEMON_URL);

      Object.defineProperty(globalThis, 'window', {
        value: { location: { protocol: 'http:', hostname: 'localhost' } },
        configurable: true,
      });
      assert.equal(readStoredDaemonBaseUrl(), '');
      const browserStore = createDaemonStore();
      assert.equal(browserStore.getState().daemonBaseUrl, '');
    } finally {
      if (prevWindowDesc) Object.defineProperty(globalThis, 'window', prevWindowDesc);
      else delete (globalThis as Record<string, unknown>).window;
      if (prevStorageDesc) Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
      else delete (globalThis as Record<string, unknown>).localStorage;
    }
  });
});

describe('desktopBridge IPC & notifications', () => {
  it('invokes IPC commands safely across __TAURI__.core and __TAURI_INTERNALS__', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const statusSnapshot = {
      daemonUrl: DEFAULT_DESKTOP_DAEMON_URL,
      daemonStatus: 'running' as const,
      managedByDesktop: true,
      keepDaemonAlive: true,
      workspaceRoot: '/workspace/demo',
      platform: 'macos',
    };
    const coreWin: DesktopWindowLike = {
      __TAURI__: {
        core: {
          invoke: async <T>(command: string, args?: Record<string, unknown>) => {
            calls.push({ command, args });
            return statusSnapshot as T;
          },
        },
      },
    };
    const internalsWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          if (command === 'pick_workspace_directory') return '/workspace/demo' as T;
          return {
            ...statusSnapshot,
            keepDaemonAlive: args?.enabled === true,
          } as T;
        },
      },
    };

    assert.equal(await invokeDesktopCommand('get_desktop_status', undefined, {}), null);
    const status = await getDesktopStatus(coreWin);
    assert.deepEqual(status, statusSnapshot);
    assert.deepEqual(await ensureDaemonRunning(coreWin), statusSnapshot);
    assert.deepEqual(await restartDaemon(coreWin), statusSnapshot);
    assert.deepEqual(await setKeepDaemonAlive(false, internalsWin), {
      ...statusSnapshot,
      keepDaemonAlive: false,
    });
    assert.equal(await pickWorkspaceDirectory(internalsWin), '/workspace/demo');

    assert.deepEqual(
      calls.map((c) => c.command),
      ['get_desktop_status', 'ensure_daemon_running', 'restart_daemon', 'set_keep_daemon_alive', 'pick_workspace_directory'],
    );
    assert.deepEqual(calls[3]?.args, { enabled: false });

    const failingWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async () => { throw new Error('ipc boom'); },
      },
    };
    assert.equal(await invokeDesktopCommand('restart_daemon', undefined, failingWin), null);
  });

  it('notifies only when in Tauri runtime and document is hidden or unfocused', async () => {
    const sent: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const tauriWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          sent.push({ command, args });
          return undefined as T;
        },
      },
    };

    assert.equal(
      await notifyDesktopIfUnfocused({ title: 'T', body: 'B' }, { win: {}, doc: { hidden: true, hasFocus: () => false } }),
      false,
    );
    assert.equal(
      await notifyDesktopIfUnfocused({ title: 'T', body: 'B' }, { win: tauriWin, doc: { hidden: false, hasFocus: () => true } }),
      false,
    );
    assert.equal(sent.length, 0);

    assert.equal(
      await notifyDesktopIfUnfocused({ title: 'Hidden', body: 'Msg 1' }, { win: tauriWin, doc: { hidden: true, hasFocus: () => true } }),
      true,
    );
    assert.equal(
      await notifyDesktopIfUnfocused({ title: 'Blurred', body: 'Msg 2' }, { win: tauriWin, doc: { hidden: false, hasFocus: () => false } }),
      true,
    );
    assert.deepEqual(sent, [
      { command: 'show_native_notification', args: { title: 'Hidden', body: 'Msg 1' } },
      { command: 'show_native_notification', args: { title: 'Blurred', body: 'Msg 2' } },
    ]);

    const rejectingWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async () => { throw new Error('notification error'); },
      },
    };
    assert.equal(
      await notifyDesktopIfUnfocused({ title: 'Err', body: 'Msg' }, { win: rejectingWin, doc: { hidden: true } }),
      false,
    );
  });

  it('filters SSE envelopes and formats partner replies and pending permissions', async () => {
    const sent: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const tauriWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          sent.push({ command, args });
          return undefined as T;
        },
      },
    };
    const runtime = { win: tauriWin, doc: { hidden: false, hasFocus: () => false } };
    const partners = [makePartner('alpha', '全局助理')];

    assert.equal(await notifyDesktopForStreamEnvelope(makeMessageEnvelope({ isReplay: true }), { partners }, runtime), false);
    assert.equal(await notifyDesktopForStreamEnvelope(makeMessageEnvelope({ senderKind: 'user' }), { partners }, runtime), false);
    assert.equal(await notifyDesktopForStreamEnvelope(makeMessageEnvelope({ content: 'NO_REPLY' }), { partners }, runtime), false);
    assert.equal(await notifyDesktopForStreamEnvelope(makeMessageEnvelope({ content: '   \n  ' }), { partners }, runtime), false);
    assert.equal(await notifyDesktopForStreamEnvelope(makePermissionEnvelope({ status: 'selected' }), { partners }, runtime), false);
    assert.equal(sent.length, 0);

    const longReply = `${'A'.repeat(140)}\nnext line`;
    assert.equal(await notifyDesktopForStreamEnvelope(makeMessageEnvelope({ content: longReply }), { partners }, runtime), true);
    assert.equal(await notifyDesktopForStreamEnvelope(makePermissionEnvelope(), { partners }, runtime), true);

    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.args?.title, '全局助理');
    assert.equal(typeof sent[0]?.args?.body, 'string');
    assert.ok((sent[0]?.args?.body as string).length <= 120);
    assert.ok((sent[0]?.args?.body as string).endsWith('…'));

    assert.equal(sent[1]?.args?.title, 'MBot 权限确认');
    assert.match(sent[1]?.args?.body as string, /全局助理/);
    assert.match(sent[1]?.args?.body as string, /run_command/);
    assert.match(sent[1]?.args?.body as string, /Execute npm run verify/);
  });

  it('uses group title with partner-attributed body for group conversations while preserving partner title for dedicated chats', async () => {
    const sent: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const tauriWin: DesktopWindowLike = {
      __TAURI_INTERNALS__: {
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          sent.push({ command, args });
          return undefined as T;
        },
      },
    };
    const runtime = { win: tauriWin, doc: { hidden: true } };
    const partners = [makePartner('alpha', '全局助理')];
    const conversations = [
      { id: 'conv-group', kind: 'group' as const, title: '核心研发群', dedicatedPartnerId: null },
      { id: 'conv-dedicated', kind: 'group' as const, title: '专属窗口', dedicatedPartnerId: 'alpha' },
    ];

    assert.equal(
      await notifyDesktopForStreamEnvelope(
        makeMessageEnvelope({ conversationId: 'conv-group', content: '发布已完成' }),
        { partners, conversations },
        runtime,
      ),
      true,
    );
    assert.equal(
      await notifyDesktopForStreamEnvelope(
        makePermissionEnvelope({ conversationId: 'conv-group' }),
        { partners, conversations },
        runtime,
      ),
      true,
    );
    assert.equal(
      await notifyDesktopForStreamEnvelope(
        makeMessageEnvelope({ conversationId: 'conv-dedicated', content: '一对一回复' }),
        { partners, conversations },
        runtime,
      ),
      true,
    );

    assert.equal(sent.length, 3);
    assert.equal(sent[0]?.args?.title, '核心研发群');
    assert.equal(sent[0]?.args?.body, '全局助理: 发布已完成');
    assert.equal(sent[1]?.args?.title, '核心研发群 · 权限确认');
    assert.match(sent[1]?.args?.body as string, /全局助理 请求 run_command/);
    assert.equal(sent[2]?.args?.title, '全局助理');
    assert.equal(sent[2]?.args?.body, '一对一回复');
  });
});
