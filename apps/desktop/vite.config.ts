import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The Tauri shell loads the dev server from a fixed port and the build from `dist/`.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    target: ['es2022', 'chrome120', 'safari16'],
    outDir: 'dist',
    emptyOutDir: true,
  },
});
