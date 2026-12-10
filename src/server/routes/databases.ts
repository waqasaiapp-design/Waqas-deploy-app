import path from 'path';
import { Router } from 'express';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateId, generateOpaqueToken } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import {
  backupPostgresContainer,
  controlServiceContainer,
  provisionPostgresContainer,
  resetPostgresContainerPassword,
  restorePostgresContainer,
  sanitizeContainerName,
} from '../dockerEngine.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';

const router = Router();
router.use(requireAuth);

const createDbSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().trim().min(2).max(48).regex(/^[a-zA-Z0-9_-]+$/, 'Letters, numbers, hyphens, underscores only'),
});

async function authorizeDbAccess(dbId: string, user: AuthRequest['user']) {
  const row = await dbQueryOne<Record<string, any>>(
    `SELECT d.*, p.user_id AS owner_id, p.name AS project_name
     FROM managed_databases d
     JOIN projects p ON p.id = d.project_id
     WHERE d.id = $1`,
    [dbId]
  );
  if (!row) return { status: 404 as const, error: 'Database instance not found.' };
  if (row.owner_id !== user!.id && user!.role !== 'super_admin') {
    return { status: 403 as const, error: 'Access denied to this database instance.' };
  }
  return { status: 200 as const, dbRow: row };
}

router.get('/', async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const rows = isAdmin
      ? await dbQuery(
          `SELECT d.id, d.project_id, d.name, d.engine, d.host, d.port, d.db_name, d.db_user,
                  d.container_id, d.container_name, d.status, d.last_error, d.created_at,
                  p.name AS project_name
           FROM managed_databases d
           JOIN projects p ON p.id = d.project_id
           ORDER BY d.created_at DESC`
        )
      : await dbQuery(
          `SELECT d.id, d.project_id, d.name, d.engine, d.host, d.port, d.db_name, d.db_user,
                  d.container_id, d.container_name, d.status, d.last_error, d.created_at,
                  p.name AS project_name
           FROM managed_databases d
           JOIN projects p ON p.id = d.project_id
           WHERE p.user_id = $1
           ORDER BY d.created_at DESC`,
          [req.user!.id]
        );
    res.json({ databases: rows });
  } catch (err) {
    console.error('List databases error:', err);
    res.status(500).json({ error: 'Failed to list databases.' });
  }
});

router.post('/', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = createDbSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid database details.' });
  }

  try {
    const project = await dbQueryOne<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM projects WHERE id = $1',
      [parsed.data.projectId]
    );
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const id = generateId('pgdb');
    const containerName = sanitizeContainerName(`waqas-pg-${id}`);
    const dbName = `waqas_${parsed.data.name.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
    const dbUser = `u_${id.slice(-8)}`;
    const rawPassword = generateOpaqueToken(16);
    const passwordEncrypted = encryptSecret(rawPassword);

    const prov = await provisionPostgresContainer({
      containerName,
      dbName,
      dbUser,
      dbPassword: rawPassword,
    });

    if (!prov.ok) {
      await recordAuditLog({
        userId: req.user!.id,
        userEmail: req.user!.email,
        action: 'database.provision_unavailable',
        resourceType: 'managed_database',
        details: { name: parsed.data.name, error: prov.error },
        ipAddress: req.ip,
      });
      return res.status(503).json({
        error: prov.error,
      });
    }

    const status = 'running';
    const host = prov.host || '127.0.0.1';
    const port = prov.port || 5432;

    await dbExecute(
      `INSERT INTO managed_databases (
        id, project_id, name, engine, host, port, db_name, db_user, password_encrypted,
        container_id, container_name, status, last_error
      ) VALUES ($1, $2, $3, 'postgresql', $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        project.id,
        parsed.data.name,
        host,
        port,
        dbName,
        dbUser,
        passwordEncrypted,
        prov.containerId || null,
        containerName,
        status,
        null,
      ]
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'database.created',
      resourceType: 'managed_database',
      resourceId: id,
      details: { name: parsed.data.name, status },
      ipAddress: req.ip,
    });

    const created = await dbQueryOne(
      'SELECT id, project_id, name, engine, host, port, db_name, db_user, container_id, status, last_error, created_at FROM managed_databases WHERE id = $1',
      [id]
    );

    res.status(201).json({ database: created });
  } catch (err) {
    console.error('Create database error:', err);
    res.status(500).json({ error: 'Failed to provision PostgreSQL instance.' });
  }
});

router.get('/:id', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeDbAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const backups = await dbQuery(
      'SELECT * FROM database_backups WHERE database_id = $1 ORDER BY created_at DESC',
      [authz.dbRow.id]
    );

    const { password_encrypted: _omit, ...safeDb } = authz.dbRow;
    res.json({
      database: safeDb,
      maskedConnectionUri: `postgresql://${safeDb.db_user}:••••••••••••@${safeDb.host}:${safeDb.port}/${safeDb.db_name}`,
      backups,
    });
  } catch (err) {
    console.error('Get database detail error:', err);
    res.status(500).json({ error: 'Failed to load database details.' });
  }
});

