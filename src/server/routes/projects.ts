import { Router } from 'express';
import { z } from 'zod';
import { generateId } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import { controlServiceContainer } from '../dockerEngine.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';

const router = Router();
router.use(requireAuth);

const createProjectSchema = z.object({
  name: z.string().trim().min(2, 'Project name must be at least 2 characters').max(64),
  description: z.string().trim().max(300).optional().default(''),
  environment: z.enum(['production', 'staging', 'development']).optional().default('production'),
});

const renameProjectSchema = z.object({
  name: z.string().trim().min(2).max(64),
  description: z.string().trim().max(300).optional(),
});

function toSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'project'
  );
}

router.get('/', async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const projects = isAdmin
      ? await dbQuery(
          `SELECT p.*, u.email AS owner_email,
            (SELECT COUNT(*) FROM services s WHERE s.project_id = p.id) AS service_count,
            (SELECT COUNT(*) FROM managed_databases d WHERE d.project_id = p.id) AS database_count
           FROM projects p
           JOIN users u ON u.id = p.user_id
           ORDER BY p.updated_at DESC`
        )
      : await dbQuery(
          `SELECT p.*, u.email AS owner_email,
            (SELECT COUNT(*) FROM services s WHERE s.project_id = p.id) AS service_count,
            (SELECT COUNT(*) FROM managed_databases d WHERE d.project_id = p.id) AS database_count
           FROM projects p
           JOIN users u ON u.id = p.user_id
           WHERE p.user_id = $1
           ORDER BY p.updated_at DESC`,
          [req.user!.id]
        );
    res.json({ projects });
  } catch (err) {
    console.error('List projects error:', err);
    res.status(500).json({ error: 'Failed to load projects.' });
  }
});

router.post('/', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = createProjectSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid project data.' });
  }

  try {
    const quotaRow = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'max_projects_per_user'"
    );
    const maxProjects = Number(quotaRow?.value || 10);
    const countRow = await dbQueryOne<{ total: number }>(
      'SELECT COUNT(*) AS total FROM projects WHERE user_id = $1',
      [req.user!.id]
    );
    if (req.user!.role !== 'super_admin' && Number(countRow?.total || 0) >= maxProjects) {
      return res.status(403).json({ error: `Project quota reached (${maxProjects} max per account).` });
    }

    const id = generateId('prj');
    const slug = `${toSlug(parsed.data.name)}-${id.slice(-4)}`;
    await dbExecute(
      `INSERT INTO projects (id, user_id, name, slug, description, environment)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, req.user!.id, parsed.data.name, slug, parsed.data.description, parsed.data.environment]
    );

    const project = await dbQueryOne('SELECT * FROM projects WHERE id = $1', [id]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'project.created',
      resourceType: 'project',
      resourceId: id,
      details: { name: parsed.data.name, environment: parsed.data.environment },
      ipAddress: req.ip,
    });

    res.status(201).json({ project });
  } catch (err) {
    console.error('Create project error:', err);
    res.status(500).json({ error: 'Failed to create project.' });
  }
});

router.get('/:id', async (req: AuthRequest, res) => {
  try {
    const project = await dbQueryOne<Record<string, unknown>>(
      'SELECT * FROM projects WHERE id = $1',
      [req.params.id]
    );
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied to this project.' });
    }

    const [services, databases, deployments, activity, domains, envCounts] = await Promise.all([
      dbQuery('SELECT * FROM services WHERE project_id = $1 ORDER BY created_at DESC', [project.id]),
      dbQuery(
        'SELECT id, project_id, name, engine, host, port, db_name, db_user, container_id, status, last_error, created_at FROM managed_databases WHERE project_id = $1 ORDER BY created_at DESC',
        [project.id]
      ),
      dbQuery(
        `SELECT d.*, s.name AS service_name,
                COALESCE(d.source_type, s.source_type, 'git') AS source_type,
                COALESCE(d.source_label, s.repo_full_name, '') AS source_label
         FROM deployments d
         JOIN services s ON s.id = d.service_id
         WHERE s.project_id = $1
         ORDER BY d.created_at DESC
         LIMIT 30`,
        [project.id]
      ),
      dbQuery(
        `SELECT * FROM audit_logs
         WHERE resource_id = $1 OR details_json LIKE $2
         ORDER BY created_at DESC
         LIMIT 25`,
        [project.id, `%${String(project.id)}%`]
      ),
      dbQuery(
        `SELECT dm.*, s.name AS service_name
         FROM domains dm
         JOIN services s ON s.id = dm.service_id
         WHERE s.project_id = $1
         ORDER BY dm.created_at DESC`,
        [project.id]
      ),
      dbQuery<{ service_id: string; total: number }>(
        `SELECT ev.service_id, COUNT(*) AS total
         FROM env_vars ev
         JOIN services s ON s.id = ev.service_id
         WHERE s.project_id = $1
         GROUP BY ev.service_id`,
        [project.id]
      ),
    ]);

    res.json({ project, services, databases, deployments, activity, domains, envCounts });
  } catch (err) {
    console.error('Project detail error:', err);
    res.status(500).json({ error: 'Failed to fetch project details.' });
  }
});

router.patch('/:id', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = renameProjectSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid project update.' });
  }

  try {
    const project = await dbQueryOne<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM projects WHERE id = $1',
      [req.params.id]
    );
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    await dbExecute(
      `UPDATE projects
       SET name = $1, description = COALESCE($2, description), updated_at = NOW()
       WHERE id = $3`,
      [parsed.data.name, parsed.data.description ?? null, project.id]
    );

    const updated = await dbQueryOne('SELECT * FROM projects WHERE id = $1', [project.id]);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'project.renamed',
      resourceType: 'project',
      resourceId: project.id,
      details: { name: parsed.data.name },
      ipAddress: req.ip,
    });

    res.json({ project: updated });
  } catch (err) {
    console.error('Rename project error:', err);
    res.status(500).json({ error: 'Failed to update project.' });
  }
});

router.delete('/:id', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const project = await dbQueryOne<{ id: string; user_id: string; name: string }>(
      'SELECT id, user_id, name FROM projects WHERE id = $1',
      [req.params.id]
    );
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    // Attempt cleanup of any running containers for this project's services & DBs
    const services = await dbQuery<{ container_name: string | null }>(
      'SELECT container_name FROM services WHERE project_id = $1',
      [project.id]
    );
    for (const s of services) {
      if (s.container_name) {
        await controlServiceContainer(s.container_name, 'remove');
      }
    }
    const dbs = await dbQuery<{ container_name: string | null }>(
      'SELECT container_name FROM managed_databases WHERE project_id = $1',
      [project.id]
    );
    for (const d of dbs) {
      if (d.container_name) {
        await controlServiceContainer(d.container_name, 'remove');
      }
    }

    await dbExecute('DELETE FROM projects WHERE id = $1', [project.id]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'project.deleted',
      resourceType: 'project',
      resourceId: project.id,
      details: { name: project.name },
      ipAddress: req.ip,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete project error:', err);
    res.status(500).json({ error: 'Failed to delete project.' });
  }
});

export default router;
