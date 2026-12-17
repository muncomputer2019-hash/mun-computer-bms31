import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const vercelHandlerEntry = path.join(rootDir, 'server/vercelHandler.ts');
if (fs.existsSync(vercelHandlerEntry)) {
  await build({
    entryPoints: [vercelHandlerEntry],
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
} else {
  console.log('server/vercelHandler.ts not present; preserving prebuilt api/_serverHandler.cjs');
}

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
