import { NextFunction, Request, Response } from 'express';
import { generateId, hashToken } from './crypto.ts';
import { dbExecute, dbQueryOne } from './db.ts';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'super_admin' | 'developer' | 'viewer';
  status: 'active' | 'suspended';
  email_verified: boolean | number;
  created_at: string;
}

export interface AuthRequest extends Request {
  user?: AuthUser;
  sessionId?: string;
}

export function getAllowedOrigins(): string[] {
  const configured = [
    ...(process.env.FRONTEND_ORIGIN?.split(',') || []),
    ...(process.env.CORS_ORIGINS?.split(',') || []),
    process.env.APP_URL || '',
  ]
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);

  if (process.env.NODE_ENV !== 'production') {
    configured.push('http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5173', 'http://127.0.0.1:5173');
  }

  return Array.from(new Set(configured));
}

export function isOriginAllowed(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return false;
  const normalized = originHeader.trim().replace(/\/$/, '');
  if (getAllowedOrigins().includes(normalized)) return true;

  if (hostHeader) {
    try {
      const originUrl = new URL(normalized);
      if (originUrl.host === hostHeader) return true;
    } catch {
      // ignore invalid URL
    }
  }
  return false;
}

export function extractSessionToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && token !== 'null' && token !== 'undefined') return token;
  }
  const cookieToken = req.cookies?.waqas_session;
  if (typeof cookieToken === 'string') {
    const trimmed = cookieToken.trim();
    if (trimmed && trimmed !== 'null' && trimmed !== 'undefined') return trimmed;
  }
  return null;
}

export function verifyCsrfForCookies(req: Request, res: Response, next: NextFunction) {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }
  // If authenticating via explicit Bearer header, CSRF cookie risk does not apply
  if (req.headers.authorization?.startsWith('Bearer ')) {
    return next();
  }
  // If using cookie session, require either X-Requested-With or allowlisted Origin/Referer
  if (req.cookies?.waqas_session) {
    const xrw = req.headers['x-requested-with'];
    if (xrw === 'XMLHttpRequest' || xrw === 'waqas-cloud') {
      return next();
    }
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || '';
    const origin = req.headers.origin;
    if (isOriginAllowed(origin, host)) {
      return next();
    }
    const referer = req.headers.referer;
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (isOriginAllowed(refOrigin, host)) return next();
      } catch {
        // invalid referer
      }
    }
    return res.status(403).json({
      error: 'CSRF validation failed for cookie-authenticated request.',
      code: 'CSRF_VALIDATION_FAILED',
    });
  }
  return next();
}

export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const token = extractSessionToken(req);
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required.',
      code: 'AUTH_REQUIRED',
    });
  }

  try {
    const tokenHash = hashToken(token);
    const session = await dbQueryOne<{
      session_id: string;
      expires_at: string | Date;
      id: string;
      email: string;
      name: string;
      role: 'super_admin' | 'developer' | 'viewer';
      status: 'active' | 'suspended';
      email_verified: boolean | number;
      created_at: string;
    }>(
      `SELECT s.id AS session_id, s.expires_at, u.id, u.email, u.name, u.role, u.status, u.email_verified, u.created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1`,
      [tokenHash]
    );

    if (!session) {
      return res.status(401).json({
        error: 'Invalid or expired session.',
        code: 'SESSION_INVALID',
      });
    }

    const expiresMs = new Date(session.expires_at).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      await dbExecute('DELETE FROM sessions WHERE id = $1', [session.session_id]);
      return res.status(401).json({
        error: 'Session expired. Please sign in again.',
        code: 'SESSION_EXPIRED',
      });
    }

    if (session.status === 'suspended') {
      return res.status(403).json({
        error: 'This account has been suspended by an administrator.',
        code: 'ACCOUNT_SUSPENDED',
      });
    }

    req.sessionId = session.session_id;
    req.user = {
      id: session.id,
      email: session.email,
      name: session.name,
      role: session.role,
      status: session.status,
      email_verified: Boolean(session.email_verified),
      created_at: session.created_at,
    };
    return next();
  } catch (err) {
    console.error('Auth verification error:', err);
    return res.status(500).json({
      error: 'Authentication verification failed.',
      code: 'AUTH_VERIFICATION_FAILED',
    });
  }
}

export function requireSuperAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Super Admin privileges required for this action.' });
  }
  return next();
}

export function requireWriteRole(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (req.user.role === 'viewer') {
    return res.status(403).json({ error: 'Viewer accounts have read-only permissions.' });
  }
  return next();
}

const rateBuckets = new Map<string, number[]>();

export function createRateLimiter(opts: { windowMs: number; maxRequests: number; keyPrefix: string }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${opts.keyPrefix}:${ip}`;
    const now = Date.now();
    const cutoff = now - opts.windowMs;
    const timestamps = (rateBuckets.get(key) || []).filter((t) => t > cutoff);
    if (timestamps.length >= opts.maxRequests) {
      return res.status(429).json({
        error: 'Too many requests. Please wait a moment before trying again.',
      });
    }
    timestamps.push(now);
    rateBuckets.set(key, timestamps);
    return next();
  };
}

export async function recordAuditLog(opts: {
  userId?: string | null;
  userEmail: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  details?: Record<string, unknown>;
  ipAddress?: string;
}): Promise<void> {
  try {
    await dbExecute(
      `INSERT INTO audit_logs (id, user_id, user_email, action, resource_type, resource_id, details_json, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        generateId('aud'),
        opts.userId ?? null,
        opts.userEmail,
        opts.action,
        opts.resourceType,
        opts.resourceId ?? null,
        JSON.stringify(opts.details || {}),
        opts.ipAddress || '',
      ]
    );
  } catch (err) {
    console.error('Failed to record audit log:', err);
  }
}
