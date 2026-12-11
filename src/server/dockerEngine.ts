import { execFile, spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { promisify } from 'util';
import { checkDocker } from './infraProbe.ts';
import { decryptSecret } from './crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from './db.ts';
import { getCloneTokenForUserRepo } from './githubApp.ts';
import {
  controlLocalService,
  detectListeningPortForService,
  fetchLocalServiceLogs,
  getServiceRuntimeDir,
  isLocalServiceProcessRunning,
  reconcileLocalServicesOnStartup,
  runLocalBuildPipeline,
  startLocalServiceProcess,
  stopLocalServiceProcess,
  updateActiveLocalServicePort,
} from './localRuntime.ts';
import { assertDiskSpaceAvailable, resolveSubdirWithin } from './zipEngine.ts';

const execFileAsync = promisify(execFile);

const VALID_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function sanitizeContainerName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
}

export function validateGitRepoUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    // Block metadata & private loopback SSRF targets
    if (
      host === '169.254.169.254' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('172.16.')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function allocateFreeHostPort(): Promise<number> {
  const start = Number(process.env.WAQAS_PORT_RANGE_START || 4100);
  const end = Number(process.env.WAQAS_PORT_RANGE_END || 4900);

  const usedRows = await dbQuery<{ host_port: number }>(
    'SELECT host_port FROM services WHERE host_port IS NOT NULL'
  );
  const dbUsed = new Set(usedRows.map((r) => Number(r.host_port)));

  const dbPorts = await dbQuery<{ port: number }>('SELECT port FROM managed_databases');
  for (const r of dbPorts) dbUsed.add(Number(r.port));

  for (let p = start; p <= end; p++) {
    if (dbUsed.has(p)) continue;
    const isFree = await new Promise<boolean>((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => {
        server.close(() => resolve(true));
      });
      server.listen(p, '0.0.0.0');
    });
    if (isFree) return p;
  }
  throw new Error(`No available host ports in configured range ${start}-${end}`);
}

function generateDefaultDockerfile(
  runtimeType: string,
  port: number,
  buildCmd?: string,
  startCmd?: string,
  memoryLimitMb = 1024
): string {
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3000;
  const nodeHeapMb = Math.max(384, Math.floor(Math.min(16384, memoryLimitMb) * 0.78));
  switch (runtimeType) {
    case 'nodejs':
      return `FROM node:24-alpine
WORKDIR /app
ENV NODE_OPTIONS="--max-old-space-size=${nodeHeapMb}"
COPY package*.json ./
RUN npm ci || npm install
COPY . .
${buildCmd ? `RUN ${buildCmd}` : ''}
EXPOSE ${safePort}
ENV PORT=${safePort}
CMD ${startCmd ? JSON.stringify(['sh', '-c', startCmd]) : '["npm", "start"]'}
`;
    case 'react':
      return `FROM node:24-alpine AS builder
WORKDIR /app
ENV NODE_OPTIONS="--max-old-space-size=${nodeHeapMb}"
COPY package*.json ./
RUN npm ci || npm install
COPY . .
RUN ${buildCmd || 'npm run build'}
RUN if [ -d /app/build ] && [ ! -d /app/dist ]; then mv /app/build /app/dist; fi

FROM nginx:alpine
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;
    case 'nextjs':
      return `FROM node:24-alpine
WORKDIR /app
ENV NODE_OPTIONS="--max-old-space-size=${nodeHeapMb}"
COPY package*.json ./
RUN npm ci || npm install
COPY . .
RUN ${buildCmd || 'npm run build'}
EXPOSE ${safePort}
ENV PORT=${safePort}
CMD ${startCmd ? JSON.stringify(['sh', '-c', startCmd]) : '["npm", "start"]'}
`;
    case 'python':
      return `FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt* ./
RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; fi
COPY . .
EXPOSE ${safePort}
ENV PORT=${safePort}
CMD ${startCmd ? JSON.stringify(['sh', '-c', startCmd]) : `["python", "app.py"]`}
`;
    case 'static':
    default:
      return `FROM nginx:alpine
COPY . /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;
  }
}

