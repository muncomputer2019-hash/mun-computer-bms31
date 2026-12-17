import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const pkgPath = path.resolve(process.cwd(), 'package.json');
let pkgVersion = '1.1.0';
try {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg?.version) pkgVersion = String(pkg.version);
} catch {
  // fallback
}

const builtAt = new Date().toISOString();
const buildId = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) || `build-${Date.now()}`;

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'mun-version-manifest',
      closeBundle() {
        const distDir = path.resolve(process.cwd(), 'dist');
        if (fs.existsSync(distDir)) {
          fs.writeFileSync(
            path.join(distDir, 'version.json'),
            JSON.stringify(
              {
                version: pkgVersion,
                baseVersion: pkgVersion,
                buildId,
                builtAt,
              },
              null,
              2
            ),
            'utf8'
          );
        }
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
    __APP_BASE_VERSION__: JSON.stringify(pkgVersion),
    __APP_BUILD_ID__: JSON.stringify(buildId),
    __APP_BUILT_AT__: JSON.stringify(builtAt),
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    hmr: process.env.DISABLE_HMR !== 'true',
  },
});
