/**
 * Purpose: Vite configuration for @multiagent/web-ui with non-buffering /api SSE proxy for dev and preview.
 * Context: Proxies /api requests to daemon-server using VITE_DAEMON_URL, MBOT_DAEMON_PORT, or OS App Support MBot settings.json / desktop-config.json.
 * Exports/Usage: Default Vite user config consumed by `vite` and `vite preview`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), vite, and @vitejs/plugin-react.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

const DEFAULT_VITE_DEV_PORT = 15173;
const DEFAULT_DAEMON_PORT = 4310;

function parseValidPort(raw: unknown): number | undefined {
  const port = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(port) && port >= 1024 && port <= 65_535 ? port : undefined;
}

const VITE_DEV_PORT = parseValidPort(process.env.VITE_DEV_PORT) ?? DEFAULT_VITE_DEV_PORT;

function resolveAppStateDir(): string {
  const override = process.env.MBOT_STATE_DIR?.trim();
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'MBot');
  if (process.platform === 'win32') return path.join(process.env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming'), 'MBot');
  return path.join(process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share'), 'MBot');
}

function readPortFromJson(filePath: string, readValue: (parsed: Record<string, unknown>) => unknown): number | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const port = parseValidPort(readValue(parsed));
    return port !== undefined && port !== VITE_DEV_PORT ? port : undefined;
  } catch {
    return undefined;
  }
}

function resolveConfiguredDaemonTarget(): string {
  const envUrl = process.env.VITE_DAEMON_URL?.trim();
  if (envUrl) return envUrl;
  const envPort = parseValidPort(process.env.MBOT_DAEMON_PORT);
  if (envPort !== undefined && envPort !== VITE_DEV_PORT) return `http://127.0.0.1:${envPort}`;

  const appStateDir = resolveAppStateDir();
  const legacySettingsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.mbot/settings.json');
  const port =
    readPortFromJson(path.join(appStateDir, 'settings.json'), (p) => (p.remoteAccess as { listenPort?: unknown } | undefined)?.listenPort) ??
    readPortFromJson(path.join(appStateDir, 'desktop-config.json'), (p) => p.daemonPort) ??
    readPortFromJson(legacySettingsPath, (p) => (p.remoteAccess as { listenPort?: unknown } | undefined)?.listenPort) ??
    DEFAULT_DAEMON_PORT;
  return `http://127.0.0.1:${port}`;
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
