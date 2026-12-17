import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readBaseVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')
    ) as { version?: string };
    return pkg.version || '1.1.0';
  } catch {
    return '1.1.0';
  }
}

const baseVersion = readBaseVersion();
const builtAt = new Date().toISOString();
const buildId =
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) ||
  process.env.BUILD_ID ||
  builtAt.replace(/[-:.TZ]/g, '').slice(0, 14);
const appVersion = `${baseVersion}+${buildId}`;

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'emit-version-manifest',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'version.json',
          source: JSON.stringify(
            {
              version: appVersion,
              baseVersion,
              buildId,
              builtAt,
              commitSha: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
            },
            null,
            2
          ),
        });
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_BASE_VERSION__: JSON.stringify(baseVersion),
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
  },
});
