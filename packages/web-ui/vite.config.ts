/**
 * Purpose: Vite configuration for @multiagent/web-ui with non-buffering /api SSE proxy for dev and preview.
 * Context: Proxies /api requests to daemon-server using VITE_DAEMON_URL or .mbot/settings.json remoteAccess.listenPort.
 * Exports/Usage: Default Vite user config consumed by `vite` and `vite preview`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), vite, and @vitejs/plugin-react.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

const VITE_DEV_PORT = 15173;
const DEFAULT_DAEMON_PORT = 4310;

function resolveConfiguredDaemonTarget(): string {
  const envUrl = process.env.VITE_DAEMON_URL?.trim();
  if (envUrl) return envUrl;
  const settingsPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../.mbot/settings.json',
  );
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      remoteAccess?: { listenPort?: unknown };
    };
    const port = parsed.remoteAccess?.listenPort;
    if (
      typeof port === 'number' &&
      Number.isInteger(port) &&
      port >= 1024 &&
      port <= 65_535 &&
      port !== VITE_DEV_PORT
    ) {
      return `http://127.0.0.1:${port}`;
    }
  } catch {
    // Fallback to default daemon port when settings.json is absent or unreadable.
  }
  return `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`;
}

function createApiProxyConfig(daemonUrl: string): Record<string, ProxyOptions> {
  return {
    '/api': {
      target: daemonUrl,
      changeOrigin: true,
      timeout: 0,
      proxyTimeout: 0,
      configure(proxy) {
        proxy.on('proxyRes', (proxyRes) => {
          const contentType = proxyRes.headers['content-type'];
          if (typeof contentType === 'string' && contentType.includes('text/event-stream')) {
            proxyRes.headers['cache-control'] = 'no-cache, no-transform';
            proxyRes.headers['x-accel-buffering'] = 'no';
          }
        });
      },
    },
  };
}

const daemonTarget = resolveConfiguredDaemonTarget();
const apiProxy = createApiProxyConfig(daemonTarget);

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: VITE_DEV_PORT,
    proxy: apiProxy,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    proxy: apiProxy,
  },
});
