import { Router } from 'express';
import { z } from 'zod';
import { decryptSecret, encryptSecret, generateId } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import {
  controlServiceContainer,
  fetchContainerLogs,
  probeServiceReachability,
  validateGitRepoUrl,
} from '../dockerEngine.ts';
import { checkDocker, getRealContainerStats } from '../infraProbe.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';
import { enqueueDeployment } from '../queue.ts';

const router = Router();
router.use(requireAuth);

const createServiceSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().trim().min(2).max(60),
  runtimeType: z.enum(['nodejs', 'react', 'nextjs', 'python', 'static', 'dockerfile']),
  repoUrl: z.string().trim().max(300).optional().default(''),
  repoFullName: z.string().trim().max(150).optional().default(''),
  branch: z.string().trim().regex(/^[A-Za-z0-9._/-]{1,120}$/).optional().default('main'),
  autoDeploy: z.boolean().optional().default(false),
  dockerfilePath: z.string().trim().max(120).optional().default('Dockerfile'),
  buildCommand: z.string().trim().max(200).optional().default(''),
  startCommand: z.string().trim().max(200).optional().default(''),
  port: z.number().int().min(1).max(65535).optional().default(3000),
});

const envVarSchema = z.object({
  key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'Key must be uppercase/alphanumeric/underscore'),
  value: z.string().max(8192),
  isSecret: z.boolean().optional().default(true),
});

async function authorizeServiceAccess(serviceId: string, user: AuthRequest['user']) {
  const service = await dbQueryOne<Record<string, any>>(
    `SELECT s.*, p.user_id AS owner_id, p.name AS project_name
     FROM services s
     JOIN projects p ON p.id = s.project_id
     WHERE s.id = $1`,
    [serviceId]
  );
  if (!service) return { status: 404 as const, error: 'Service not found.' };
  if (service.owner_id !== user!.id && user!.role !== 'super_admin') {
    return { status: 403 as const, error: 'Access denied to this service.' };
  }
  return { status: 200 as const, service };
}

router.post('/', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = createServiceSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid service configuration.' });
  }

  const data = parsed.data;
  if (data.repoUrl && !validateGitRepoUrl(data.repoUrl)) {
    return res.status(400).json({ error: 'Repository URL must be a valid public HTTPS URL.' });
  }

  try {
    const project = await dbQueryOne<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM projects WHERE id = $1',
      [data.projectId]
    );
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied to this project.' });
    }

    const quotaRow = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'max_services_per_project'"
    );
    const maxServices = Number(quotaRow?.value || 15);
    const countRow = await dbQueryOne<{ total: number }>(
      'SELECT COUNT(*) AS total FROM services WHERE project_id = $1',
      [project.id]
    );
    if (req.user!.role !== 'super_admin' && Number(countRow?.total || 0) >= maxServices) {
      return res.status(403).json({ error: `Service quota reached (${maxServices} max per project).` });
    }

    const cpuRow = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'default_cpu_limit'"
    );
    const memRow = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'default_memory_mb'"
    );

    const id = generateId('svc');
    await dbExecute(
      `INSERT INTO services (
        id, project_id, name, runtime_type, repo_url, repo_full_name, branch, auto_deploy,
        dockerfile_path, build_command, start_command, port, cpu_limit, memory_limit_mb, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'idle')`,
      [
        id,
        project.id,
        data.name,
        data.runtimeType,
        data.repoUrl,
        data.repoFullName,
        data.branch,
        data.autoDeploy,
        data.dockerfilePath,
        data.buildCommand,
        data.startCommand,
        data.port,
        cpuRow?.value || '0.5',
        Number(memRow?.value || 512),
      ]
    );

    const service = await dbQueryOne('SELECT * FROM services WHERE id = $1', [id]);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'service.created',
      resourceType: 'service',
      resourceId: id,
      details: { projectId: project.id, name: data.name, runtimeType: data.runtimeType },
      ipAddress: req.ip,
    });

    res.status(201).json({ service });
  } catch (err) {
    console.error('Create service error:', err);
    res.status(500).json({ error: 'Failed to create service.' });
  }
});

router.get('/:id', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const [deployments, envVars, domains, containerStats] = await Promise.all([
      dbQuery('SELECT * FROM deployments WHERE service_id = $1 ORDER BY created_at DESC LIMIT 25', [
        authz.service.id,
      ]),
      dbQuery<{
        id: string;
        key: string;
        value_encrypted: string;
        is_secret: boolean | number;
        updated_at: string;
      }>('SELECT id, key, value_encrypted, is_secret, updated_at FROM env_vars WHERE service_id = $1 ORDER BY key ASC', [
        authz.service.id,
      ]),
      dbQuery('SELECT * FROM domains WHERE service_id = $1 ORDER BY created_at DESC', [authz.service.id]),
      getRealContainerStats(),
    ]);

    const maskedEnvVars = envVars.map((v) => ({
      id: v.id,
      key: v.key,
      is_secret: Boolean(v.is_secret),
      value: Boolean(v.is_secret) ? '••••••••••••' : decryptSecret(v.value_encrypted),
      updated_at: v.updated_at,
    }));

    const liveContainerStat = authz.service.container_name
      ? containerStats.containers.find((c) => c.name === authz.service.container_name) || null
      : null;

    const executionMode =
      authz.service.container_name?.startsWith('local-') || !containerStats.available
        ? 'local_process'
        : 'docker';

    res.json({
      service: authz.service,
      deployments,
      envVars: maskedEnvVars,
      domains,
      liveContainerStat,
      dockerAvailable: containerStats.available,
      dockerNote: containerStats.error || null,
      executionMode,
    });
  } catch (err) {
    console.error('Get service detail error:', err);
    res.status(500).json({ error: 'Failed to load service details.' });
  }
});

