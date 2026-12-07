import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const hub = `http://127.0.0.1:${process.env.HUB_PORT ?? 8790}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target: hub, changeOrigin: true },
      '/cdp': { target: hub, changeOrigin: true, ws: true },
    },
  },
});