router.post('/:id/reveal-credentials', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeDbAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    if (req.user!.role === 'viewer') {
      return res.status(403).json({ error: 'Viewers cannot reveal database passwords.' });
    }

    const password = decryptSecret(authz.dbRow.password_encrypted);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'database.credentials_revealed',
      resourceType: 'managed_database',
      resourceId: authz.dbRow.id,
      ipAddress: req.ip,
    });

    res.json({
      host: authz.dbRow.host,
      port: authz.dbRow.port,
      database: authz.dbRow.db_name,
      username: authz.dbRow.db_user,
      password,
      connectionUri: `postgresql://${authz.dbRow.db_user}:${password}@${authz.dbRow.host}:${authz.dbRow.port}/${authz.dbRow.db_name}`,
    });
  } catch (err) {
    console.error('Reveal DB creds error:', err);
    res.status(500).json({ error: 'Failed to reveal database credentials.' });
  }
});

router.post('/:id/reset-password', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeDbAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const newPassword = generateOpaqueToken(16);
    if (authz.dbRow.status === 'running' && authz.dbRow.container_name) {
      const resetRes = await resetPostgresContainerPassword(
        authz.dbRow.container_name,
        authz.dbRow.db_user,
        newPassword
      );
      if (!resetRes.ok) {
        return res.status(503).json({ error: resetRes.error });
      }
    }

    await dbExecute('UPDATE managed_databases SET password_encrypted = $1 WHERE id = $2', [
      encryptSecret(newPassword),
      authz.dbRow.id,
    ]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'database.password_reset',
      resourceType: 'managed_database',
      resourceId: authz.dbRow.id,
      ipAddress: req.ip,
    });

    res.json({ ok: true, message: 'Database password rotated and encrypted.' });
  } catch (err) {
    console.error('Reset DB password error:', err);
    res.status(500).json({ error: 'Failed to reset database password.' });
  }
});

router.post('/:id/backups', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeDbAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    if (authz.dbRow.status !== 'running' || !authz.dbRow.container_name) {
      return res.status(503).json({
        error: 'Cannot run pg_dump backup: PostgreSQL container is not running in this environment.',
      });
    }

    const backupId = generateId('bak');
    const backupDir = path.resolve(process.env.WAQAS_BACKUP_DIR || './backups');
    const filename = `${authz.dbRow.db_name}-${Date.now()}.sql`;
    const fullPath = path.resolve(backupDir, filename);
    if (!fullPath.startsWith(backupDir + path.sep)) {
      return res.status(400).json({ error: 'Invalid backup path.' });
    }

    const dumpRes = await backupPostgresContainer(
      authz.dbRow.container_name,
      authz.dbRow.db_user,
      authz.dbRow.db_name,
      fullPath
    );

    const status = dumpRes.ok ? 'completed' : 'failed';
    await dbExecute(
      `INSERT INTO database_backups (id, database_id, filename, size_bytes, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [backupId, authz.dbRow.id, filename, dumpRes.sizeBytes || 0, status, req.user!.id]
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: dumpRes.ok ? 'database.backup_created' : 'database.backup_failed',
      resourceType: 'database_backup',
      resourceId: backupId,
      ipAddress: req.ip,
    });

    if (!dumpRes.ok) {
      return res.status(503).json({ error: dumpRes.error });
    }

    const backup = await dbQueryOne('SELECT * FROM database_backups WHERE id = $1', [backupId]);
    res.status(201).json({ backup });
  } catch (err) {
    console.error('Create backup error:', err);
    res.status(500).json({ error: 'Backup failed.' });
  }
});

router.post('/:id/backups/:backupId/restore', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeDbAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const backup = await dbQueryOne<{ id: string; filename: string }>(
      'SELECT id, filename FROM database_backups WHERE id = $1 AND database_id = $2',
      [req.params.backupId, authz.dbRow.id]
    );
    if (!backup) return res.status(404).json({ error: 'Backup not found.' });

    if (authz.dbRow.status !== 'running' || !authz.dbRow.container_name) {
      return res.status(503).json({ error: 'PostgreSQL container is not running.' });
    }

    const backupDir = path.resolve(process.env.WAQAS_BACKUP_DIR || './backups');
    const fullPath = path.resolve(backupDir, backup.filename);
    if (!fullPath.startsWith(backupDir + path.sep)) {
      return res.status(400).json({ error: 'Invalid backup file path.' });
    }

    const restoreRes = await restorePostgresContainer(
      authz.dbRow.container_name,
      authz.dbRow.db_user,
      authz.dbRow.db_name,
      fullPath
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: restoreRes.ok ? 'database.restored' : 'database.restore_failed',
      resourceType: 'managed_database',
      resourceId: authz.dbRow.id,
      details: { backupId: backup.id, error: restoreRes.error },
      ipAddress: req.ip,
    });

    if (!restoreRes.ok) {
      return res.status(503).json({ error: restoreRes.error });
    }
    res.json({ ok: true, message: 'Database restored successfully from backup.' });
  } catch (err) {
    console.error('Restore backup error:', err);
    res.status(500).json({ error: 'Failed to restore backup.' });
  }
});

router.delete('/:id', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeDbAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    if (authz.dbRow.container_name) {
      await controlServiceContainer(authz.dbRow.container_name, 'remove');
    }
    await dbExecute('DELETE FROM managed_databases WHERE id = $1', [authz.dbRow.id]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'database.deleted',
      resourceType: 'managed_database',
      resourceId: authz.dbRow.id,
      ipAddress: req.ip,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete database error:', err);
    res.status(500).json({ error: 'Failed to delete database.' });
  }
});

export default router;
