import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { promisify } from 'util';
import { decryptSecret } from './crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from './db.ts';
import type { ContainerStat } from './infraProbe.ts';

const execFileAsync = promisify(execFile);

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_RUNTIME_LOG_BYTES = 2 * 1024 * 1024; // 2 MB rolling cap per app

export interface LocalProcessEntry {
  serviceId: string;
  pid: number;
  hostPort: number;
  runtimeDir: string;
  logPath: string;
  startedAt: string;
  child?: ChildProcess;
  staticServer?: http.Server;
}

const activeProcesses = new Map<string, LocalProcessEntry>();

export function getRuntimeAppsBaseDir(): string {
  return path.resolve(process.env.WAQAS_RUNTIME_APPS_DIR || path.join(process.cwd(), 'data', 'runtime-apps'));
}

export function getServiceRuntimeDir(serviceId: string): string {
  const safeId = serviceId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) throw new Error('Invalid service ID.');
  const base = getRuntimeAppsBaseDir();
  const dir = path.resolve(base, safeId);
  if (!dir.startsWith(base + path.sep)) {
    throw new Error('Invalid service runtime path.');
  }
  return dir;
}

export function getServiceRuntimeLogPath(serviceId: string): string {
  return path.join(getServiceRuntimeDir(serviceId), 'runtime.log');
}

export function getServiceMetaPath(serviceId: string): string {
  return path.join(getServiceRuntimeDir(serviceId), '.waqas-meta.json');
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getActiveLocalServicePort(serviceId: string): number | null {
  const entry = activeProcesses.get(serviceId);
  if (!entry) return null;
  if (entry.staticServer && entry.staticServer.listening) {
    return entry.hostPort;
  }
  if (entry.pid > 0 && isPidAlive(entry.pid)) {
    return entry.hostPort;
  }
  return null;
}

export function isLocalServiceProcessRunning(serviceId: string): boolean {
  const entry = activeProcesses.get(serviceId);
  if (!entry) return false;
  if (entry.staticServer) return entry.staticServer.listening;
  return entry.pid > 0 && isPidAlive(entry.pid);
}

export function updateActiveLocalServicePort(serviceId: string, actualPort: number): void {
  const entry = activeProcesses.get(serviceId);
  if (!entry) return;
  entry.hostPort = actualPort;
  try {
    const metaPath = getServiceMetaPath(serviceId);
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      meta.hostPort = actualPort;
      fs.writeFileSync(metaPath, JSON.stringify(meta), 'utf8');
    }
  } catch {
    // ignore meta update failure
  }
}

export async function detectListeningPortForService(serviceId: string, expectedPort: number): Promise<number | null> {
  const entry = activeProcesses.get(serviceId);
  if (!entry || entry.staticServer || !entry.pid || !isPidAlive(entry.pid)) return null;
  const controlPlanePort = Number(process.env.PORT || 3000);

  try {
    // Collect entire descendant PID tree (sh -> npm -> sh -> node/vite/tsx)
    const descendantPids = new Set<string>([String(entry.pid)]);
    try {
      const { stdout: psOut } = await execFileAsync('ps', ['-eo', 'pid=,ppid='], { timeout: 1500 });
      const parentToChildren = new Map<string, string[]>();
      for (const row of psOut.split('\n')) {
        const parts = row.trim().split(/\s+/);
        if (parts.length >= 2) {
          const pid = parts[0];
          const ppid = parts[1];
          const list = parentToChildren.get(ppid) || [];
          list.push(pid);
          parentToChildren.set(ppid, list);
        }
      }
      const stack = [String(entry.pid)];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const ch of parentToChildren.get(cur) || []) {
          if (!descendantPids.has(ch)) {
            descendantPids.add(ch);
            stack.push(ch);
          }
        }
      }
    } catch {
      // ignore ps failure; still check entry.pid
    }

    // Inspect Linux ss output to find any TCP listening socket owned by this process tree
    const { stdout } = await execFileAsync('ss', ['-ltnp'], { timeout: 1500 });
    const portsFound: number[] = [];
    for (const line of stdout.split('\n')) {
      let matchesPid = false;
      for (const p of descendantPids) {
        if (line.includes(`pid=${p},`) || line.includes(`pid=${p})`)) {
          matchesPid = true;
          break;
        }
      }
      if (!matchesPid) continue;
      const m = line.match(/(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|\[::1\]|\*):(\d+)\b/);
      if (m) {
        const portNum = Number(m[1]);
        if (portNum > 0 && portNum <= 65535 && portNum !== controlPlanePort) {
          portsFound.push(portNum);
        }
      }
    }
    if (portsFound.includes(expectedPort)) return expectedPort;
    if (portsFound.length > 0) return portsFound[0];
  } catch {
    // ss not available; ignore
  }
  return null;
}

