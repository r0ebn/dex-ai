import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 3000,
    strictPort: true,
    allowedHosts: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        // Keep the browser's Host: the API's Origin check compares it with the request Origin.
        changeOrigin: false,
        // A hung API must fail the request, not hold the browser socket until it gives up.
        timeout: 30_000,
        proxyTimeout: 30_000,
        configure: (proxy) => {
          // Vite's default is to answer a bare `500 Internal Server Error` when the API refuses the
          // connection, which is indistinguishable from a real API fault and sends the client to the
          // wrong place. An unreachable upstream is 502 with a JSON body, like any other gateway.
          proxy.on('error', (err, _req, res) => {
            const response = res as unknown as {
              headersSent?: boolean;
              statusCode?: number;
              setHeader?: (k: string, v: string) => void;
              writeHead?: (s: number, h: Record<string, string>) => void;
              end?: (b?: string) => void;
            };
            if (!response || typeof response.writeHead !== 'function') return;
            if (response.headersSent) return;
            const timeout = /timeout|ETIMEDOUT/i.test(String(err?.message ?? err));
            response.writeHead(timeout ? 504 : 502, { 'content-type': 'application/json' });
            response.end?.(
              JSON.stringify({
                error: timeout ? 'gateway_timeout' : 'api_unavailable',
                message: timeout ? 'The API did not answer in time' : 'The API is not reachable',
              }),
            );
          });
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
