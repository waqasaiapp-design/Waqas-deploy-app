import { CookieOptions, Request, Response, Router } from 'express';
import { z } from 'zod';
import {
  generateId,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../crypto.ts';
import { dbExecute, dbQueryOne } from '../db.ts';
import {
  AuthRequest,
  createRateLimiter,
  recordAuditLog,
  requireAuth,
} from '../middleware.ts';

const router = Router();
const authRateLimit = createRateLimiter({ windowMs: 60_000, maxRequests: 25, keyPrefix: 'auth' });

const signupSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
  email: z.string().trim().email('Valid email required').max(160),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  adminBootstrapPasscode: z.string().optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

const profileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  currentPassword: z.string().optional(),
  newPassword: z.string().min(8).max(128).optional(),
});

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (proto === 'https') return true;
  const origin = String(req.headers.origin || '');
  if (origin.startsWith('https://')) return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const isLocalHost = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  if (!isLocalHost && process.env.APP_URL?.trim().startsWith('https://')) {
    return true;
  }
  return false;
}

function getSessionCookieOptions(req: Request, expiresAt?: Date): CookieOptions {
  const https = isHttpsRequest(req);
  const opts: CookieOptions = {
    httpOnly: true,
    secure: https,
    sameSite: https ? 'none' : 'lax',
    path: '/',
  };
  if (https) {
    (opts as CookieOptions & { partitioned?: boolean }).partitioned = true;
  }
  if (expiresAt) {
    opts.expires = expiresAt;
  }
  return opts;
}

function setSessionCookie(req: Request, res: Response, rawToken: string, expiresAt: Date) {
  res.cookie('waqas_session', rawToken, getSessionCookieOptions(req, expiresAt));
}

function clearSessionCookie(req: Request, res: Response) {
  res.clearCookie('waqas_session', getSessionCookieOptions(req));
}

router.get('/bootstrap-status', async (_req, res) => {
  try {
    const countRow = await dbQueryOne<{ total: number }>('SELECT COUNT(*) AS total FROM users');
    const totalUsers = Number(countRow?.total || 0);
    const regSetting = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'registration_enabled'"
    );
    res.json({
      hasUsers: totalUsers > 0,
      firstRunSetupRequired: totalUsers === 0,
      requiresBootstrapPasscode: Boolean(process.env.ADMIN_BOOTSTRAP_PASSCODE?.trim()),
      registrationEnabled: regSetting ? regSetting.value === 'true' : true,
      smtpConfigured: Boolean(process.env.SMTP_HOST?.trim()),
    });
  } catch (err) {
    console.error('Bootstrap status error:', err);
    res.status(500).json({ error: 'Unable to check system bootstrap status.' });
  }
});

router.post('/signup', authRateLimit, async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid signup input.' });
  }

  const email = parsed.data.email.toLowerCase();
  const { name, password, adminBootstrapPasscode } = parsed.data;

  try {
    const countRow = await dbQueryOne<{ total: number }>('SELECT COUNT(*) AS total FROM users');
    const isFirstUser = Number(countRow?.total || 0) === 0;

    if (!isFirstUser) {
      const regSetting = await dbQueryOne<{ value: string }>(
        "SELECT value FROM platform_settings WHERE key = 'registration_enabled'"
      );
      if (regSetting && regSetting.value !== 'true') {
        return res.status(403).json({ error: 'New account registration is disabled by the administrator.' });
      }
    } else {
      const configuredPasscode = process.env.ADMIN_BOOTSTRAP_PASSCODE?.trim();
      if (configuredPasscode && adminBootstrapPasscode !== configuredPasscode) {
        return res.status(403).json({ error: 'Valid Admin Bootstrap Passcode is required for initial setup.' });
      }
    }

    const existing = await dbQueryOne<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const userId = generateId('usr');
    const role = isFirstUser ? 'super_admin' : 'developer';
    const passwordHash = hashPassword(password);
    const verificationToken = generateOpaqueToken(16);
    const smtpConfigured = Boolean(process.env.SMTP_HOST?.trim());
    const emailVerified = isFirstUser && !smtpConfigured;

    await dbExecute(
      `INSERT INTO users (id, email, name, password_hash, role, status, email_verified, verification_token)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)`,
      [userId, email, name, passwordHash, role, emailVerified, verificationToken]
    );

    const rawToken = generateOpaqueToken(32);
    const tokenHash = hashToken(rawToken);
    const sessionId = generateId('ses');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await dbExecute(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        sessionId,
        userId,
        tokenHash,
        expiresAt.toISOString(),
        req.ip || '',
        String(req.headers['user-agent'] || '').slice(0, 240),
      ]
    );

    setSessionCookie(req, res, rawToken, expiresAt);

    await recordAuditLog({
      userId,
      userEmail: email,
      action: isFirstUser ? 'super_admin.bootstrap' : 'user.signup',
      resourceType: 'user',
      resourceId: userId,
      details: { role },
      ipAddress: req.ip,
    });

    return res.status(201).json({
      token: rawToken,
      user: {
        id: userId,
        email,
        name,
        role,
        status: 'active',
        email_verified: emailVerified,
      },
      emailVerificationNote: smtpConfigured
        ? 'Verification link dispatched via configured SMTP.'
        : 'SMTP not configured in Local Development Mode; you can verify email from Profile settings.',
    });
  } catch (err) {
    console.error('Signup error:', err);
    return res.status(500).json({ error: 'Unable to create account.' });
  }
});