function buildSanitizedChildEnv(
  runtimeDir: string,
  extraEnv: Record<string, string>,
  mode: 'build' | 'runtime',
  hostPort?: number,
  memoryLimitMb = 1024
): NodeJS.ProcessEnv {
  const pathParts = [
    path.join(runtimeDir, 'node_modules', '.bin'),
    path.join(runtimeDir, '.venv', 'bin'),
    path.join(process.cwd(), 'node_modules', '.bin'),
    process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  ];

  const nodeHeapMb = Math.max(384, Math.floor(Math.min(16384, memoryLimitMb) * 0.78));

  const env: NodeJS.ProcessEnv = {
    PATH: pathParts.join(':'),
    HOME: process.env.HOME || '/root',
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: 'xterm-256color',
    TMPDIR: process.env.TMPDIR || '/tmp',
    NODE_OPTIONS: `--max-old-space-size=${nodeHeapMb}`,
    PYTHONUNBUFFERED: '1',
    CI: 'true',
  };

  if (mode === 'build') {
    // Ensure devDependencies (vite, typescript, esbuild, tailwindcss) are installed & usable during build
    env.NODE_ENV = 'development';
  } else {
    env.NODE_ENV = 'production';
    if (hostPort) {
      env.PORT = String(hostPort);
      env.HOST = '0.0.0.0';
    }
  }

  // Apply user-configured service environment variables (never expose WAQAS CLOUD's internal env)
  for (const [k, v] of Object.entries(extraEnv)) {
    if (VALID_ENV_KEY_RE.test(k)) {
      env[k] = v;
    }
  }

  // Always keep PORT bound to allocated host port for runtime processes so reverse proxy reaches it
  if (mode === 'runtime' && hostPort) {
    env.PORT = String(hostPort);
    if (!env.HOST) env.HOST = '0.0.0.0';
  }

  return env;
}

export function runShellStreaming(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  onLog: (chunk: string) => void
): Promise<{ code: number }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env,
      shell: false,
    });
    child.stdout.on('data', (d) => onLog(d.toString()));
    child.stderr.on('data', (d) => onLog(d.toString()));
    child.on('error', (err) => {
      onLog(`[error] ${err.message}\n`);
      resolve({ code: 1 });
    });
    child.on('close', (code) => resolve({ code: code ?? 1 }));
  });
}

function appendCappedLog(logPath: string, line: string): void {
  try {
    if (fs.existsSync(logPath)) {
      const st = fs.statSync(logPath);
      if (st.size > MAX_RUNTIME_LOG_BYTES) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-Math.floor(MAX_RUNTIME_LOG_BYTES / 2));
        fs.writeFileSync(logPath, `[log rotated]\n${tail}`, 'utf8');
      }
    }
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // ignore log append failure
  }
}

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
};

export function resolveStaticPublishDir(runtimeDir: string, runtimeType: string): string {
  const candidates =
    runtimeType === 'react'
      ? ['dist', 'build', 'out', 'public', '.']
      : ['dist', 'build', 'public', '.'];

  for (const rel of candidates) {
    const abs = path.resolve(runtimeDir, rel);
    if (abs !== runtimeDir && !abs.startsWith(runtimeDir + path.sep)) continue;
    if (fs.existsSync(path.join(abs, 'index.html'))) {
      return abs;
    }
  }
  return '';
}

