/**
 * Purpose: Static asset and SPA history-fallback handler for serving Web UI dist on the daemon HTTP port.
 * Context: Enables single-port serving of packages/web-ui/dist on http://127.0.0.1:4310 while preserving /api/* JSON 404s.
 * Exports/Usage: Export createStaticUiHandler and StaticUiHandler from './static-ui-handler.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export type StaticUiHandler = (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean;

const GZIP_MIN_BYTES = 2048;
const GZIP_ACCEPT_RE = /\bgzip\b/i;
const COMPRESSIBLE_MIME_RE = /^(?:application\/json|text\/(?:html|javascript|css)|image\/svg\+xml)/i;
const MAX_STATIC_GZIP_CACHE = 32;

const HTML_CACHE_CONTROL = 'no-cache, no-store, must-revalidate';
const IMMUTABLE_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const DEFAULT_STATIC_CACHE_CONTROL = 'public, max-age=3600';
const HASHED_VITE_ASSET_RE = /^\/assets\/.*-[a-zA-Z0-9_-]{8,}\.(?:js|css|woff2|png|svg|webp)$/i;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function resolveStaticCacheControl(
  filePath: string,
  decodedPathname: string,
): { readonly cacheControl: string; readonly isHtml: boolean } {
  if (path.extname(filePath).toLowerCase() === '.html') {
    return { cacheControl: HTML_CACHE_CONTROL, isHtml: true };
  }
  const normalizedPath = decodedPathname.startsWith('/') ? decodedPathname : `/${decodedPathname}`;
  if (HASHED_VITE_ASSET_RE.test(normalizedPath)) {
    return { cacheControl: IMMUTABLE_ASSET_CACHE_CONTROL, isHtml: false };
  }
  return { cacheControl: DEFAULT_STATIC_CACHE_CONTROL, isHtml: false };
}

export function supportsGzipEncoding(req?: IncomingMessage): boolean {
  const raw = req?.headers['accept-encoding'];
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  return typeof header === 'string' && GZIP_ACCEPT_RE.test(header);
}

function appendVaryAcceptEncoding(res: ServerResponse): void {
  const existing = res.getHeader('Vary');
  if (!existing) { res.setHeader('Vary', 'Accept-Encoding'); return; }
  const text = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (!/\bAccept-Encoding\b/i.test(text)) res.setHeader('Vary', `${text}, Accept-Encoding`);
}

export function sendCompressedJson(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  if (res.headersSent || res.writableEnded) return;
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  appendVaryAcceptEncoding(res);
  if (raw.byteLength >= GZIP_MIN_BYTES && supportsGzipEncoding(req)) {
    const gz = gzipSync(raw, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(gz.byteLength));
    res.end(gz);
    return;
  }
  res.setHeader('Content-Length', String(raw.byteLength));
  res.end(raw);
}

function readCompressedStatic(
  cache: Map<string, { mtimeMs: number; gzipped: Buffer }>,
  filePath: string,
  mtimeMs: number,
  raw: Buffer,
): Buffer {
  const hit = cache.get(filePath);
  if (hit && hit.mtimeMs === mtimeMs) return hit.gzipped;
  const gzipped = gzipSync(raw, { level: 6 });
  if (cache.size >= MAX_STATIC_GZIP_CACHE) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(filePath, { mtimeMs, gzipped });
  return gzipped;
}

function sendFileResponse(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  method: string,
  cacheControl: string,
  isHtml: boolean,
  gzipCache: Map<string, { mtimeMs: number; gzipped: Buffer }>,
): boolean {
  let body: Buffer;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs;
    body = fs.readFileSync(filePath);
  } catch {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const canGzip = body.byteLength >= GZIP_MIN_BYTES && COMPRESSIBLE_MIME_RE.test(contentType) && supportsGzipEncoding(req);
  const payload = canGzip ? readCompressedStatic(gzipCache, filePath, mtimeMs, body) : body;
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  if (COMPRESSIBLE_MIME_RE.test(contentType)) appendVaryAcceptEncoding(res);
  if (canGzip) res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', String(payload.byteLength));
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isHtml) res.setHeader('Pragma', 'no-cache');
  if (method === 'HEAD') { res.end(); return true; }
  res.end(payload);
  return true;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveSafeStaticTarget(
  pathname: string,
  distRoot: string,
): { readonly rel: string; readonly decoded: string; readonly candidate: string } | null {
  if (/^\/(?:api|mcp)(?:\/|$)/.test(pathname)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/^\/+/, '');
  const candidate = path.resolve(distRoot, rel);
  if (candidate !== distRoot && !candidate.startsWith(`${distRoot}${path.sep}`)) return null;
  return { rel, decoded, candidate };
}

export function createStaticUiHandler(webUiDistDir: string | false | undefined): StaticUiHandler {
  if (!webUiDistDir) return () => false;
  const distRoot = path.resolve(webUiDistDir);
  const indexHtmlPath = path.join(distRoot, 'index.html');
  const gzipCache = new Map<string, { mtimeMs: number; gzipped: Buffer }>();

  return (req, res, pathname) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return false;
    if (!isRegularFile(indexHtmlPath)) return false;

    const target = resolveSafeStaticTarget(pathname, distRoot);
    if (!target) return false;

    if (target.rel.length > 0 && isRegularFile(target.candidate)) {
      const { cacheControl, isHtml } = resolveStaticCacheControl(target.candidate, target.decoded);
      return sendFileResponse(req, res, target.candidate, method, cacheControl, isHtml, gzipCache);
    }

    if (/^\/assets(?:\/|$)/.test(target.decoded)) return false;
    if (path.posix.extname(target.decoded) !== '') return false;
    return sendFileResponse(req, res, indexHtmlPath, method, HTML_CACHE_CONTROL, true, gzipCache);
  };
}
