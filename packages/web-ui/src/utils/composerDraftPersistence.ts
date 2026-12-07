/**
 * Purpose: Resilient browser localStorage draft persistence with 300ms debounce, 3-way multi-tab merge, 64-entry LRU, and quota trim.
 * Context: Prevents unsent chat and home composer prompts from being lost across refreshes or mobile background kills.
 * Exports/Usage: Export COMPOSER_DRAFTS_STORAGE_KEY, HOME_DRAFT_SCOPE, createComposerDraftPersistence, and composerDraftPersistence.
 * Prerequisites: Browser localStorage (graceful no-op in Node/SSR) and Node >= 22.18 ESM (erasableSyntaxOnly).
 */

export const COMPOSER_DRAFTS_STORAGE_KEY = 'mbot.composerDrafts.v1';
export const HOME_DRAFT_SCOPE = '__home__';
export const COMPOSER_DRAFT_DEBOUNCE_MS = 300;
export const COMPOSER_DRAFT_MAX_ENTRIES = 64;

export interface PersistedDraftEntry {
  readonly text: string;
  readonly updatedAt: number;
}

export interface PersistedDraftStorePayload {
  readonly version: 1;
  readonly drafts: Record<string, PersistedDraftEntry>;
}

export interface DraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DraftEventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface DraftDocumentTargetLike extends DraftEventTargetLike {
  readonly visibilityState?: string;
}

export interface ComposerDraftPersistenceOptions {
  storageKey?: string;
  debounceMs?: number;
  maxEntries?: number;
  getStorage?: () => DraftStorageLike | null;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  windowTarget?: DraftEventTargetLike | null;
  documentTarget?: DraftDocumentTargetLike | null;
}

export interface ComposerDraftPersistence {
  readAll(): Record<string, string>;
  getDraft(scopeKey: string): string;
  scheduleDraft(scopeKey: string, text: string): void;
  clearDraftNow(scopeKey: string): void;
  flush(): void;
  dispose(): void;
}

interface PendingDraftMutation {
  readonly text: string;
  readonly updatedAt: number;
  readonly cleared: boolean;
}

function getDefaultStorage(): DraftStorageLike | null {
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (!desc || !('value' in desc)) return null;
  }
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function getDefaultWindowTarget(): DraftEventTargetLike | null {
  if (typeof globalThis.window === 'undefined') return null;
  return typeof globalThis.window.addEventListener === 'function' ? globalThis.window : null;
}

function getDefaultDocumentTarget(): DraftDocumentTargetLike | null {
  if (typeof globalThis.document === 'undefined') return null;
  return typeof globalThis.document.addEventListener === 'function' ? globalThis.document : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDraftEntry(raw: unknown): PersistedDraftEntry | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.text !== 'string' || raw.text.length === 0) return null;
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return null;
  return { text: raw.text, updatedAt: raw.updatedAt };
}

function readDraftEntriesFromStorage(storage: DraftStorageLike | null, storageKey: string): Record<string, PersistedDraftEntry> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    const rawDrafts = isPlainRecord(parsed) ? parsed.drafts : null;
    if (!isPlainRecord(rawDrafts)) return {};
    const drafts: Record<string, PersistedDraftEntry> = {};
    for (const [scopeKey, value] of Object.entries(rawDrafts)) {
      const entry = scopeKey ? normalizeDraftEntry(value) : null;
      if (entry) drafts[scopeKey] = entry;
    }
    return drafts;
  } catch {
    return {};
  }
}

function mergeDraftEntries(
  diskDrafts: Record<string, PersistedDraftEntry>,
  pending: ReadonlyMap<string, PendingDraftMutation>,
  maxEntries: number,
): Array<[string, PersistedDraftEntry]> {
  const merged: Record<string, PersistedDraftEntry> = { ...diskDrafts };
  for (const [scopeKey, mutation] of pending) {
    const existing = merged[scopeKey];
    if (existing && existing.updatedAt > mutation.updatedAt) continue;
    if (mutation.cleared) delete merged[scopeKey];
    else merged[scopeKey] = { text: mutation.text, updatedAt: mutation.updatedAt };
  }
  return Object.entries(merged)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, Math.max(0, maxEntries));
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === 'QuotaExceededError'
    || rec.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || rec.code === 22
    || rec.code === 1014;
}

function buildPayloadJson(entries: ReadonlyArray<readonly [string, PersistedDraftEntry]>): string {
  const drafts: Record<string, PersistedDraftEntry> = {};
  for (const [scopeKey, entry] of entries) drafts[scopeKey] = entry;
  const payload: PersistedDraftStorePayload = { version: 1, drafts };
  return JSON.stringify(payload);
}

