import { Router } from 'express';
import { z } from 'zod';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import { getFullInfraStatus } from '../infraProbe.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireSuperAdmin } from '../middleware.ts';

const router = Router();
router.use(requireAuth, requireSuperAdmin);

const updateUserSchema = z.object({
  role: z.enum(['super_admin', 'developer', 'viewer']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  email_verified: z.boolean().optional(),
});

const updateSettingsSchema = z.object({
  max_projects_per_user: z.number().int().min(1).max(1000).optional(),
  max_services_per_project: z.number().int().min(1).max(500).optional(),
  default_cpu_limit: z.string().regex(/^(0\.\d+|[1-9]\d*(\.\d+)?)$/).optional(),
  default_memory_mb: z.number().int().min(128).max(32768).optional(),
  registration_enabled: z.boolean().optional(),
  maintenance_mode: z.boolean().optional(),
});

router.get('/overview', async (_req: AuthRequest, res) => {
  try {
    const [users, projects, services, auditLogs, settingsRows, infra] = await Promise.all([
      dbQuery(
        'SELECT id, email, name, role, status, email_verified, created_at FROM users ORDER BY created_at DESC'
      ),
      dbQuery(
        `SELECT p.*, u.email AS owner_email,
          (SELECT COUNT(*) FROM services s WHERE s.project_id = p.id) AS service_count
         FROM projects p
         JOIN users u ON u.id = p.user_id
         ORDER BY p.created_at DESC`
      ),
      dbQuery(
        `SELECT s.*, p.name AS project_name, u.email AS owner_email
         FROM services s
         JOIN projects p ON p.id = s.project_id
         JOIN users u ON u.id = p.user_id
         ORDER BY s.updated_at DESC`
      ),
      dbQuery('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100'),
      dbQuery<{ key: string; value: string }>(
        "SELECT key, value FROM platform_settings WHERE key NOT LIKE '\\_internal\\_%' ESCAPE '\\'"
      ),
      getFullInfraStatus(),
    ]);

    const settings: Record<string, string> = {};
    for (const r of settingsRows) {
      if (!r.key.startsWith('_internal_')) {
        settings[r.key] = r.value;
      }
    }

    res.json({ users, projects, services, auditLogs, settings, infra });
  } catch (err) {
    console.error('Admin overview error:', err);
    res.status(500).json({ error: 'Failed to load Super Admin overview.' });
  }
});

router.patch('/users/:id', async (req: AuthRequest, res) => {
  const parsed = updateUserSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid user update.' });
  }

  try {
    const target = await dbQueryOne<{ id: string; email: string; role: string }>(
      'SELECT id, email, role FROM users WHERE id = $1',
      [req.params.id]
    );
    if (!target) return res.status(404).json({ error: 'User not found.' });

    if (target.id === req.user!.id && parsed.data.status === 'suspended') {
      return res.status(400).json({ error: 'You cannot suspend your own Super Admin account.' });
    }
    if (target.id === req.user!.id && parsed.data.role && parsed.data.role !== 'super_admin') {
      return res.status(400).json({ error: 'You cannot downgrade your own Super Admin role.' });
    }

    if (parsed.data.role) {
      await dbExecute('UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2', [
        parsed.data.role,
        target.id,
      ]);
    }
    if (parsed.data.status) {
      await dbExecute('UPDATE users SET status = $1, updated_at = NOW() WHERE id = $2', [
        parsed.data.status,
        target.id,
      ]);
      if (parsed.data.status === 'suspended') {
        await dbExecute('DELETE FROM sessions WHERE user_id = $1', [target.id]);
      }
    }
    if (typeof parsed.data.email_verified === 'boolean') {
      await dbExecute('UPDATE users SET email_verified = $1, updated_at = NOW() WHERE id = $2', [
        parsed.data.email_verified,
        target.id,
      ]);
    }

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'admin.user_updated',
      resourceType: 'user',
      resourceId: target.id,
      details: parsed.data as Record<string, unknown>,
      ipAddress: req.ip,
    });

    const updated = await dbQueryOne(
      'SELECT id, email, name, role, status, email_verified, created_at FROM users WHERE id = $1',
      [target.id]
    );
    res.json({ user: updated });
  } catch (err) {
    console.error('Admin update user error:', err);
    res.status(500).json({ error: 'Failed to update user.' });
  }
});

router.put('/settings', async (req: AuthRequest, res) => {
  const parsed = updateSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid platform settings.' });
  }

  try {
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v === undefined || k.startsWith('_internal_')) continue;
      await dbExecute(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [k, String(v)]
      );
    }

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'admin.settings_updated',
      resourceType: 'platform_settings',
      details: parsed.data as Record<string, unknown>,
      ipAddress: req.ip,
    });

    const rows = await dbQuery<{ key: string; value: string }>('SELECT key, value FROM platform_settings');
    const settings: Record<string, string> = {};
    for (const r of rows) {
      if (!r.key.startsWith('_internal_')) settings[r.key] = r.value;
    }
    res.json({ settings });
  } catch (err) {
    console.error('Update settings error:', err);
    res.status(500).json({ error: 'Failed to update platform settings.' });
  }
});

export default router;
