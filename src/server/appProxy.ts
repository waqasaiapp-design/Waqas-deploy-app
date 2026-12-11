import { NextFunction, Request, Response } from 'express';
import http from 'http';
import { dbQueryOne } from './db.ts';
import { getActiveLocalServicePort } from './localRuntime.ts';

const VALID_SERVICE_ID_RE = /^svc_[A-Za-z0-9_-]{4,64}$/;
const APPS_PATH_RE = /^\/apps\/(svc_[A-Za-z0-9_-]{4,64})(\/.*)?$/;

const RESERVED_CONTROL_PLANE_API_PREFIXES = [
  '/api/projects',
  '/api/services',
  '/api/deployments',
  '/api/databases',
  '/api/domains',
  '/api/github',
  '/api/admin',
  '/api/system',
  '/api/zip',
  '/api/ai',
];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function resolveRunningServicePort(serviceId: string): Promise<{
  port: number | null;
  status: string;
  name: string;
}> {
  if (!VALID_SERVICE_ID_RE.test(serviceId)) {
    return { port: null, status: 'invalid', name: serviceId };
  }

  const hotPort = getActiveLocalServicePort(serviceId);
  if (hotPort && hotPort > 0) {
    return { port: hotPort, status: 'running', name: serviceId };
  }

  const row = await dbQueryOne<{ id: string; name: string; status: string; host_port: number | null }>(
    'SELECT id, name, status, host_port FROM services WHERE id = $1',
    [serviceId]
  );
  if (!row) {
    return { port: null, status: 'not_found', name: serviceId };
  }
  if (row.status === 'running' && row.host_port && Number(row.host_port) > 0) {
    return { port: Number(row.host_port), status: row.status, name: row.name };
  }
  return { port: null, status: row.status, name: row.name };
}

