import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { createApp } from './server/app.js';
import { validateEncryptionConfiguration } from './server/crypto.js';
import { SecurityStore } from './server/securityStore.js';

import {
  isAiStudioPreviewHostEnv,
  isExplicitProductionEnv,
  isStagingEnv,
} from './server/runtimeEnv.js';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

async function bootstrap() {
  const hasFirestoreCredentials = Boolean(
    process.env.FIRESTORE_EMULATOR_HOST ||
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
      process.env.GOOGLE_APPLICATION_CREDENTIALS ||
      (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY)
  );
  if (
    isAiStudioPreviewHostEnv() &&
    !hasFirestoreCredentials &&
    !isExplicitProductionEnv() &&
    !isStagingEnv() &&
    process.env.ALLOW_EPHEMERAL_DEV_AUTH !== 'false'
  ) {
    process.env.AI_STUDIO_IN_MEMORY_FALLBACK = 'true';
    if (!process.env.ALLOW_EPHEMERAL_DEV_AUTH) {
      process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    }
    console.info('[AI Studio] Running with in-memory persistence (no external Firestore configured).');
  }

  if (!process.env.NODE_TEST_CONTEXT) {
    validateEncryptionConfiguration({ strict: true });
  }
  const store = new SecurityStore();
  const app = createApp(store);

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(
        express.static(distDir, {
          setHeaders: (res, filePath) => {
            if (filePath.endsWith('version.json')) {
              res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
            } else if (filePath.endsWith('index.html')) {
              res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            }
          },
        })
      );
      app.get('*', (req, res, next) => {
        if (req.path === '/api' || req.path.startsWith('/api/')) {
          return next();
        }
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MUN COMPUTER Phase 02 Server listening on http://localhost:${PORT}`);
  });
}

bootstrap();
