import { Content, FunctionDeclaration, Part, Type } from '@google/genai';
import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { encryptSecret, generateId } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import {
  controlServiceContainer,
  fetchContainerLogs,
  probeServiceReachability,
} from '../dockerEngine.ts';
import { AI_ASSISTANT_MODEL, GeminiApiError, generateContentWithRetry, isGeminiConfigured } from '../geminiClient.ts';
import { getFullInfraStatus } from '../infraProbe.ts';
import { getServiceRuntimeDir } from '../localRuntime.ts';
import { AuthRequest, recordAuditLog, requireAuth } from '../middleware.ts';
import { enqueueDeployment } from '../queue.ts';
import { resolveSubdirWithin } from '../zipEngine.ts';

const router = Router();
router.use(requireAuth);

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const VALID_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const MAX_READ_FILE_BYTES = 24 * 1024;
const MAX_PATCH_FILE_BYTES = 128 * 1024;
const BLOCKED_PATH_SEGMENTS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.next']);
const BLOCKED_EXACT_NAMES = new Set(['.waqas-meta.json', '.waqas.runtime.env']);

export interface AiAppliedAction {
  tool: string;
  category: 'inspect' | 'fix';
  serviceId?: string;
  summary: string;
  ok: boolean;
  detail?: string;
  timestamp: string;
}

const assistRequestSchema = z.object({
  message: z.string().trim().min(1, 'Prompt message is required').max(4000),
  serviceId: z.string().trim().max(128).nullable().optional(),
  projectId: z.string().trim().max(128).nullable().optional(),
  autoApplyFixes: z.boolean().optional().default(true),
});

async function authorizeServiceAccess(serviceId: string, user: AuthRequest['user']) {
  const service = await dbQueryOne<Record<string, any>>(
    `SELECT s.*, p.user_id AS owner_id, p.name AS project_name
     FROM services s
     JOIN projects p ON p.id = s.project_id
     WHERE s.id = $1`,
    [serviceId]
  );
  if (!service) return { status: 404 as const, error: `Service "${serviceId}" not found.` };
  if (service.owner_id !== user!.id && user!.role !== 'super_admin') {
    return { status: 403 as const, error: `Access denied to service "${serviceId}".` };
  }
  return { status: 200 as const, service };
}

function isSensitiveFilename(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase();
  if (BLOCKED_EXACT_NAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12')) return true;
  return false;
}

function normalizeAndConfinePath(baseDir: string, relativePath: string): string {
  const cleaned = relativePath.replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error('Invalid workspace file path.');
  }
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.' || BLOCKED_PATH_SEGMENTS.has(seg))) {
    throw new Error(`Access to path "${cleaned}" is restricted.`);
  }
  if (isSensitiveFilename(cleaned)) {
    throw new Error(`Access to sensitive file "${cleaned}" is restricted.`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Workspace path escapes service root directory.');
  }
  // Ensure existing path or closest existing ancestor does not traverse via symlink outside baseDir
  if (fs.existsSync(resolvedTarget)) {
    const realBase = fs.realpathSync(resolvedBase);
    const realTarget = fs.realpathSync(resolvedTarget);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
      throw new Error('Symlink escapes service workspace directory.');
    }
  }
  return resolvedTarget;
}

async function resolveServiceWorkspaceDirs(service: Record<string, any>): Promise<{
  runtimeDir: string | null;
  zipSourceDir: string | null;
  primaryReadDir: string | null;
}> {
  let runtimeDir: string | null = null;
  try {
    const candidate = getServiceRuntimeDir(service.id);
    if (fs.existsSync(candidate)) runtimeDir = candidate;
  } catch {
    runtimeDir = null;
  }

  let zipSourceDir: string | null = null;
  if ((service.source_type === 'zip' || service.zip_upload_id) && service.zip_upload_id) {
    const upload = await dbQueryOne<{ extracted_dir: string; root_subdir: string | null }>(
      'SELECT extracted_dir, root_subdir FROM zip_uploads WHERE id = $1',
      [service.zip_upload_id]
    );
    if (upload?.extracted_dir && fs.existsSync(upload.extracted_dir)) {
      try {
        const sub = service.root_directory || upload.root_subdir || '';
        const resolved = resolveSubdirWithin(upload.extracted_dir, sub);
        if (fs.existsSync(resolved)) zipSourceDir = resolved;
      } catch {
        zipSourceDir = null;
      }
    }
  }

  const primaryReadDir = zipSourceDir || runtimeDir;
  return { runtimeDir, zipSourceDir, primaryReadDir };
}

function listFilesBounded(rootDir: string, maxEntries = 180): string[] {
  const results: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    if (results.length >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= maxEntries) return;
      if (BLOCKED_PATH_SEGMENTS.has(ent.name) || BLOCKED_EXACT_NAMES.has(ent.name)) continue;
      if (ent.name === '.env' || ent.name.startsWith('.env.')) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        results.push(`${rel}/`);
        walk(path.join(dir, ent.name), rel);
      } else if (ent.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return results;
}

