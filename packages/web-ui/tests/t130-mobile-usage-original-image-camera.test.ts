/**
 * Purpose: Unit, SSR, and hygiene tests for Track T130 MobileSidebarUsageStrip, original-image optimization, and camera attach.
 * Context: Verifies frozen contracts across sidebar usage strip, imageAttachmentOptimize, useImageAttachments, ComposerAddButton, and AttachmentStrip.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 tests/t130-mobile-usage-original-image-camera.test.ts`.
 * Prerequisites: Node >= 22.18.0, node:test, node:assert/strict, typescript, react, react-dom/server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  DEFAULT_IMAGE_MAX_EDGE_PX,
  PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY,
  computeScaledImageDimensions,
  readPreserveOriginalImagePref,
  shouldDownscaleImage,
  writePreserveOriginalImagePref,
} from '../src/features/composer/imageAttachmentOptimize.ts';
import { readImageAttachment } from '../src/features/composer/useImageAttachments.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_ROOT = path.resolve(TEST_DIR, '..');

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

describe('T130 MobileSidebarUsageStrip & SidebarFooterBar', () => {
  it('formats compact usage tokens, resolves quota tone thresholds, and SSR renders strip', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, usageMod, footerMod] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/sidebar/MobileSidebarUsageStrip.tsx'),
      import('../src/features/sidebar/SidebarFooterBar.tsx'),
    ]);

    assert.equal(usageMod.formatCompactUsageTokens(0), '0');
    assert.equal(usageMod.formatCompactUsageTokens(950), '950');
    assert.equal(usageMod.formatCompactUsageTokens(1500), '1.5K');
    assert.equal(usageMod.formatCompactUsageTokens(2_500_000), '2.50M');

    assert.equal(usageMod.resolveUsageTone(null), 'ok');
    assert.equal(usageMod.resolveUsageTone(undefined), 'ok');
    assert.equal(usageMod.resolveUsageTone(72), 'ok');
    assert.equal(usageMod.resolveUsageTone(30), 'warn');
    assert.equal(usageMod.resolveUsageTone(15), 'warn');
    assert.equal(usageMod.resolveUsageTone(10), 'danger');
    assert.equal(usageMod.resolveUsageTone(0), 'danger');

    assert.equal(renderToStaticMarkup(createElement(usageMod.MobileSidebarUsageStrip, { summary: null })), '');

    const stripHtml = renderToStaticMarkup(
      createElement(usageMod.MobileSidebarUsageStrip, {
        summary: { remainingPercent: 22, activeSessions: 3, totalTokensToday: 45_200, label: 'Gemini 主池' },
      }),
    );
    assert.ok(stripHtml.includes('data-testid="mobile-sidebar-usage-strip"'));
    assert.ok(stripHtml.includes('data-tone="warn"'));
    assert.ok(stripHtml.includes('Gemini 主池'));
    assert.ok(stripHtml.includes('22%'));
    assert.ok(stripHtml.includes('45.2K tok'));
    assert.ok(stripHtml.includes('3 活跃'));

    const footerWithoutUsage = renderToStaticMarkup(
      createElement(footerMod.SidebarFooterBar, {
        settingsActive: false,
        connectionStatus: 'connected',
        health: null,
        theme: 'light',
        onToggleSettings: () => undefined,
        onToggleTheme: () => undefined,
        onCollapseSidebar: () => undefined,
      }),
    );
    assert.equal(footerWithoutUsage.includes('mobile-sidebar-usage-strip'), false);

    const footerWithUsage = renderToStaticMarkup(
      createElement(footerMod.SidebarFooterBar, {
        settingsActive: false,
        connectionStatus: 'connected',
        health: null,
        theme: 'light',
        usageSummary: { remainingPercent: 8, activeSessions: 1, totalTokensToday: 1200 },
        onToggleSettings: () => undefined,
        onToggleTheme: () => undefined,
        onCollapseSidebar: () => undefined,
      }),
    );
    assert.ok(footerWithUsage.includes('data-testid="mobile-sidebar-usage-strip"'));
    assert.ok(footerWithUsage.includes('data-tone="danger"'));
    assert.ok(footerWithUsage.indexOf('mobile-sidebar-usage-strip') < footerWithUsage.indexOf('mbot-sidebar-footer"'));
  });
});

describe('T130 Original Image Optimization & Hook Storage Safety', () => {
  it('persists preserveOriginal preference safely and computes downscale rules', async () => {
    assert.equal(PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY, 'mbot.composer.preserveOriginalImage');
    assert.equal(DEFAULT_IMAGE_MAX_EDGE_PX, 2048);

    // SSR / null / throwing storage safety
    assert.equal(readPreserveOriginalImagePref(null), false);
    assert.equal(readPreserveOriginalImagePref({ getItem: () => { throw new Error('blocked'); } }), false);
    writePreserveOriginalImagePref(true, { setItem: () => { throw new Error('quota'); } });

    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
    };
    assert.equal(readPreserveOriginalImagePref(storage), false);
    writePreserveOriginalImagePref(true, storage);
    assert.equal(mem.get(PRESERVE_ORIGINAL_IMAGE_STORAGE_KEY), 'true');
    assert.equal(readPreserveOriginalImagePref(storage), true);
    writePreserveOriginalImagePref(false, storage);
    assert.equal(readPreserveOriginalImagePref(storage), false);

    assert.equal(shouldDownscaleImage({ width: 4000, height: 3000, mimeType: 'image/gif', preserveOriginal: false }), false);
    assert.equal(shouldDownscaleImage({ width: 4000, height: 3000, mimeType: 'image/png', preserveOriginal: true }), false);
    assert.equal(shouldDownscaleImage({ width: 2048, height: 1536, mimeType: 'image/jpeg', preserveOriginal: false }), false);
    assert.equal(shouldDownscaleImage({ width: 3000, height: 2000, mimeType: 'image/jpeg', preserveOriginal: false }), true);

    assert.deepEqual(computeScaledImageDimensions(4096, 2048, 2048), { width: 2048, height: 1024 });
    assert.deepEqual(computeScaledImageDimensions(1024, 4096, 2048), { width: 512, height: 2048 });
    assert.deepEqual(computeScaledImageDimensions(1200, 900, 2048), { width: 1200, height: 900 });
    assert.deepEqual(computeScaledImageDimensions(0, 100, 2048), { width: 0, height: 0 });

    const origFileReader = globalThis.FileReader;
    class MockFileReader {
      result: string | ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        this.result = `data:${blob.type};base64,QUJDRA==`;
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.FileReader = MockFileReader as unknown as typeof FileReader;
    try {
      const att = await readImageAttachment(Object.assign(new Blob(['ABCD'], { type: 'image/png' }), { name: 'photo.png' }), { preserveOriginal: true });
      assert.equal(att.mimeType, 'image/png');
      assert.equal(att.dataBase64, 'QUJDRA==');
    } finally {
      globalThis.FileReader = origFileReader;
    }
  });
});

describe('T130 ComposerAddButton Camera Attach, AttachmentStrip Original Pill, and Hygiene', () => {
  it('renders camera input + menu action, original-image toggles, and contains ZERO voice dictation', async () => {
    ensureTsxHooks();
    const [{ createElement }, { renderToStaticMarkup }, { ComposerAddButton }, { AttachmentStrip }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/composer/ComposerAddButton.tsx'),
      import('../src/features/composer/AttachmentStrip.tsx'),
    ]);

    const addOpenHtml = renderToStaticMarkup(
      createElement(ComposerAddButton, {
        open: true,
        attachmentCount: 0,
        preserveOriginalImage: true,
        onTogglePreserveOriginalImage: () => undefined,
        onFileInput: () => undefined,
      }),
    );
    assert.ok(addOpenHtml.includes('data-testid="composer-camera-input"'));
    assert.ok(addOpenHtml.includes('accept="image/*"'));
    assert.ok(addOpenHtml.includes('capture="environment"'));
    assert.ok(addOpenHtml.includes('拍照上传'));
    assert.ok(addOpenHtml.includes('原图发送'));
    assert.ok(addOpenHtml.includes('已开启'));

    const addNoCameraHtml = renderToStaticMarkup(
      createElement(ComposerAddButton, {
        open: true,
        showCameraCapture: false,
        attachmentCount: 0,
        onFileInput: () => undefined,
      }),
    );
    assert.equal(addNoCameraHtml.includes('composer-camera-input'), false);
    assert.equal(addNoCameraHtml.includes('拍照上传'), false);
    assert.equal(addNoCameraHtml.includes('原图发送'), false);

    const sampleAttachment = { id: 'att-1', name: 'pic.png', mimeType: 'image/png' as const, dataBase64: 'QUJDRA==' };
    const stripDefaultHtml = renderToStaticMarkup(
      createElement(AttachmentStrip, {
        attachments: [sampleAttachment],
        onRemove: () => undefined,
      }),
    );
    assert.equal(stripDefaultHtml.includes('attachment-preserve-original-pill'), false);

    const stripWithToggleHtml = renderToStaticMarkup(
      createElement(AttachmentStrip, {
        attachments: [sampleAttachment],
        preserveOriginalImage: true,
        onTogglePreserveOriginalImage: () => undefined,
        onRemove: () => undefined,
      }),
    );
    assert.ok(stripWithToggleHtml.includes('data-testid="attachment-preserve-original-pill"'));
    assert.ok(stripWithToggleHtml.includes('aria-checked="true"'));
    assert.ok(stripWithToggleHtml.includes('原图'));

    const ownedFiles = [
      'src/features/sidebar/MobileSidebarUsageStrip.tsx',
      'src/features/sidebar/SidebarFooterBar.tsx',
      'src/features/composer/imageAttachmentOptimize.ts',
      'src/features/composer/useImageAttachments.ts',
      'src/features/composer/ComposerAddButton.tsx',
      'src/features/composer/AttachmentStrip.tsx',
    ];
    for (const rel of ownedFiles) {
      const content = fs.readFileSync(path.join(WEB_UI_ROOT, rel), 'utf8');
      const lineCount = content.split('\n').length;
      assert.ok(lineCount <= 500, `${rel} exceeded 500 lines (${lineCount})`);
      assert.equal(content.includes('/Users/'), false, `D7 violation in ${rel}`);
      assert.equal(/\benum\s+/.test(content), false, `erasableSyntaxOnly violation in ${rel}`);
      assert.equal(/SpeechRecognition|webkitSpeechRecognition|语音输入|dictation/i.test(content), false, `Voice dictation forbidden in ${rel}`);
    }
  });
});