const updateServiceSchema = z.object({
  autoDeploy: z.boolean().optional(),
  branch: z.string().trim().regex(/^[A-Za-z0-9._/-]{1,120}$/).optional(),
  buildCommand: z.string().trim().max(240).optional(),
  startCommand: z.string().trim().max(240).optional(),
  dockerfilePath: z.string().trim().max(120).optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

router.patch('/:id', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = updateServiceSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid service update.' });
  }

  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const nextAutoDeploy =
      parsed.data.autoDeploy !== undefined ? parsed.data.autoDeploy : Boolean(authz.service.auto_deploy);
    const nextBranch = parsed.data.branch !== undefined ? parsed.data.branch : authz.service.branch;
    const nextBuild =
      parsed.data.buildCommand !== undefined ? parsed.data.buildCommand : authz.service.build_command;
    const nextStart =
      parsed.data.startCommand !== undefined ? parsed.data.startCommand : authz.service.start_command;
    const nextDockerfile =
      parsed.data.dockerfilePath !== undefined
        ? parsed.data.dockerfilePath
        : authz.service.dockerfile_path;
    const nextPort = parsed.data.port !== undefined ? parsed.data.port : Number(authz.service.port);

    await dbExecute(
      `UPDATE services
       SET auto_deploy = $1, branch = $2, build_command = $3, start_command = $4, dockerfile_path = $5, port = $6, updated_at = NOW()
       WHERE id = $7`,
      [nextAutoDeploy, nextBranch, nextBuild, nextStart, nextDockerfile, nextPort, authz.service.id]
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'service.settings_updated',
      resourceType: 'service',
      resourceId: authz.service.id,
      details: { autoDeploy: nextAutoDeploy, branch: nextBranch, port: nextPort },
      ipAddress: req.ip,
    });

    const updated = await dbQueryOne('SELECT * FROM services WHERE id = $1', [authz.service.id]);
    res.json({ service: updated });
  } catch (err) {
    console.error('Update service error:', err);
    res.status(500).json({ error: 'Failed to update service settings.' });
  }
});

router.post('/:id/deploy', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const docker = await checkDocker();
    const executionMode = docker.available ? 'docker' : 'local_process';
    const deploymentId = generateId('dep');
    const sourceType = authz.service.source_type === 'zip' || authz.service.zip_upload_id ? 'zip' : 'git';
    const sourceLabel =
      sourceType === 'zip'
        ? authz.service.repo_full_name || 'ZIP Archive'
        : authz.service.repo_full_name
        ? `${authz.service.repo_full_name}@${authz.service.branch || 'main'}`
        : authz.service.repo_url || 'Git Repository';

    await dbExecute(
      `INSERT INTO deployments (id, service_id, trigger_type, source_type, source_label, build_status, status, build_logs)
       VALUES ($1, $2, $3, $4, $5, 'queued', 'queued', $6)`,
      [
        deploymentId,
        authz.service.id,
        'manual',
        sourceType,
        sourceLabel,
        `[${new Date().toISOString()}] Deployment ${deploymentId} queued by ${req.user!.email}\n`,
      ]
    );
    await dbExecute('UPDATE services SET status = $1, updated_at = NOW() WHERE id = $2', [
      'queued',
      authz.service.id,
    ]);

    const { queueBackend } = await enqueueDeployment(deploymentId);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'service.deploy_queued',
      resourceType: 'deployment',
      resourceId: deploymentId,
      details: { serviceId: authz.service.id, queueBackend },
      ipAddress: req.ip,
    });

    const deployment = await dbQueryOne('SELECT * FROM deployments WHERE id = $1', [deploymentId]);
    res.status(202).json({ deployment, queueBackend, executionMode });
  } catch (err) {
    console.error('Deploy trigger error:', err);
    res.status(500).json({ error: 'Failed to queue deployment.' });
  }
});

