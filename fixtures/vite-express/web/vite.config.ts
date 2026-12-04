import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const webPort = Number(process.env.WEB_PORT ?? 3200);
const apiPort = Number(process.env.API_PORT ?? 3201);
const proxy = { '/api': `http://127.0.0.1:${apiPort}` };

export default defineConfig({
  plugins: [react()],
  server: { port: webPort, strictPort: true, host: '127.0.0.1', proxy },
  preview: { port: webPort, strictPort: true, host: '127.0.0.1', proxy },
});
