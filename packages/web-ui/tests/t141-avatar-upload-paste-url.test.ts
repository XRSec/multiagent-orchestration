/**
 * Purpose: Verification suite for Track T141 Frontend (non-cropping quality upload, clipboard paste, URL icon scanner, and CSS parity).
 * Context: Executes deterministically under Node >= 22.18 type stripping with TSX registerHooks and mock fetch.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/web-ui/tests/t141-avatar-upload-paste-url.test.ts`.
 * Prerequisites: node:test, node:assert/strict, node:fs, node:module, node:path, node:url, typescript, react, react-dom/server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { importMediaFromUrl, scanMediaIcons } from '../src/api/mediaClient.ts';
import type { ManagedMediaImageRecord, ScannedIconSource } from '../src/types/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_UI_SRC = path.resolve(TEST_DIR, '..', 'src');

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

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_UI_SRC, relPath), 'utf8');
}

const SAMPLE_HASH = 'b'.repeat(64);
const SAMPLE_IMAGE: ManagedMediaImageRecord = {
  hash: SAMPLE_HASH,
  ext: 'webp',
  mimeType: 'image/webp',
  bytes: 42100,
  width: 1920,
  height: 1080,
  label: 'wide-avatar',
  url: `mbot-media://blobs/${SAMPLE_HASH}.webp`,
  httpPath: `/api/media/blobs/${SAMPLE_HASH}.webp`,
  refCount: 0,
  refs: [],
  createdAt: '2026-12-13T00:00:00Z',
  lastAccessedAt: '2026-12-13T00:00:00Z',
};

test('1. planQualityCompression preserves aspect ratio without cropping across auto, original, compact, and SVG/ICO/GIF', async () => {
  const proc = await import('../src/features/avatar/avatarImageProcessor.ts');

  // <= 512 KiB native raster under auto -> passthrough untouched
  const smallAuto = proc.planQualityCompression({
    bytes: 300 * 1024,
    mimeType: 'image/png',
    width: 1920,
    height: 1080,
    preset: 'auto',
  });
  assert.equal(smallAuto.action, 'passthrough');
  assert.equal(smallAuto.targetWidth, 1920);
  assert.equal(smallAuto.targetHeight, 1080);

  // > 512 KiB native raster under auto -> quality-only reencode keeping original 1920x1080
  const largeAuto = proc.planQualityCompression({
    bytes: 2 * 1024 * 1024,
    mimeType: 'image/jpeg',
    width: 1920,
    height: 1080,
    preset: 'auto',
  });
  assert.equal(largeAuto.action, 'reencode');
  assert.equal(largeAuto.targetWidth, 1920);
  assert.equal(largeAuto.targetHeight, 1080);
  assert.deepEqual(largeAuto.qualitySteps, [0.82, 0.7, 0.56, 0.44]);
  assert.equal(largeAuto.preferredMimeType, 'image/webp');
  assert.equal(largeAuto.fallbackMimeType, 'image/jpeg');

  // original preset <= 5 MB -> passthrough; > 5 MB -> reencode at original dims
  const origOk = proc.planQualityCompression({
    bytes: 4 * 1024 * 1024,
    mimeType: 'image/webp',
    width: 2400,
    height: 1200,
    preset: 'original',
  });
  assert.equal(origOk.action, 'passthrough');
  assert.equal(origOk.targetWidth, 2400);
  assert.equal(origOk.targetHeight, 1200);

  const origTooLarge = proc.planQualityCompression({
    bytes: 8 * 1024 * 1024,
    mimeType: 'image/png',
    width: 2400,
    height: 1200,
    preset: 'original',
  });
  assert.equal(origTooLarge.action, 'reencode');
  assert.equal(origTooLarge.targetWidth, 2400);
  assert.equal(origTooLarge.targetHeight, 1200);

  // compact preset: <= 1280 keeps original dims, > 1280 proportionally scales keeping aspect ratio
  const compactSmall = proc.planQualityCompression({
    bytes: 900 * 1024,
    mimeType: 'image/png',
    width: 1000,
    height: 500,
    preset: 'compact',
  });
  assert.equal(compactSmall.action, 'reencode');
  assert.equal(compactSmall.targetWidth, 1000);
  assert.equal(compactSmall.targetHeight, 500);
  assert.deepEqual(compactSmall.qualitySteps, [0.68, 0.54, 0.42]);

  const compactWide = proc.planQualityCompression({
    bytes: 6 * 1024 * 1024,
    mimeType: 'image/jpeg',
    width: 3000,
    height: 1500,
    preset: 'compact',
  });
  assert.equal(compactWide.action, 'reencode');
  assert.equal(compactWide.targetWidth, 1280);
  assert.equal(compactWide.targetHeight, 640);

  // Tiny SVG proportionally upscales to 256px long edge without square crop
  const tinySvg = proc.planQualityCompression({
    bytes: 1200,
    mimeType: 'image/svg+xml',
    width: 40,
    height: 20,
    preset: 'auto',
  });
  assert.equal(tinySvg.action, 'reencode');
  assert.equal(tinySvg.targetWidth, 256);
  assert.equal(tinySvg.targetHeight, 128);
  assert.equal(tinySvg.preferredMimeType, 'image/png');
});

test('2. validateLocalAvatarFile, clipboard extraction, byte formatting, and source labels behave cleanly', async () => {
  const proc = await import('../src/features/avatar/avatarImageProcessor.ts');

  assert.equal(proc.AVATAR_PASSTHROUGH_MAX_BYTES, 512 * 1024);
  assert.equal(proc.AVATAR_TARGET_MAX_BYTES, 4.5 * 1024 * 1024);
  assert.equal(proc.AVATAR_MAX_INPUT_BYTES, 20 * 1024 * 1024);

  // Supported formats up to 20 MB
  assert.equal(proc.validateLocalAvatarFile({ size: 15 * 1024 * 1024, type: 'image/jpeg', name: 'photo.jpg' }), null);
  assert.equal(proc.validateLocalAvatarFile({ size: 2048, type: 'image/svg+xml', name: 'logo.svg' }), null);
  assert.equal(proc.validateLocalAvatarFile({ size: 2048, type: '', name: 'favicon.ico' }), null);
  assert.equal(proc.validateLocalAvatarFile({ size: 2048, type: 'image/gif', name: 'anim.gif' }), null);

  // Rejections
  assert.ok(proc.validateLocalAvatarFile({ size: 21 * 1024 * 1024, type: 'image/png', name: 'huge.png' }) !== null);
  assert.ok(proc.validateLocalAvatarFile({ size: 0, type: 'image/png', name: 'empty.png' }) !== null);
  assert.ok(proc.validateLocalAvatarFile({ size: 1024, type: 'application/pdf', name: 'doc.pdf' }) !== null);

  // Original preset eligibility
  assert.equal(proc.canUseOriginalPreset({ size: 1024, type: 'image/png', name: 'a.png' }), true);
  assert.equal(proc.canUseOriginalPreset({ size: 6 * 1024 * 1024, type: 'image/png', name: 'big.png' }), false);
  assert.equal(proc.canUseOriginalPreset({ size: 1024, type: 'image/svg+xml', name: 'a.svg' }), false);

  // Clipboard extraction via items and files fallback
  const pastedPng = new File(['png'], 'paste.png', { type: 'image/png' });
  const itemList = {
    length: 1,
    0: { kind: 'file', type: 'image/png', getAsFile: () => pastedPng },
  } as unknown as DataTransferItemList;
  assert.equal(proc.extractClipboardImageFile({ items: itemList, files: { length: 0 } as unknown as FileList } as DataTransfer), pastedPng);

  const fileList = { length: 1, 0: pastedPng } as unknown as FileList;
  assert.equal(proc.extractClipboardImageFile({ items: { length: 0 } as unknown as DataTransferItemList, files: fileList } as DataTransfer), pastedPng);
  assert.equal(proc.extractClipboardImageFile(null), null);

  // Formatting helpers
  assert.equal(proc.formatByteSize(0), '0 B');
  assert.equal(proc.formatByteSize(512), '512 B');
  assert.equal(proc.formatByteSize(1536), '1.5 KB');
  assert.equal(proc.formatByteSize(2 * 1024 * 1024), '2.00 MB');

  const sources: readonly ScannedIconSource[] = [
    'direct',
    'apple-touch-icon',
    'manifest',
    'link-icon',
    'og-image',
    'twitter-image',
    'favicon-probe',
  ];
  for (const s of sources) {
    const label = proc.formatScannedSourceLabel(s);
    assert.ok(label.length > 0 && label !== s);
  }
});

test('3. mediaClient scanMediaIcons and importMediaFromUrl handle direct save and client transcode envelopes', async () => {
  let capturedPath = '';
  let capturedMethod = '';
  let capturedBody: unknown = null;

  const scanRes = await scanMediaIcons(
    { url: 'github.com' },
    {
      baseUrl: 'http://127.0.0.1:4312',
      fetch: async (url, init) => {
        capturedPath = new URL(String(url)).pathname;
        capturedMethod = init?.method ?? '';
        capturedBody = JSON.parse(String(init?.body ?? 'null'));
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              normalizedUrl: 'https://github.com',
              mode: 'site-icons',
              candidates: [
                {
                  url: 'https://github.com/apple-touch-icon.png',
                  source: 'apple-touch-icon',
                  mimeType: 'image/png',
                  bytes: 12400,
                  width: 180,
                  height: 180,
                  directImportable: true,
                  previewDataUrl: 'data:image/png;base64,AAAA',
                  label: 'github-icon',
                },
              ],
            },
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(capturedMethod, 'POST');
  assert.equal(capturedPath, '/api/media/scan-icons');
  assert.deepEqual(capturedBody, { url: 'github.com' });
  assert.equal(scanRes.mode, 'site-icons');
  assert.equal(scanRes.candidates.length, 1);

  const savedRes = await importMediaFromUrl(
    { url: 'https://github.com/apple-touch-icon.png', label: 'GitHub' },
    {
      baseUrl: 'http://127.0.0.1:4312',
      fetch: async (url) => {
        capturedPath = new URL(String(url)).pathname;
        return new Response(JSON.stringify({ ok: true, data: { saved: true, image: SAMPLE_IMAGE, deduplicated: false } }), { status: 200 });
      },
    },
  );
  assert.equal(capturedPath, '/api/media/import-url');
  assert.equal(savedRes.saved, true);
  if (savedRes.saved) assert.equal(savedRes.image.hash, SAMPLE_HASH);

  const transcodeRes = await importMediaFromUrl(
    { url: 'https://example.com/logo.svg' },
    {
      baseUrl: 'http://127.0.0.1:4312',
      fetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              saved: false,
              needsClientTranscode: true,
              dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
              mimeType: 'image/svg+xml',
              suggestedLabel: 'logo',
            },
          }),
          { status: 200 },
        ),
    },
  );
  assert.equal(transcodeRes.saved, false);
  if (!transcodeRes.saved) {
    assert.equal(transcodeRes.needsClientTranscode, true);
    assert.equal(transcodeRes.mimeType, 'image/svg+xml');
  }
});

test('4. AvatarCropCanvas and AvatarPickerDialog SSR render non-crop local/URL uploader and Tab 3 label 上传与获取', async () => {
  ensureTsxHooks();
  const [{ createElement }, { renderToStaticMarkup }, { AvatarCropCanvas }, { AvatarPickerDialog, AVATAR_PICKER_TABS }] =
    await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/features/avatar/AvatarCropCanvas.tsx'),
      import('../src/features/avatar/AvatarPickerDialog.tsx'),
    ]);

  const uploadTab = AVATAR_PICKER_TABS.find((t) => t.id === 'upload');
  assert.equal(uploadTab?.label, '上传与获取');

  const canvasHtml = renderToStaticMarkup(
    createElement(AvatarCropCanvas, { defaultLabel: 'Test Bot', onUploaded: () => undefined }),
  );
  assert.ok(canvasHtml.includes('data-testid="avatar-mode-local"'));
  assert.ok(canvasHtml.includes('data-testid="avatar-mode-url"'));
  assert.ok(canvasHtml.includes('data-testid="avatar-dropzone"'));
  assert.ok(canvasHtml.includes('data-testid="avatar-choose-file-btn"'));
  assert.ok(canvasHtml.includes('data-testid="avatar-upload-file-input"'));
  assert.ok(canvasHtml.includes('Cmd/Ctrl+V'));
  assert.equal(canvasHtml.includes('mbot-crop__mask'), false);
  assert.equal(canvasHtml.includes('确认裁剪并上传'), false);

  const pickerHtml = renderToStaticMarkup(
    createElement(AvatarPickerDialog, {
      open: true,
      mode: 'partner',
      entityId: 'lead-code',
      entityName: 'Lead Code',
      defaultTab: 'upload',
      onClose: () => undefined,
      onApply: () => undefined,
    }),
  );
  assert.ok(pickerHtml.includes('上传与获取'));
  assert.ok(pickerHtml.includes('data-testid="avatar-dropzone"'));
});

test('5. avatarUploader.css and avatar.css maintain light/dark token parity, zero backdrop-filter, and line budgets', () => {
  const tokensCss = readSrc('styles/tokens.css');
  const avatarCss = readSrc('features/avatar/avatar.css');
  const uploaderCss = readSrc('features/avatar/avatarUploader.css');
  const processorSrc = readSrc('features/avatar/avatarImageProcessor.ts');
  const canvasSrc = readSrc('features/avatar/AvatarCropCanvas.tsx');

  const countLines = (s: string) => s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
  assert.ok(countLines(uploaderCss) <= 220, `avatarUploader.css exceeds 220L (${countLines(uploaderCss)}L)`);
  assert.ok(countLines(avatarCss) <= 450, `avatar.css exceeds 450L (${countLines(avatarCss)}L)`);
  assert.ok(countLines(processorSrc) <= 350, `avatarImageProcessor.ts exceeds 350L (${countLines(processorSrc)}L)`);
  assert.ok(countLines(canvasSrc) <= 450, `AvatarCropCanvas.tsx exceeds 450L (${countLines(canvasSrc)}L)`);
  assert.equal(canvasSrc.includes('ctx.arc'), false);
  assert.equal(canvasSrc.includes('ctx.clip'), false);

  const darkStart = tokensCss.indexOf("[data-theme='dark']");
  assert.ok(darkStart > 0);
  const lightBlock = tokensCss.slice(0, darkStart);
  const darkBlock = tokensCss.slice(darkStart);

  for (const cssText of [uploaderCss, avatarCss]) {
    assert.equal(/backdrop-filter\s*:/i.test(cssText), false);
    for (const match of cssText.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(?:,|\))/gi)) {
      const token = match[1];
      assert.ok(tokensCss.includes(`${token}:`), `Missing token ${token} in tokens.css`);
      if (token.startsWith('--bg-') || token.startsWith('--text-') || token.startsWith('--border-') || token.startsWith('--status-') || token.startsWith('--focus-')) {
        assert.ok(lightBlock.includes(`${token}:`), `Missing light token ${token}`);
        assert.ok(darkBlock.includes(`${token}:`), `Missing dark token ${token}`);
      }
    }
  }
});
