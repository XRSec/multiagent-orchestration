/**
 * Purpose: Cross-platform mobile touch detection and Enter-to-submit vs Enter-to-newline policy for all chat composers.
 * Context: Prevents soft-keyboard Enter from accidentally submitting messages on Android/iOS touch shells while preserving desktop Enter=submit and Cmd/Ctrl+Enter on external keyboards.
 * Exports/Usage: Export MobileEnterKeyEventLike, MobileTouchWindowLike, isMobileTouchComposerRuntime, shouldSubmitComposerOnEnter, resolveComposerEnterKeyHint, and resolveComposerPlaceholder.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../utils/androidShellBridge.ts, ../../utils/desktopBridge.ts.
 */
import { isAndroidShell } from '../../utils/androidShellBridge.ts';
import { isTauriMobileRuntime } from '../../utils/desktopBridge.ts';

export interface MobileEnterKeyEventLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: { readonly isComposing?: boolean } | null;
}

export interface MobileTouchWindowLike {
  readonly matchMedia?: (query: string) => { readonly matches: boolean } | null | undefined;
  readonly __MBOT_ANDROID_SHELL__?: unknown;
  readonly __TAURI__?: unknown;
  readonly __TAURI_INTERNALS__?: unknown;
  readonly location?: {
    readonly protocol?: string;
    readonly hostname?: string;
    readonly origin?: string;
    readonly search?: string;
  } | null;
  readonly navigator?: { readonly userAgent?: string } | null;
}

const MOBILE_TOUCH_MEDIA_QUERY = '(pointer: coarse) and (hover: none)';
const DESKTOP_COMPOSER_PLACEHOLDER = '输入消息，@ 点名伙伴 · / 快捷指令 · Enter 发送 · Shift+Enter 换行';
const MOBILE_COMPOSER_PLACEHOLDER = '输入消息，@ 点名伙伴 · / 快捷指令';

export function isMobileTouchComposerRuntime(win?: MobileTouchWindowLike | null): boolean {
  const target = win !== undefined ? win : (typeof window !== 'undefined' ? window : null);
  if (!target) return false;
  if (isAndroidShell(target as never) || isTauriMobileRuntime(target as never)) return true;
  return Boolean(target.matchMedia?.(MOBILE_TOUCH_MEDIA_QUERY)?.matches);
}

function isBlockedByImeOrNonEnter(event: MobileEnterKeyEventLike, isComposing: boolean): boolean {
  return event.key !== 'Enter' || isComposing || Boolean(event.nativeEvent?.isComposing) || event.keyCode === 229;
}

export function shouldSubmitComposerOnEnter(
  event: MobileEnterKeyEventLike,
  isComposing: boolean,
  isMobileTouch?: boolean,
): boolean {
  if (isBlockedByImeOrNonEnter(event, isComposing)) return false;
  const mobile = isMobileTouch !== undefined ? isMobileTouch : isMobileTouchComposerRuntime();
  if (mobile) return Boolean((event.metaKey || event.ctrlKey) && !event.shiftKey);
  return !event.shiftKey;
}

export function resolveComposerEnterKeyHint(isMobileTouch: boolean): 'enter' | undefined {
  return isMobileTouch ? 'enter' : undefined;
}

export function resolveComposerPlaceholder(customPlaceholder: string | undefined, isMobileTouch: boolean): string {
  if (customPlaceholder !== undefined && customPlaceholder.length > 0) return customPlaceholder;
  return isMobileTouch ? MOBILE_COMPOSER_PLACEHOLDER : DESKTOP_COMPOSER_PLACEHOLDER;
}
