import 'dotenv/config';
import cookieParser from 'cookie-parser';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createAppProxyMiddleware } from './src/server/appProxy.ts';
import { initDatabase } from './src/server/db.ts';
import { reconcileRuntimeOnStartup } from './src/server/dockerEngine.ts';
import { isOriginAllowed, verifyCsrfForCookies } from './src/server/middleware.ts';
import { startWorkerLoop } from './src/server/queue.ts';
import adminRoutes from './src/server/routes/admin.ts';
import aiRoutes from './src/server/routes/ai.ts';
import authRoutes from './src/server/routes/auth.ts';
import databaseRoutes from './src/server/routes/databases.ts';
import deploymentRoutes from './src/server/routes/deployments.ts';
import domainRoutes from './src/server/routes/domains.ts';
import githubRoutes from './src/server/routes/github.ts';
import projectRoutes from './src/server/routes/projects.ts';
import serviceRoutes from './src/server/routes/services.ts';
import systemRoutes from './src/server/routes/system.ts';
import zipRoutes, { startZipCleanupSweeper } from './src/server/routes/zip.ts';

async function startServer() {
  await initDatabase();
  startZipCleanupSweeper();

  if (process.env.ENABLE_EMBEDDED_WORKER !== 'false') {
    await startWorkerLoop('embedded');
  }

  const app = express();
  const httpServer = http.createServer(app);
  // Allow long-running streaming extraction & chunked transfer operations without artificial Node 5m timeout
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 120_000;
  app.set('trust proxy', 1);

  // Baseline security headers (avoid X-Frame-Options so AI Studio preview iframe works)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Credentialed CORS for split frontend/backend origins (never wildcard with credentials)
  app.use((req, res, next) => {
    const reqOrigin = req.headers.origin;
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || '';
    if (reqOrigin && isOriginAllowed(reqOrigin, host)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Reverse-proxy deployed apps before express.json/CSRF so raw bodies & app routes stream transparently
  app.use(createAppProxyMiddleware());

  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(cookieParser());
  app.use(verifyCsrfForCookies);

  // API Routes
  app.use('/api/auth', authRoutes);
  app.use('/api/projects', projectRoutes);
  app.use('/api/services', serviceRoutes);
  app.use('/api/databases', databaseRoutes);
  app.use('/api/deployments', deploymentRoutes);
  app.use('/api/domains', domainRoutes);
  app.use('/api/github', githubRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/system', systemRoutes);
  app.use('/api/zip', zipRoutes);
  app.use('/api/ai', aiRoutes);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'waqas-cloud-api', timestamp: new Date().toISOString() });
  });

  app.get('/download/waqas-cloud-complete.zip', (_req, res) => {
    const zipPath = path.resolve(process.cwd(), 'waqas-cloud-complete.zip');
    if (!fs.existsSync(zipPath)) {
      return res.status(404).json({ error: 'App archive is not generated yet.' });
    }
    res.download(zipPath, 'waqas-cloud-complete.zip');
  });

  // Return JSON 404 for unknown API routes
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  const isProd = process.env.NODE_ENV === 'production';
  const disableHmr =
    process.env.DISABLE_HMR === 'true' ||
    Boolean(process.env.CONTROL_PLANE_PORT) ||
    Boolean(process.env.APP_URL?.includes('.run.app'));

  if (!isProd) {
    if (disableHmr) {
      app.get('/@vite/client', (_req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
  }
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) { return url; }
export class ErrorOverlay {}
`);
      });
    }

    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        ws: disableHmr ? false : { server: httpServer },
        watch: disableHmr
          ? null
          : {
              ignored: ['**/data/**', '**/backups/**', '**/dist/**', '**/dev-dist/**', '**/*.sqlite*'],
            },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(500).send('Frontend build not found. Run npm run build first.');
      }
    });
  }

  const port = Number(process.env.PORT || (process.env.NODE_ENV === 'production' ? 8080 : 3000));
  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`[WAQAS CLOUD] Server listening on http://0.0.0.0:${port}`);
    reconcileRuntimeOnStartup().catch((err) => {
      console.error('[WAQAS CLOUD] Startup reconciliation error:', err);
    });
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[WAQAS CLOUD] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[WAQAS CLOUD] Uncaught exception:', err);
});

startServer().catch((err) => {
  console.error('[WAQAS CLOUD] Startup failed:', err);
  process.exit(1);
});
