import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const EXPRESS_TARGET = process.env.VITE_API_TARGET || 'http://localhost:3000';

// Baked-in app version for the footer: the packaging build passes APP_VERSION
// from the release tag (create-a-container/Makefile `build`) rather than
// editing the tracked package.json, which would make the package version
// `+dirty`. Dev builds keep 0.0.0, which the UI renders as a development build.
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8'));
const appVersion = process.env.APP_VERSION || pkg.version || '0.0.0';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // Use a regex so /api/* is proxied but client routes like /apikeys are not.
      '^/api(/|$)': { target: EXPRESS_TARGET, changeOrigin: false, secure: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
});