function writeDraftEntriesWithQuotaTrim(
  storage: DraftStorageLike,
  storageKey: string,
  sortedNewestFirst: Array<[string, PersistedDraftEntry]>,
): void {
  const candidates = [...sortedNewestFirst];
  while (candidates.length > 0) {
    try {
      storage.setItem(storageKey, buildPayloadJson(candidates));
      return;
    } catch (err) {
      if (!isQuotaExceededError(err)) return;
      candidates.pop();
    }
  }
  try {
    storage.removeItem(storageKey);
  } catch {
    // Storage write failed even after clearing; swallow safely.
  }
}

function attachFlushListeners(
  win: DraftEventTargetLike | null,
  doc: DraftDocumentTargetLike | null,
  onFlush: () => void,
): () => void {
  const onVisibilityChange = (): void => {
    if (doc?.visibilityState === 'hidden') onFlush();
  };
  win?.addEventListener('pagehide', onFlush);
  win?.addEventListener('beforeunload', onFlush);
  doc?.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    win?.removeEventListener('pagehide', onFlush);
    win?.removeEventListener('beforeunload', onFlush);
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

interface ResolvedPersistenceConfig {
  readonly storageKey: string;
  readonly debounceMs: number;
  readonly maxEntries: number;
  readonly getStorage: () => DraftStorageLike | null;
  readonly now: () => number;
  readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  readonly win: DraftEventTargetLike | null;
  readonly doc: DraftDocumentTargetLike | null;
}

function resolvePersistenceConfig(options?: ComposerDraftPersistenceOptions): ResolvedPersistenceConfig {
  return {
    storageKey: options?.storageKey ?? COMPOSER_DRAFTS_STORAGE_KEY,
    debounceMs: options?.debounceMs ?? COMPOSER_DRAFT_DEBOUNCE_MS,
    maxEntries: options?.maxEntries ?? COMPOSER_DRAFT_MAX_ENTRIES,
    getStorage: options?.getStorage ?? getDefaultStorage,
    now: options?.now ?? Date.now,
    setTimeoutFn: options?.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeoutFn: options?.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id)),
    win: options?.windowTarget === undefined ? getDefaultWindowTarget() : options.windowTarget,
    doc: options?.documentTarget === undefined ? getDefaultDocumentTarget() : options.documentTarget,
  };
}

function createDraftFlushRuntime(cfg: ResolvedPersistenceConfig) {
  const pending = new Map<string, PendingDraftMutation>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = (): void => {
    if (timer === null) return;
    cfg.clearTimeoutFn(timer);
    timer = null;
  };
  const flush = (): void => {
    clearTimer();
    if (pending.size === 0) return;
    const batch = new Map(pending);
    pending.clear();
    const storage = cfg.getStorage();
    if (!storage) return;
    const diskDrafts = readDraftEntriesFromStorage(storage, cfg.storageKey);
    const merged = mergeDraftEntries(diskDrafts, batch, cfg.maxEntries);
    writeDraftEntriesWithQuotaTrim(storage, cfg.storageKey, merged);
  };
  const scheduleTimer = (): void => {
    clearTimer();
    timer = cfg.setTimeoutFn(flush, cfg.debounceMs);
  };
  return { pending, clearTimer, flush, scheduleTimer };
}

export function createComposerDraftPersistence(
  options?: ComposerDraftPersistenceOptions,
): ComposerDraftPersistence {
  const cfg = resolvePersistenceConfig(options);
  const rt = createDraftFlushRuntime(cfg);
  const detach = attachFlushListeners(cfg.win, cfg.doc, rt.flush);

  return {
    readAll(): Record<string, string> {
      const diskDrafts = readDraftEntriesFromStorage(cfg.getStorage(), cfg.storageKey);
      const out: Record<string, string> = {};
      for (const [scopeKey, entry] of Object.entries(diskDrafts)) out[scopeKey] = entry.text;
      for (const [scopeKey, mutation] of rt.pending) {
        if (mutation.cleared) delete out[scopeKey];
        else out[scopeKey] = mutation.text;
      }
      return out;
    },
    getDraft(scopeKey: string): string {
      const local = rt.pending.get(scopeKey);
      if (local) return local.cleared ? '' : local.text;
      return readDraftEntriesFromStorage(cfg.getStorage(), cfg.storageKey)[scopeKey]?.text ?? '';
    },
    scheduleDraft(scopeKey: string, text: string): void {
      if (!scopeKey) return;
      rt.pending.set(scopeKey, { text, updatedAt: cfg.now(), cleared: text.length === 0 });
      rt.scheduleTimer();
    },
    clearDraftNow(scopeKey: string): void {
      if (!scopeKey) return;
      rt.pending.set(scopeKey, { text: '', updatedAt: cfg.now(), cleared: true });
      rt.flush();
    },
    flush: rt.flush,
    dispose(): void {
      rt.clearTimer();
      rt.pending.clear();
      detach();
    },
  };
}

export const composerDraftPersistence = createComposerDraftPersistence();
