/**
 * Purpose: Unit, regression, and SSR tests for Track T138 (mobile touch soft-keyboard Enter-to-newline across all 4 chat inputs).
 * Context: Verifies mobileEnterPolicy runtime detection, Enter submission rules, SSR enterKeyHint/placeholder across ComposerBar/HeroComposer/ThreadDrawer/RightSidebarBtwTab, and @mention//slash Enter priority.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 tests/t138-mobile-composer-enter-newline.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, react, react-dom/server, typescript.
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
import {
  isMobileTouchComposerRuntime,
  resolveComposerEnterKeyHint,
  resolveComposerPlaceholder,
  shouldSubmitComposerOnEnter,
  type MobileEnterKeyEventLike,
  type MobileTouchWindowLike,
} from '../src/features/composer/mobileEnterPolicy.ts';
import { daemonStore } from '../src/store/daemonStore.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(HERE, '..');
const WEB_UI_SRC = path.join(WEB_UI_ROOT, 'src');

let hooksReady = false;
function ensureTsxHooks(): void {
  if (hooksReady) return;
  hooksReady = true;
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

function makeKeyEvent(overrides: Partial<MobileEnterKeyEventLike> = {}): MobileEnterKeyEventLike {
  return {
    key: 'Enter',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    keyCode: 13,
    nativeEvent: { isComposing: false },
    ...overrides,
  };
}

function withMockWindow<T>(mockWin: MobileTouchWindowLike | undefined, fn: () => T): T {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  if (mockWin === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
  } else {
    Object.defineProperty(globalThis, 'window', { value: mockWin, configurable: true, writable: true });
  }
  try {
    return fn();
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'window', prevDesc);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

function countLines(filePath: string): number {
  const content = fs.readFileSync(filePath, 'utf8');
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
}

describe('T138-1: isMobileTouchComposerRuntime detection', () => {
  it('detects Android shell, Tauri mobile runtime, coarse+hover:none media query, desktop, and SSR safely', () => {
    assert.equal(isMobileTouchComposerRuntime(undefined), false);
    assert.equal(isMobileTouchComposerRuntime(null), false);

    assert.equal(
      isMobileTouchComposerRuntime({
        __MBOT_ANDROID_SHELL__: { isAndroidShell: () => true },
      }),
      true,
    );

    assert.equal(
      isMobileTouchComposerRuntime({
        __TAURI_INTERNALS__: { invoke: async () => undefined },
        navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36' },
      }),
      true,
    );

    assert.equal(
      isMobileTouchComposerRuntime({
        __TAURI_INTERNALS__: { invoke: async () => undefined },
        navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15' },
        matchMedia: () => ({ matches: false }),
      }),
      false,
    );

    assert.equal(
      isMobileTouchComposerRuntime({
        matchMedia: (q) => ({ matches: q === '(pointer: coarse) and (hover: none)' }),
      }),
      true,
    );

    assert.equal(
      isMobileTouchComposerRuntime({
        matchMedia: () => ({ matches: false }),
      }),
      false,
    );

    withMockWindow(
      { matchMedia: (q) => ({ matches: q === '(pointer: coarse) and (hover: none)' }) },
      () => assert.equal(isMobileTouchComposerRuntime(), true),
    );
  });
});

describe('T138-2: shouldSubmitComposerOnEnter, enterKeyHint, and placeholder policy', () => {
  it('enforces mobile newline on plain Enter, Cmd/Ctrl+Enter submit, IME guard, and desktop Enter=submit', () => {
    // Mobile touch mode
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent(), false, true), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ shiftKey: true }), false, true), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ metaKey: true }), false, true), true);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ ctrlKey: true }), false, true), true);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ metaKey: true, shiftKey: true }), false, true), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ ctrlKey: true, shiftKey: true }), false, true), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ key: 'a', metaKey: true }), false, true), false);

    // IME composition / keyCode 229 guard
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ metaKey: true }), true, true), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ nativeEvent: { isComposing: true } }), false, false), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ keyCode: 229 }), false, false), false);

    // Desktop fine-pointer mode
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent(), false, false), true);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ shiftKey: true }), false, false), false);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ metaKey: true }), false, false), true);
    assert.equal(shouldSubmitComposerOnEnter(makeKeyEvent({ ctrlKey: true }), false, false), true);
  });

  it('resolves enterKeyHint and default/custom placeholder for mobile vs desktop', () => {
    assert.equal(resolveComposerEnterKeyHint(true), 'enter');
    assert.equal(resolveComposerEnterKeyHint(false), undefined);

    const mobilePlaceholder = resolveComposerPlaceholder(undefined, true);
    assert.equal(mobilePlaceholder, '输入消息，@ 点名伙伴 · / 快捷指令');
    assert.equal(mobilePlaceholder.includes('Enter 发送'), false);
    assert.equal(mobilePlaceholder.includes('Shift+Enter'), false);

    const desktopPlaceholder = resolveComposerPlaceholder(undefined, false);
    assert.equal(desktopPlaceholder, '输入消息，@ 点名伙伴 · / 快捷指令 · Enter 发送 · Shift+Enter 换行');

    assert.equal(resolveComposerPlaceholder('自定义提示语', true), '自定义提示语');
    assert.equal(resolveComposerPlaceholder('', true), mobilePlaceholder);
  });
});

describe('T138-3: All 4 chat inputs SSR enterKeyHint/placeholder and @mention//slash Enter priority', () => {
  it('renders enterKeyHint="enter" and mobile-safe hints across ComposerBar, HeroComposer, ThreadDrawer, and RightSidebarBtwTab', async () => {
    ensureTsxHooks();
    const [
      { ComposerBar },
      { HeroComposer },
      { useHeroComposerState },
      { ThreadDrawer },
      { RightSidebarBtwTab, isBtwEnterSubmit },
    ] = await Promise.all([
      import('../src/features/composer/ComposerBar.tsx'),
      import('../src/features/home/HeroComposer.tsx'),
      import('../src/features/home/useHeroComposerState.ts'),
      import('../src/features/threads-cards/ThreadDrawer.tsx'),
      import('../src/features/workspace-hub/RightSidebarBtwTab.tsx'),
    ]);

    // Verify RightSidebarBtwTab isBtwEnterSubmit delegates to shouldSubmitComposerOnEnter
    assert.equal(isBtwEnterSubmit(makeKeyEvent() as never, false, true), false);
    assert.equal(isBtwEnterSubmit(makeKeyEvent({ metaKey: true }) as never, false, true), true);
    assert.equal(isBtwEnterSubmit(makeKeyEvent() as never, false, false), true);
    assert.equal(isBtwEnterSubmit(makeKeyEvent({ shiftKey: true }) as never, false, false), false);
    assert.equal(isBtwEnterSubmit(makeKeyEvent() as never, true, false), false);

    function HeroProbe() {
      const controller = useHeroComposerState();
      return createElement(HeroComposer, { controller });
    }

    const renderAllFour = () => ({
      composerHtml: renderToStaticMarkup(createElement(ComposerBar, { conversationId: 'conv-t138', threadId: null })),
      heroHtml: renderToStaticMarkup(createElement(HeroProbe)),
      threadHtml: renderToStaticMarkup(
        createElement(ThreadDrawer, { conversationId: 'conv-t138', threadId: 'thread-t138', embedded: true }),
      ),
      btwHtml: renderToStaticMarkup(
        createElement(RightSidebarBtwTab, { active: true, conversationId: 'conv-t138', baseUrl: 'http://127.0.0.1:4310' }),
      ),
    });

    const desktopOut = withMockWindow({ matchMedia: () => ({ matches: false }) }, renderAllFour);
    assert.equal(desktopOut.composerHtml.includes('enterKeyHint="enter"'), false);
    assert.equal(desktopOut.composerHtml.includes('Enter 发送 · Shift+Enter 换行'), true);
    assert.equal(desktopOut.heroHtml.includes('enterKeyHint="enter"'), false);
    assert.equal(desktopOut.heroHtml.includes('Enter 立即发送'), true);
    assert.equal(desktopOut.threadHtml.includes('enterKeyHint="enter"'), false);
    assert.equal(desktopOut.threadHtml.includes('仅投递至当前话题 · Enter 发送'), true);
    assert.equal(desktopOut.btwHtml.includes('enterKeyHint="enter"'), false);

    const mobileOut = withMockWindow(
      { matchMedia: (q) => ({ matches: q === '(pointer: coarse) and (hover: none)' }) },
      renderAllFour,
    );
    assert.equal(mobileOut.composerHtml.includes('enterKeyHint="enter"'), true);
    assert.equal(mobileOut.composerHtml.includes('Enter 发送'), false);
    assert.equal(mobileOut.composerHtml.includes('Shift+Enter 换行'), false);
    assert.equal(mobileOut.heroHtml.includes('enterKeyHint="enter"'), true);
    assert.equal(mobileOut.heroHtml.includes('Enter 立即发送'), false);
    assert.equal(mobileOut.heroHtml.includes('Enter 立即发车'), false);
    assert.equal(mobileOut.threadHtml.includes('enterKeyHint="enter"'), true);
    assert.equal(mobileOut.threadHtml.includes('仅投递至当前话题'), true);
    assert.equal(mobileOut.threadHtml.includes('Enter 发送'), false);
    assert.equal(mobileOut.btwHtml.includes('enterKeyHint="enter"'), true);

    daemonStore.disconnectSse();
  });

  it('preserves @mention / /slash picker Enter selection priority and skips submit on mobile plain Enter in useImeEnterKeyDown', async () => {
    const { useImeEnterKeyDown } = await import('../src/features/composer/useComposerState.ts');

    let capturedHandler: ((event: unknown) => void) | null = null;
    let pickerHandledCount = 0;
    let submitCount = 0;
    let pickerOpen = false;
    const composingRef = { current: false };

    function HookProbe() {
      capturedHandler = useImeEnterKeyDown(
        (ev) => {
          if (!pickerOpen) return false;
          ev.preventDefault();
          pickerHandledCount += 1;
          return true;
        },
        composingRef,
        async () => {
          submitCount += 1;
        },
      ) as (event: unknown) => void;
      return createElement('div');
    }

    renderToStaticMarkup(createElement(HookProbe));
    assert.ok(capturedHandler);
    const handler = capturedHandler as (event: unknown) => void;

    const makeSyntheticEvent = (overrides: Partial<MobileEnterKeyEventLike> = {}) => {
      let prevented = false;
      return {
        ...makeKeyEvent(overrides),
        preventDefault: () => {
          prevented = true;
        },
        wasPrevented: () => prevented,
      };
    };

    // 1. Mobile plain Enter with picker closed -> native newline (no preventDefault, no submit)
    withMockWindow({ __MBOT_ANDROID_SHELL__: { isAndroidShell: () => true } }, () => {
      const ev = makeSyntheticEvent();
      handler(ev);
      assert.equal(ev.wasPrevented(), false);
      assert.equal(submitCount, 0);
      assert.equal(pickerHandledCount, 0);

      // 2. Mobile Cmd+Enter -> submits
      const cmdEv = makeSyntheticEvent({ metaKey: true });
      handler(cmdEv);
      assert.equal(cmdEv.wasPrevented(), true);
      assert.equal(submitCount, 1);

      // 3. Mobile plain Enter with @mention / /slash picker open -> picker wins, does NOT submit
      pickerOpen = true;
      const pickerEv = makeSyntheticEvent();
      handler(pickerEv);
      assert.equal(pickerEv.wasPrevented(), true);
      assert.equal(pickerHandledCount, 1);
      assert.equal(submitCount, 1);
    });

    // 4. Desktop plain Enter with picker closed -> submits; Shift+Enter -> newline
    pickerOpen = false;
    withMockWindow({ matchMedia: () => ({ matches: false }) }, () => {
      const desktopEnter = makeSyntheticEvent();
      handler(desktopEnter);
      assert.equal(desktopEnter.wasPrevented(), true);
      assert.equal(submitCount, 2);

      const desktopShiftEnter = makeSyntheticEvent({ shiftKey: true });
      handler(desktopShiftEnter);
      assert.equal(desktopShiftEnter.wasPrevented(), false);
      assert.equal(submitCount, 2);
    });
  });

  it('respects <= 500L file budget and leaves protected composerModel.ts untouched', () => {
    const guarded = [
      'features/composer/mobileEnterPolicy.ts',
      'features/composer/useComposerState.ts',
      'features/composer/ComposerBar.tsx',
      'features/home/HeroComposer.tsx',
      'features/threads-cards/ThreadDrawer.tsx',
      'features/workspace-hub/RightSidebarBtwTab.tsx',
      'features/composer/composerModel.ts',
    ];
    for (const rel of guarded) {
      const lines = countLines(path.join(WEB_UI_SRC, rel));
      assert.ok(lines <= 500, `${rel} exceeded 500 lines: ${lines}`);
    }
    assert.ok(countLines(path.join(WEB_UI_SRC, 'features/composer/mobileEnterPolicy.ts')) <= 90);
    assert.equal(countLines(path.join(WEB_UI_SRC, 'features/composer/composerModel.ts')), 495);
  });
});
