import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const builtAt = new Date().toISOString();
const buildId = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) || builtAt.replace(/[^0-9]/g, '').slice(0, 12);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(process.env.npm_package_version || '1.1.0'),
    __APP_BASE_VERSION__: JSON.stringify(process.env.npm_package_version || '1.1.0'),
    __APP_BUILD_ID__: JSON.stringify(buildId),
    __APP_BUILT_AT__: JSON.stringify(builtAt),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    hmr: process.env.DISABLE_HMR !== 'true',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('/firebase/') || id.includes('/@firebase/')) {
              return 'vendor-firebase';
            }
            if (id.includes('/jspdf') || id.includes('/html2canvas')) {
              return 'vendor-pdf';
            }
            if (id.includes('/exceljs')) {
              return 'vendor-excel';
            }
            if (id.includes('/lucide-react')) {
              return 'vendor-icons';
            }
            if (id.includes('/react-dom/') || id.includes('/react/')) {
              return 'vendor-react';
            }
          }
          return undefined;
        },
      },
    },
  },
});
