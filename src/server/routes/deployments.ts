import { Router } from 'express';
import { generateId } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import { checkDocker } from '../infraProbe.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';
import { enqueueDeployment } from '../queue.ts';

const router = Router();
router.use(requireAuth);

router.get('/', async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const sourceFilter = typeof req.query.sourceType === 'string' ? req.query.sourceType.trim() : '';
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (!isAdmin) {
      params.push(req.user!.id);
      clauses.push(`p.user_id = $${params.length}`);
    }
    if (statusFilter && statusFilter !== 'all') {
      params.push(statusFilter);
      clauses.push(`d.status = $${params.length}`);
    }
    if (sourceFilter && sourceFilter !== 'all') {
      params.push(sourceFilter);
      clauses.push(`COALESCE(d.source_type, s.source_type, 'git') = $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);

    const deployments = await dbQuery(
      `SELECT d.*,
              COALESCE(d.source_type, s.source_type, 'git') AS resolved_source_type,
              COALESCE(d.source_label, s.repo_full_name, s.repo_url, '') AS resolved_source_label,
              s.name AS service_name,
              s.runtime_type AS runtime_type,
              s.detected_framework AS detected_framework,
              s.service_url AS live_service_url,
              p.id AS project_id,
              p.name AS project_name
       FROM deployments d
       JOIN services s ON s.id = d.service_id
       JOIN projects p ON p.id = s.project_id
       ${whereSql}
       ORDER BY d.created_at DESC
       LIMIT $${params.length}`,
      params
    );

    res.json({ deployments });
  } catch (err) {
    console.error('List deployments error:', err);
    res.status(500).json({ error: 'Failed to load deployment history.' });
  }
});

router.get('/:id', async (req: AuthRequest, res) => {
  try {
    const row = await dbQueryOne<Record<string, any>>(
      `SELECT d.*,
              COALESCE(d.source_type, s.source_type, 'git') AS resolved_source_type,
              COALESCE(d.source_label, s.repo_full_name, s.repo_url, '') AS resolved_source_label,
              s.name AS service_name,
              s.runtime_type AS runtime_type,
              s.detected_framework AS detected_framework,
              s.port AS service_port,
              s.service_url AS live_service_url,
              s.status AS service_status,
              p.id AS project_id,
              p.name AS project_name,
              p.user_id AS owner_id
       FROM deployments d
       JOIN services s ON s.id = d.service_id
       JOIN projects p ON p.id = s.project_id
       WHERE d.id = $1`,
      [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'Deployment record not found.' });
    if (row.owner_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied to this deployment.' });
    }

    res.json({ deployment: row });
  } catch (err) {
    console.error('Get deployment detail error:', err);
    res.status(500).json({ error: 'Failed to load deployment detail.' });
  }
});

router.post('/:id/redeploy', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const prev = await dbQueryOne<Record<string, any>>(
      `SELECT d.id, d.service_id, s.source_type, s.repo_full_name, s.branch, s.name AS service_name, p.user_id AS owner_id
       FROM deployments d
       JOIN services s ON s.id = d.service_id
       JOIN projects p ON p.id = s.project_id
       WHERE d.id = $1`,
      [req.params.id]
    );
    if (!prev) return res.status(404).json({ error: 'Deployment record not found.' });
    if (prev.owner_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied.' });
    }

    const docker = await checkDocker();
    const executionMode = docker.available ? 'docker' : 'local_process';
    const deploymentId = generateId('dep');
    const sourceType = prev.source_type === 'zip' ? 'zip' : 'git';
    const sourceLabel =
      sourceType === 'zip'
        ? prev.repo_full_name || 'ZIP Archive'
        : prev.repo_full_name
        ? `${prev.repo_full_name}@${prev.branch || 'main'}`
        : 'Git Repository';

    await dbExecute(
      `INSERT INTO deployments (
        id, service_id, trigger_type, source_type, source_label, build_status, status, build_logs
      ) VALUES ($1, $2, 'redeploy', $3, $4, 'queued', 'queued', $5)`,
      [
        deploymentId,
        prev.service_id,
        sourceType,
        sourceLabel,
        `[${new Date().toISOString()}] Redeploy ${deploymentId} queued by ${req.user!.email} (from ${prev.id})\n`,
      ]
    );
    await dbExecute("UPDATE services SET status = 'queued', updated_at = NOW() WHERE id = $1", [prev.service_id]);

    const { queueBackend } = await enqueueDeployment(deploymentId);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'deployment.redeployed',
      resourceType: 'deployment',
      resourceId: deploymentId,
      details: { previousDeploymentId: prev.id, serviceId: prev.service_id, queueBackend },
      ipAddress: req.ip,
    });

    const deployment = await dbQueryOne('SELECT * FROM deployments WHERE id = $1', [deploymentId]);
    res.status(202).json({ deployment, queueBackend, executionMode });
  } catch (err) {
    console.error('Redeploy error:', err);
    res.status(500).json({ error: 'Failed to trigger redeploy.' });
  }
});

export default router;