function startStaticHttpServer(
  serveDir: string,
  hostPort: number,
  logPath: string
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const resolvedRoot = path.resolve(serveDir);
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname = '/';
      try {
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.statusCode = 400;
        res.end('Bad Request');
        return;
      }

      const relPath = pathname.replace(/^\/+/, '');
      let targetFile = path.resolve(resolvedRoot, relPath || 'index.html');
      if (targetFile !== resolvedRoot && !targetFile.startsWith(resolvedRoot + path.sep)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }

      if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
        targetFile = path.join(targetFile, 'index.html');
      }

      if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        // SPA fallback only for non-asset navigation paths
        const ext = path.extname(pathname).toLowerCase();
        const fallbackIndex = path.join(resolvedRoot, 'index.html');
        if (!ext && fs.existsSync(fallbackIndex)) {
          targetFile = fallbackIndex;
        } else {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
      }

      const ext = path.extname(targetFile).toLowerCase();
      res.setHeader('Content-Type', STATIC_MIME_TYPES[ext] || 'application/octet-stream');
      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (pathname.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }

      const stream = fs.createReadStream(targetFile);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('Read Error');
        }
      });
      stream.pipe(res);
    });

    server.once('error', (err) => reject(err));
    server.listen(hostPort, '127.0.0.1', () => {
      appendCappedLog(
        logPath,
        `[${new Date().toISOString()}] Static runtime serving "${resolvedRoot}" on http://127.0.0.1:${hostPort}\n`
      );
      resolve(server);
    });
  });
}

