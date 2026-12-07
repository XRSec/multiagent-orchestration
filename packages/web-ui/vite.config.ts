/**
 * Purpose: Vite configuration for @multiagent/web-ui with non-buffering /api SSE proxy for dev and preview.
 * Context: Proxies /api requests to daemon-server (default http://127.0.0.1:4310) without electron dependencies.
 * Exports/Usage: Default Vite user config consumed by `vite` and `vite preview`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), vite, and @vitejs/plugin-react.
 */
import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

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

const daemonTarget = process.env.VITE_DAEMON_URL ?? 'http://127.0.0.1:4310';
const apiProxy = createApiProxyConfig(daemonTarget);

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 15173,
    proxy: apiProxy,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    proxy: apiProxy,
  },
});
