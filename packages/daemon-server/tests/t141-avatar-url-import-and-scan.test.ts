/**
 * Purpose: Unit and HTTP integration tests for Track T141 SSRF-safe remote URL image import and site icon scanning.
 * Context: Verifies normalizeRemoteMediaUrl, SSRF guards, ICO/SVG/GIF sniffing, HTML/manifest icon scan, MediaService, and /api/media/* routes.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t141-avatar-url-import-and-scan.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:assert/strict, and node:sqlite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  MAX_MEDIA_IMAGE_BYTES,
  MediaError,
  createDaemonHttpServer,
  createMbotDaemon,
  type ImportMediaFromUrlResult,
  type ScanMediaIconsResult,
} from '../src/index.ts';
import {
  MediaService,
  assertSafeRemoteHost,
  extractLargestPngFromIco,
  isPrivateOrReservedIp,
  normalizeRemoteMediaUrl,
  sniffExtendedImageType,
  type RemoteDnsLookupFn,
} from '../src/media/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'mbot-t141-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeFakePngBuffer(width = 24, height = 16, extra = 0): Buffer {
  const buf = Buffer.alloc(32 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeFakeJpegBuffer(width = 32, height = 24): Buffer {
  const buf = Buffer.alloc(17);
  buf[0] = 0xff; buf[1] = 0xd8;
  buf[2] = 0xff; buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[15] = 0xff; buf[16] = 0xd9;
  return buf;
}

function makeFakeWebpVp8lBuffer(width = 40, height = 30): Buffer {
  const buf = Buffer.alloc(28);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(20, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(8, 16);
  buf[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(packed >>> 0, 21);
  return buf;
}

function makeIcoBuffer(entries: ReadonlyArray<{ width: number; height: number; payload: Buffer }>): Buffer {
  const headerSize = 6 + entries.length * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = headerSize;
  const chunks: Buffer[] = [header];
  entries.forEach((entry, idx) => {
    const dirOff = 6 + idx * 16;
    header[dirOff] = entry.width >= 256 ? 0 : entry.width;
    header[dirOff + 1] = entry.height >= 256 ? 0 : entry.height;
    header.writeUInt32LE(entry.payload.byteLength, dirOff + 8);
    header.writeUInt32LE(offset, dirOff + 12);
    offset += entry.payload.byteLength;
    chunks.push(entry.payload);
  });
  return Buffer.concat(chunks);
}

function makeBmpDibPayload(): Buffer {
  const buf = Buffer.alloc(40);
  buf.writeUInt32LE(40, 0); // BITMAPINFOHEADER size (not PNG magic)
  buf.writeInt32LE(16, 4);
  buf.writeInt32LE(32, 8);
  return buf;
}

function makeResponse(body: Buffer | string, status = 200, headers: Record<string, string> = {}): Response {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return new Response(new Uint8Array(buf), { status, headers });
}

const PUBLIC_DNS: RemoteDnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

async function apiJson<T>(baseUrl: string, method: string, routePath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as {
    ok: boolean;
    data?: T;
    error?: { code: string; message: string };
  };
  return { status: res.status, json };
}

describe('Track T141: URL Normalization & SSRF Guards', () => {
  it('normalizes bare domains and rejects malformed or non-http(s) URLs', () => {
    assert.equal(normalizeRemoteMediaUrl('github.com').toString(), 'https://github.com/');
    assert.equal(normalizeRemoteMediaUrl('github.com/logo.png').toString(), 'https://github.com/logo.png');
    assert.equal(normalizeRemoteMediaUrl('  http://example.com/a.png  ').toString(), 'http://example.com/a.png');

    for (const bad of [
      '',
      '   ',
      'ftp://example.com/a.png',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      '//example.com/a.png',
      'https://user:pass@example.com/a.png',
      'not a valid url',
    ]) {
      assert.throws(
        () => normalizeRemoteMediaUrl(bad),
        (err: unknown) => err instanceof MediaError && err.status === 400 && err.code === 'REMOTE_INVALID_URL',
        `Expected REMOTE_INVALID_URL for: ${bad}`,
      );
    }
  });

  it('detects private/reserved IPv4 and IPv6 addresses and blocks SSRF hostnames, DNS, and redirects', async () => {
    for (const ip of [
      '127.0.0.1',
      '127.1.2.3',
      '0.0.0.0',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '224.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      '::ffff:192.168.1.1',
      '::ffff:7f00:1',
    ]) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected private/reserved IP: ${ip}`);
    }

    for (const pubIp of ['8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
      assert.equal(isPrivateOrReservedIp(pubIp), false, `Expected public IP: ${pubIp}`);
    }

    for (const blockedUrl of [
      'http://localhost/avatar.png',
      'https://api.localhost/avatar.png',
      'https://printer.local/icon.png',
      'https://metadata.internal/icon.png',
      'http://127.0.0.1:8080/a.png',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/a.png',
    ]) {
      await assert.rejects(
        () => assertSafeRemoteHost(normalizeRemoteMediaUrl(blockedUrl), PUBLIC_DNS),
        (err: unknown) => err instanceof MediaError && err.status === 403 && err.code === 'SSRF_BLOCKED',
        `Expected SSRF_BLOCKED for: ${blockedUrl}`,
      );
    }

    const privateDns: RemoteDnsLookupFn = async () => [{ address: '10.20.30.40', family: 4 }];
    await assert.rejects(
      () => assertSafeRemoteHost(normalizeRemoteMediaUrl('https://evil.example.com/a.png'), privateDns),
      (err: unknown) => err instanceof MediaError && err.status === 403 && err.code === 'SSRF_BLOCKED',
    );

    await assertSafeRemoteHost(normalizeRemoteMediaUrl('https://example.com/a.png'), PUBLIC_DNS);

    // Redirect-to-localhost blocking
    const root = makeTempDir();
    const daemon = createMbotDaemon({
      dbPath: ':memory:',
      partnersRootDir: path.join(root, 'partners'),
      workspaceRoot: root,
      stateDir: path.join(root, '.mbot'),
      seedOptionalBundled: false,
      brokerMode: 'in-process',
      autoStartScheduler: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const redirectMedia = new MediaService({
      db: daemon.service.store.db,
      stateDir: path.join(root, '.mbot'),
      remoteFetcherDeps: {
        lookupFn: PUBLIC_DNS,
        fetchFn: async () =>
          new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9999/secret.png' } }),
      },
    });
    await assert.rejects(
      () => redirectMedia.importMediaFromUrl({ url: 'https://example.com/redirect' }),
      (err: unknown) => err instanceof MediaError && err.status === 403 && err.code === 'SSRF_BLOCKED',
    );
  });
});

describe('Track T141: Extended Image Sniffing & Remote Import Into mbot-media', () => {
  it('extracts largest embedded PNG from ICO and differentiates SVG/GIF/BMP-ICO vs HTML', async () => {
    const smallPng = makeFakePngBuffer(16, 16);
    const largePng = makeFakePngBuffer(64, 64, 4);
    const icoWithPng = makeIcoBuffer([
      { width: 16, height: 16, payload: smallPng },
      { width: 64, height: 64, payload: largePng },
    ]);
    const extracted = extractLargestPngFromIco(icoWithPng);
    assert.ok(extracted);
    assert.equal(Buffer.compare(extracted, largePng), 0);
    assert.equal(sniffExtendedImageType(icoWithPng)?.kind, 'ico');

    const bmpIco = makeIcoBuffer([{ width: 16, height: 16, payload: makeBmpDibPayload() }]);
    const sniffBmpIco = sniffExtendedImageType(bmpIco);
    assert.equal(sniffBmpIco?.kind, 'ico');
    assert.equal(sniffBmpIco?.embeddedPng, null);

    const svgBytes = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>');
    assert.equal(sniffExtendedImageType(svgBytes, 'image/svg+xml')?.kind, 'svg');

    const htmlBytes = Buffer.from('<!DOCTYPE html><html><body><svg></svg></body></html>');
    assert.equal(sniffExtendedImageType(htmlBytes, 'text/html'), null);
    assert.equal(sniffExtendedImageType(htmlBytes), null);

    const gifBytes = Buffer.from('GIF89a\x10\x00\x10\x00\x00\x00\x00');
    assert.equal(sniffExtendedImageType(gifBytes)?.kind, 'gif');
  });

  it('imports PNG/JPEG/WebP/PNG-ICO into local mbot-media with deduplication, and flags SVG/BMP-ICO/GIF for transcode', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const daemon = createMbotDaemon({
      dbPath: ':memory:',
      partnersRootDir: path.join(root, 'partners'),
      workspaceRoot: root,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'in-process',
      autoStartScheduler: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const pngBytes = makeFakePngBuffer(48, 48, 3);
    const jpgBytes = makeFakeJpegBuffer(32, 24);
    const webpBytes = makeFakeWebpVp8lBuffer(40, 30);
    const icoPngBytes = makeIcoBuffer([{ width: 32, height: 32, payload: makeFakePngBuffer(32, 32, 2) }]);
    const bmpIcoBytes = makeIcoBuffer([{ width: 16, height: 16, payload: makeBmpDibPayload() }]);
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>');

    const routes: Record<string, () => Response> = {
      'https://cdn.example.com/logo.png': () => makeResponse(pngBytes, 200, { 'content-type': 'image/png' }),
      'https://cdn.example.com/logo-dup.png': () => makeResponse(pngBytes, 200, { 'content-type': 'image/png' }),
      'https://cdn.example.com/photo.jpg': () => makeResponse(jpgBytes, 200, { 'content-type': 'image/jpeg' }),
      'https://cdn.example.com/badge.webp': () => makeResponse(webpBytes, 200, { 'content-type': 'image/webp' }),
      'https://cdn.example.com/favicon.ico': () => makeResponse(icoPngBytes, 200, { 'content-type': 'image/x-icon' }),
      'https://cdn.example.com/legacy.ico': () => makeResponse(bmpIcoBytes, 200, { 'content-type': 'image/x-icon' }),
      'https://cdn.example.com/vector.svg': () => makeResponse(svgBytes, 200, { 'content-type': 'image/svg+xml' }),
      'https://cdn.example.com/page.html': () => makeResponse('<!doctype html><html><body>hi</body></html>', 200, { 'content-type': 'text/html' }),
    };

    const media = new MediaService({
      db: daemon.service.store.db,
      stateDir,
      remoteFetcherDeps: {
        lookupFn: PUBLIC_DNS,
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input.toString();
          return routes[url] ? routes[url]() : makeResponse('Not found', 404);
        },
      },
    });

    const resPng = await media.importMediaFromUrl({ url: 'https://cdn.example.com/logo.png', label: 'My Logo' });
    assert.equal(resPng.saved, true);
    assert.equal(resPng.deduplicated, false);
    assert.equal(resPng.image.ext, 'png');
    assert.equal(resPng.image.width, 48);
    assert.equal(resPng.image.label, 'My Logo');
    assert.equal(fs.existsSync(path.join(stateDir, 'media', 'blobs', `${resPng.image.hash}.png`)), true);

    const resDup = await media.importMediaFromUrl({ url: 'https://cdn.example.com/logo-dup.png' });
    assert.equal(resDup.saved, true);
    assert.equal(resDup.deduplicated, true);
    assert.equal(resDup.image.hash, resPng.image.hash);

    const resJpg = await media.importMediaFromUrl({ url: 'https://cdn.example.com/photo.jpg' });
    assert.equal(resJpg.saved, true);
    assert.equal(resJpg.image.ext, 'jpg');

    const resWebp = await media.importMediaFromUrl({ url: 'https://cdn.example.com/badge.webp' });
    assert.equal(resWebp.saved, true);
    assert.equal(resWebp.image.ext, 'webp');

    const resIcoPng = await media.importMediaFromUrl({ url: 'https://cdn.example.com/favicon.ico' });
    assert.equal(resIcoPng.saved, true);
    assert.equal(resIcoPng.image.ext, 'png');
    assert.equal(resIcoPng.image.width, 32);

    const resSvg = await media.importMediaFromUrl({ url: 'https://cdn.example.com/vector.svg' });
    assert.equal(resSvg.saved, false);
    assert.equal(resSvg.needsClientTranscode, true);
    assert.equal(resSvg.mimeType, 'image/svg+xml');
    assert.equal(resSvg.dataUrl.startsWith('data:image/svg+xml;base64,'), true);

    const resBmpIco = await media.importMediaFromUrl({ url: 'https://cdn.example.com/legacy.ico' });
    assert.equal(resBmpIco.saved, false);
    assert.equal(resBmpIco.needsClientTranscode, true);
    assert.equal(resBmpIco.mimeType, 'image/x-icon');

    await assert.rejects(
      () => media.importMediaFromUrl({ url: 'https://cdn.example.com/page.html' }),
      (err: unknown) => err instanceof MediaError && err.status === 400 && err.code === 'UNSUPPORTED_MEDIA_TYPE',
    );
  });

  it('rejects oversized remote payloads (> 5 MiB) with 413 MEDIA_TOO_LARGE', async () => {
    const root = makeTempDir();
    const daemon = createMbotDaemon({
      dbPath: ':memory:',
      partnersRootDir: path.join(root, 'partners'),
      workspaceRoot: root,
      stateDir: path.join(root, '.mbot'),
      seedOptionalBundled: false,
      brokerMode: 'in-process',
      autoStartScheduler: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 6; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });

    const media = new MediaService({
      db: daemon.service.store.db,
      stateDir: path.join(root, '.mbot'),
      remoteFetcherDeps: {
        lookupFn: PUBLIC_DNS,
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.includes('header-huge')) {
            return new Response(new Uint8Array(16), {
              status: 200,
              headers: { 'content-length': String(MAX_MEDIA_IMAGE_BYTES + 1) },
            });
          }
          return new Response(hugeStream, { status: 200, headers: { 'content-type': 'image/png' } });
        },
      },
    });

    await assert.rejects(
      () => media.importMediaFromUrl({ url: 'https://example.com/header-huge.png' }),
      (err: unknown) => err instanceof MediaError && err.status === 413 && err.code === 'MEDIA_TOO_LARGE',
    );
    await assert.rejects(
      () => media.importMediaFromUrl({ url: 'https://example.com/stream-huge.png' }),
      (err: unknown) => err instanceof MediaError && err.status === 413 && err.code === 'MEDIA_TOO_LARGE',
    );
  });
});

describe('Track T141: Website Icon Scanner & HTTP Routes', () => {
  it('scans HTML, manifest.json, og:image, and fallback /favicon.ico via POST /api/media/scan-icons and imports via POST /api/media/import-url', async () => {
    const root = makeTempDir();
    const stateDir = path.join(root, '.mbot');
    const daemon = createMbotDaemon({
      dbPath: ':memory:',
      partnersRootDir: path.join(root, 'partners'),
      workspaceRoot: root,
      stateDir,
      seedOptionalBundled: false,
      brokerMode: 'in-process',
      autoStartScheduler: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const applePng = makeFakePngBuffer(180, 180, 1);
    const manifestWebp = makeFakeWebpVp8lBuffer(512, 512);
    const ogJpg = makeFakeJpegBuffer(256, 256);
    const svgIcon = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>');
    const favIco = makeIcoBuffer([{ width: 16, height: 16, payload: makeBmpDibPayload() }]);

    const htmlPage = [
      '<!doctype html><html><head>',
      '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
      '<link rel="icon" sizes="any" href="/icon.svg">',
      '<link rel="manifest" href="/manifest.json">',
      '<meta property="og:image" content="https://cdn.example.com/og.jpg">',
      '</head><body>Demo</body></html>',
    ].join('');

    const manifestJson = JSON.stringify({
      icons: [{ src: '/icons/app-512.webp', sizes: '512x512', type: 'image/webp' }],
    });

    const remoteResponses: Record<string, () => Response> = {
      'https://example.com/': () => makeResponse(htmlPage, 200, { 'content-type': 'text/html' }),
      'https://example.com/manifest.json': () => makeResponse(manifestJson, 200, { 'content-type': 'application/json' }),
      'https://example.com/apple-touch-icon.png': () => makeResponse(applePng, 200, { 'content-type': 'image/png' }),
      'https://example.com/icon.svg': () => makeResponse(svgIcon, 200, { 'content-type': 'image/svg+xml' }),
      'https://example.com/icons/app-512.webp': () => makeResponse(manifestWebp, 200, { 'content-type': 'image/webp' }),
      'https://cdn.example.com/og.jpg': () => makeResponse(ogJpg, 200, { 'content-type': 'image/jpeg' }),
      'https://example.com/favicon.ico': () => makeResponse(favIco, 200, { 'content-type': 'image/x-icon' }),
      'https://blocked.example.com/': () => makeResponse('Forbidden', 403, { 'content-type': 'text/html' }),
      'https://blocked.example.com/favicon.ico': () => makeResponse(favIco, 200, { 'content-type': 'image/x-icon' }),
    };

    const customMedia = new MediaService({
      db: daemon.service.store.db,
      stateDir,
      remoteFetcherDeps: {
        lookupFn: PUBLIC_DNS,
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input.toString();
          return remoteResponses[url] ? remoteResponses[url]() : makeResponse('Missing', 404);
        },
      },
    });

    const baseService = daemon.service;
    const facadeProxy = new Proxy(baseService, {
      get(target, prop, receiver) {
        if (prop === 'media') return customMedia;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const httpServer = createDaemonHttpServer(facadeProxy, {
      host: '127.0.0.1',
      port: 0,
      webUiDistDir: false,
    });
    cleanups.push(() => httpServer.stop());
    const addr = await httpServer.start();

    // 1. Site scan via bare domain
    const scanSite = await apiJson<ScanMediaIconsResult>(addr.baseUrl, 'POST', '/api/media/scan-icons', {
      url: 'example.com',
    });
    assert.equal(scanSite.status, 200);
    assert.equal(scanSite.json.ok, true);
    assert.equal(scanSite.json.data?.mode, 'site-icons');
    assert.equal(scanSite.json.data?.normalizedUrl, 'https://example.com/');
    const candidates = scanSite.json.data!.candidates;
    assert.equal(candidates.length, 5);
    assert.equal(candidates[0].url, 'https://example.com/icons/app-512.webp');
    assert.equal(candidates[0].source, 'manifest');
    assert.equal(candidates[0].directImportable, true);
    assert.ok(candidates[0].previewDataUrl?.startsWith('data:image/webp;base64,'));
    const svgCand = candidates.find((c) => c.url.endsWith('/icon.svg'));
    assert.equal(svgCand?.directImportable, false);
    assert.ok(svgCand?.previewDataUrl?.startsWith('data:image/svg+xml;base64,'));

    // 2. Direct image scan
    const scanDirect = await apiJson<ScanMediaIconsResult>(addr.baseUrl, 'POST', '/api/media/scan-icons', {
      url: 'https://example.com/apple-touch-icon.png',
    });
    assert.equal(scanDirect.status, 200);
    assert.equal(scanDirect.json.data?.mode, 'direct-image');
    assert.equal(scanDirect.json.data?.candidates.length, 1);
    assert.equal(scanDirect.json.data?.candidates[0].source, 'direct');

    // 3. 403 HTML page fallback to /favicon.ico
    const scan403 = await apiJson<ScanMediaIconsResult>(addr.baseUrl, 'POST', '/api/media/scan-icons', {
      url: 'https://blocked.example.com/',
    });
    assert.equal(scan403.status, 200);
    assert.equal(scan403.json.data?.mode, 'site-icons');
    assert.equal(scan403.json.data?.candidates[0].source, 'favicon-probe');

    // 4. Import native PNG URL -> 201 saved: true, and read back from /api/media/blobs/...
    const impSaved = await apiJson<ImportMediaFromUrlResult>(addr.baseUrl, 'POST', '/api/media/import-url', {
      url: 'https://example.com/apple-touch-icon.png',
      label: 'Example Icon',
    });
    assert.equal(impSaved.status, 201);
    assert.equal(impSaved.json.data?.saved, true);
    if (impSaved.json.data?.saved) {
      const blobRes = await fetch(`${addr.baseUrl}${impSaved.json.data.image.httpPath}`);
      assert.equal(blobRes.status, 200);
      assert.equal(Buffer.from(await blobRes.arrayBuffer()).byteLength, applePng.byteLength);
    }

    // 5. Import SVG URL -> 200 saved: false, needsClientTranscode: true
    const impSvg = await apiJson<ImportMediaFromUrlResult>(addr.baseUrl, 'POST', '/api/media/import-url', {
      url: 'https://example.com/icon.svg',
    });
    assert.equal(impSvg.status, 200);
    assert.equal(impSvg.json.data?.saved, false);

    // 6. SSRF & invalid URL via HTTP routes
    const ssrfRes = await apiJson<unknown>(addr.baseUrl, 'POST', '/api/media/import-url', {
      url: 'http://127.0.0.1:8080/a.png',
    });
    assert.equal(ssrfRes.status, 403);
    assert.equal(ssrfRes.json.error?.code, 'SSRF_BLOCKED');

    const badUrlRes = await apiJson<unknown>(addr.baseUrl, 'POST', '/api/media/scan-icons', {
      url: 'ftp://example.com/a.png',
    });
    assert.equal(badUrlRes.status, 400);
    assert.equal(badUrlRes.json.error?.code, 'REMOTE_INVALID_URL');
  });
});
