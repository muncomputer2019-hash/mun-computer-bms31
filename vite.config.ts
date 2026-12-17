import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const APP_VERSION = process.env.VITE_APP_VERSION || '1.1.0';
const FULL_COMMIT_SHA =
  process.env.VERCEL_GIT_COMMIT_SHA?.trim() || process.env.GITHUB_SHA?.trim() || '';
const APP_BUILD_ID = FULL_COMMIT_SHA.slice(0, 8) || 'local';
const APP_BUILT_AT = new Date().toISOString();

function emitVersionManifestPlugin(): Plugin {
  return {
    name: 'emit-version-manifest',
    closeBundle() {
      const distDir = path.resolve(process.cwd(), 'dist');
      fs.mkdirSync(distDir, { recursive: true });
      const manifest = {
        version: FULL_COMMIT_SHA ? `${APP_VERSION}+${APP_BUILD_ID}` : APP_VERSION,
        baseVersion: APP_VERSION,
        buildId: APP_BUILD_ID,
        builtAt: APP_BUILT_AT,
        commitSha: FULL_COMMIT_SHA ? APP_BUILD_ID : null,
      };
      fs.writeFileSync(
        path.join(distDir, 'version.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8'
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), emitVersionManifestPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    __APP_BASE_VERSION__: JSON.stringify(APP_VERSION),
    __APP_BUILD_ID__: JSON.stringify(APP_BUILD_ID),
    __APP_BUILT_AT__: JSON.stringify(APP_BUILT_AT),
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
