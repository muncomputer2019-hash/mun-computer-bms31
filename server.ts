import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './server/app.js';
import { SecurityStore } from './server/securityStore.js';

async function startServer() {
  const port = Number(process.env.PORT || 3000);
  const host = '0.0.0.0';
  const isProd = process.env.NODE_ENV === 'production';

  const store = new SecurityStore();
  const app = createApp(store, {
    enableRateLimit: true,
    enableReportScheduler: false,
    enableBackupScheduler: false,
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
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get(/.*/, (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(port, host, () => {
    console.log(`MUN COMPUTER server listening on http://${host}:${port} (prod=${isProd})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