async function waitForPortRelease(port: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(port, '0.0.0.0');
    });
    if (free) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function stopLocalServiceProcess(serviceId: string): Promise<void> {
  const entry = activeProcesses.get(serviceId);
  let trackedPid = entry?.pid || 0;
  let trackedPort = entry?.hostPort || 0;

  if (!entry) {
    const metaPath = getServiceMetaPath(serviceId);
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        trackedPid = Number(meta.pid || 0);
        trackedPort = Number(meta.hostPort || 0);
      } catch {
        // ignore corrupt meta
      }
    }
  }

  if (entry?.staticServer) {
    await new Promise<void>((resolve) => {
      try {
        entry.staticServer!.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  if (trackedPid > 0 && trackedPid !== process.pid && isPidAlive(trackedPid)) {
    try {
      // Kill entire process group (negated PID because spawned with detached: true)
      process.kill(-trackedPid, 'SIGTERM');
    } catch {
      try {
        process.kill(trackedPid, 'SIGTERM');
      } catch {
        // already exited
      }
    }

    const waitUntil = Date.now() + 2500;
    while (Date.now() < waitUntil && isPidAlive(trackedPid)) {
      await new Promise((r) => setTimeout(r, 100));
    }

    if (isPidAlive(trackedPid)) {
      try {
        process.kill(-trackedPid, 'SIGKILL');
      } catch {
        try {
          process.kill(trackedPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }

  activeProcesses.delete(serviceId);

  if (trackedPort > 0) {
    await waitForPortRelease(trackedPort, 3000);
  }
}

function readPackageJsonSafe(dir: string): Record<string, any> | null {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
}

export function resolveLocalStartCommand(
  runtimeDir: string,
  runtimeType: string,
  configuredStartCommand: string,
  hostPort: number
): { mode: 'static'; staticDir: string } | { mode: 'process'; command: string } {
  const custom = (configuredStartCommand || '').trim();

  if (runtimeType === 'static') {
    if (custom && !/^nginx\b/i.test(custom)) {
      return { mode: 'process', command: custom };
    }
    const staticDir = resolveStaticPublishDir(runtimeDir, 'static');
    if (!staticDir) {
      throw new Error('No index.html found in static workspace.');
    }
    return { mode: 'static', staticDir };
  }

  if (runtimeType === 'react') {
    // React SPAs build to dist/ or build/; serve them via static SPA HTTP server unless user specified a custom Node server
    const staticDir = resolveStaticPublishDir(runtimeDir, 'react');
    if (staticDir && (!custom || /\b(vite\s+preview|serve|nginx)\b/i.test(custom))) {
      return { mode: 'static', staticDir };
    }
    if (custom) {
      return { mode: 'process', command: custom };
    }
    if (staticDir) {
      return { mode: 'static', staticDir };
    }
    throw new Error('React build output (dist/index.html or build/index.html) not found.');
  }

  if (runtimeType === 'python') {
    if (custom) return { mode: 'process', command: custom };
    if (fs.existsSync(path.join(runtimeDir, 'app.py'))) {
      return { mode: 'process', command: 'python3 app.py' };
    }
    if (fs.existsSync(path.join(runtimeDir, 'main.py'))) {
      return { mode: 'process', command: 'python3 main.py' };
    }
    if (fs.existsSync(path.join(runtimeDir, 'manage.py'))) {
      return { mode: 'process', command: `python3 manage.py runserver 0.0.0.0:${hostPort}` };
    }
    throw new Error('No start command configured and no app.py / main.py / manage.py found.');
  }

  if (runtimeType === 'nextjs') {
    const pkg = readPackageJsonSafe(runtimeDir);
    if (custom) return { mode: 'process', command: custom };
    if (pkg?.scripts?.start) return { mode: 'process', command: 'npm start' };
    return { mode: 'process', command: `npx next start -p ${hostPort} -H 0.0.0.0` };
  }

  // nodejs or dockerfile fallback
  const pkg = readPackageJsonSafe(runtimeDir);
  const startScript = typeof pkg?.scripts?.start === 'string' ? pkg.scripts.start.trim() : '';

  const adaptKnownCommandPort = (cmd: string): { mode: 'static'; staticDir: string } | { mode: 'process'; command: string } => {
    const resolvedScript = cmd === 'npm start' && startScript ? startScript : cmd;
    // If start command runs Vite / Vite preview / Serve on a compiled SPA, serve static build directly on hostPort
    if (/^(?:npx\s+)?(?:vite(?:\s+preview)?|serve)\b/i.test(resolvedScript) && !/vite\.config/i.test(resolvedScript)) {
      const staticDir = resolveStaticPublishDir(runtimeDir, 'react');
      if (staticDir) {
        return { mode: 'static', staticDir };
      }
      if (/\bvite\s+preview\b/i.test(resolvedScript)) {
        return { mode: 'process', command: `npx vite preview --host 0.0.0.0 --port ${hostPort}` };
      }
      if (/^(?:npx\s+)?vite\b/i.test(resolvedScript)) {
        return { mode: 'process', command: `npx vite --host 0.0.0.0 --port ${hostPort}` };
      }
      if (/^(?:npx\s+)?serve\b/i.test(resolvedScript)) {
        const cleaned = resolvedScript.replace(/\s+(?:-l|--listen|-p|--port)(?:=|\s+)\S+/g, '');
        return { mode: 'process', command: `${cleaned} -l ${hostPort}` };
      }
    }
    if (/^(?:npx\s+)?next\s+start\b/i.test(resolvedScript)) {
      return { mode: 'process', command: `npx next start -p ${hostPort} -H 0.0.0.0` };
    }
    // Rewrite "node server.ts" / "NODE_ENV=production node --experimental-strip-types server.ts" -> tsx so TS entrypoints work on both Node 22 & Node 24
    const nodeTsMatch = resolvedScript.match(/^((?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)node(?:\s+--experimental-strip-types)?\s+(\S+\.(?:ts|tsx|mts))(?:\s+(.*))?$/);
    if (nodeTsMatch) {
      const envPrefix = nodeTsMatch[1] || '';
      const tsFile = nodeTsMatch[2];
      const extraArgs = nodeTsMatch[3] ? ` ${nodeTsMatch[3]}` : '';
      return { mode: 'process', command: `${envPrefix}tsx ${tsFile}${extraArgs}` };
    }
    return { mode: 'process', command: cmd };
  };

  if (custom) {
    return adaptKnownCommandPort(custom);
  }
  if (startScript) {
    return adaptKnownCommandPort('npm start');
  }
  for (const entry of ['server.js', 'server.mjs', 'server.cjs', 'index.js', 'app.js', 'dist/index.js', 'dist/server.js']) {
    if (fs.existsSync(path.join(runtimeDir, entry))) {
      return { mode: 'process', command: `node ${entry}` };
    }
  }
  for (const tsEntry of ['server.ts', 'src/server.ts', 'index.ts', 'src/index.ts']) {
    if (fs.existsSync(path.join(runtimeDir, tsEntry))) {
      return { mode: 'process', command: `tsx ${tsEntry}` };
    }
  }
  const fallbackStatic = resolveStaticPublishDir(runtimeDir, runtimeType);
  if (fallbackStatic) {
    return { mode: 'static', staticDir: fallbackStatic };
  }
  throw new Error('No start script or entry point found (package.json scripts.start, server.js, server.ts, or index.js).');
}

export async function runLocalBuildPipeline(opts: {
  serviceId: string;
  runtimeDir: string;
  runtimeType: string;
  buildCommand: string;
  memoryLimitMb: number;
  envMap: Record<string, string>;
  onLog: (chunk: string) => void;
}): Promise<void> {
  const { runtimeDir, runtimeType, buildCommand, memoryLimitMb, envMap, onLog } = opts;
  const buildEnv = buildSanitizedChildEnv(runtimeDir, envMap, 'build', undefined, memoryLimitMb);
  const pkg = readPackageJsonSafe(runtimeDir);

  if (runtimeType === 'dockerfile' && !pkg && !fs.existsSync(path.join(runtimeDir, 'requirements.txt'))) {
    const staticDir = resolveStaticPublishDir(runtimeDir, 'static');
    if (!staticDir) {
      throw new Error(
        'Custom Dockerfile-only projects require Docker Engine. Switch runtime to Node.js, React, Python, or Static if your project includes package.json, requirements.txt, or index.html.'
      );
    }
  }

  if (pkg && (runtimeType === 'nodejs' || runtimeType === 'react' || runtimeType === 'nextjs' || runtimeType === 'dockerfile')) {
    const hasLock = fs.existsSync(path.join(runtimeDir, 'package-lock.json'));
    const hasDeps =
      (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
      (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0);

    if (hasDeps) {
      const installCmd = hasLock
        ? 'npm ci --include=dev --no-audit --no-fund || npm install --include=dev --no-audit --no-fund || npm install --include=dev --legacy-peer-deps --no-audit --no-fund'
        : 'npm install --include=dev --no-audit --no-fund || npm install --include=dev --legacy-peer-deps --no-audit --no-fund';
      onLog(`[local-runtime] Installing Node.js dependencies (${hasLock ? 'package-lock.json' : 'package.json'})...\n`);
      const installRes = await runShellStreaming(installCmd, runtimeDir, buildEnv, onLog);
      if (installRes.code !== 0) {
        throw new Error(`Dependency installation failed (exit code ${installRes.code}). Check build logs above.`);
      }
    }

    const buildScriptText = typeof pkg.scripts?.build === 'string' ? pkg.scripts.build.trim() : '';
    const hasRunnableBuildScript =
      Boolean(buildScriptText) && !/\b(?:watch|nodemon)\b/i.test(buildScriptText);

    const effectiveBuildCmd =
      (buildCommand || '').trim() || (hasRunnableBuildScript ? 'npm run build' : '');

    if (effectiveBuildCmd) {
      onLog(`[local-runtime] Running build command: ${effectiveBuildCmd}\n`);
      const buildRes = await runShellStreaming(effectiveBuildCmd, runtimeDir, buildEnv, onLog);
      if (buildRes.code !== 0) {
        throw new Error(`Build command failed (exit code ${buildRes.code}). Check build logs above.`);
      }
    }
  } else if (runtimeType === 'python') {
    const reqPath = path.join(runtimeDir, 'requirements.txt');
    if (fs.existsSync(reqPath)) {
      onLog('[local-runtime] Creating Python virtual environment (.venv) & installing requirements.txt...\n');
      const pyCmd =
        'python3 -m venv .venv && .venv/bin/pip install --no-cache-dir -r requirements.txt';
      const pyRes = await runShellStreaming(pyCmd, runtimeDir, buildEnv, onLog);
      if (pyRes.code !== 0) {
        throw new Error(`Python dependency installation failed (exit code ${pyRes.code}).`);
      }
    }
    if ((buildCommand || '').trim()) {
      onLog(`[local-runtime] Running build command: ${buildCommand.trim()}\n`);
      const bRes = await runShellStreaming(buildCommand.trim(), runtimeDir, buildEnv, onLog);
      if (bRes.code !== 0) {
        throw new Error(`Build command failed (exit code ${bRes.code}).`);
      }
    }
  } else if ((buildCommand || '').trim()) {
    onLog(`[local-runtime] Running build command: ${buildCommand.trim()}\n`);
    const bRes = await runShellStreaming(buildCommand.trim(), runtimeDir, buildEnv, onLog);
    if (bRes.code !== 0) {
      throw new Error(`Build command failed (exit code ${bRes.code}).`);
    }
  }
}

export async function startLocalServiceProcess(opts: {
  serviceId: string;
  runtimeDir: string;
  runtimeType: string;
  startCommand: string;
  hostPort: number;
  memoryLimitMb: number;
  envMap: Record<string, string>;
}): Promise<{ pid: number; containerId: string; containerName: string; mode: 'static' | 'process' }> {
  const { serviceId, runtimeDir, runtimeType, startCommand, hostPort, memoryLimitMb, envMap } = opts;

  await stopLocalServiceProcess(serviceId);
  fs.mkdirSync(runtimeDir, { recursive: true });
  const logPath = getServiceRuntimeLogPath(serviceId);
  fs.writeFileSync(
    logPath,
    `[${new Date().toISOString()}] Starting local runtime for ${serviceId} on port ${hostPort}\n`,
    'utf8'
  );

  const plan = resolveLocalStartCommand(runtimeDir, runtimeType, startCommand, hostPort);
  const containerName = `local-${serviceId.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 42)}`;

  if (plan.mode === 'static') {
    const server = await startStaticHttpServer(plan.staticDir, hostPort, logPath);
    const pid = process.pid;
    const entry: LocalProcessEntry = {
      serviceId,
      pid,
      hostPort,
      runtimeDir,
      logPath,
      startedAt: new Date().toISOString(),
      staticServer: server,
    };
    activeProcesses.set(serviceId, entry);
    fs.writeFileSync(
      getServiceMetaPath(serviceId),
      JSON.stringify({ serviceId, runtimeType, startCommand, hostPort, pid, mode: 'static', staticDir: plan.staticDir }),
      'utf8'
    );
    return {
      pid,
      containerId: `local-static-${hostPort}`,
      containerName,
      mode: 'static',
    };
  }

  const runtimeEnv = buildSanitizedChildEnv(runtimeDir, envMap, 'runtime', hostPort, memoryLimitMb);
  appendCappedLog(logPath, `[${new Date().toISOString()}] Exec: ${plan.command}\n`);

  const child = spawn('/bin/sh', ['-c', plan.command], {
    cwd: runtimeDir,
    env: runtimeEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!child.pid) {
    throw new Error('Failed to spawn local runtime process.');
  }

  child.stdout?.on('data', (chunk) => appendCappedLog(logPath, chunk.toString()));
  child.stderr?.on('data', (chunk) => appendCappedLog(logPath, chunk.toString()));
  child.on('exit', (code, signal) => {
    appendCappedLog(
      logPath,
      `\n[${new Date().toISOString()}] Process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})\n`
    );
    const current = activeProcesses.get(serviceId);
    if (current && current.pid === child.pid) {
      activeProcesses.delete(serviceId);
      dbExecute(
        "UPDATE services SET status = CASE WHEN status = 'running' THEN 'stopped' ELSE status END, updated_at = NOW() WHERE id = $1",
        [serviceId]
      ).catch(() => {});
    }
  });
  child.unref();

  const entry: LocalProcessEntry = {
    serviceId,
    pid: child.pid,
    hostPort,
    runtimeDir,
    logPath,
    startedAt: new Date().toISOString(),
    child,
  };
  activeProcesses.set(serviceId, entry);

  fs.writeFileSync(
    getServiceMetaPath(serviceId),
    JSON.stringify({ serviceId, runtimeType, startCommand: plan.command, hostPort, pid: child.pid, mode: 'process' }),
    'utf8'
  );

  return {
    pid: child.pid,
    containerId: `pid:${child.pid}`,
    containerName,
    mode: 'process',
  };
}

export async function fetchLocalServiceLogs(
  serviceId: string,
  tail = 250
): Promise<{ ok: boolean; logs: string; error?: string }> {
  const logPath = getServiceRuntimeLogPath(serviceId);
  if (!fs.existsSync(logPath)) {
    return { ok: false, logs: '', error: 'No local runtime logs found for this service yet.' };
  }
  try {
    const content = fs.readFileSync(logPath, 'utf8');
    const lines = content.split('\n');
    const maxLines = Math.min(500, Math.max(10, tail));
    return { ok: true, logs: lines.slice(-maxLines).join('\n') };
  } catch (err: any) {
    return { ok: false, logs: '', error: err?.message || 'Unable to read runtime log file.' };
  }
}

export async function getLocalServiceStats(): Promise<ContainerStat[]> {
  const stats: ContainerStat[] = [];
  for (const [serviceId, entry] of activeProcesses.entries()) {
    if (entry.staticServer) {
      stats.push({
        containerId: `local-static-${entry.hostPort}`,
        name: `local-${serviceId}`,
        cpuPercent: '0.1%',
        memUsage: 'Embedded Static HTTP',
        memPercent: '-',
        netIO: `127.0.0.1:${entry.hostPort}`,
        blockIO: '-',
        status: 'running',
      });
      continue;
    }

    if (entry.pid > 0 && isPidAlive(entry.pid)) {
      try {
        const { stdout } = await execFileAsync('ps', ['-o', '%cpu=,rss=', '-p', String(entry.pid)], {
          timeout: 1500,
        });
        const parts = stdout.trim().split(/\s+/);
        const cpu = parts[0] ? `${parts[0]}%` : '0.0%';
        const rssKb = Number(parts[1] || 0);
        const memMb = (rssKb / 1024).toFixed(1);
        stats.push({
          containerId: `pid:${entry.pid}`,
          name: `local-${serviceId}`,
          cpuPercent: cpu,
          memUsage: `${memMb} MiB`,
          memPercent: '-',
          netIO: `127.0.0.1:${entry.hostPort}`,
          blockIO: '-',
          status: 'running',
        });
      } catch {
        stats.push({
          containerId: `pid:${entry.pid}`,
          name: `local-${serviceId}`,
          cpuPercent: '0.0%',
          memUsage: 'Active',
          memPercent: '-',
          netIO: `127.0.0.1:${entry.hostPort}`,
          blockIO: '-',
          status: 'running',
        });
      }
    }
  }
  return stats;
}

export async function loadDecryptedServiceEnvMap(serviceId: string): Promise<Record<string, string>> {
  const rows = await dbQuery<{ key: string; value_encrypted: string }>(
    'SELECT key, value_encrypted FROM env_vars WHERE service_id = $1',
    [serviceId]
  );
  const map: Record<string, string> = {};
  for (const row of rows) {
    if (VALID_ENV_KEY_RE.test(row.key)) {
      map[row.key] = decryptSecret(row.value_encrypted).replace(/\r?\n/g, '');
    }
  }
  return map;
}

export async function controlLocalService(
  serviceId: string,
  action: 'start' | 'stop' | 'restart' | 'remove',
  allocatePortFn: () => Promise<number>,
  healthCheckFn: (port: number, serviceId?: string) => Promise<{ healthy: boolean; detail: string; resolvedPort?: number }>
): Promise<{ ok: boolean; error?: string; hostPort?: number; containerId?: string; serviceUrl?: string }> {
  const runtimeDir = getServiceRuntimeDir(serviceId);

  if (action === 'stop') {
    await stopLocalServiceProcess(serviceId);
    return { ok: true };
  }

  if (action === 'remove') {
    await stopLocalServiceProcess(serviceId);
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return { ok: true };
  }

  const service = await dbQueryOne<{
    id: string;
    runtime_type: string;
    start_command: string;
    host_port: number | null;
    memory_limit_mb: number;
  }>('SELECT id, runtime_type, start_command, host_port, memory_limit_mb FROM services WHERE id = $1', [
    serviceId,
  ]);
  if (!service) return { ok: false, error: 'Service not found.' };
  if (!fs.existsSync(runtimeDir)) {
    return {
      ok: false,
      error: 'Local runtime workspace not found on disk. Click Deploy / Retry Build first.',
    };
  }

  await stopLocalServiceProcess(serviceId);

  // Reuse existing port if free, else allocate a new one
  let hostPort = Number(service.host_port || 0);
  const existingPortFree =
    hostPort > 0 &&
    (await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(hostPort, '0.0.0.0');
    }));

  if (!existingPortFree) {
    hostPort = await allocatePortFn();
  }

  const envMap = await loadDecryptedServiceEnvMap(serviceId);
  try {
    const started = await startLocalServiceProcess({
      serviceId,
      runtimeDir,
      runtimeType: service.runtime_type,
      startCommand: service.start_command,
      hostPort,
      memoryLimitMb: Number(service.memory_limit_mb) || 512,
      envMap,
    });

    const health = await healthCheckFn(hostPort, serviceId);
    if (!health.healthy) {
      await stopLocalServiceProcess(serviceId);
      return { ok: false, error: health.detail };
    }

    const activeHostPort = health.resolvedPort || hostPort;
    const serviceUrl = `/apps/${serviceId}/`;
    await dbExecute(
      `UPDATE services
       SET container_id = $1, container_name = $2, host_port = $3, service_url = $4, updated_at = NOW()
       WHERE id = $5`,
      [started.containerId, started.containerName, activeHostPort, serviceUrl, serviceId]
    );

    return { ok: true, hostPort: activeHostPort, containerId: started.containerId, serviceUrl };
  } catch (err: any) {
    await stopLocalServiceProcess(serviceId);
    return { ok: false, error: err?.message || `Failed to ${action} local service process.` };
  }
}

export async function reconcileLocalServicesOnStartup(
  allocatePortFn: () => Promise<number>,
  healthCheckFn: (port: number, serviceId?: string) => Promise<{ healthy: boolean; detail: string; resolvedPort?: number }>
): Promise<void> {
  try {
    // 1. Mark any deployments interrupted mid-build as failed cleanly
    await dbExecute(
      `UPDATE deployments
       SET status = 'failed',
           build_status = 'failed',
           error_message = COALESCE(error_message, 'Build interrupted by server restart. Click Retry Build to run again.'),
           finished_at = COALESCE(finished_at, NOW())
       WHERE status = 'building'`
    );
    await dbExecute(
      `UPDATE services
       SET status = 'failed',
           last_error = COALESCE(last_error, 'Build interrupted by server restart. Click Retry Build to run again.'),
           updated_at = NOW()
       WHERE status = 'building'`
    );

    // 2. Restart previously running local-runtime services if their workspace is still on disk
    const localRunning = await dbQuery<{ id: string; container_name: string | null }>(
      "SELECT id, container_name FROM services WHERE status = 'running' AND (container_name LIKE 'local-%' OR container_id LIKE 'pid:%' OR container_id LIKE 'local-static-%')"
    );

    for (const svc of localRunning) {
      const res = await controlLocalService(svc.id, 'start', allocatePortFn, healthCheckFn);
      if (!res.ok) {
        await dbExecute(
          "UPDATE services SET status = 'stopped', last_error = $1, updated_at = NOW() WHERE id = $2",
          [res.error || 'Local process stopped after server restart.', svc.id]
        );
      }
    }
  } catch (err) {
    console.error('[WAQAS CLOUD] Local service reconciliation error:', err);
  }
}
