/**
 * Purpose: Self-healing reload guard for stale Vite preload chunks, failed asset loads, and empty-root BFCache wakes.
 * Context: Prevents blank screens after atomic UI deploys or mobile WebView BFCache restoration with a 15s cooldown.
 * Exports/Usage: Call installModulePreloadSelfHeal() in src/main.tsx before createRoot().
 * Prerequisites: Browser window/document/sessionStorage APIs (safe fallback when storage throws in private mode).
 */
export const SELF_HEAL_STORAGE_KEY = 'mbot.bootSelfHeal.v1';
export const SELF_HEAL_COOLDOWN_MS = 15_000;
export const SELF_HEAL_QUERY_PARAM = '_mbot_heal';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SelfHealOptions {
  readonly targetWindow?: EventTarget & {
    location?: { href?: string; replace?: (url: string) => void; reload?: () => void };
    sessionStorage?: StorageLike;
  };
  readonly targetDocument?: { getElementById?: (id: string) => HTMLElementLike | null };
  readonly storage?: StorageLike | null;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly replaceUrl?: (nextUrl: string) => void;
}

interface HTMLElementLike {
  readonly children?: { readonly length: number };
}

interface AssetTargetLike {
  readonly tagName?: string;
  readonly src?: string;
  readonly href?: string;
  readonly rel?: string;
}

const installedWindows = new WeakSet<object>();

export function buildCacheBustUrl(href: string, nowMs: number): string {
  try {
    const parsed = new URL(href);
    parsed.searchParams.set(SELF_HEAL_QUERY_PARAM, String(nowMs));
    return parsed.toString();
  } catch {
    const sep = href.includes('?') ? '&' : '?';
    return `${href}${sep}${SELF_HEAL_QUERY_PARAM}=${nowMs}`;
  }
}

function parseTimestamp(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function readLastHealTimestamp(
  storage: StorageLike | null | undefined,
  href?: string,
): number | null {
  let fromStorage: number | null = null;
  if (storage) {
    try {
      fromStorage = parseTimestamp(storage.getItem(SELF_HEAL_STORAGE_KEY));
    } catch {
      fromStorage = null;
    }
  }
  let fromQuery: number | null = null;
  if (href) {
    try {
      fromQuery = parseTimestamp(new URL(href).searchParams.get(SELF_HEAL_QUERY_PARAM));
    } catch {
      fromQuery = null;
    }
  }
  if (fromStorage !== null && fromQuery !== null) return Math.max(fromStorage, fromQuery);
  return fromStorage ?? fromQuery;
}

export function canAttemptSelfHeal(
  nowMs: number,
  lastTs: number | null,
  cooldownMs = SELF_HEAL_COOLDOWN_MS,
): boolean {
  if (lastTs === null) return true;
  if (nowMs < lastTs) return true;
  return nowMs - lastTs >= cooldownMs;
}

export function isCriticalAssetLoadError(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as AssetTargetLike;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'SCRIPT') return typeof el.src === 'string' && el.src.length > 0;
  if (tag === 'LINK') {
    const isCriticalRel = el.rel === 'stylesheet' || el.rel === 'modulepreload';
    return isCriticalRel && typeof el.href === 'string' && el.href.length > 0;
  }
  return false;
}

export function isEmptyRootBfcacheShow(
  event: { readonly persisted?: boolean } | null | undefined,
  rootEl: HTMLElementLike | null | undefined,
): boolean {
  if (!event?.persisted) return false;
  if (!rootEl) return true;
  return (rootEl.children?.length ?? 0) === 0;
}

export function triggerSelfHealReload(options: SelfHealOptions = {}): boolean {
  const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  const storage = options.storage !== undefined ? options.storage : win?.sessionStorage;
  const nowMs = (options.now ?? Date.now)();
  const cooldownMs = options.cooldownMs ?? SELF_HEAL_COOLDOWN_MS;
  const href = win?.location?.href ?? 'http://localhost/';
  const lastTs = readLastHealTimestamp(storage, href);

  if (!canAttemptSelfHeal(nowMs, lastTs, cooldownMs)) return false;

  if (storage) {
    try {
      storage.setItem(SELF_HEAL_STORAGE_KEY, String(nowMs));
    } catch {
      // Ignore private-mode storage QuotaExceededError / SecurityError.
    }
  }

  const nextUrl = buildCacheBustUrl(href, nowMs);
  if (options.replaceUrl) {
    options.replaceUrl(nextUrl);
    return true;
  }
  if (typeof win?.location?.replace === 'function') {
    win.location.replace(nextUrl);
    return true;
  }
  win?.location?.reload?.();
  return true;
}

export function installModulePreloadSelfHeal(options: SelfHealOptions = {}): () => void {
  const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  const doc = options.targetDocument ?? (typeof document !== 'undefined' ? document : undefined);
  if (!win || installedWindows.has(win)) return () => {};
  installedWindows.add(win);

  const onPreloadError = (event: Event): void => {
    event.preventDefault?.();
    triggerSelfHealReload(options);
  };
  const onAssetError = (event: Event): void => {
    if (isCriticalAssetLoadError(event.target)) {
      triggerSelfHealReload(options);
    }
  };
  const onPageShow = (event: Event): void => {
    const rootEl = doc?.getElementById?.('root') ?? null;
    if (isEmptyRootBfcacheShow(event as { persisted?: boolean }, rootEl)) {
      triggerSelfHealReload(options);
    }
  };

  win.addEventListener('vite:preloadError', onPreloadError);
  win.addEventListener('error', onAssetError, true);
  win.addEventListener('pageshow', onPageShow);

  return () => {
    installedWindows.delete(win);
    win.removeEventListener('vite:preloadError', onPreloadError);
    win.removeEventListener('error', onAssetError, true);
    win.removeEventListener('pageshow', onPageShow);
  };
}
