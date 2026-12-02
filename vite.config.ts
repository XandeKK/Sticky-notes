import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  clearScreen: false,
  build: {
    target: ['es2021', 'chrome105', 'safari15'],
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        note: path.resolve(__dirname, 'note.html'),
        sidebar: path.resolve(__dirname, 'sidebar.html'),
      },
    },
  },
  server: {
    port: 3000,
    strictPort: false,
    hmr: process.env.DISABLE_HMR !== 'true',
    watch: process.env.DISABLE_HMR === 'true' ? null : { ignored: ['**/src-tauri/**'] },
  },
});
