/**
 * Purpose: Unified browser clipboard helper with automatic `document.execCommand('copy')` fallback for plain HTTP / LAN contexts.
 * Context: Consumed by all copy buttons across web-ui (chat, sidebar, workspace-hub, file-viewer, partners) and insecureContextPolyfill.
 * Exports/Usage: Export copyViaExecCommand and copyTextToClipboard from './clipboard.ts'.
 * Prerequisites: Browser DOM APIs (gracefully returns false in non-DOM test environments).
 */

export function copyViaExecCommand(text: string): boolean {
  if (!text || typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  const prevActive = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
  try {
    textarea.focus();
    textarea.select();
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, text.length);
    }
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    prevActive?.focus?.();
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand copy on non-HTTPS LAN, lost focus, or denied permissions.
    }
  }
  return copyViaExecCommand(text);
}