const READ_TOOLS: FunctionDeclaration[] = [
  {
    name: 'list_user_services',
    description:
      'List all WAQAS CLOUD services owned by the authenticated user with their status, runtime, source type, ports, and latest error.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        projectId: { type: Type.STRING, description: 'Optional project ID filter' },
      },
    },
  },
  {
    name: 'inspect_service_diagnostics',
    description:
      'Fetch full diagnostic details for a service: build/start config, latest 5 deployments with build log tails, runtime.log tail, live HTTP reachability probe, and env var keys (secret values masked).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
      },
      required: ['serviceId'],
    },
  },
  {
    name: 'list_workspace_files',
    description:
      'List files and directories inside the deployed/extracted workspace of a service (excluding node_modules and .git).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
        relativeDir: { type: Type.STRING, description: 'Optional subdirectory inside workspace' },
      },
      required: ['serviceId'],
    },
  },
  {
    name: 'read_workspace_file',
    description:
      'Read a configuration or source file (such as package.json, Dockerfile, vite.config.ts, server.js, requirements.txt) inside a service workspace.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
        relativePath: { type: Type.STRING, description: 'Relative file path within workspace' },
      },
      required: ['serviceId', 'relativePath'],
    },
  },
  {
    name: 'check_platform_health',
    description:
      'Check real WAQAS CLOUD platform infrastructure status: Docker Engine availability, Local Process Runtime mode, DB mode, CPU/RAM/disk metrics, and worker heartbeats.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        includeWorkers: { type: Type.BOOLEAN, description: 'Include active worker heartbeats' },
      },
    },
  },
];

const WRITE_TOOLS: FunctionDeclaration[] = [
  {
    name: 'update_service_config',
    description:
      'Update service runtime configuration in the database (runtimeType, buildCommand, startCommand, port, rootDirectory, branch). Follow up with trigger_service_redeploy if a rebuild is needed.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
        runtimeType: {
          type: Type.STRING,
          description: 'Optional runtime type: nodejs, react, nextjs, python, static, or dockerfile',
        },
        buildCommand: { type: Type.STRING, description: 'New build command (empty string to clear)' },
        startCommand: { type: Type.STRING, description: 'New start command (empty string to clear)' },
        port: { type: Type.INTEGER, description: 'Listening port (1-65535)' },
        rootDirectory: { type: Type.STRING, description: 'Optional root subdirectory inside repo/ZIP' },
        branch: { type: Type.STRING, description: 'Optional Git branch name' },
      },
      required: ['serviceId'],
    },
  },
  {
    name: 'upsert_service_env_var',
    description:
      'Create or update an encrypted environment variable on a service (for example NODE_ENV, HOST, APP_URL, etc.). Never invent secret credentials.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
        key: { type: Type.STRING, description: 'Env variable key matching ^[A-Za-z_][A-Za-z0-9_]*$' },
        value: { type: Type.STRING, description: 'Variable value' },
        isSecret: { type: Type.BOOLEAN, description: 'Mask as secret in UI/logs (default true)' },
      },
      required: ['serviceId', 'key', 'value'],
    },
  },
  {
    name: 'patch_workspace_file',
    description:
      'Write corrected content to a config or source file inside a service workspace (e.g. fixing package.json scripts, Dockerfile, vite.config, or port binding). Persists across ZIP redeploys automatically.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
        relativePath: { type: Type.STRING, description: 'Relative path inside workspace' },
        content: { type: Type.STRING, description: 'Complete updated file content' },
      },
      required: ['serviceId', 'relativePath', 'content'],
    },
  },
  {
    name: 'control_service_runtime',
    description: 'Start, stop, or restart an already-built service runtime.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
        action: { type: Type.STRING, description: 'One of: start, stop, restart' },
      },
      required: ['serviceId', 'action'],
    },
  },
  {
    name: 'trigger_service_redeploy',
    description:
      'Queue a real new build and deployment job for a service after applying configuration, environment, or workspace fixes.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        serviceId: { type: Type.STRING, description: 'Target service ID (svc_...)' },
      },
      required: ['serviceId'],
    },
  },
];

