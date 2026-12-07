import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import {defineConfig} from 'vite';

// The Downloads path is a junction to D:. Vite otherwise compares C: and D: and
// emits index.html with an absolute file name, which Rollup rejects.
const root = fs.realpathSync(__dirname);

export default defineConfig(() => {
  return {
    root,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': root,
      },
    },
    build: {
      rollupOptions: {
        output: {
          // Keep every lucide icon in one shared chunk instead of dozens of tiny files.
          manualChunks(id) {
            if (id.includes('node_modules/lucide-react')) {
              return 'lucide-icons';
            }
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: {
        '/api': {
          target: 'http://localhost:3000',
          changeOrigin: true,
        },
      },
    },
  };
});
