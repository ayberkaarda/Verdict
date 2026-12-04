import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { DEV_SERVER_PORT, createNonce, devCsp, productionCsp, serializeCsp } from './dev-csp';

// The Tauri shell loads the dev server from a fixed port and the build from `dist/`.
export default defineConfig(({ command }) => {
  // Development only: the dev server sends the production CSP plus the HMR allowances, and Vite
  // marks every script and style tag it injects with the matching nonce. The build gets its CSP
  // from Tauri.
  const nonce = command === 'serve' ? createNonce() : undefined;
  const csp =
    nonce === undefined
      ? undefined
      : serializeCsp(
          devCsp(productionCsp(new URL('./src-tauri/tauri.conf.json', import.meta.url)), nonce),
        );
  return {
    plugins: [react(), tailwindcss()],
    clearScreen: false,
    ...(nonce === undefined ? {} : { html: { cspNonce: nonce } }),
    server: {
      port: DEV_SERVER_PORT,
      strictPort: true,
      ...(csp === undefined ? {} : { headers: { 'Content-Security-Policy': csp } }),
    },
    build: {
      target: ['es2022', 'chrome120', 'safari16'],
      outDir: 'dist',
      emptyOutDir: true,
    },
  };
});
