import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

await build({
  entryPoints: [path.join(rootDir, 'server/vercelHandler.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: [
    'firebase-admin',
    'firebase-admin/*',
    'google-auth-library',
    'pdfkit',
    'exceljs',
    '@google/genai',
  ],
  outfile: path.join(rootDir, 'api/_serverHandler.cjs'),
  logLevel: 'info',
});

await build({
  entryPoints: [path.join(rootDir, 'server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  outfile: path.join(rootDir, 'dist/server.cjs'),
  logLevel: 'info',
});