function runCommandStreaming(
  cmd: string,
  args: string[],
  cwd: string,
  onLog: (line: string) => void
): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, shell: false });
    child.stdout.on('data', (chunk) => onLog(chunk.toString()));
    child.stderr.on('data', (chunk) => onLog(chunk.toString()));
    child.on('error', (err) => {
      onLog(`[error] ${err.message}\n`);
      resolve({ code: 1 });
    });
    child.on('close', (code) => resolve({ code: code ?? 1 }));
  });
}

async function probePortAnyLoopback(port: number): Promise<{ ok: boolean; detail: string }> {
  for (const host of ['127.0.0.1', '::1']) {
    const urlHost = host === '::1' ? '[::1]' : host;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`http://${urlHost}:${port}/`, { signal: controller.signal });
      clearTimeout(timeout);
      if (res.status < 500) {
        return { ok: true, detail: `HTTP ${res.status} responded on ${urlHost}:${port}` };
      }
    } catch {
      const tcpOk = await new Promise<boolean>((resolve) => {
        const sock = net.connect({ host, port, timeout: 1000 }, () => {
          sock.destroy();
          resolve(true);
        });
        sock.on('error', () => resolve(false));
        sock.on('timeout', () => {
          sock.destroy();
          resolve(false);
        });
      });
      if (tcpOk) {
        return { ok: true, detail: `TCP socket accepting connections on ${urlHost}:${port}` };
      }
    }
  }
  return { ok: false, detail: '' };
}

export function extractCrashSummary(rawLogs: string): string {
  if (!rawLogs || !rawLogs.trim()) return '';
  const cleaned = rawLogs
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        Boolean(l) &&
        !/^Node\.js v\d+\.\d+\.\d+$/i.test(l) &&
        !/^\[[^\]]+\]\s+Process exited\s*\(/i.test(l) &&
        !/^\[[^\]]+\]\s+Starting local runtime for /i.test(l)
    );

  if (cleaned.length === 0) {
    return rawLogs
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-4)
      .join(' | ')
      .slice(0, 480);
  }

  const errorLineIdx = cleaned.findIndex((l) =>
    /(?:^|\b)(?:Error|SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError|ERR_[A-Z0-9_]+|Cannot find|EADDRINUSE|ENOENT|EACCES|ECONNREFUSED|Traceback|ModuleNotFoundError|ImportError|FATAL|Unhandled|npm error|Failed to)\b/i.test(
      l
    )
  );

  let selected: string[];
  if (errorLineIdx >= 0) {
    const startIdx = Math.max(0, errorLineIdx - 1);
    const candidateSlice = cleaned
      .slice(startIdx, errorLineIdx + 7)
      .filter((l, idx) => idx <= 2 || !l.startsWith('at ') || l.includes('/'));
    selected = candidateSlice.slice(0, 5);
  } else {
    selected = cleaned
      .filter((l) => !/^\[[^\]]+\]\s+Exec:\s+/i.test(l))
      .slice(-5);
    if (selected.length === 0) selected = cleaned.slice(-4);
  }

  const joined = selected.join(' | ');
  return joined.length > 520 ? `${joined.slice(0, 517)}...` : joined;
}

export async function performHealthCheck(
  hostPort: number,
  serviceId?: string
): Promise<{ healthy: boolean; detail: string; resolvedPort?: number }> {
  const maxAttempts = 25;
  for (let i = 0; i < maxAttempts; i++) {
    const direct = await probePortAnyLoopback(hostPort);
    if (direct.ok) {
      return { healthy: true, detail: direct.detail, resolvedPort: hostPort };
    }

    if (serviceId) {
      // If process exited early, stop waiting and extract the actual exception/crash reason
      if (i >= 1 && !isLocalServiceProcessRunning(serviceId)) {
        const logs = await fetchLocalServiceLogs(serviceId, 80).catch(() => ({ ok: false, logs: '' }));
        const summary = logs.ok && logs.logs ? extractCrashSummary(logs.logs) : '';
        return {
          healthy: false,
          detail: summary
            ? `Service process exited before listening on port ${hostPort}: ${summary}`
            : `Service process exited before opening port ${hostPort}. Check Runtime Logs.`,
        };
      }

      // If process is alive and bound to another port (e.g. hardcoded 3000/5173), detect and adopt it
      if (i >= 4) {
        const detectedPort = await detectListeningPortForService(serviceId, hostPort);
        if (detectedPort && detectedPort !== hostPort) {
          const alt = await probePortAnyLoopback(detectedPort);
          if (alt.ok) {
            updateActiveLocalServicePort(serviceId, detectedPort);
            return {
              healthy: true,
              detail: `${alt.detail} (auto-detected process port ${detectedPort} instead of ${hostPort})`,
              resolvedPort: detectedPort,
            };
          }
        }
      }
    }

    await new Promise((r) => setTimeout(r, 1000));
  }

  if (serviceId) {
    const logs = await fetchLocalServiceLogs(serviceId, 80).catch(() => ({ ok: false, logs: '' }));
    const summary = logs.ok && logs.logs ? extractCrashSummary(logs.logs) : '';
    if (summary) {
      return {
        healthy: false,
        detail: `Service started but failed health check on port ${hostPort}. Runtime log: ${summary}`,
      };
    }
  }
  return { healthy: false, detail: `Service started but failed health check on port ${hostPort}` };
}

