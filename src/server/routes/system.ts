import { Router } from 'express';
import { dbQuery, dbQueryOne } from '../db.ts';
import { getFullInfraStatus, getRealContainerStats } from '../infraProbe.ts';
import { AuthRequest, requireAuth } from '../middleware.ts';

const router = Router();

router.get('/status', async (_req, res) => {
  try {
    const infra = await getFullInfraStatus();
    res.json(infra);
  } catch (err) {
    console.error('System status error:', err);
    res.status(500).json({ error: 'Failed to inspect infrastructure status.' });
  }
});

router.get('/dashboard', requireAuth, async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const userId = req.user!.id;

    const projectFilter = isAdmin ? '' : 'WHERE p.user_id = $1';
    const params = isAdmin ? [] : [userId];

    const [
      totalProjectsRow,
      activeServicesRow,
      totalServicesRow,
      runningDeploymentsRow,
      failedDeploymentsRow,
      databasesRow,
      recentActivity,
      recentDeployments,
      runningServices,
      infra,
      containerStats,
    ] = await Promise.all([
      dbQueryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM projects p ${projectFilter}`,
        params
      ),
      dbQueryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM services s
         JOIN projects p ON p.id = s.project_id
         ${isAdmin ? "WHERE s.status = 'running'" : "WHERE p.user_id = $1 AND s.status = 'running'"}`,
        params
      ),
      dbQueryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM services s
         JOIN projects p ON p.id = s.project_id
         ${projectFilter}`,
        params
      ),
      dbQueryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM deployments d
         JOIN services s ON s.id = d.service_id
         JOIN projects p ON p.id = s.project_id
         ${isAdmin ? "WHERE d.status = 'running'" : "WHERE p.user_id = $1 AND d.status = 'running'"}`,
        params
      ),
      dbQueryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM deployments d
         JOIN services s ON s.id = d.service_id
         JOIN projects p ON p.id = s.project_id
         ${isAdmin ? "WHERE d.status = 'failed'" : "WHERE p.user_id = $1 AND d.status = 'failed'"}`,
        params
      ),
      dbQueryOne<{ total: number }>(
        `SELECT COUNT(*) AS total FROM managed_databases md
         JOIN projects p ON p.id = md.project_id
         ${projectFilter}`,
        params
      ),
      isAdmin
        ? dbQuery('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 15')
        : dbQuery('SELECT * FROM audit_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 15', [userId]),
      dbQuery(
        `SELECT d.id, d.service_id, d.status, d.build_status, d.trigger_type,
                COALESCE(d.source_type, s.source_type, 'git') AS source_type,
                COALESCE(d.source_label, s.repo_full_name, '') AS source_label,
                d.service_url, d.error_message, d.created_at,
                s.name AS service_name, p.name AS project_name, p.id AS project_id
         FROM deployments d
         JOIN services s ON s.id = d.service_id
         JOIN projects p ON p.id = s.project_id
         ${projectFilter}
         ORDER BY d.created_at DESC
         LIMIT 10`,
        params
      ),
      dbQuery(
        `SELECT s.id, s.project_id, s.name, s.runtime_type, s.detected_framework,
                COALESCE(s.source_type, 'git') AS source_type,
                s.service_url, s.port, s.status, s.updated_at, p.name AS project_name
         FROM services s
         JOIN projects p ON p.id = s.project_id
         ${isAdmin ? "WHERE s.status = 'running'" : "WHERE p.user_id = $1 AND s.status = 'running'"}
         ORDER BY s.updated_at DESC
         LIMIT 8`,
        params
      ),
      getFullInfraStatus(),
      getRealContainerStats(),
    ]);

    res.json({
      stats: {
        totalProjects: Number(totalProjectsRow?.total || 0),
        activeServices: Number(activeServicesRow?.total || 0),
        totalServices: Number(totalServicesRow?.total || 0),
        runningDeployments: Number(runningDeploymentsRow?.total || 0),
        failedDeployments: Number(failedDeploymentsRow?.total || 0),
        databaseInstances: Number(databasesRow?.total || 0),
      },
      recentActivity,
      recentDeployments,
      runningServices,
      infra,
      containerStats,
    });
  } catch (err) {
    console.error('Dashboard overview error:', err);
    res.status(500).json({ error: 'Failed to load dashboard overview.' });
  }
});

router.get('/metrics', requireAuth, async (_req: AuthRequest, res) => {
  try {
    const [infra, containerStats] = await Promise.all([getFullInfraStatus(), getRealContainerStats()]);
    res.json({
      hostTelemetry: infra.hostTelemetry,
      docker: infra.docker,
      containerStats,
      measuredAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('Metrics error:', err);
    res.status(500).json({ error: 'Failed to read resource metrics.' });
  }
});

export default router;
