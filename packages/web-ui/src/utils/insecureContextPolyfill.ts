/**
 * Purpose: Startup polyfills for plain HTTP / LAN insecure browser contexts (`navigator.clipboard.writeText` and `crypto.randomUUID`).
 * Context: Mirrors Cindy's apps/web/shim.js so third-party libs and any future components work seamlessly over `http://<lan-ip>:<port>`.
 * Exports/Usage: Call installInsecureContextPolyfills() at the top of src/main.tsx before mounting React.
 * Prerequisites: ./clipboard.ts.
 */
import { copyViaExecCommand } from './clipboard.ts';

function generateFallbackUuid(cryptoObj?: { getRandomValues?: (arr: Uint8Array) => Uint8Array }): string {
  if (typeof cryptoObj?.getRandomValues === 'function') {
    const bytes = cryptoObj.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function installRandomUuidPolyfill(targetGlobal: Record<string, unknown>): void {
  try {
    let cryptoObj = targetGlobal.crypto as Record<string, unknown> | undefined;
    if (!cryptoObj) {
      cryptoObj = {};
      Object.defineProperty(targetGlobal, 'crypto', { value: cryptoObj, configurable: true, writable: true });
    }
    if (typeof cryptoObj.randomUUID === 'function') return;
    const fn = () => generateFallbackUuid(cryptoObj as { getRandomValues?: (arr: Uint8Array) => Uint8Array });
    try {
      Object.defineProperty(cryptoObj, 'randomUUID', { value: fn, configurable: true, writable: true });
    } catch {
      cryptoObj.randomUUID = fn;
    }
  } catch {
    // Ignore read-only global crypto environments.
  }
}

function installClipboardPolyfill(nav: Record<string, unknown> | undefined): void {
  if (!nav) return;
  try {
    const existing = nav.clipboard as { writeText?: unknown } | undefined;
    if (existing && typeof existing.writeText === 'function') return;
    const fallbackClipboard = {
      writeText: (text: string): Promise<void> =>
        copyViaExecCommand(text)
          ? Promise.resolve()
          : Promise.reject(new Error('copy_command_failed')),
    };
    try {
      Object.defineProperty(nav, 'clipboard', {
        value: fallbackClipboard,
        configurable: true,
        writable: true,
      });
    } catch {
      nav.clipboard = fallbackClipboard;
    }
  } catch {
    // Ignore locked navigator environments.
  }
}

export function installInsecureContextPolyfills(options?: {
  readonly globalObject?: Record<string, unknown>;
  readonly navigatorObject?: Record<string, unknown>;
}): void {
  const g = options?.globalObject ?? (globalThis as unknown as Record<string, unknown>);
  const nav =
    options?.navigatorObject ??
    (typeof navigator !== 'undefined' ? (navigator as unknown as Record<string, unknown>) : undefined);
  installRandomUuidPolyfill(g);
  installClipboardPolyfill(nav);
}