router.post('/:id/action', requireWriteRole, async (req: AuthRequest, res) => {
  const action = req.body?.action;
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    return res.status(400).json({ error: 'Action must be start, stop, or restart.' });
  }

  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    if (!authz.service.container_name) {
      return res.status(400).json({
        error: 'No runtime deployment exists for this service yet. Deploy the service first.',
      });
    }

    const result = await controlServiceContainer(authz.service.container_name, action, authz.service.id);
    if (!result.ok) {
      await dbExecute('UPDATE services SET last_error = $1, updated_at = NOW() WHERE id = $2', [
        result.error || 'Runtime operation failed',
        authz.service.id,
      ]);
      return res.status(503).json({ error: result.error });
    }

    const nextStatus = action === 'stop' ? 'stopped' : 'running';
    await dbExecute('UPDATE services SET status = $1, last_error = NULL, updated_at = NOW() WHERE id = $2', [
      nextStatus,
      authz.service.id,
    ]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: `service.${action}`,
      resourceType: 'service',
      resourceId: authz.service.id,
      ipAddress: req.ip,
    });

    res.json({ ok: true, status: nextStatus });
  } catch (err) {
    console.error('Service action error:', err);
    res.status(500).json({ error: 'Failed to execute runtime action.' });
  }
});

router.get('/:id/logs', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    if (!authz.service.container_name) {
      return res.json({
        ok: false,
        logs: '',
        error: 'No running or historical runtime attached to this service.',
      });
    }

    const result = await fetchContainerLogs(authz.service.container_name, 250, authz.service.id);
    res.json(result);
  } catch (err) {
    console.error('Logs fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch runtime logs.' });
  }
});

router.post('/:id/health-check', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const activeDomain = await dbQueryOne<{ domain_name: string; ssl_status: string }>(
      "SELECT domain_name, ssl_status FROM domains WHERE service_id = $1 AND dns_verified = TRUE ORDER BY created_at DESC LIMIT 1",
      [authz.service.id]
    ).catch(() => null);

    const targetUrl = activeDomain
      ? `${activeDomain.ssl_status === 'active' ? 'https' : 'http'}://${activeDomain.domain_name}`
      : authz.service.service_url;

    if (!targetUrl) {
      return res.json({
        reachable: false,
        statusCode: null,
        latencyMs: null,
        checkedUrl: null,
        detail: 'No live URL has been assigned to this service yet. Build and run the container first.',
      });
    }

    const probe = await probeServiceReachability(targetUrl, authz.service.host_port);
    res.json(probe);
  } catch (err) {
    console.error('Service health-check error:', err);
    res.status(500).json({ error: 'Failed to check application reachability.' });
  }
});

router.delete('/:id', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    if (authz.service.container_name) {
      await controlServiceContainer(authz.service.container_name, 'remove', authz.service.id);
    }

    await dbExecute('DELETE FROM services WHERE id = $1', [authz.service.id]);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'service.deleted',
      resourceType: 'service',
      resourceId: authz.service.id,
      details: { name: authz.service.name },
      ipAddress: req.ip,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete service error:', err);
    res.status(500).json({ error: 'Failed to delete service.' });
  }
});

router.put('/:id/env', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = envVarSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid environment variable.' });
  }

  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const { key, value, isSecret } = parsed.data;
    const encrypted = encryptSecret(value);
    const id = generateId('env');

    await dbExecute(
      `INSERT INTO env_vars (id, service_id, key, value_encrypted, is_secret)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (service_id, key) DO UPDATE SET
         value_encrypted = EXCLUDED.value_encrypted,
         is_secret = EXCLUDED.is_secret,
         updated_at = NOW()`,
      [id, authz.service.id, key, encrypted, isSecret]
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'env_var.upserted',
      resourceType: 'service',
      resourceId: authz.service.id,
      details: { key, isSecret },
      ipAddress: req.ip,
    });

    res.json({ ok: true, key, isSecret });
  } catch (err) {
    console.error('Upsert env var error:', err);
    res.status(500).json({ error: 'Failed to save environment variable.' });
  }
});

router.post('/:id/env/:envId/reveal', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    if (req.user!.role === 'viewer') {
      return res.status(403).json({ error: 'Viewers cannot reveal secret environment values.' });
    }

    const row = await dbQueryOne<{ id: string; key: string; value_encrypted: string }>(
      'SELECT id, key, value_encrypted FROM env_vars WHERE id = $1 AND service_id = $2',
      [req.params.envId, authz.service.id]
    );
    if (!row) return res.status(404).json({ error: 'Environment variable not found.' });

    const value = decryptSecret(row.value_encrypted);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'env_var.revealed',
      resourceType: 'env_var',
      resourceId: row.id,
      details: { serviceId: authz.service.id, key: row.key },
      ipAddress: req.ip,
    });

    res.json({ id: row.id, key: row.key, value });
  } catch (err) {
    console.error('Reveal env var error:', err);
    res.status(500).json({ error: 'Failed to reveal secret.' });
  }
});

router.delete('/:id/env/:envId', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeServiceAccess(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    await dbExecute('DELETE FROM env_vars WHERE id = $1 AND service_id = $2', [
      req.params.envId,
      authz.service.id,
    ]);

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'env_var.deleted',
      resourceType: 'env_var',
      resourceId: req.params.envId,
      details: { serviceId: authz.service.id },
      ipAddress: req.ip,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete env var error:', err);
    res.status(500).json({ error: 'Failed to delete environment variable.' });
  }
});

export default router;
