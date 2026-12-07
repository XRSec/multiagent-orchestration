/**
 * Purpose: Static asset and SPA history-fallback handler for serving Web UI dist on the daemon HTTP port.
 * Context: Enables single-port serving of packages/web-ui/dist on http://127.0.0.1:4310 while preserving /api/* JSON 404s.
 * Exports/Usage: Export createStaticUiHandler and StaticUiHandler from './static-ui-handler.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

export type StaticUiHandler = (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean;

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
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function sendFileResponse(
  res: ServerResponse,
  filePath: string,
  method: string,
  cacheControl: string,
): void {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const body = fs.readFileSync(filePath);
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(body.byteLength));
  res.setHeader('Cache-Control', cacheControl);
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function createStaticUiHandler(webUiDistDir: string | false | undefined): StaticUiHandler {
  if (!webUiDistDir) return () => false;
  const distRoot = path.resolve(webUiDistDir);
  const indexHtmlPath = path.join(distRoot, 'index.html');

  return (req, res, pathname) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return false;
    if (pathname === '/api' || pathname.startsWith('/api/')) return false;
    if (!isRegularFile(indexHtmlPath)) return false;

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    if (decoded.includes('\0')) return false;

    const rel = decoded.replace(/^\/+/, '');
    const candidate = path.resolve(distRoot, rel);
    if (candidate !== distRoot && !candidate.startsWith(`${distRoot}${path.sep}`)) {
      return false;
    }

    if (rel.length > 0 && isRegularFile(candidate)) {
      const cacheControl = path.extname(candidate).toLowerCase() === '.html' ? 'no-cache' : 'public, max-age=3600';
      sendFileResponse(res, candidate, method, cacheControl);
      return true;
    }

    if (path.posix.extname(decoded) === '') {
      sendFileResponse(res, indexHtmlPath, method, 'no-cache');
      return true;
    }
    return false;
  };
}
