import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import { promisify } from 'util';
import Redis from 'ioredis';
import { getSecretsStatus } from './crypto.ts';
import { dbQuery, getDatabaseStatus } from './db.ts';
import { getGitHubConfig } from './githubApp.ts';
import { getLocalServiceStats } from './localRuntime.ts';

const execFileAsync = promisify(execFile);

export interface DependencyCheck {
  name: string;
  available: boolean;
  version?: string;
  detail: string;
}

export interface SetupGuideItem {
  dependency: string;
  status: 'ready' | 'local_fallback' | 'disabled';
  summary: string;
  instructions: string[];
}

export interface HostTelemetry {
  hostname: string;
  platform: string;
  arch: string;
  uptimeSeconds: number;
  cpuCores: number;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  memoryTotalBytes: number;
  memoryFreeBytes: number;
  memoryUsedBytes: number;
  memoryUsedPercent: number;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  diskUsedBytes: number | null;
  diskUsedPercent: number | null;
}

export interface ContainerStat {
  containerId: string;
  name: string;
  cpuPercent: string;
  memUsage: string;
  memPercent: string;
  netIO: string;
  blockIO: string;
  status: string;
}

export interface InfraStatus {
  localDevelopmentMode: boolean;
  secrets: {
    sessionSecretSource: 'env' | 'persisted_local' | 'auto_generated';
    encryptionSecretSource: 'env' | 'persisted_local' | 'auto_generated';
  };
  database: {
    mode: string;
    postgresConnected: boolean;
    detail: string;
  };
  docker: DependencyCheck;
  redis: DependencyCheck;
  git: DependencyCheck;
  certbot: DependencyCheck;
  githubOAuth: DependencyCheck;
  smtp: DependencyCheck;
  workers: Array<{
    worker_id: string;
    mode: string;
    pid: number;
    hostname: string;
    docker_available: boolean | number;
    redis_connected: boolean | number;
    last_seen_at: string;
  }>;
  missingDependencies: string[];
  setupGuides: SetupGuideItem[];
  hostTelemetry: HostTelemetry;
}

async function checkCommand(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string; error?: string }> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 3500 });
    return { ok: true, stdout: stdout.trim() };
  } catch (err: any) {
    return {
      ok: false,
      stdout: '',
      error: err?.code === 'ENOENT' ? `${cmd} binary not found in PATH` : err?.message || String(err),
    };
  }
}

export async function checkDocker(): Promise<DependencyCheck> {
  const socketExists = fs.existsSync('/var/run/docker.sock');
  const cli = await checkCommand('docker', ['version', '--format', '{{.Server.Version}}']);
  if (cli.ok && cli.stdout) {
    return {
      name: 'Docker Engine',
      available: true,
      version: cli.stdout,
      detail: `Docker daemon ${cli.stdout} connected${socketExists ? ' via /var/run/docker.sock' : ''}.`,
    };
  }
  return {
    name: 'Docker Engine',
    available: false,
    detail: cli.error || 'Docker daemon is not running or inaccessible.',
  };
}

export async function checkRedis(): Promise<DependencyCheck> {
  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) {
    return {
      name: 'Redis Job Queue',
      available: false,
      detail: 'Optional in Local Development Mode — using built-in database job queue.',
    };
  }

  let client: Redis | null = null;
  try {
    client = new Redis(redisUrl, {
      connectTimeout: 2000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      lazyConnect: true,
    });
    await client.connect();
    const pong = await client.ping();
    return {
      name: 'Redis Job Queue',
      available: pong === 'PONG',
      detail: `Connected to Redis (${pong}).`,
    };
  } catch (err: any) {
    return {
      name: 'Redis Job Queue',
      available: false,
      detail: `Redis unreachable at configured REDIS_URL (${err?.message || 'connection failed'}). Falling back to local DB queue.`,
    };
  } finally {
    if (client) {
      try {
        client.disconnect();
      } catch {
        // ignore
      }
    }
  }
}

