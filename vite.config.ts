import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  clearScreen: false,
  build: {
    target: ['es2021', 'chrome105', 'safari15'],
    rollupOptions: {
      input: {
        main: path.resolve(import.meta.dirname, 'index.html'),
        note: path.resolve(import.meta.dirname, 'note.html'),
        sidebar: path.resolve(import.meta.dirname, 'sidebar.html'),
        mobile: path.resolve(import.meta.dirname, 'mobile.html'),
      },
    },
  },
  server: {
    port: 3000,
    host: process.env.TAURI_DEV_HOST || '0.0.0.0',
    strictPort: false,
    hmr: process.env.DISABLE_HMR !== 'true',
    watch: process.env.DISABLE_HMR === 'true' ? null : { ignored: ['**/src-tauri/**'] },
  },
});