export async function probeServiceReachability(
  targetUrl: string,
  internalHostPort?: number | null
): Promise<{
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  checkedUrl: string;
  detail: string;
}> {
  const started = Date.now();
  try {
    let probeTarget = targetUrl;
    if (internalHostPort && Number(internalHostPort) > 0 && targetUrl.startsWith('/apps/')) {
      probeTarget = `http://127.0.0.1:${Number(internalHostPort)}/`;
    } else if (targetUrl.startsWith('/')) {
      probeTarget = `http://127.0.0.1:${Number(process.env.PORT || 3000)}${targetUrl}`;
    }

    const parsed = new URL(probeTarget);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        reachable: false,
        statusCode: null,
        latencyMs: null,
        checkedUrl: targetUrl,
        detail: 'Unsupported protocol scheme.',
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(parsed.toString(), { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    return {
      reachable: res.status < 500,
      statusCode: res.status,
      latencyMs,
      checkedUrl: targetUrl,
      detail: `Responded with HTTP ${res.status} in ${latencyMs}ms`,
    };
  } catch (err: any) {
    return {
      reachable: false,
      statusCode: null,
      latencyMs: null,
      checkedUrl: targetUrl,
      detail: err?.name === 'AbortError' ? 'Connection timed out after 4500ms' : err?.message || 'Connection refused or unreachable',
    };
  }
}

export async function executeDeploymentJob(deploymentId: string): Promise<void> {
  const deployment = await dbQueryOne<{
    id: string;
    service_id: string;
    trigger_type: string;
  }>('SELECT id, service_id, trigger_type FROM deployments WHERE id = $1', [deploymentId]);

  if (!deployment) return;

  const service = await dbQueryOne<{
    id: string;
    project_id: string;
    name: string;
    runtime_type: string;
    source_type: string | null;
    zip_upload_id: string | null;
    root_directory: string | null;
    repo_url: string;
    repo_full_name: string;
    branch: string;
    dockerfile_path: string;
    build_command: string;
    start_command: string;
    port: number;
    cpu_limit: string;
    memory_limit_mb: number;
    container_name: string | null;
  }>('SELECT * FROM services WHERE id = $1', [deployment.service_id]);

  if (!service) return;

  // Load secrets upfront so we can scrub accidental secret substrings from build logs
  const envRows = await dbQuery<{ key: string; value_encrypted: string; is_secret: boolean | number }>(
    'SELECT key, value_encrypted, is_secret FROM env_vars WHERE service_id = $1',
    [service.id]
  );
  const decryptedEnvs: Array<{ key: string; value: string; isSecret: boolean }> = [];
  const secretValuesToRedact: string[] = [];
  for (const row of envRows) {
    if (VALID_ENV_KEY_RE.test(row.key)) {
      const val = decryptSecret(row.value_encrypted).replace(/\r?\n/g, '');
      decryptedEnvs.push({ key: row.key, value: val, isSecret: Boolean(row.is_secret) });
      if (Boolean(row.is_secret) && val.length >= 4) {
        secretValuesToRedact.push(val);
      }
    }
  }

  const sanitizeLog = (text: string): string => {
    let out = text.replace(/x-access-token:[^@]+@/g, 'x-access-token:***@');
    for (const secretVal of secretValuesToRedact) {
      if (out.includes(secretVal)) {
        out = out.split(secretVal).join('***REDACTED***');
      }
    }
    return out;
  };

  let logBuffer = `[${new Date().toISOString()}] Starting deployment ${deploymentId} for service "${service.name}" (${service.runtime_type})\n`;
  const appendLog = async (chunk: string) => {
    logBuffer += sanitizeLog(chunk);
    await dbExecute('UPDATE deployments SET build_logs = $1 WHERE id = $2', [logBuffer, deploymentId]);
  };

  await dbExecute(
    "UPDATE deployments SET status = 'building', build_status = 'building', started_at = NOW(), build_logs = $1 WHERE id = $2",
    [logBuffer, deploymentId]
  );
  await dbExecute('UPDATE services SET status = $1, last_error = NULL, updated_at = NOW() WHERE id = $2', [
    'building',
    service.id,
  ]);

  let commitSha = '';
  let cleanupWorkDir: string | null = null;
  let buildSucceeded = false;

  try {
    // 1. Check execution backend: Docker Engine (isolated containers) or Local Process Runtime
    const docker = await checkDocker();
    if (docker.available) {
      await appendLog(`[docker] Verified ${docker.detail}\n`);
    } else {
      await appendLog(
        `[local-runtime] Docker Engine unavailable (${docker.detail}). Using Local Process Runtime (real host build & HTTP server).\n`
      );
    }

    const baseDir = process.env.WAQAS_DEPLOY_BASE_DIR || '/tmp/waqas-cloud-deployments';
    const workDir = path.resolve(baseDir, service.id, deploymentId);
    if (!workDir.startsWith(path.resolve(baseDir) + path.sep)) {
      throw new Error('Invalid deployment workspace path.');
    }
    fs.mkdirSync(workDir, { recursive: true });
    cleanupWorkDir = workDir;

    const sourceType = service.source_type === 'zip' || service.zip_upload_id ? 'zip' : 'git';

    if (sourceType === 'zip') {
      if (!service.zip_upload_id) {
        throw new Error('No extracted ZIP workspace linked to this service.');
      }
      const upload = await dbQueryOne<{
        id: string;
        original_filename: string;
        extracted_dir: string;
        root_subdir: string | null;
        archive_sha256: string;
        uncompressed_size_bytes: number;
      }>(
        'SELECT id, original_filename, extracted_dir, root_subdir, archive_sha256, uncompressed_size_bytes FROM zip_uploads WHERE id = $1',
        [service.zip_upload_id]
      );
      if (!upload || !upload.extracted_dir || !fs.existsSync(upload.extracted_dir)) {
        throw new Error('Extracted ZIP workspace could not be found on disk. Please upload the ZIP archive again.');
      }

      assertDiskSpaceAvailable(
        Math.max(1024 * 1024, Number(upload.uncompressed_size_bytes || 0)),
        `staging container build workspace for ${upload.original_filename}`,
        baseDir
      );

      const relRoot = service.root_directory || upload.root_subdir || '';
      const resolvedSourceRoot = resolveSubdirWithin(upload.extracted_dir, relRoot);
      await appendLog(
        `[zip] Preparing isolated build workspace from ${upload.original_filename} (root: ${relRoot || '/'})...\n`
      );

      fs.cpSync(resolvedSourceRoot, workDir, {
        recursive: true,
        dereference: false,
        filter: (src) => {
          const base = path.basename(src);
          return base !== 'node_modules' && base !== '.git' && base !== '__MACOSX';
        },
      });
      commitSha = upload.archive_sha256 ? upload.archive_sha256.slice(0, 7) : 'zip';
      await appendLog(`[zip] Workspace staged cleanly (SHA-256 ${commitSha})\n`);
    } else {
      // 2. Validate source repository & branch
      if (!service.repo_url) {
        throw new Error('No source repository URL configured for this service.');
      }
      if (!validateGitRepoUrl(service.repo_url)) {
        throw new Error('Repository URL rejected: must be a public/GitHub HTTPS URL (private/loopback URLs blocked).');
      }
      if (!VALID_BRANCH_RE.test(service.branch || 'main')) {
        throw new Error('Invalid branch name.');
      }

      const project = await dbQueryOne<{ user_id: string }>('SELECT user_id FROM projects WHERE id = $1', [
        service.project_id,
      ]);
      let cloneUrl = service.repo_url;
      if (project && service.repo_url.startsWith('https://github.com/')) {
        const token = await getCloneTokenForUserRepo(project.user_id, service.repo_full_name || '');
        if (token && token !== 'installation-only') {
          cloneUrl = service.repo_url.replace('https://github.com/', `https://x-access-token:${token}@github.com/`);
        }
      }

      await appendLog(`[git] Cloning ${service.repo_url} (branch: ${service.branch})...\n`);
      const cloneRes = await runCommandStreaming(
        'git',
        ['clone', '--depth', '1', '--branch', service.branch, cloneUrl, workDir],
        process.cwd(),
        (line) => {
          logBuffer += sanitizeLog(line);
        }
      );
      await appendLog('');
      if (cloneRes.code !== 0) {
        throw new Error('Git clone failed. Verify repository URL, branch name, and GitHub authorization.');
      }

      try {
        const shaOut = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: workDir });
        commitSha = shaOut.stdout.trim();
        await appendLog(`[git] Checked out commit ${commitSha}\n`);
      } catch {
        // ignore
      }
    }

    const buildContextDir =
      sourceType === 'git' && service.root_directory
        ? resolveSubdirWithin(workDir, service.root_directory)
        : workDir;

    if (!docker.available) {
      // Local Process Runtime Build & Execution (when Docker daemon is absent)
      const runtimeDir = getServiceRuntimeDir(service.id);
      await stopLocalServiceProcess(service.id);
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.mkdirSync(runtimeDir, { recursive: true });

      fs.cpSync(buildContextDir, runtimeDir, {
        recursive: true,
        dereference: false,
        filter: (src) => {
          const base = path.basename(src);
          return base !== 'node_modules' && base !== '.git' && base !== '__MACOSX';
        },
      });

      const envMap: Record<string, string> = {};
      for (const entry of decryptedEnvs) {
        envMap[entry.key] = entry.value;
      }

      let lastFlush = Date.now();
      const flushBuildLog = (chunk: string) => {
        logBuffer += sanitizeLog(chunk);
        if (Date.now() - lastFlush >= 1200) {
          lastFlush = Date.now();
          dbExecute('UPDATE deployments SET build_logs = $1 WHERE id = $2', [logBuffer, deploymentId]).catch(
            () => {}
          );
        }
      };

      await runLocalBuildPipeline({
        serviceId: service.id,
        runtimeDir,
        runtimeType: service.runtime_type,
        buildCommand: service.build_command,
        memoryLimitMb: Number(service.memory_limit_mb) || 512,
        envMap,
        onLog: flushBuildLog,
      });
      await appendLog('');
      buildSucceeded = true;
      await dbExecute("UPDATE deployments SET build_status = 'succeeded' WHERE id = $1", [deploymentId]);

      const hostPort = await allocateFreeHostPort();
      await appendLog(`[local-runtime] Starting service process on internal port ${hostPort}...\n`);

      const started = await startLocalServiceProcess({
        serviceId: service.id,
        runtimeDir,
        runtimeType: service.runtime_type,
        startCommand: service.start_command,
        hostPort,
        memoryLimitMb: Number(service.memory_limit_mb) || 512,
        envMap,
      });

      await appendLog(`[health] Running health check on http://127.0.0.1:${hostPort}...\n`);
      const health = await performHealthCheck(hostPort, service.id);
      await appendLog(`[health] ${health.detail}\n`);

      if (!health.healthy) {
        const rtLogs = await fetchLocalServiceLogs(service.id, 40).catch(() => ({ ok: false, logs: '' }));
        if (rtLogs.ok && rtLogs.logs.trim()) {
          await appendLog(`\n[runtime-log-tail]\n${rtLogs.logs}\n`);
        }
        await stopLocalServiceProcess(service.id);
        throw new Error(health.detail);
      }

      const activeHostPort = health.resolvedPort || hostPort;
      const proxyBaseDomain = process.env.PUBLIC_PROXY_BASE_DOMAIN?.trim().replace(/^\.+/, '');
      const serviceUrl = proxyBaseDomain
        ? `https://${started.containerName}.${proxyBaseDomain}`
        : `/apps/${service.id}/`;

      await appendLog(`[done] Deployment live via Local Process Runtime at ${serviceUrl}\n`);

      await dbExecute(
        `UPDATE deployments
         SET status = 'running', build_status = 'succeeded', commit_sha = $1, container_id = $2, service_url = $3, finished_at = NOW(), build_logs = $4
         WHERE id = $5`,
        [commitSha, started.containerId, serviceUrl, logBuffer, deploymentId]
      );
      await dbExecute(
        `UPDATE services
         SET status = 'running', container_id = $1, container_name = $2, host_port = $3, service_url = $4, last_error = NULL, updated_at = NOW()
         WHERE id = $5`,
        [started.containerId, started.containerName, activeHostPort, serviceUrl, service.id]
      );
    } else {
      // 3. Ensure Dockerfile exists
      const dockerfileRel = service.dockerfile_path || 'Dockerfile';
      const dockerfileAbs = path.resolve(buildContextDir, dockerfileRel);
      if (
        dockerfileAbs !== path.join(buildContextDir, 'Dockerfile') &&
        !dockerfileAbs.startsWith(buildContextDir + path.sep)
      ) {
        throw new Error('Invalid Dockerfile path.');
      }

      const dockerignorePath = path.join(buildContextDir, '.dockerignore');
      if (!fs.existsSync(dockerignorePath)) {
        fs.writeFileSync(dockerignorePath, 'node_modules\n.git\n__MACOSX\n.DS_Store\n*.log\n.waqas.runtime.env\n', 'utf8');
      }

      if (!fs.existsSync(dockerfileAbs)) {
        if (service.runtime_type === 'dockerfile') {
          throw new Error(`Dockerfile not found at ${dockerfileRel}`);
        }
        await appendLog(`[build] Generating isolated production Dockerfile for runtime "${service.runtime_type}"...\n`);
        const generated = generateDefaultDockerfile(
          service.runtime_type,
          service.port,
          service.build_command,
          service.start_command,
          Number(service.memory_limit_mb) || 1024
        );
        fs.writeFileSync(path.join(buildContextDir, 'Dockerfile'), generated, 'utf8');
      }

      // 4. Build Docker image
      const imageTag = `waqas-${sanitizeContainerName(service.id)}:${deploymentId.slice(-8)}`;
      await appendLog(`[docker] Installing dependencies and building image ${imageTag}...\n`);
      const buildRes = await runCommandStreaming(
        'docker',
        [
          'build',
          '-t',
          imageTag,
          '-f',
          fs.existsSync(dockerfileAbs) ? dockerfileAbs : path.join(buildContextDir, 'Dockerfile'),
          buildContextDir,
        ],
        buildContextDir,
        (line) => {
          logBuffer += sanitizeLog(line);
        }
      );
      await appendLog('');
      if (buildRes.code !== 0) {
        throw new Error('Docker image build failed. Check build logs above.');
      }

      buildSucceeded = true;
      await dbExecute("UPDATE deployments SET build_status = 'succeeded' WHERE id = $1", [deploymentId]);

      // 5. Remove previous container if present & allocate host port
      const containerName = sanitizeContainerName(`waqas-${service.id}`);
      try {
        await execFileAsync('docker', ['rm', '-f', containerName], { timeout: 5000 });
      } catch {
        // Container did not exist
      }

      const hostPort = await allocateFreeHostPort();
      const internalPort =
        service.runtime_type === 'react' || service.runtime_type === 'static' ? 80 : service.port || 3000;

      // 6. Materialize decrypted env vars into temporary env-file (removed after container start)
      const envLines = decryptedEnvs.map((entry) => `${entry.key}=${entry.value}`);
      const envFilePath = path.join(workDir, '.waqas.runtime.env');
      fs.writeFileSync(envFilePath, envLines.join('\n'), { mode: 0o600 });

      const cpuLimit = String(Number(service.cpu_limit) || 0.5);
      const memLimit = `${Math.max(128, Number(service.memory_limit_mb) || 512)}m`;

      await appendLog(
        `[docker] Starting isolated container ${containerName} (CPU: ${cpuLimit}, RAM: ${memLimit}, Port: ${hostPort}->${internalPort})...\n`
      );

      const runOut = await execFileAsync(
        'docker',
        [
          'run',
          '-d',
          '--name',
          containerName,
          '--restart',
          'unless-stopped',
          '--cpus',
          cpuLimit,
          '--memory',
          memLimit,
          '--pids-limit',
          '128',
          '--security-opt',
          'no-new-privileges',
          '--env-file',
          envFilePath,
          '-p',
          `${hostPort}:${internalPort}`,
          imageTag,
        ],
        { timeout: 15000 }
      );

      try {
        fs.unlinkSync(envFilePath);
      } catch {
        // ignore
      }

      const containerId = runOut.stdout.trim().slice(0, 12);
      const proxyBaseDomain = process.env.PUBLIC_PROXY_BASE_DOMAIN?.trim().replace(/^\.+/, '');
      const serviceUrl = proxyBaseDomain
        ? `https://${containerName}.${proxyBaseDomain}`
        : `/apps/${service.id}/`;

      await appendLog(`[health] Running health check on http://127.0.0.1:${hostPort}...\n`);
      const health = await performHealthCheck(hostPort);
      await appendLog(`[health] ${health.detail}\n`);

      if (!health.healthy) {
        throw new Error(health.detail);
      }

      await appendLog(`[done] Deployment live at ${serviceUrl}\n`);

      await dbExecute(
        `UPDATE deployments
         SET status = 'running', build_status = 'succeeded', commit_sha = $1, container_id = $2, service_url = $3, finished_at = NOW(), build_logs = $4
         WHERE id = $5`,
        [commitSha, containerId, serviceUrl, logBuffer, deploymentId]
      );
      await dbExecute(
        `UPDATE services
         SET status = 'running', container_id = $1, container_name = $2, host_port = $3, service_url = $4, last_error = NULL, updated_at = NOW()
         WHERE id = $5`,
        [containerId, containerName, hostPort, serviceUrl, service.id]
      );
    }
  } catch (err: any) {
    const errMsg = sanitizeLog(err?.message || String(err));
    await appendLog(`[failed] ${errMsg}\n`);
    await dbExecute(
      `UPDATE deployments
       SET status = 'failed', build_status = $1, error_message = $2, finished_at = NOW(), build_logs = $3
       WHERE id = $4`,
      [buildSucceeded ? 'succeeded' : 'failed', errMsg, logBuffer, deploymentId]
    );
    await dbExecute(
      `UPDATE services SET status = 'failed', service_url = NULL, last_error = $1, updated_at = NOW() WHERE id = $2`,
      [errMsg, service.id]
    );
  } finally {
    if (cleanupWorkDir) {
      try {
        fs.rmSync(cleanupWorkDir, { recursive: true, force: true });
      } catch {
        // ignore temporary build context cleanup error
      }
    }
  }
}