async function executeAiTool(
  toolName: string,
  args: Record<string, any>,
  req: AuthRequest,
  allowMutations: boolean,
  actionsLog: AiAppliedAction[],
  mutatedServiceIds: Set<string>
): Promise<Record<string, unknown>> {
  const user = req.user!;
  const isViewer = user.role === 'viewer';
  const now = new Date().toISOString();

  const recordAction = (entry: Omit<AiAppliedAction, 'timestamp'>) => {
    actionsLog.push({ ...entry, timestamp: now });
  };

  try {
    switch (toolName) {
      case 'list_user_services': {
        const isAdmin = user.role === 'super_admin';
        const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null;
        const rows = isAdmin
          ? await dbQuery<Record<string, any>>(
              `SELECT s.id, s.project_id, p.name AS project_name, s.name, s.runtime_type, s.source_type,
                      s.status, s.port, s.host_port, s.service_url, s.last_error, s.build_command, s.start_command
               FROM services s
               JOIN projects p ON p.id = s.project_id
               ${projectId ? 'WHERE s.project_id = $1' : ''}
               ORDER BY s.updated_at DESC LIMIT 30`,
              projectId ? [projectId] : []
            )
          : await dbQuery<Record<string, any>>(
              `SELECT s.id, s.project_id, p.name AS project_name, s.name, s.runtime_type, s.source_type,
                      s.status, s.port, s.host_port, s.service_url, s.last_error, s.build_command, s.start_command
               FROM services s
               JOIN projects p ON p.id = s.project_id
               WHERE p.user_id = $1 ${projectId ? 'AND s.project_id = $2' : ''}
               ORDER BY s.updated_at DESC LIMIT 30`,
              projectId ? [user.id, projectId] : [user.id]
            );
        recordAction({
          tool: toolName,
          category: 'inspect',
          summary: `Listed ${rows.length} service(s)`,
          ok: true,
        });
        return { ok: true, services: rows };
      }

      case 'inspect_service_diagnostics': {
        const serviceId = String(args.serviceId || '').trim();
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };
        const svc = authz.service;

        const [deployments, envKeys, domains, logsRes, dirs] = await Promise.all([
          dbQuery<Record<string, any>>(
            `SELECT id, trigger_type, source_type, build_status, status, error_message, build_logs, started_at, finished_at, created_at
             FROM deployments WHERE service_id = $1 ORDER BY created_at DESC LIMIT 5`,
            [svc.id]
          ),
          dbQuery<{ key: string; is_secret: boolean | number; updated_at: string }>(
            'SELECT key, is_secret, updated_at FROM env_vars WHERE service_id = $1 ORDER BY key ASC',
            [svc.id]
          ),
          dbQuery<{ domain_name: string; dns_verified: boolean | number; ssl_status: string }>(
            'SELECT domain_name, dns_verified, ssl_status FROM domains WHERE service_id = $1',
            [svc.id]
          ),
          svc.container_name
            ? fetchContainerLogs(svc.container_name, 120, svc.id).catch(() => ({ ok: false, logs: '', error: 'No logs' }))
            : Promise.resolve({ ok: false, logs: '', error: 'No runtime attached yet' }),
          resolveServiceWorkspaceDirs(svc),
        ]);

        let reachability = null;
        if (svc.service_url || svc.host_port) {
          reachability = await probeServiceReachability(svc.service_url || `/apps/${svc.id}/`, svc.host_port).catch(
            () => null
          );
        }

        const trimmedDeployments = deployments.map((d, idx) => ({
          id: d.id,
          trigger_type: d.trigger_type,
          source_type: d.source_type,
          build_status: d.build_status,
          status: d.status,
          error_message: d.error_message,
          created_at: d.created_at,
          build_logs_tail:
            idx === 0 && typeof d.build_logs === 'string'
              ? d.build_logs.slice(-6000)
              : typeof d.build_logs === 'string'
              ? d.build_logs.slice(-1200)
              : '',
        }));

        recordAction({
          tool: toolName,
          category: 'inspect',
          serviceId: svc.id,
          summary: `Inspected diagnostics & logs for ${svc.name}`,
          ok: true,
        });

        return {
          ok: true,
          service: {
            id: svc.id,
            name: svc.name,
            project_id: svc.project_id,
            project_name: svc.project_name,
            runtime_type: svc.runtime_type,
            detected_framework: svc.detected_framework,
            source_type: svc.source_type,
            zip_upload_id: svc.zip_upload_id,
            root_directory: svc.root_directory,
            repo_url: svc.repo_url,
            repo_full_name: svc.repo_full_name,
            branch: svc.branch,
            dockerfile_path: svc.dockerfile_path,
            build_command: svc.build_command,
            start_command: svc.start_command,
            port: svc.port,
            host_port: svc.host_port,
            status: svc.status,
            service_url: svc.service_url,
            last_error: svc.last_error,
            cpu_limit: svc.cpu_limit,
            memory_limit_mb: svc.memory_limit_mb,
          },
          envVarKeys: envKeys.map((e) => ({ key: e.key, isSecret: Boolean(e.is_secret) })),
          domains,
          deployments: trimmedDeployments,
          runtimeLogsTail: logsRes.logs ? String(logsRes.logs).slice(-5000) : '',
          runtimeLogsNote: logsRes.error || null,
          reachability,
          workspaceAvailable: Boolean(dirs.primaryReadDir),
          hasZipSourceWorkspace: Boolean(dirs.zipSourceDir),
          hasRuntimeWorkspace: Boolean(dirs.runtimeDir),
        };
      }

      case 'list_workspace_files': {
        const serviceId = String(args.serviceId || '').trim();
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };
        const dirs = await resolveServiceWorkspaceDirs(authz.service);
        if (!dirs.primaryReadDir) {
          return { ok: false, error: 'No workspace files exist on disk yet for this service (deploy or upload ZIP first).' };
        }
        let targetDir = dirs.primaryReadDir;
        if (typeof args.relativeDir === 'string' && args.relativeDir.trim()) {
          targetDir = normalizeAndConfinePath(dirs.primaryReadDir, args.relativeDir.trim());
          if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
            return { ok: false, error: `Directory "${args.relativeDir}" not found.` };
          }
        }
        const files = listFilesBounded(targetDir, 180);
        recordAction({
          tool: toolName,
          category: 'inspect',
          serviceId,
          summary: `Listed ${files.length} workspace item(s)`,
          ok: true,
        });
        return { ok: true, workspaceSource: dirs.zipSourceDir ? 'zip_source' : 'runtime_dir', files };
      }

      case 'read_workspace_file': {
        const serviceId = String(args.serviceId || '').trim();
        const relPath = String(args.relativePath || '').trim();
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };
        const dirs = await resolveServiceWorkspaceDirs(authz.service);
        const searchRoots = [dirs.zipSourceDir, dirs.runtimeDir].filter((d): d is string => Boolean(d));
        if (searchRoots.length === 0) {
          return { ok: false, error: 'Workspace directory does not exist on disk yet.' };
        }
        let foundPath: string | null = null;
        for (const root of searchRoots) {
          try {
            const candidate = normalizeAndConfinePath(root, relPath);
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              foundPath = candidate;
              break;
            }
          } catch (err: any) {
            return { ok: false, error: err?.message || 'Restricted file path.' };
          }
        }
        if (!foundPath) {
          return { ok: false, error: `File "${relPath}" was not found in the service workspace.` };
        }
        const stat = fs.statSync(foundPath);
        const buf = fs.readFileSync(foundPath);
        const truncated = buf.byteLength > MAX_READ_FILE_BYTES;
        const text = buf.subarray(0, MAX_READ_FILE_BYTES).toString('utf8');
        recordAction({
          tool: toolName,
          category: 'inspect',
          serviceId,
          summary: `Read ${relPath}`,
          ok: true,
        });
        return {
          ok: true,
          relativePath: relPath,
          sizeBytes: stat.size,
          truncated,
          content: text,
        };
      }

      case 'check_platform_health': {
        const infra = await getFullInfraStatus();
        recordAction({
          tool: toolName,
          category: 'inspect',
          summary: 'Checked WAQAS CLOUD platform infrastructure health',
          ok: true,
        });
        return {
          ok: true,
          localDevelopmentMode: infra.localDevelopmentMode,
          database: infra.database,
          docker: infra.docker,
          redis: infra.redis,
          git: infra.git,
          hostTelemetry: infra.hostTelemetry,
          workers: args.includeWorkers !== false ? infra.workers : undefined,
        };
      }

      case 'update_service_config': {
        if (!allowMutations || isViewer) {
          return { ok: false, error: 'Read-only mode or viewer role: mutations are disabled.' };
        }
        const serviceId = String(args.serviceId || '').trim();
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };
        const svc = authz.service;

        const validRuntimes = new Set(['nodejs', 'react', 'nextjs', 'python', 'static', 'dockerfile']);
        const nextRuntime =
          typeof args.runtimeType === 'string' && args.runtimeType.trim()
            ? args.runtimeType.trim()
            : svc.runtime_type;
        if (!validRuntimes.has(nextRuntime)) {
          return { ok: false, error: `Invalid runtimeType "${nextRuntime}".` };
        }

        const nextBuild = args.buildCommand !== undefined ? String(args.buildCommand).trim().slice(0, 240) : svc.build_command;
        const nextStart = args.startCommand !== undefined ? String(args.startCommand).trim().slice(0, 240) : svc.start_command;

        let nextPort = Number(svc.port || 3000);
        if (args.port !== undefined) {
          const parsedPort = Number(args.port);
          if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            return { ok: false, error: 'Port must be an integer between 1 and 65535.' };
          }
          nextPort = parsedPort;
        }

        let nextBranch = svc.branch || 'main';
        if (args.branch !== undefined) {
          const candidateBranch = String(args.branch).trim();
          if (!VALID_BRANCH_RE.test(candidateBranch)) {
            return { ok: false, error: 'Invalid branch name.' };
          }
          nextBranch = candidateBranch;
        }

        let nextRootDir = svc.root_directory || '';
        if (args.rootDirectory !== undefined) {
          const cleanRoot = String(args.rootDirectory).replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '');
          if (cleanRoot.split('/').some((seg) => seg === '..')) {
            return { ok: false, error: 'Invalid rootDirectory path.' };
          }
          nextRootDir = cleanRoot;
        }

        await dbExecute(
          `UPDATE services
           SET runtime_type = $1, build_command = $2, start_command = $3, port = $4, branch = $5, root_directory = $6, updated_at = NOW()
           WHERE id = $7`,
          [nextRuntime, nextBuild, nextStart, nextPort, nextBranch, nextRootDir, svc.id]
        );

        await recordAuditLog({
          userId: user.id,
          userEmail: user.email,
          action: 'ai.service_config_updated',
          resourceType: 'service',
          resourceId: svc.id,
          details: {
            runtimeType: nextRuntime,
            buildCommand: nextBuild,
            startCommand: nextStart,
            port: nextPort,
            rootDirectory: nextRootDir,
          },
          ipAddress: req.ip,
        });

        mutatedServiceIds.add(svc.id);
        const summary = `Updated ${svc.name} config (runtime=${nextRuntime}, port=${nextPort}${
          nextBuild !== svc.build_command ? `, build="${nextBuild}"` : ''
        }${nextStart !== svc.start_command ? `, start="${nextStart}"` : ''})`;
        recordAction({
          tool: toolName,
          category: 'fix',
          serviceId: svc.id,
          summary,
          ok: true,
        });

        return {
          ok: true,
          updated: {
            runtimeType: nextRuntime,
            buildCommand: nextBuild,
            startCommand: nextStart,
            port: nextPort,
            branch: nextBranch,
            rootDirectory: nextRootDir,
          },
        };
      }

      case 'upsert_service_env_var': {
        if (!allowMutations || isViewer) {
          return { ok: false, error: 'Read-only mode or viewer role: mutations are disabled.' };
        }
        const serviceId = String(args.serviceId || '').trim();
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };

        const key = String(args.key || '').trim();
        const value = String(args.value ?? '');
        const isSecret = args.isSecret !== undefined ? Boolean(args.isSecret) : true;
        if (!VALID_ENV_KEY_RE.test(key)) {
          return { ok: false, error: 'Invalid env key format.' };
        }
        if (value.length > 8192) {
          return { ok: false, error: 'Env value exceeds 8192 characters.' };
        }

        const encrypted = encryptSecret(value);
        const id = generateId('env');
        await dbExecute(
          `INSERT INTO env_vars (id, service_id, key, value_encrypted, is_secret)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (service_id, key) DO UPDATE SET
             value_encrypted = EXCLUDED.value_encrypted,
             is_secret = EXCLUDED.is_secret,
             updated_at = NOW()`,
          [id, serviceId, key, encrypted, isSecret]
        );

        await recordAuditLog({
          userId: user.id,
          userEmail: user.email,
          action: 'ai.env_var_upserted',
          resourceType: 'service',
          resourceId: serviceId,
          details: { key, isSecret },
          ipAddress: req.ip,
        });

        mutatedServiceIds.add(serviceId);
        recordAction({
          tool: toolName,
          category: 'fix',
          serviceId,
          summary: `Set env var ${key} (${isSecret ? 'secret' : 'plain'})`,
          ok: true,
        });

        return { ok: true, key, isSecret };
      }

      case 'patch_workspace_file': {
        if (!allowMutations || isViewer) {
          return { ok: false, error: 'Read-only mode or viewer role: mutations are disabled.' };
        }
        const serviceId = String(args.serviceId || '').trim();
        const relPath = String(args.relativePath || '').trim();
        const content = String(args.content ?? '');
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };

        if (Buffer.byteLength(content, 'utf8') > MAX_PATCH_FILE_BYTES) {
          return { ok: false, error: 'Patched file exceeds 128 KB maximum limit.' };
        }

        const dirs = await resolveServiceWorkspaceDirs(authz.service);
        const writeTargets: string[] = [];
        if (dirs.zipSourceDir) writeTargets.push(dirs.zipSourceDir);
        if (dirs.runtimeDir) writeTargets.push(dirs.runtimeDir);

        if (writeTargets.length === 0) {
          return { ok: false, error: 'No workspace directory exists on disk to patch.' };
        }

        const writtenRoots: string[] = [];
        for (const root of writeTargets) {
          const target = normalizeAndConfinePath(root, relPath);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, 'utf8');
          writtenRoots.push(root === dirs.zipSourceDir ? 'zip_source' : 'runtime_dir');
        }

        await recordAuditLog({
          userId: user.id,
          userEmail: user.email,
          action: 'ai.workspace_file_patched',
          resourceType: 'service',
          resourceId: serviceId,
          details: { relativePath: relPath, targets: writtenRoots, bytes: Buffer.byteLength(content, 'utf8') },
          ipAddress: req.ip,
        });

        mutatedServiceIds.add(serviceId);
        recordAction({
          tool: toolName,
          category: 'fix',
          serviceId,
          summary: `Patched ${relPath} (${writtenRoots.join(' & ')})`,
          ok: true,
        });

        return {
          ok: true,
          relativePath: relPath,
          targets: writtenRoots,
          note:
            dirs.zipSourceDir
              ? 'Patched both ZIP source workspace and runtime directory so fix persists on redeploy.'
              : 'Patched runtime directory. Note: for Git-sourced services, subsequent Git redeploys clone fresh from the repository.',
        };
      }

      case 'control_service_runtime': {
        if (!allowMutations || isViewer) {
          return { ok: false, error: 'Read-only mode or viewer role: mutations are disabled.' };
        }
        const serviceId = String(args.serviceId || '').trim();
        const action = String(args.action || '').trim();
        if (action !== 'start' && action !== 'stop' && action !== 'restart') {
          return { ok: false, error: 'Action must be start, stop, or restart.' };
        }
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };
        const svc = authz.service;
        if (!svc.container_name) {
          return { ok: false, error: 'No runtime exists yet. Trigger a deployment first.' };
        }

        const result = await controlServiceContainer(svc.container_name, action, svc.id);
        if (!result.ok) {
          await dbExecute('UPDATE services SET last_error = $1, updated_at = NOW() WHERE id = $2', [
            result.error || `Failed to ${action} runtime`,
            svc.id,
          ]);
          recordAction({
            tool: toolName,
            category: 'fix',
            serviceId: svc.id,
            summary: `Attempted runtime ${action} for ${svc.name}`,
            ok: false,
            detail: result.error,
          });
          return { ok: false, error: result.error || `Failed to ${action} service.` };
        }

        const nextStatus = action === 'stop' ? 'stopped' : 'running';
        await dbExecute('UPDATE services SET status = $1, last_error = NULL, updated_at = NOW() WHERE id = $2', [
          nextStatus,
          svc.id,
        ]);

        await recordAuditLog({
          userId: user.id,
          userEmail: user.email,
          action: `ai.service_${action}`,
          resourceType: 'service',
          resourceId: svc.id,
          ipAddress: req.ip,
        });

        mutatedServiceIds.add(svc.id);
        recordAction({
          tool: toolName,
          category: 'fix',
          serviceId: svc.id,
          summary: `Executed ${action} on ${svc.name} -> ${nextStatus}`,
          ok: true,
        });

        return { ok: true, status: nextStatus };
      }

      case 'trigger_service_redeploy': {
        if (!allowMutations || isViewer) {
          return { ok: false, error: 'Read-only mode or viewer role: mutations are disabled.' };
        }
        const serviceId = String(args.serviceId || '').trim();
        const authz = await authorizeServiceAccess(serviceId, user);
        if (authz.status !== 200) return { ok: false, error: authz.error };
        const svc = authz.service;

        const deploymentId = generateId('dep');
        const sourceType = svc.source_type === 'zip' || svc.zip_upload_id ? 'zip' : 'git';
        const sourceLabel =
          sourceType === 'zip'
            ? svc.repo_full_name || 'ZIP Archive'
            : svc.repo_full_name
            ? `${svc.repo_full_name}@${svc.branch || 'main'}`
            : svc.repo_url || 'Git Repository';

        await dbExecute(
          `INSERT INTO deployments (id, service_id, trigger_type, source_type, source_label, build_status, status, build_logs)
           VALUES ($1, $2, 'ai_autofix', $3, $4, 'queued', 'queued', $5)`,
          [
            deploymentId,
            svc.id,
            sourceType,
            sourceLabel,
            `[${now}] AI Auto-Fix Redeploy ${deploymentId} queued by ${user.email}\n`,
          ]
        );
        await dbExecute("UPDATE services SET status = 'queued', updated_at = NOW() WHERE id = $1", [svc.id]);

        const { queueBackend } = await enqueueDeployment(deploymentId);

        await recordAuditLog({
          userId: user.id,
          userEmail: user.email,
          action: 'ai.redeploy_triggered',
          resourceType: 'deployment',
          resourceId: deploymentId,
          details: { serviceId: svc.id, queueBackend },
          ipAddress: req.ip,
        });

        mutatedServiceIds.add(svc.id);
        recordAction({
          tool: toolName,
          category: 'fix',
          serviceId: svc.id,
          summary: `Queued real redeploy ${deploymentId} (${queueBackend})`,
          ok: true,
        });

        return { ok: true, deploymentId, queueBackend, status: 'queued' };
      }

      default:
        return { ok: false, error: `Unknown tool "${toolName}".` };
    }
  } catch (err: any) {
    const errMsg = err?.message || 'Tool execution failed.';
    recordAction({
      tool: toolName,
      category: toolName.startsWith('list') || toolName.startsWith('inspect') || toolName.startsWith('read') || toolName.startsWith('check') ? 'inspect' : 'fix',
      serviceId: typeof args.serviceId === 'string' ? args.serviceId : undefined,
      summary: `${toolName} failed`,
      ok: false,
      detail: errMsg,
    });
    return { ok: false, error: errMsg };
  }
}