export function getRealHostTelemetry(): HostTelemetry {
  const cpus = os.cpus();
  const load = os.loadavg();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);

  let diskTotalBytes: number | null = null;
  let diskFreeBytes: number | null = null;
  let diskUsedBytes: number | null = null;
  let diskUsedPercent: number | null = null;

  try {
    const stat = fs.statfsSync(process.cwd());
    diskTotalBytes = stat.blocks * stat.bsize;
    diskFreeBytes = stat.bavail * stat.bsize;
    diskUsedBytes = Math.max(0, diskTotalBytes - diskFreeBytes);
    diskUsedPercent = diskTotalBytes > 0 ? Number(((diskUsedBytes / diskTotalBytes) * 100).toFixed(1)) : 0;
  } catch {
    // statfsSync unsupported on some platforms
  }

  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    uptimeSeconds: Math.floor(os.uptime()),
    cpuCores: cpus.length,
    loadAvg1m: Number((load[0] || 0).toFixed(2)),
    loadAvg5m: Number((load[1] || 0).toFixed(2)),
    loadAvg15m: Number((load[2] || 0).toFixed(2)),
    memoryTotalBytes: totalMem,
    memoryFreeBytes: freeMem,
    memoryUsedBytes: usedMem,
    memoryUsedPercent: totalMem > 0 ? Number(((usedMem / totalMem) * 100).toFixed(1)) : 0,
    diskTotalBytes,
    diskFreeBytes,
    diskUsedBytes,
    diskUsedPercent,
  };
}

export async function getRealContainerStats(): Promise<{ available: boolean; containers: ContainerStat[]; error?: string }> {
  const docker = await checkDocker();
  if (!docker.available) {
    const localStats = await getLocalServiceStats();
    return { available: false, containers: localStats, error: docker.detail };
  }

  try {
    const { stdout } = await execFileAsync(
      'docker',
      [
        'stats',
        '--no-stream',
        '--format',
        '{{.ID}}\t{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}',
      ],
      { timeout: 5000 }
    );
    const lines = stdout.trim().split('\n').filter(Boolean);
    const containers: ContainerStat[] = lines
      .map((line) => {
        const [containerId, name, cpuPercent, memUsage, memPercent, netIO, blockIO] = line.split('\t');
        return {
          containerId: containerId || '',
          name: name || '',
          cpuPercent: cpuPercent || '0.00%',
          memUsage: memUsage || '0B / 0B',
          memPercent: memPercent || '0.00%',
          netIO: netIO || '0B / 0B',
          blockIO: blockIO || '0B / 0B',
          status: 'running',
        };
      })
      .filter((c) => c.name.startsWith('waqas-'));

    return { available: true, containers };
  } catch (err: any) {
    return { available: true, containers: [], error: err?.message || 'Failed to read container stats' };
  }
}