export async function controlServiceContainer(
  containerName: string,
  action: 'start' | 'stop' | 'restart' | 'remove',
  serviceId?: string
): Promise<{ ok: boolean; error?: string }> {
  const isLocalTarget = containerName.startsWith('local-');
  const docker = isLocalTarget ? { available: false, detail: 'Local Process Runtime' } : await checkDocker();
  if (!docker.available) {
    const resolvedServiceId =
      serviceId || (containerName.startsWith('local-') ? containerName.slice('local-'.length) : '');
    if (!resolvedServiceId) {
      return { ok: false, error: `Local service reference missing (${docker.detail})` };
    }
    return controlLocalService(resolvedServiceId, action, allocateFreeHostPort, performHealthCheck);
  }
  const safeName = sanitizeContainerName(containerName);
  try {
    const args = action === 'remove' ? ['rm', '-f', safeName] : [action, safeName];
    await execFileAsync('docker', args, { timeout: 15000 });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || `Failed to ${action} container` };
  }
}

export async function fetchContainerLogs(
  containerName: string,
  tail = 200,
  serviceId?: string
): Promise<{ ok: boolean; logs: string; error?: string }> {
  const isLocalTarget = containerName.startsWith('local-');
  const docker = isLocalTarget ? { available: false, detail: 'Local Process Runtime' } : await checkDocker();
  if (!docker.available) {
    const resolvedServiceId =
      serviceId || (containerName.startsWith('local-') ? containerName.slice('local-'.length) : '');
    if (!resolvedServiceId) {
      return { ok: false, logs: '', error: `Docker Engine unavailable: ${docker.detail}` };
    }
    return fetchLocalServiceLogs(resolvedServiceId, tail);
  }
  const safeName = sanitizeContainerName(containerName);
  try {
    const { stdout, stderr } = await execFileAsync(
      'docker',
      ['logs', '--tail', String(Math.min(500, Math.max(10, tail))), safeName],
      { timeout: 6000 }
    );
    return { ok: true, logs: [stdout, stderr].filter(Boolean).join('\n') };
  } catch (err: any) {
    return { ok: false, logs: '', error: err?.message || 'Unable to retrieve container logs' };
  }
}