router.get('/status', (req: AuthRequest, res) => {
  res.json({
    configured: isGeminiConfigured(),
    model: AI_ASSISTANT_MODEL,
    writable: req.user!.role !== 'viewer',
  });
});

router.get('/context', async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const services = isAdmin
      ? await dbQuery<Record<string, any>>(
          `SELECT s.id, s.name, s.status, s.runtime_type, s.source_type, s.last_error, p.id AS project_id, p.name AS project_name
           FROM services s
           JOIN projects p ON p.id = s.project_id
           ORDER BY s.updated_at DESC LIMIT 40`
        )
      : await dbQuery<Record<string, any>>(
          `SELECT s.id, s.name, s.status, s.runtime_type, s.source_type, s.last_error, p.id AS project_id, p.name AS project_name
           FROM services s
           JOIN projects p ON p.id = s.project_id
           WHERE p.user_id = $1
           ORDER BY s.updated_at DESC LIMIT 40`,
          [req.user!.id]
        );
    res.json({ services });
  } catch (err) {
    console.error('AI context load error:', err);
    res.status(500).json({ error: 'Failed to load AI service context.' });
  }
});

router.get('/history', async (req: AuthRequest, res) => {
  try {
    const serviceId = typeof req.query.serviceId === 'string' && req.query.serviceId.trim() ? req.query.serviceId.trim() : null;
    if (serviceId) {
      const authz = await authorizeServiceAccess(serviceId, req.user);
      if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    }

    const rows = serviceId
      ? await dbQuery<Record<string, any>>(
          `SELECT id, service_id, project_id, role, content, actions_json, model, created_at
           FROM ai_messages
           WHERE user_id = $1 AND service_id = $2
           ORDER BY created_at ASC LIMIT 40`,
          [req.user!.id, serviceId]
        )
      : await dbQuery<Record<string, any>>(
          `SELECT id, service_id, project_id, role, content, actions_json, model, created_at
           FROM ai_messages
           WHERE user_id = $1 AND service_id IS NULL
           ORDER BY created_at ASC LIMIT 40`,
          [req.user!.id]
        );

    const messages = rows.map((r) => {
      let actions: AiAppliedAction[] = [];
      try {
        actions = JSON.parse(String(r.actions_json || '[]'));
      } catch {
        actions = [];
      }
      return {
        id: r.id,
        serviceId: r.service_id || null,
        projectId: r.project_id || null,
        role: r.role,
        content: r.content,
        actions,
        model: r.model,
        createdAt: r.created_at,
      };
    });

    res.json({ messages });
  } catch (err) {
    console.error('AI history load error:', err);
    res.status(500).json({ error: 'Failed to load AI conversation history.' });
  }
});

