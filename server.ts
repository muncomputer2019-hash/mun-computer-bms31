import 'dotenv/config';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import express, { Request, Response } from 'express';

const requireFromRoot = createRequire(path.resolve(process.cwd(), 'package.json'));

type ApiHandler = (req: Request, res: Response) => unknown | Promise<unknown>;

function loadApiHandler(): ApiHandler {
  const handlerPath = path.resolve(process.cwd(), 'api', '_serverHandler.cjs');
  const mod = requireFromRoot(handlerPath) as
    | ApiHandler
    | { default?: ApiHandler | { default?: ApiHandler } };
  const resolved =
    typeof mod === 'function'
      ? mod
      : typeof mod?.default === 'function'
        ? mod.default
        : mod?.default && typeof (mod.default as { default?: ApiHandler }).default === 'function'
          ? (mod.default as { default: ApiHandler }).default
          : null;

  if (!resolved) {
    throw new TypeError('Unable to resolve backend API handler from api/_serverHandler.cjs');
  }
  return resolved;
}

async function startServer() {
  const app = express();
  const apiHandler = loadApiHandler();

  app.use((req, res, next) => {
    const urlPath = req.url || '/';
    if (urlPath === '/api' || urlPath.startsWith('/api/') || urlPath.startsWith('/api?')) {
      Promise.resolve(apiHandler(req, res)).catch(next);
      return;
    }
    next();
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (isProd) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { index: false }));
    app.get('{*splat}', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Production build not found. Run npm run build first.');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
