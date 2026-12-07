/**
 * Purpose: Unit & integration tests for resilient web composer draft persistence (debounce, 3-way merge, LRU 64, quota trim, flush, clear-on-send).
 * Context: Runs directly under Node >= 22.18 type stripping with deterministic fake clock, timers, storage, and lifecycle targets.
 * Exports/Usage: Executed via `node --test packages/web-ui/tests/composer-draft-persistence.test.ts`.
 * Prerequisites: node:test, node:assert/strict, ../src/utils/composerDraftPersistence.ts, ../src/store/daemonStore.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { DaemonApiClient } from '../src/api/daemonClient.ts';
import { createDaemonStore } from '../src/store/daemonStore.ts';
import { toScopeKey, type ChatMessageRecord } from '../src/types/index.ts';
import {
  COMPOSER_DRAFT_DEBOUNCE_MS,
  COMPOSER_DRAFT_MAX_ENTRIES,
  COMPOSER_DRAFTS_STORAGE_KEY,
  HOME_DRAFT_SCOPE,
  createComposerDraftPersistence,
  type DraftDocumentTargetLike,
  type DraftEventTargetLike,
  type DraftStorageLike,
} from '../src/utils/composerDraftPersistence.ts';

class MemoryStorage implements DraftStorageLike {
  readonly data = new Map<string, string>();
  setCalls = 0;
  maxSerializedLength = Infinity;

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (value.length > this.maxSerializedLength) {
      const err = new Error('QuotaExceededError') as Error & { code: number };
      err.name = 'QuotaExceededError';
      err.code = 22;
      throw err;
    }
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

class FakeEventTarget implements DraftEventTargetLike {
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

class FakeDocumentTarget extends FakeEventTarget implements DraftDocumentTargetLike {
  visibilityState = 'visible';
}

class FakeTimers {
  private nextId = 1;
  private tasks = new Map<number, { fn: () => void; ms: number }>();

  setTimeoutFn = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.tasks.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeoutFn = (id: ReturnType<typeof setTimeout>): void => {
    this.tasks.delete(id as unknown as number);
  };

  pendingCount(): number {
    return this.tasks.size;
  }

  lastDelayMs(): number | null {
    const values = Array.from(this.tasks.values());
    return values.length > 0 ? values[values.length - 1]!.ms : null;
  }

  runAll(): void {
    const entries = Array.from(this.tasks.entries());
    this.tasks.clear();
    for (const [, task] of entries) task.fn();
  }
}

function readStoredDraftMap(storage: MemoryStorage): Record<string, { text: string; updatedAt: number }> {
  const raw = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
  assert.ok(raw, 'expected persisted payload in storage');
  const parsed = JSON.parse(raw) as { version: number; drafts: Record<string, { text: string; updatedAt: number }> };
  assert.equal(parsed.version, 1);
  return parsed.drafts;
}

test('hydrates valid localStorage drafts and falls back cleanly on corrupt JSON', () => {
  const storage = new MemoryStorage();
  storage.data.set(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({
    version: 1,
    drafts: {
      [HOME_DRAFT_SCOPE]: { text: 'home draft', updatedAt: 100 },
      'c1::root': { text: 'chat draft', updatedAt: 200 },
      badEmpty: { text: '', updatedAt: 300 },
      badTime: { text: 'nope', updatedAt: 'NaN' },
    },
  }));

  const p = createComposerDraftPersistence({ getStorage: () => storage, windowTarget: null, documentTarget: null });
  assert.deepEqual(p.readAll(), {
    [HOME_DRAFT_SCOPE]: 'home draft',
    'c1::root': 'chat draft',
  });
  assert.equal(p.getDraft(HOME_DRAFT_SCOPE), 'home draft');
  assert.equal(p.getDraft('missing::root'), '');

  storage.data.set(COMPOSER_DRAFTS_STORAGE_KEY, '{not-valid-json');
  assert.deepEqual(p.readAll(), {});
  assert.equal(p.getDraft('c1::root'), '');
  p.dispose();
});

test('coalesces rapid edits with 300ms debounce into a single write', () => {
  const storage = new MemoryStorage();
  const timers = new FakeTimers();
  let tick = 1000;
  const p = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++tick,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    windowTarget: null,
    documentTarget: null,
  });

  p.scheduleDraft('c1::root', 'h');
  p.scheduleDraft('c1::root', 'he');
  p.scheduleDraft('c1::root', 'hello');
  assert.equal(storage.setCalls, 0);
  assert.equal(timers.pendingCount(), 1);
  assert.equal(timers.lastDelayMs(), COMPOSER_DRAFT_DEBOUNCE_MS);
  assert.equal(p.getDraft('c1::root'), 'hello');

  timers.runAll();
  assert.equal(storage.setCalls, 1);
  assert.equal(readStoredDraftMap(storage)['c1::root']?.text, 'hello');
  p.dispose();
});

test('flushes immediately on pagehide, visibilitychange(hidden), and beforeunload', () => {
  const storage = new MemoryStorage();
  const timers = new FakeTimers();
  const win = new FakeEventTarget();
  const doc = new FakeDocumentTarget();
  let tick = 10;
  const p = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++tick,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    windowTarget: win,
    documentTarget: doc,
  });

  p.scheduleDraft('c1::root', 'flush pagehide');
  win.emit('pagehide');
  assert.equal(readStoredDraftMap(storage)['c1::root']?.text, 'flush pagehide');
  assert.equal(timers.pendingCount(), 0);

  p.scheduleDraft('c2::root', 'stay pending on visible');
  doc.visibilityState = 'visible';
  doc.emit('visibilitychange');
  assert.equal(readStoredDraftMap(storage)['c2::root'], undefined);

  doc.visibilityState = 'hidden';
  doc.emit('visibilitychange');
  assert.equal(readStoredDraftMap(storage)['c2::root']?.text, 'stay pending on visible');

  p.scheduleDraft(HOME_DRAFT_SCOPE, 'flush beforeunload');
  win.emit('beforeunload');
  assert.equal(readStoredDraftMap(storage)[HOME_DRAFT_SCOPE]?.text, 'flush beforeunload');
  p.dispose();
});

test('performs 3-way multi-tab non-clobbering merge across scopes and tombstones', () => {
  const storage = new MemoryStorage();
  const timersA = new FakeTimers();
  const timersB = new FakeTimers();
  let clock = 100;

  const tabA = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++clock,
    setTimeoutFn: timersA.setTimeoutFn,
    clearTimeoutFn: timersA.clearTimeoutFn,
    windowTarget: null,
    documentTarget: null,
  });
  const tabB = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++clock,
    setTimeoutFn: timersB.setTimeoutFn,
    clearTimeoutFn: timersB.clearTimeoutFn,
    windowTarget: null,
    documentTarget: null,
  });

  tabA.scheduleDraft('scope-a::root', 'draft from tab A');
  tabB.scheduleDraft('scope-b::root', 'draft from tab B');
  timersA.runAll();
  timersB.runAll();

  let stored = readStoredDraftMap(storage);
  assert.equal(stored['scope-a::root']?.text, 'draft from tab A');
  assert.equal(stored['scope-b::root']?.text, 'draft from tab B');

  // Tab A clears scope-a without touching Tab B's scope-b
  tabA.clearDraftNow('scope-a::root');
  stored = readStoredDraftMap(storage);
  assert.equal(stored['scope-a::root'], undefined);
  assert.equal(stored['scope-b::root']?.text, 'draft from tab B');

  tabA.dispose();
  tabB.dispose();
});

test('enforces 64-entry LRU cap by evicting oldest updatedAt drafts', () => {
  const storage = new MemoryStorage();
  const timers = new FakeTimers();
  let clock = 0;
  const p = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++clock,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    windowTarget: null,
    documentTarget: null,
  });

  const total = COMPOSER_DRAFT_MAX_ENTRIES + 6;
  for (let i = 1; i <= total; i += 1) {
    p.scheduleDraft(`conv-${i}::root`, `text-${i}`);
  }
  timers.runAll();

  const stored = readStoredDraftMap(storage);
  const keys = Object.keys(stored);
  assert.equal(keys.length, COMPOSER_DRAFT_MAX_ENTRIES);
  for (let i = 1; i <= 6; i += 1) assert.equal(stored[`conv-${i}::root`], undefined);
  for (let i = 7; i <= total; i += 1) assert.equal(stored[`conv-${i}::root`]?.text, `text-${i}`);
  p.dispose();
});

test('handles QuotaExceededError by progressively trimming oldest entries without throwing', () => {
  const storage = new MemoryStorage();
  const timers = new FakeTimers();
  let clock = 0;
  const p = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++clock,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    windowTarget: null,
    documentTarget: null,
  });

  for (let i = 1; i <= 5; i += 1) {
    p.scheduleDraft(`scope-${i}::root`, 'x'.repeat(40));
  }
  storage.maxSerializedLength = 240;
  assert.doesNotThrow(() => timers.runAll());

  const stored = readStoredDraftMap(storage);
  assert.ok(Object.keys(stored).length >= 1 && Object.keys(stored).length < 5);
  assert.equal(stored['scope-5::root']?.text, 'x'.repeat(40));

  // Even zero-byte quota never throws
  storage.maxSerializedLength = 0;
  p.scheduleDraft('scope-6::root', 'anything');
  assert.doesNotThrow(() => p.flush());
  p.dispose();
});

test('daemonStore hydrates drafts and clears persisted draft ONLY after sendMessage succeeds', async () => {
  const storage = new MemoryStorage();
  const timers = new FakeTimers();
  let clock = 500;
  storage.data.set(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({
    version: 1,
    drafts: {
      'conv-1::root': { text: 'hydrated prompt', updatedAt: 400 },
    },
  }));

  const persistence = createComposerDraftPersistence({
    getStorage: () => storage,
    now: () => ++clock,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    windowTarget: null,
    documentTarget: null,
  });

  let shouldFail = true;
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:4317',
    async postMessage(input: { conversationId: string; threadId?: string | null; content: string }) {
      if (shouldFail) throw new Error('network error');
      const userMessage: ChatMessageRecord = {
        rowId: 1,
        id: 'm1',
        streamSeq: 1,
        conversationId: input.conversationId,
        threadId: input.threadId ?? null,
        senderKind: 'user',
        senderId: 'user',
        content: input.content,
        mentions: [],
        createdAt: '2026-12-06T10:00:00Z',
      };
      return { userMessage, dispatches: [] };
    },
  } as unknown as DaemonApiClient;

  const store = createDaemonStore({ createClient: () => fakeClient, draftPersistence: persistence });
  const scopeKey = toScopeKey('conv-1', null);
  assert.equal(store.getState().draftsByScope[scopeKey], 'hydrated prompt');

  store.setDraft('conv-1', null, 'edited unsent prompt');
  timers.runAll();
  assert.equal(readStoredDraftMap(storage)[scopeKey]?.text, 'edited unsent prompt');

  // Failed send MUST retain both RAM and persisted draft
  await assert.rejects(() => store.sendMessage({ conversationId: 'conv-1', threadId: null, content: 'edited unsent prompt' }));
  assert.equal(store.getState().draftsByScope[scopeKey], 'edited unsent prompt');
  assert.equal(readStoredDraftMap(storage)[scopeKey]?.text, 'edited unsent prompt');

  // Successful send clears both RAM and persisted draft immediately
  shouldFail = false;
  await store.sendMessage({ conversationId: 'conv-1', threadId: null, content: 'edited unsent prompt' });
  assert.equal(store.getState().draftsByScope[scopeKey], '');
  const rawAfterClear = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
  const draftsAfterClear = rawAfterClear ? (JSON.parse(rawAfterClear) as { drafts: Record<string, unknown> }).drafts : {};
  assert.equal(draftsAfterClear[scopeKey], undefined);
  persistence.dispose();
});

test('useHeroComposerState wires HOME_DRAFT_SCOPE hydration and clear-after-createAndSend', () => {
  const heroPath = fileURLToPath(new URL('../src/features/home/useHeroComposerState.ts', import.meta.url));
  const src = fs.readFileSync(heroPath, 'utf8');
  assert.match(src, /composerDraftPersistence\.getDraft\(HOME_DRAFT_SCOPE\)/);
  assert.match(src, /composerDraftPersistence\.scheduleDraft\(HOME_DRAFT_SCOPE,\s*nextText\)/);
  assert.match(src, /await daemonStore\.createAndSend\([\s\S]*?\);\s*composerDraftPersistence\.clearDraftNow\(HOME_DRAFT_SCOPE\)/);
});
