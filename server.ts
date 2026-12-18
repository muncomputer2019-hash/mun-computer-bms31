import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

type ApiRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

let cachedApiHandler: ApiRequestHandler | null = null;

function getApiHandler(): ApiRequestHandler {
  if (!cachedApiHandler) {
    const mod = require(path.resolve(__dirname, 'api/_serverHandler.cjs')) as {
      default?: ApiRequestHandler | { default?: ApiRequestHandler };
    };
    const resolved =
      typeof mod === 'function'
        ? (mod as unknown as ApiRequestHandler)
        : typeof mod?.default === 'function'
          ? mod.default
          : mod?.default?.default;
    if (typeof resolved !== 'function') {
      throw new TypeError('Failed to resolve backend API handler from api/_serverHandler.cjs');
    }
    cachedApiHandler = resolved;
  }
  return cachedApiHandler;
}

async function startServer(): Promise<void> {
  const app = express();
  const port = Number(process.env.PORT || 3000);
  const host = '0.0.0.0';
  const isProd = process.env.NODE_ENV === 'production';

  app.set('trust proxy', 1);

  // Delegate all /api requests directly to the bundled backend handler
  // without pre-parsing the request body so Express inside the handler owns it.
  app.use((req, res, next) => {
    const url = req.url || '';
    if (url === '/api' || url.startsWith('/api/') || url.startsWith('/api?')) {
      Promise.resolve(getApiHandler()(req, res)).catch((err) => {
        console.error('[server.ts] API handler error:', err);
        if (!res.headersSent && !res.writableEnded) {
          res.status(500).json({
            success: false,
            message: 'Internal server error',
            data: null,
            meta: { timestamp: new Date().toISOString() },
          });
        }
      });
      return;
    }
    next();
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { index: false }));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(503).send('Application build not found. Run npm run build first.');
      }
    });
  }

  app.listen(port, host, () => {
    console.log(`[MUN COMPUTER ERP] Server listening on http://${host}:${port} (${isProd ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('[MUN COMPUTER ERP] Failed to start server:', err);
  process.exit(1);
});