export async function reconcileRuntimeOnStartup(): Promise<void> {
  await reconcileLocalServicesOnStartup(allocateFreeHostPort, performHealthCheck);
}

export async function provisionPostgresContainer(opts: {
  containerName: string;
  dbName: string;
  dbUser: string;
  dbPassword: string;
}): Promise<{ ok: boolean; containerId?: string; host?: string; port?: number; error?: string }> {
  const docker = await checkDocker();
  if (!docker.available) {
    return {
      ok: false,
      error: `Missing dependency: Docker Engine (${docker.detail}). Cannot provision isolated PostgreSQL container without Docker.`,
    };
  }

  try {
    const hostPort = await allocateFreeHostPort();
    const safeName = sanitizeContainerName(opts.containerName);
    const { stdout } = await execFileAsync(
      'docker',
      [
        'run',
        '-d',
        '--name',
        safeName,
        '--restart',
        'unless-stopped',
        '-e',
        `POSTGRES_DB=${opts.dbName}`,
        '-e',
        `POSTGRES_USER=${opts.dbUser}`,
        '-e',
        `POSTGRES_PASSWORD=${opts.dbPassword}`,
        '-p',
        `${hostPort}:5432`,
        'postgres:16-alpine',
      ],
      { timeout: 30000 }
    );
    return {
      ok: true,
      containerId: stdout.trim().slice(0, 12),
      host: process.env.DOCKER_HOST_IP || '127.0.0.1',
      port: hostPort,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to start PostgreSQL container' };
  }
}

export async function backupPostgresContainer(
  containerName: string,
  dbUser: string,
  dbName: string,
  backupFilePath: string
): Promise<{ ok: boolean; sizeBytes?: number; error?: string }> {
  const docker = await checkDocker();
  if (!docker.available) {
    return { ok: false, error: `Docker Engine unavailable: ${docker.detail}` };
  }
  const safeName = sanitizeContainerName(containerName);
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['exec', safeName, 'pg_dump', '-U', dbUser, dbName],
      { maxBuffer: 64 * 1024 * 1024, timeout: 60000 }
    );
    fs.mkdirSync(path.dirname(backupFilePath), { recursive: true });
    fs.writeFileSync(backupFilePath, stdout, 'utf8');
    const stat = fs.statSync(backupFilePath);
    return { ok: true, sizeBytes: stat.size };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'pg_dump failed' };
  }
}