export async function getFullInfraStatus(): Promise<InfraStatus> {
  const dbStatus = getDatabaseStatus();
  const secrets = getSecretsStatus();
  const [docker, redis, gitCheck, certbotCheck, workers] = await Promise.all([
    checkDocker(),
    checkRedis(),
    checkCommand('git', ['--version']),
    checkCommand('certbot', ['--version']),
    dbQuery<{
      worker_id: string;
      mode: string;
      pid: number;
      hostname: string;
      docker_available: boolean | number;
      redis_connected: boolean | number;
      last_seen_at: string;
    }>('SELECT worker_id, mode, pid, hostname, docker_available, redis_connected, last_seen_at FROM worker_heartbeats ORDER BY last_seen_at DESC'),
  ]);

  const ghConfig = getGitHubConfig();
  const githubConfigured = ghConfig.configured;
  const smtpConfigured = Boolean(process.env.SMTP_HOST?.trim());
  const postgresConnected = dbStatus.mode === 'postgresql';

  const missingDependencies: string[] = [];
  if (!postgresConnected) missingDependencies.push('PostgreSQL Server (optional — using local SQLite)');
  if (!docker.available) missingDependencies.push('Docker Engine (required only for live container builds & DB containers)');
  if (!redis.available) missingDependencies.push('Redis Server (optional — using local DB job queue)');
  if (!gitCheck.ok) missingDependencies.push('Git CLI (required for cloning repositories)');
  if (!githubConfigured) missingDependencies.push('GitHub App (optional — needed for Railway-style GitHub repository deployments)');

  const setupGuides: SetupGuideItem[] = [
    {
      dependency: 'Server Secrets (SESSION_SECRET & ENCRYPTION_SECRET)',
      status: secrets.sessionSecretSource === 'env' && secrets.encryptionSecretSource === 'env' ? 'ready' : 'local_fallback',
      summary:
        secrets.sessionSecretSource === 'env'
          ? 'Configured via server environment variables.'
          : 'Auto-generated and persisted securely in local database for Local Development Mode.',
      instructions:
        secrets.sessionSecretSource === 'env'
          ? []
          : ['No manual action needed for local development. Random 256-bit keys are persisted automatically across restarts.'],
    },
    {
      dependency: 'Control-Plane Database (PostgreSQL)',
      status: postgresConnected ? 'ready' : 'local_fallback',
      summary: postgresConnected
        ? 'Connected to PostgreSQL.'
        : 'Using built-in local SQLite (data/waqas-cloud.sqlite) automatically.',
      instructions: postgresConnected
        ? []
        : [
            'To use PostgreSQL locally for free, install PostgreSQL or run: docker compose up -d postgres',
            'Set PGHOST, PGPORT, PGUSER, PGPASSWORD, and PGDATABASE (or DATABASE_URL) in .env, then run: npm run migrate',
          ],
    },
    {
      dependency: 'Docker Engine (Optional Container Isolation & Managed DBs)',
      status: docker.available ? 'ready' : 'local_fallback',
      summary: docker.available
        ? docker.detail
        : 'Web app ZIP & Git deployments run automatically via Local Process Runtime. Install Docker only if you need isolated containers or Managed PostgreSQL.',
      instructions: docker.available
        ? []
        : [
            'ZIP and Git web app deployments build and run right away using Node.js, Python, and static HTTP servers.',
            'For full Docker container isolation and Managed PostgreSQL databases on a VPS, install Docker Engine from https://docs.docker.com/get-docker/',
          ],
    },
    {
      dependency: 'Redis Job Queue',
      status: redis.available ? 'ready' : 'local_fallback',
      summary: redis.detail,
      instructions: redis.available
        ? []
        : [
            'Optional for local testing. To enable Redis job queuing, start Redis (e.g. docker compose up -d redis) and set REDIS_URL=redis://localhost:6379 in .env.',
          ],
    },
    {
      dependency: 'GitHub App Integration (Platform Owner)',
      status: ghConfig.mode === 'github_app' ? 'ready' : ghConfig.mode === 'oauth_app' ? 'local_fallback' : 'disabled',
      summary:
        ghConfig.mode === 'github_app'
          ? `GitHub App (@${ghConfig.appSlug}) configured with installation & webhook support.`
          : ghConfig.mode === 'oauth_app'
          ? 'OAuth fallback active; add GITHUB_APP_ID, GITHUB_APP_SLUG, and GITHUB_PRIVATE_KEY for full GitHub App installations.'
          : 'Configure a single platform GitHub App once so users can click Connect GitHub and deploy repos directly.',
      instructions:
        ghConfig.mode === 'github_app'
          ? []
          : [
              'Create a GitHub App at https://github.com/settings/apps/new (Platform Owner only).',
              `Set Callback URL: ${ghConfig.callbackUrl}`,
              `Set Webhook URL: ${ghConfig.webhookUrl}`,
              'Set GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, and GITHUB_CALLBACK_URL.',
            ],
    },
  ];

  return {
    localDevelopmentMode: !postgresConnected || !docker.available || !redis.available,
    secrets,
    database: {
      mode: dbStatus.mode,
      postgresConnected,
      detail: dbStatus.note || 'Connected to PostgreSQL control-plane database.',
    },
    docker,
    redis,
    git: {
      name: 'Git CLI',
      available: gitCheck.ok,
      version: gitCheck.ok ? gitCheck.stdout : undefined,
      detail: gitCheck.ok ? gitCheck.stdout : gitCheck.error || 'git binary unavailable',
    },
    certbot: {
      name: "Let's Encrypt / Certbot",
      available: certbotCheck.ok && process.env.CERTBOT_ENABLED === 'true',
      version: certbotCheck.ok ? certbotCheck.stdout : undefined,
      detail:
        certbotCheck.ok && process.env.CERTBOT_ENABLED === 'true'
          ? `Certbot ready (${certbotCheck.stdout})`
          : 'Certbot / ACME reverse proxy is not enabled in this environment.',
    },
    githubOAuth: {
      name: 'GitHub App Integration',
      available: githubConfigured,
      detail:
        ghConfig.mode === 'github_app'
          ? `GitHub App (${ghConfig.appSlug}) configured on server.`
          : ghConfig.mode === 'oauth_app'
          ? 'GitHub OAuth fallback configured (add GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_PRIVATE_KEY for App installations).'
          : `Missing: ${ghConfig.missingVars.join(', ')}`,
    },
    smtp: {
      name: 'SMTP Email Delivery',
      available: smtpConfigured,
      detail: smtpConfigured
        ? `SMTP configured via ${process.env.SMTP_HOST}.`
        : 'Optional: SMTP_HOST not configured — email verification runs in local manual mode.',
    },
    workers,
    missingDependencies,
    setupGuides,
    hostTelemetry: getRealHostTelemetry(),
  };
}