router.delete('/history', async (req: AuthRequest, res) => {
  try {
    const serviceId = typeof req.query.serviceId === 'string' && req.query.serviceId.trim() ? req.query.serviceId.trim() : null;
    if (serviceId) {
      const authz = await authorizeServiceAccess(serviceId, req.user);
      if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
      await dbExecute('DELETE FROM ai_messages WHERE user_id = $1 AND service_id = $2', [
        req.user!.id,
        serviceId,
      ]);
    } else {
      await dbExecute('DELETE FROM ai_messages WHERE user_id = $1 AND service_id IS NULL', [req.user!.id]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('AI history clear error:', err);
    res.status(500).json({ error: 'Failed to clear AI history.' });
  }
});

router.post('/assist', async (req: AuthRequest, res) => {
  const parsed = assistRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid AI request.' });
  }

  const { message, autoApplyFixes } = parsed.data;
  const serviceId = parsed.data.serviceId || null;
  const projectId = parsed.data.projectId || null;

  if (!isGeminiConfigured()) {
    return res.status(503).json({
      code: 'GEMINI_KEY_MISSING',
      error:
        'AI service is unavailable: GEMINI_API_KEY is not configured on this server. Add GEMINI_API_KEY in your hosting environment variables (e.g. Railway Service -> Variables or AI Studio Settings > Secrets) and redeploy.',
    });
  }

  try {
    let scopedService: Record<string, any> | null = null;
    if (serviceId) {
      const authz = await authorizeServiceAccess(serviceId, req.user);
      if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
      scopedService = authz.service;
    } else if (projectId) {
      const proj = await dbQueryOne<{ id: string; user_id: string }>('SELECT id, user_id FROM projects WHERE id = $1', [
        projectId,
      ]);
      if (!proj) return res.status(404).json({ error: 'Project not found.' });
      if (proj.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
        return res.status(403).json({ error: 'Access denied to this project.' });
      }
    }

    const canMutate = autoApplyFixes && req.user!.role !== 'viewer';

    // Load recent conversation history for continuity
    const historyRows = serviceId
      ? await dbQuery<{ role: string; content: string }>(
          `SELECT role, content FROM ai_messages
           WHERE user_id = $1 AND service_id = $2
           ORDER BY created_at DESC LIMIT 10`,
          [req.user!.id, serviceId]
        )
      : await dbQuery<{ role: string; content: string }>(
          `SELECT role, content FROM ai_messages
           WHERE user_id = $1 AND service_id IS NULL
           ORDER BY created_at DESC LIMIT 10`,
          [req.user!.id]
        );
    historyRows.reverse();

    // Build real live snapshot context for Gemini
    const infra = await getFullInfraStatus().catch(() => null);
    const userServices = await dbQuery<Record<string, any>>(
      req.user!.role === 'super_admin'
        ? `SELECT s.id, s.name, s.runtime_type, s.source_type, s.status, s.port, s.host_port, s.last_error, p.name AS project_name
           FROM services s JOIN projects p ON p.id = s.project_id ORDER BY s.updated_at DESC LIMIT 20`
        : `SELECT s.id, s.name, s.runtime_type, s.source_type, s.status, s.port, s.host_port, s.last_error, p.name AS project_name
           FROM services s JOIN projects p ON p.id = s.project_id WHERE p.user_id = $1 ORDER BY s.updated_at DESC LIMIT 20`,
      req.user!.role === 'super_admin' ? [] : [req.user!.id]
    );

    let scopedSnapshot = '';
    if (scopedService) {
      const latestDep = await dbQueryOne<Record<string, any>>(
        'SELECT id, status, build_status, error_message, build_logs FROM deployments WHERE service_id = $1 ORDER BY created_at DESC LIMIT 1',
        [scopedService.id]
      );
      scopedSnapshot = `
Active Selected Service:
- id: ${scopedService.id}
- name: ${scopedService.name}
- project: ${scopedService.project_name} (${scopedService.project_id})
- runtime_type: ${scopedService.runtime_type}, detected_framework: ${scopedService.detected_framework || 'none'}
- source_type: ${scopedService.source_type}, root_directory: "${scopedService.root_directory || ''}"
- build_command: "${scopedService.build_command || ''}", start_command: "${scopedService.start_command || ''}"
- port: ${scopedService.port}, host_port: ${scopedService.host_port ?? 'none'}, status: ${scopedService.status}
- last_error: ${scopedService.last_error || 'none'}
- latest_deployment: ${latestDep ? `${latestDep.id} (${latestDep.status}, build=${latestDep.build_status}, err=${latestDep.error_message || 'none'})` : 'none'}
- latest_build_logs_tail:
${latestDep?.build_logs ? String(latestDep.build_logs).slice(-2500) : '(no logs yet)'}`;
    }

    const systemInstruction = `You are WAQAS CLOUD AI, a real Railway-style Senior Cloud Deployment & DevOps Engineer embedded inside WAQAS CLOUD.
Your job is to inspect real platform logs, configuration, workspace files, and runtime health using your function tools, diagnose the exact root cause of failures, and—when Auto-Fix is enabled—apply real verified fixes and trigger redeployments or runtime restarts.

Strict Rules:
1. NEVER fabricate logs, errors, file contents, or fixes. Always call tools (e.g. inspect_service_diagnostics, list_workspace_files, read_workspace_file, check_platform_health) to observe real state before explaining or fixing.
2. NEVER claim a configuration change, file patch, or redeploy succeeded unless the corresponding tool returned {"ok": true}.
3. If the user asks to fix an issue and Auto-Fix is enabled (${canMutate ? 'ENABLED' : 'DISABLED - diagnose only'}), diagnose the root cause via read tools, apply the minimal targeted fix (update_service_config, upsert_service_env_var, patch_workspace_file, control_service_runtime), and call trigger_service_redeploy if a rebuild/restart is required so the live deployment runs right away.
4. Explain clearly in the same language/script the user used (Urdu/Roman Urdu/English). If the user writes in Urdu or Roman Urdu, respond naturally and clearly in Urdu or Roman Urdu as appropriate, keeping technical commands/paths/IDs in code formatting.
5. Never ask for or discuss secret API keys, and never print decrypted secret values.
6. Remember how WAQAS CLOUD builds run:
   - When Docker Engine is unavailable (${infra && !infra.docker.available ? 'Docker is currently unavailable — Local Process Runtime is ACTIVE' : 'check platform health'}), WAQAS CLOUD builds and runs real apps via Local Process Runtime on allocated PORT env var and proxies them at /apps/<serviceId>/.
   - Note that runtime processes automatically receive process.env.PORT set to their allocated host port; Node/Python servers must listen on process.env.PORT (or 0.0.0.0:$PORT) rather than hardcoding a different port or binding only when unsupported.
   - Start/build scripts must match actual files in package.json / requirements.txt / workspace.

Current Context:
- User Role: ${req.user!.role}
- Auto-Fix Mode: ${canMutate ? 'ENABLED (may call fix & redeploy tools)' : 'DIAGNOSE ONLY (read-only tools only)'}
- Platform Execution Mode: ${infra ? (infra.docker.available ? 'Docker Engine' : 'Local Process Runtime (Docker unavailable)') : 'unknown'}
- User Services Summary: ${JSON.stringify(userServices.map((s) => ({ id: s.id, name: s.name, status: s.status, runtime: s.runtime_type, source: s.source_type, last_error: s.last_error })))}
${scopedSnapshot}`;

    const contents: Content[] = [];
    for (const h of historyRows) {
      contents.push({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.content }],
      });
    }
    contents.push({
      role: 'user',
      parts: [{ text: message }],
    });

    const activeTools: FunctionDeclaration[] = canMutate ? [...READ_TOOLS, ...WRITE_TOOLS] : [...READ_TOOLS];
    const actionsLog: AiAppliedAction[] = [];
    const mutatedServiceIds = new Set<string>();

    let finalReplyText = '';
    const MAX_TOOL_TURNS = 8;

    for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
      const response = await generateContentWithRetry({
        model: AI_ASSISTANT_MODEL,
        contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: activeTools }],
        },
      });

      const candidateContent = response.candidates?.[0]?.content;
      const calls = response.functionCalls;

      if (calls && calls.length > 0 && candidateContent) {
        contents.push(candidateContent);
        const functionResponseParts: Part[] = [];

        for (const call of calls) {
          const toolName = call.name || 'unknown';
          const toolArgs = (call.args || {}) as Record<string, any>;
          const toolOutput = await executeAiTool(
            toolName,
            toolArgs,
            req,
            canMutate,
            actionsLog,
            mutatedServiceIds
          );
          functionResponseParts.push({
            functionResponse: {
              id: call.id,
              name: toolName,
              response: toolOutput,
            },
          });
        }

        contents.push({
          role: 'user',
          parts: functionResponseParts,
        });
        continue;
      }

      finalReplyText = (response.text || '').trim();
      break;
    }

    if (!finalReplyText) {
      const summaryResponse = await generateContentWithRetry({
        model: AI_ASSISTANT_MODEL,
        contents: [
          ...contents,
          {
            role: 'user',
            parts: [{ text: 'Summarize the exact findings and actions completed so far for the user.' }],
          },
        ],
        config: { systemInstruction },
      });
      finalReplyText = (summaryResponse.text || '').trim();
    }

    if (!finalReplyText) {
      throw new GeminiApiError('Gemini returned an empty response. Please try again.', 502, 'EMPTY_RESPONSE');
    }

    const userMsgId = generateId('aim');
    const assistantMsgId = generateId('aim');
    const actionsJson = JSON.stringify(actionsLog);

    await dbExecute(
      `INSERT INTO ai_messages (id, user_id, service_id, project_id, role, content, actions_json, model)
       VALUES ($1, $2, $3, $4, 'user', $5, '[]', $6)`,
      [userMsgId, req.user!.id, serviceId, projectId, message, AI_ASSISTANT_MODEL]
    );
    await dbExecute(
      `INSERT INTO ai_messages (id, user_id, service_id, project_id, role, content, actions_json, model)
       VALUES ($1, $2, $3, $4, 'assistant', $5, $6, $7)`,
      [assistantMsgId, req.user!.id, serviceId, projectId, finalReplyText, actionsJson, AI_ASSISTANT_MODEL]
    );

    const assistantMsg = await dbQueryOne<Record<string, any>>(
      'SELECT id, service_id, project_id, role, content, actions_json, model, created_at FROM ai_messages WHERE id = $1',
      [assistantMsgId]
    );

    res.json({
      message: {
        id: assistantMsg?.id || assistantMsgId,
        serviceId: assistantMsg?.service_id || serviceId,
        projectId: assistantMsg?.project_id || projectId,
        role: 'assistant',
        content: finalReplyText,
        actions: actionsLog,
        model: AI_ASSISTANT_MODEL,
        createdAt: assistantMsg?.created_at || new Date().toISOString(),
      },
      actions: actionsLog,
      mutatedServiceIds: Array.from(mutatedServiceIds),
    });
  } catch (err) {
    if (err instanceof GeminiApiError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('AI assist error:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'AI troubleshooting request failed.' });
  }
});

export default router;