export async function restorePostgresContainer(
  containerName: string,
  dbUser: string,
  dbName: string,
  backupFilePath: string
): Promise<{ ok: boolean; error?: string }> {
  const docker = await checkDocker();
  if (!docker.available) {
    return { ok: false, error: `Docker Engine unavailable: ${docker.detail}` };
  }
  if (!fs.existsSync(backupFilePath)) {
    return { ok: false, error: 'Backup file not found on disk.' };
  }
  const safeName = sanitizeContainerName(containerName);
  const sqlContent = fs.readFileSync(backupFilePath, 'utf8');
  return new Promise((resolve) => {
    const child = spawn('docker', ['exec', '-i', safeName, 'psql', '-U', dbUser, '-d', dbName], {
      shell: false,
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => resolve({ ok: false, error: err.message }));
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: stderr || `psql exited with code ${code}` });
    });
    child.stdin.write(sqlContent);
    child.stdin.end();
  });
}

export async function resetPostgresContainerPassword(
  containerName: string,
  dbUser: string,
  newPassword: string
): Promise<{ ok: boolean; error?: string }> {
  const docker = await checkDocker();
  if (!docker.available) {
    return { ok: false, error: `Docker Engine unavailable: ${docker.detail}` };
  }
  const safeName = sanitizeContainerName(containerName);
  const escapedPwd = newPassword.replace(/'/g, "''");
  try {
    await execFileAsync(
      'docker',
      ['exec', safeName, 'psql', '-U', dbUser, '-c', `ALTER USER "${dbUser}" WITH PASSWORD '${escapedPwd}';`],
      { timeout: 10000 }
    );
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to rotate database password' };
  }
}