function rewriteRootRelativeHtml(html: string, serviceId: string): string {
  const prefix = `/apps/${serviceId}`;
  // Rewrite root-relative HTML attributes src="/...", href="/...", action="/...", poster="/...", data-src="/..." (skip "//" and "/apps/")
  let out = html.replace(
    /\b(src|href|action|poster|data-src)=(["'])\/(?!\/|apps\/)([^"']*)\2/gi,
    (_m, attr, quote, rest) => `${attr}=${quote}${prefix}/${rest}${quote}`
  );
  // Rewrite root-relative CSS url(/...) references inside inline style blocks/attributes
  out = out.replace(
    /url\(\s*(["']?)\/(?!\/|apps\/)([^"')]+)\1\s*\)/gi,
    (_m, quote, rest) => `url(${quote}${prefix}/${rest}${quote})`
  );
  return out;
}

function forwardToTargetPort(
  req: Request,
  res: Response,
  serviceId: string,
  targetPort: number,
  targetPath: string,
  rewriteHtmlPaths: boolean
): void {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  const originalHost = (req.headers['x-forwarded-host'] as string) || req.headers.host || `127.0.0.1:${targetPort}`;
  headers.host = `127.0.0.1:${targetPort}`;
  headers['x-forwarded-host'] = originalHost;
  headers['x-forwarded-proto'] = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
  if (req.ip) {
    headers['x-forwarded-for'] = req.headers['x-forwarded-for']
      ? `${req.headers['x-forwarded-for']}, ${req.ip}`
      : req.ip;
  }

  const cleanPathOnly = targetPath.split('?')[0];
  const extMatch = cleanPathOnly.match(/\.([A-Za-z0-9]+)$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  const likelyHtml =
    (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/html')) ||
    !ext ||
    ext === 'html' ||
    ext === 'htm';
  if (rewriteHtmlPaths && likelyHtml && (req.method === 'GET' || req.method === 'HEAD')) {
    // Request uncompressed HTML so attribute rewriting works cleanly even for Accept: */* clients
    headers['accept-encoding'] = 'identity';
  }

  const upstreamReq = http.request(
    {
      hostname: '127.0.0.1',
      port: targetPort,
      path: targetPath,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const statusCode = upstreamRes.statusCode || 502;
      const outHeaders: Record<string, string | string[]> = {};

      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (lower === 'x-frame-options' || lower === 'transfer-encoding') continue;
        if (lower === 'location' && typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/apps/')) {
          outHeaders[k] = `/apps/${serviceId}${v}`;
          continue;
        }
        outHeaders[k] = v;
      }

      outHeaders['referrer-policy'] = 'strict-origin-when-cross-origin';

      const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();
      const contentEncoding = String(upstreamRes.headers['content-encoding'] || '').toLowerCase();

      if (rewriteHtmlPaths && contentType.includes('text/html') && !contentEncoding) {
        const chunks: Buffer[] = [];
        let total = 0;
        const MAX_HTML_BYTES = 10 * 1024 * 1024;
        let aborted = false;

        upstreamRes.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_HTML_BYTES) {
            aborted = true;
            upstreamRes.destroy();
            if (!res.headersSent) {
              res.status(502).send('Upstream HTML response exceeded proxy limit.');
            }
            return;
          }
          chunks.push(chunk);
        });

        upstreamRes.on('end', () => {
          if (aborted || res.headersSent) return;
          const rawHtml = Buffer.concat(chunks).toString('utf8');
          const rewritten = rewriteRootRelativeHtml(rawHtml, serviceId);
          delete outHeaders['content-length'];
          for (const [k, v] of Object.entries(outHeaders)) {
            res.setHeader(k, v);
          }
          res.status(statusCode).send(rewritten);
        });
        return;
      }

      for (const [k, v] of Object.entries(outHeaders)) {
        res.setHeader(k, v);
      }
      res.status(statusCode);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.status(502).json({
        error: `Deployed service ${serviceId} did not respond on its internal port.`,
      });
    }
  });

  req.pipe(upstreamReq);
}

export function createAppProxyMiddleware() {
  return async (req: Request, res: Response, next: NextFunction) => {
    // 1. Direct path: /apps/:serviceId or /apps/:serviceId/*
    const match = req.path.match(APPS_PATH_RE);
    if (match) {
      const serviceId = match[1];
      const restPath = match[2];

      if (!restPath) {
        const qsIndex = req.originalUrl.indexOf('?');
        const qs = qsIndex >= 0 ? req.originalUrl.slice(qsIndex) : '';
        return res.redirect(302, `/apps/${serviceId}/${qs}`);
      }

      try {
        const target = await resolveRunningServicePort(serviceId);
        if (!target.port) {
          return res
            .status(target.status === 'not_found' ? 404 : 503)
            .setHeader('Content-Type', 'text/html; charset=utf-8')
            .setHeader('Cache-Control', 'no-store')
            .send(
              `<!doctype html><html><body style="font-family:system-ui;background:#0B0F17;color:#E2E8F0;padding:32px">` +
                `<h2>Service Unavailable</h2>` +
                `<p><strong>${escapeHtml(target.name)}</strong> (${escapeHtml(serviceId)}) is currently <code>${escapeHtml(target.status)}</code>.</p>` +
                `<p>Open WAQAS CLOUD Service Console and click Deploy or Start.</p></body></html>`
            );
        }

        const qsIndex = req.originalUrl.indexOf('?');
        const qs = qsIndex >= 0 ? req.originalUrl.slice(qsIndex) : '';
        const strippedPath = `${restPath}${qs}` || '/';
        return forwardToTargetPort(req, res, serviceId, target.port, strippedPath, true);
      } catch (err) {
        console.error('[WAQAS CLOUD] App proxy error:', err);
        return res.status(502).json({ error: 'Failed to proxy request to deployed application.' });
      }
    }

    // 2. Same-origin Referer fallback for unmodified apps whose JS calls fetch('/api/...') or import('/assets/...')
    const referer = req.headers.referer;
    if (
      referer &&
      !RESERVED_CONTROL_PLANE_API_PREFIXES.some((prefix) => req.path.startsWith(prefix))
    ) {
      try {
        const refUrl = new URL(referer);
        const rawForwardedHost = typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host'].split(',')[0].trim()
          : '';
        const hostHeader = (req.headers.host || '').trim();
        let appUrlHost = '';
        if (process.env.APP_URL) {
          try {
            appUrlHost = new URL(process.env.APP_URL).host;
          } catch {
            // ignore
          }
        }
        const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost';
        const hostHostname = hostHeader.split(':')[0];
        const sameOriginReferer =
          (rawForwardedHost && refUrl.host === rawForwardedHost) ||
          (hostHeader && refUrl.host === hostHeader) ||
          (appUrlHost && refUrl.host === appUrlHost) ||
          (isLoopback(refUrl.hostname) && isLoopback(hostHostname));

        if (sameOriginReferer) {
          const refMatch = refUrl.pathname.match(APPS_PATH_RE);
          if (refMatch) {
            const serviceId = refMatch[1];
            const target = await resolveRunningServicePort(serviceId);
            if (target.port) {
              return forwardToTargetPort(req, res, serviceId, target.port, req.originalUrl, false);
            }
          }
        }
      } catch {
        // Ignore malformed referer
      }
    }

    return next();
  };
}
