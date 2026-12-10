import os from 'os';
import Redis from 'ioredis';
import { dbExecute, dbQueryOne } from './db.ts';
import { executeDeploymentJob } from './dockerEngine.ts';
import { checkDocker, checkRedis } from './infraProbe.ts';

const REDIS_QUEUE_KEY = 'waqas:deployments:queue';

let redisPublisher: Redis | null = null;
let workerRunning = false;
let processingJob = false;

function getRedisClient(): Redis | null {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;
  if (!redisPublisher) {
    redisPublisher = new Redis(url, {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      lazyConnect: true,
    });
    redisPublisher.on('error', () => {
      // handled in infraProbe
    });
  }
  return redisPublisher;
}

export async function enqueueDeployment(deploymentId: string): Promise<{ queueBackend: 'redis' | 'database' }> {
  const client = getRedisClient();
  if (client) {
    try {
      if (client.status === 'wait') {
        await client.connect();
      }
      await client.lpush(REDIS_QUEUE_KEY, deploymentId);
      return { queueBackend: 'redis' };
    } catch {
      // Fallback to DB queue polling if Redis is offline
    }
  }
  return { queueBackend: 'database' };
}

export async function startWorkerLoop(mode: 'embedded' | 'standalone'): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;
  const workerId = `${mode}-${os.hostname()}-${process.pid}`;

  const beat = async () => {
    try {
      const [docker, redis] = await Promise.all([checkDocker(), checkRedis()]);
      await dbExecute(
        `INSERT INTO worker_heartbeats (worker_id, mode, pid, hostname, docker_available, redis_connected, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (worker_id) DO UPDATE SET
           mode = EXCLUDED.mode,
           pid = EXCLUDED.pid,
           hostname = EXCLUDED.hostname,
           docker_available = EXCLUDED.docker_available,
           redis_connected = EXCLUDED.redis_connected,
           last_seen_at = NOW()`,
        [workerId, mode, process.pid, os.hostname(), docker.available, redis.available]
      );
    } catch {
      // ignore transient heartbeat failure
    }
  };

  await beat();
  setInterval(beat, 15000);

  const pollNextJob = async () => {
    if (processingJob) return;
    processingJob = true;
    try {
      let deploymentId: string | null = null;

      // 1. Check Redis queue first if available
      const client = getRedisClient();
      if (client) {
        try {
          if (client.status === 'wait') await client.connect();
          const popped = await client.rpop(REDIS_QUEUE_KEY);
          if (popped) deploymentId = popped;
        } catch {
          // Redis unavailable; fall through to DB queue
        }
      }

      // 2. Fallback: pick oldest queued deployment in DB
      if (!deploymentId) {
        const nextRow = await dbQueryOne<{ id: string }>(
          "SELECT id FROM deployments WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1"
        );
        if (nextRow) deploymentId = nextRow.id;
      }

      if (deploymentId) {
        await executeDeploymentJob(deploymentId);
      }
    } finally {
      processingJob = false;
    }
  };

  setInterval(pollNextJob, 2000);
}