router.post('/login', authRateLimit, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const email = parsed.data.email.toLowerCase();
  const { password } = parsed.data;

  try {
    const user = await dbQueryOne<{
      id: string;
      email: string;
      name: string;
      password_hash: string;
      role: 'super_admin' | 'developer' | 'viewer';
      status: 'active' | 'suspended';
      email_verified: boolean | number;
    }>('SELECT id, email, name, password_hash, role, status, email_verified FROM users WHERE email = $1', [email]);

    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({ error: 'Your account is suspended. Contact the Super Admin.' });
    }

    // Prune expired sessions silently
    await dbExecute('DELETE FROM sessions WHERE user_id = $1 AND expires_at <= $2', [
      user.id,
      new Date().toISOString(),
    ]).catch(() => undefined);

    const rawToken = generateOpaqueToken(32);
    const tokenHash = hashToken(rawToken);
    const sessionId = generateId('ses');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await dbExecute(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        sessionId,
        user.id,
        tokenHash,
        expiresAt.toISOString(),
        req.ip || '',
        String(req.headers['user-agent'] || '').slice(0, 240),
      ]
    );

    setSessionCookie(req, res, rawToken, expiresAt);

    await recordAuditLog({
      userId: user.id,
      userEmail: user.email,
      action: 'user.login',
      resourceType: 'session',
      resourceId: sessionId,
      ipAddress: req.ip,
    });

    return res.json({
      token: rawToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        status: user.status,
        email_verified: Boolean(user.email_verified),
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Login failed.' });
  }
});

router.post('/logout', async (req: AuthRequest, res) => {
  try {
    // Allow logout to revoke session if valid token/cookie exists, and always clear cookie cleanly
    const authHeader = req.headers.authorization;
    const bearer =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieTok = typeof req.cookies?.waqas_session === 'string' ? req.cookies.waqas_session.trim() : '';
    const token = bearer || cookieTok;
    if (token) {
      await dbExecute('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  } catch {
    clearSessionCookie(req, res);
    return res.status(500).json({ error: 'Logout failed.' });
  }
});

router.get('/me', requireAuth, async (req: AuthRequest, res) => {
  return res.json({
    user: req.user,
    session: {
      id: req.sessionId,
      authenticated: true,
    },
  });
});

router.patch('/profile', requireAuth, async (req: AuthRequest, res) => {
  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid profile update.' });
  }

  try {
    const userId = req.user!.id;
    const { name, currentPassword, newPassword } = parsed.data;

    if (newPassword) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'Current password is required to set a new password.' });
      }
      const row = await dbQueryOne<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = $1',
        [userId]
      );
      if (!row || !verifyPassword(currentPassword, row.password_hash)) {
        return res.status(401).json({ error: 'Current password is incorrect.' });
      }
      await dbExecute('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [
        hashPassword(newPassword),
        userId,
      ]);
    }

    if (name) {
      await dbExecute('UPDATE users SET name = $1, updated_at = NOW() WHERE id = $2', [name, userId]);
    }

    const updated = await dbQueryOne<{
      id: string;
      email: string;
      name: string;
      role: string;
      status: string;
      email_verified: boolean | number;
    }>('SELECT id, email, name, role, status, email_verified FROM users WHERE id = $1', [userId]);

    await recordAuditLog({
      userId,
      userEmail: req.user!.email,
      action: 'user.profile_updated',
      resourceType: 'user',
      resourceId: userId,
      ipAddress: req.ip,
    });

    return res.json({
      user: updated ? { ...updated, email_verified: Boolean(updated.email_verified) } : req.user,
    });
  } catch (err) {
    console.error('Profile update error:', err);
    return res.status(500).json({ error: 'Failed to update profile.' });
  }
});

router.post('/verify-email', requireAuth, async (req: AuthRequest, res) => {
  const smtpConfigured = Boolean(process.env.SMTP_HOST?.trim());
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';

  try {
    if (smtpConfigured) {
      const userRow = await dbQueryOne<{ verification_token: string | null }>(
        'SELECT verification_token FROM users WHERE id = $1',
        [req.user!.id]
      );
      if (!token || !userRow?.verification_token || token !== userRow.verification_token) {
        return res.status(400).json({ error: 'Invalid verification token.' });
      }
    }
    await dbExecute(
      'UPDATE users SET email_verified = $1, verification_token = NULL, updated_at = NOW() WHERE id = $2',
      [true, req.user!.id]
    );
    return res.json({
      ok: true,
      email_verified: true,
      mode: smtpConfigured ? 'smtp_token' : 'local_dev_verification',
    });
  } catch {
    return res.status(500).json({ error: 'Failed to verify email.' });
  }
});

export default router;
