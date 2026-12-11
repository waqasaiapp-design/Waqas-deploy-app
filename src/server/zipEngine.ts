import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import yauzl from 'yauzl';

export const DEFAULT_CHUNK_SIZE_BYTES = Math.max(
  1024 * 1024,
  Number(process.env.WAQAS_UPLOAD_CHUNK_SIZE_BYTES || 5 * 1024 * 1024)
);

// 0 / unset => null (no application-level file size cap; bounded only by real disk/S3 quota)
export function getConfiguredMaxZipBytes(): number | null {
  const raw = process.env.WAQAS_MAX_ZIP_BYTES?.trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'unlimited' || raw.toLowerCase() === 'none') {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export const MAX_ZIP_ENTRIES = Math.max(1000, Number(process.env.WAQAS_MAX_ZIP_ENTRIES || 100_000));
export const MAX_COMPRESSION_RATIO = Math.max(50, Number(process.env.WAQAS_MAX_COMPRESSION_RATIO || 200));
export const DISK_SAFETY_RESERVE_BYTES = Math.max(
  64 * 1024 * 1024,
  Number(process.env.WAQAS_DISK_RESERVE_BYTES || 256 * 1024 * 1024)
);

export class InsufficientStorageError extends Error {
  statusCode = 507;
  constructor(message: string) {
    super(message);
    this.name = 'InsufficientStorageError';
  }
}

export function getZipStorageBaseDir(): string {
  const configured = process.env.WAQAS_UPLOAD_DIR?.trim();
  return path.resolve(configured || path.join(process.cwd(), 'data', 'zip-workspaces'));
}

export function getZipStagingBaseDir(): string {
  const configured = process.env.WAQAS_ZIP_STAGING_DIR?.trim();
  return path.resolve(configured || path.join(process.cwd(), 'data', 'zip-staging'));
}

export function formatBytesServer(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}

export function getStorageCapacityInfo(targetPath = getZipStorageBaseDir()): {
  totalDiskBytes: number | null;
  freeDiskBytes: number | null;
  usableDiskBytes: number | null;
  reserveBytes: number;
} {
  try {
    fs.mkdirSync(targetPath, { recursive: true });
    const stats = fs.statfsSync(targetPath);
    const totalDiskBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeDiskBytes = Number(stats.bavail) * Number(stats.bsize);
    const usableDiskBytes = Math.max(0, freeDiskBytes - DISK_SAFETY_RESERVE_BYTES);
    return {
      totalDiskBytes,
      freeDiskBytes,
      usableDiskBytes,
      reserveBytes: DISK_SAFETY_RESERVE_BYTES,
    };
  } catch {
    return {
      totalDiskBytes: null,
      freeDiskBytes: null,
      usableDiskBytes: null,
      reserveBytes: DISK_SAFETY_RESERVE_BYTES,
    };
  }
}

export function assertDiskSpaceAvailable(requiredBytes: number, contextLabel: string, targetPath?: string): void {
  if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) return;
  const info = getStorageCapacityInfo(targetPath || getZipStorageBaseDir());
  if (info.usableDiskBytes !== null && requiredBytes > info.usableDiskBytes) {
    throw new InsufficientStorageError(
      `Insufficient server storage for ${contextLabel}: needs ${formatBytesServer(requiredBytes)}, but only ${formatBytesServer(info.usableDiskBytes)} is safely available (${formatBytesServer(info.reserveBytes)} reserved for host stability).`
    );
  }
}

export interface ZipExtractionResult {
  archiveSha256: string;
  archiveSizeBytes: number;
  storageZipPath: string;
  extractedDir: string;
  rootSubdir: string;
  fileCount: number;
  uncompressedSizeBytes: number;
}

export interface ZipProjectInspection {
  rootSubdir: string;
  detectedFramework: string;
  runtimeType: 'nodejs' | 'react' | 'nextjs' | 'python' | 'static' | 'dockerfile';
  detectedFiles: string[];
  hasPackageJson: boolean;
  hasPackageLock: boolean;
  hasRequirementsTxt: boolean;
  hasDockerfile: boolean;
  suggestedBuildCommand: string;
  suggestedStartCommand: string;
  suggestedPort: number;
  instructions: string[];
  subdirectories: string[];
}

function isSafeArchiveEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  const normalized = entryName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  const parts = normalized.split('/');
  if (parts.some((seg) => seg === '..')) return false;
  return true;
}

export function resolveSubdirWithin(baseDir: string, subdir: string): string {
  const resolvedBase = path.resolve(baseDir);
  const cleaned = subdir
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return resolvedBase;
  if (!isSafeArchiveEntryPath(cleaned)) {
    throw new Error('Invalid root directory path.');
  }
  const target = path.resolve(resolvedBase, cleaned);
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    throw new Error('Root directory escapes extracted archive workspace.');
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`Root directory "${cleaned}" does not exist inside the extracted archive.`);
  }
  return target;
}

function verifyZipMagicHeader(zipFilePath: string): void {
  const fd = fs.openSync(zipFilePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead < 4) {
      throw new Error('Uploaded file is empty or too small to be a valid ZIP archive.');
    }
    const valid =
      (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04) ||
      (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x05 && header[3] === 0x06) ||
      (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x07 && header[3] === 0x08);
    if (!valid) {
      throw new Error('Invalid archive format. Please upload a valid .zip file.');
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
    rs.on('error', reject);
  });
}

function auditZipArchive(zipFilePath: string): Promise<{
  fileCount: number;
  declaredUncompressedTotal: number;
}> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipFilePath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        return reject(new Error('Corrupted ZIP archive: unable to parse central directory.'));
      }

      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      let entryCount = 0;
      let fileCount = 0;
      let declaredUncompressedTotal = 0;

      zipfile.on('error', (err) => fail(new Error(`Corrupted ZIP archive: ${err.message}`)));

      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          return fail(new Error(`ZIP archive contains too many entries (${entryCount} > ${MAX_ZIP_ENTRIES}).`));
        }

        const rawName = entry.fileName;
        if (!isSafeArchiveEntryPath(rawName)) {
          return fail(new Error(`Unsafe file path detected in ZIP archive: "${rawName}"`));
        }

        const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixMode === 0o120000) {
          return fail(new Error(`Symbolic links are not permitted in uploaded ZIP archives ("${rawName}").`));
        }

        const isDir = rawName.endsWith('/');
        if (!isDir) {
          fileCount++;
          const size = Math.max(0, Number(entry.uncompressedSize || 0));
          const compressedSize = Math.max(1, Number(entry.compressedSize || 1));
          declaredUncompressedTotal += size;

          if (size > 10 * 1024 * 1024 && size / compressedSize > MAX_COMPRESSION_RATIO) {
            return fail(
              new Error(
                `Suspicious compression ratio (${Math.round(size / compressedSize)}:1) detected on "${rawName}" (ZIP bomb protection).`
              )
            );
          }
        }

        zipfile.readEntry();
      });

      zipfile.on('end', () => {
        if (settled) return;
        settled = true;
        if (fileCount === 0) {
          return reject(new Error('ZIP archive contains no files.'));
        }
        try {
          assertDiskSpaceAvailable(declaredUncompressedTotal, 'extracting ZIP archive', getZipStorageBaseDir());
        } catch (capErr: any) {
          return reject(capErr);
        }
        resolve({ fileCount, declaredUncompressedTotal });
      });

      zipfile.readEntry();
    });
  });
}

function streamExtractZipArchive(
  zipFilePath: string,
  extractedDir: string,
  declaredUncompressedTotal: number
): Promise<{ actualUncompressedBytes: number }> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipFilePath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        return reject(new Error('Unable to open ZIP archive for streaming extraction.'));
      }

      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      const maxRuntimeBytes = Math.max(declaredUncompressedTotal + 10 * 1024 * 1024, declaredUncompressedTotal * 1.15);
      let actualUncompressedBytes = 0;

      zipfile.on('error', (err) => fail(new Error(`Extraction failed: ${err.message}`)));

      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (settled) return;
        const normalizedRel = entry.fileName.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!normalizedRel || normalizedRel.startsWith('__MACOSX/')) {
          zipfile.readEntry();
          return;
        }

        const destPath = path.resolve(extractedDir, normalizedRel);
        if (destPath !== extractedDir && !destPath.startsWith(extractedDir + path.sep)) {
          return fail(new Error(`Blocked path traversal attempt on "${entry.fileName}"`));
        }

        if (normalizedRel.endsWith('/')) {
          try {
            fs.mkdirSync(destPath, { recursive: true });
          } catch (dirErr: any) {
            return fail(dirErr instanceof Error ? dirErr : new Error(String(dirErr)));
          }
          zipfile.readEntry();
          return;
        }

        try {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
        } catch (dirErr: any) {
          return fail(dirErr instanceof Error ? dirErr : new Error(String(dirErr)));
        }

        zipfile.openReadStream(entry, async (streamErr, readStream) => {
          if (settled) return;
          if (streamErr || !readStream) {
            return fail(new Error(streamErr?.message || `Failed reading ZIP entry "${entry.fileName}".`));
          }

          let entryActualBytes = 0;
          const entryGuard = new Transform({
            transform(chunk: Buffer, _enc, cb) {
              entryActualBytes += chunk.length;
              actualUncompressedBytes += chunk.length;
              if (
                actualUncompressedBytes > maxRuntimeBytes &&
                entryActualBytes > Math.max(1024 * 1024, Number(entry.uncompressedSize || 0) * 1.2)
              ) {
                cb(new Error(`Archive decompression size mismatched central directory headers on "${entry.fileName}".`));
                return;
              }
              cb(null, chunk);
            },
          });

          try {
            await pipeline(readStream, entryGuard, fs.createWriteStream(destPath, { mode: 0o644 }));
            if (!settled) zipfile.readEntry();
          } catch (pipeErr: any) {
            fail(pipeErr instanceof Error ? pipeErr : new Error(String(pipeErr)));
          }
        });
      });

      zipfile.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ actualUncompressedBytes });
      });

      zipfile.readEntry();
    });
  });
}

export async function validateAndExtractZipFile(opts: {
  zipFilePath: string;
  userId: string;
  uploadId: string;
  precomputedSha256?: string;
  storageLocationLabel?: string;
  removeSourceZipAfterExtract?: boolean;
}): Promise<ZipExtractionResult> {
  const { zipFilePath, userId, uploadId } = opts;

  if (!fs.existsSync(zipFilePath)) {
    throw new Error('ZIP archive file is missing on disk.');
  }
  const stat = fs.statSync(zipFilePath);
  const configuredMax = getConfiguredMaxZipBytes();
  if (configuredMax !== null && stat.size > configuredMax) {
    throw new Error(
      `ZIP file (${formatBytesServer(stat.size)}) exceeds the configured limit of ${formatBytesServer(configuredMax)}.`
    );
  }
  if (stat.size < 22) {
    throw new Error('Uploaded file is empty or too small to be a valid ZIP archive.');
  }

  verifyZipMagicHeader(zipFilePath);

  const { fileCount, declaredUncompressedTotal } = await auditZipArchive(zipFilePath);

  const baseDir = getZipStorageBaseDir();
  const safeUserDir = userId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeUploadDir = uploadId.replace(/[^A-Za-z0-9_-]/g, '');
  const workspaceDir = path.resolve(baseDir, safeUserDir, safeUploadDir);
  if (!workspaceDir.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid workspace storage path.');
  }

  const extractedDir = path.join(workspaceDir, 'source');
  const workspaceZipPath = path.join(workspaceDir, 'archive.zip');
  fs.mkdirSync(extractedDir, { recursive: true });

  const archiveSha256 = opts.precomputedSha256 || (await computeFileSha256(zipFilePath));

  let actualUncompressedBytes = 0;
  try {
    const result = await streamExtractZipArchive(zipFilePath, extractedDir, declaredUncompressedTotal);
    actualUncompressedBytes = result.actualUncompressedBytes;

    if (opts.removeSourceZipAfterExtract !== false) {
      try {
        fs.unlinkSync(zipFilePath);
      } catch {
        // ignore
      }
    } else if (path.resolve(zipFilePath) !== path.resolve(workspaceZipPath)) {
      try {
        fs.renameSync(zipFilePath, workspaceZipPath);
      } catch {
        fs.copyFileSync(zipFilePath, workspaceZipPath);
        fs.unlinkSync(zipFilePath);
      }
    }
  } catch (err) {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    throw err;
  }

  const rootSubdir = detectProjectRoot(extractedDir);

  const storageZipPath =
    opts.storageLocationLabel ||
    (opts.removeSourceZipAfterExtract !== false ? 'cleaned-after-extraction' : workspaceZipPath);

  return {
    archiveSha256,
    archiveSizeBytes: stat.size,
    storageZipPath,
    extractedDir,
    rootSubdir,
    fileCount,
    uncompressedSizeBytes: actualUncompressedBytes,
  };
}

/**
 * Verifies all parts exist and match expectedTotalBytes, then sequentially copies them into destFilePath
 * via explicit file descriptor I/O. When unlinkPartsAfterAppend=true, removes each chunk right after copying
 * so peak temporary disk usage stays 1x archive size instead of 2x.
 */
export async function assembleChunksToFile(opts: {
  partsDir: string;
  totalParts: number;
  expectedTotalBytes: number;
  destFilePath: string;
  unlinkPartsAfterAppend?: boolean;
}): Promise<{ bytesWritten: number; sha256: string }> {
  let stagedTotal = 0;
  for (let partNo = 1; partNo <= opts.totalParts; partNo++) {
    const partPath = path.join(opts.partsDir, `part_${partNo}.bin`);
    if (!fs.existsSync(partPath)) {
      throw new Error(`Missing chunk #${partNo} of ${opts.totalParts}. Please resume the upload.`);
    }
    stagedTotal += fs.statSync(partPath).size;
  }
  if (stagedTotal !== opts.expectedTotalBytes) {
    throw new Error(
      `Archive integrity check failed before assembly: expected ${opts.expectedTotalBytes} bytes across ${opts.totalParts} parts, found ${stagedTotal} bytes.`
    );
  }

  fs.mkdirSync(path.dirname(opts.destFilePath), { recursive: true });
  const hash = crypto.createHash('sha256');
  let bytesWritten = 0;
  const copyBuf = Buffer.allocUnsafe(1024 * 1024);

  const outHandle = await fs.promises.open(opts.destFilePath, 'w', 0o600);
  try {
    for (let partNo = 1; partNo <= opts.totalParts; partNo++) {
      const partPath = path.join(opts.partsDir, `part_${partNo}.bin`);
      const inHandle = await fs.promises.open(partPath, 'r');
      try {
        while (true) {
          const { bytesRead } = await inHandle.read(copyBuf, 0, copyBuf.length, null);
          if (bytesRead === 0) break;
          const slice = copyBuf.subarray(0, bytesRead);
          hash.update(slice);
          let written = 0;
          while (written < bytesRead) {
            const res = await outHandle.write(slice, written, bytesRead - written, null);
            written += res.bytesWritten;
          }
          bytesWritten += bytesRead;
        }
      } finally {
        await inHandle.close();
      }
      if (opts.unlinkPartsAfterAppend) {
        try {
          fs.unlinkSync(partPath);
        } catch {
          // ignore
        }
      }
    }
  } finally {
    await outHandle.close();
  }

  return {
    bytesWritten,
    sha256: hash.digest('hex'),
  };
}

export function listCandidateSubdirectories(extractedDir: string): string[] {
  const candidates = new Set<string>(['']);
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 2) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === '__MACOSX' ||
        entry.name === 'dist' ||
        entry.name === 'build' ||
        entry.name === '.next'
      ) {
        continue;
      }
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      candidates.add(nextRel);
      walk(path.join(dir, entry.name), nextRel, depth + 1);
    }
  };
  walk(extractedDir, '', 0);
  return Array.from(candidates);
}

const PROJECT_MARKERS = [
  'package.json',
  'Dockerfile',
  'requirements.txt',
  'pyproject.toml',
  'go.mod',
  'pom.xml',
  'Gemfile',
  'composer.json',
  'index.html',
];
const IGNORED_ENTRIES = new Set(['__MACOSX', '.DS_Store', 'Thumbs.db']);

/** Finds the folder that actually holds the app (handles zips wrapped in one or more folders). */
export function detectProjectRoot(extractedDir: string): string {
  let current = '';
  for (let depth = 0; depth < 4; depth++) {
    const dir = current ? path.join(extractedDir, current) : extractedDir;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !IGNORED_ENTRIES.has(e.name));
    if (entries.some((e) => e.isFile() && PROJECT_MARKERS.includes(e.name))) return current;
    const dirs = entries.filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'));
    if (dirs.length === 1 && entries.every((e) => e.isDirectory() || e.name.startsWith('.'))) {
      current = current ? path.join(current, dirs[0].name) : dirs[0].name;
      continue;
    }
    // Several folders: pick the single one holding a project marker, if unambiguous.
    const candidates = dirs.filter((d) => {
      try {
        return fs
          .readdirSync(path.join(dir, d.name), { withFileTypes: true })
          .some((e) => e.isFile() && PROJECT_MARKERS.includes(e.name));
      } catch {
        return false;
      }
    });
    if (candidates.length === 1) return current ? path.join(current, candidates[0].name) : candidates[0].name;
    return current;
  }
  return current;
}

export function inspectExtractedDirectory(extractedDir: string, rootSubdir = ''): ZipProjectInspection {
  const targetDir = resolveSubdirWithin(extractedDir, rootSubdir);
  const subdirectories = listCandidateSubdirectories(extractedDir);

  const rootItems = fs.readdirSync(targetDir, { withFileTypes: true });
  const fileNames = rootItems.filter((i) => i.isFile()).map((i) => i.name);
  const lowerSet = new Set(fileNames.map((f) => f.toLowerCase()));

  const interestingConfigs = [
    'package.json',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'Dockerfile',
    'requirements.txt',
    'pyproject.toml',
    'next.config.js',
    'next.config.mjs',
    'next.config.ts',
    'vite.config.ts',
    'vite.config.js',
    'tsconfig.json',
    'index.html',
  ];

  const detectedFiles = fileNames.filter((name) =>
    interestingConfigs.some((cfg) => cfg.toLowerCase() === name.toLowerCase())
  );

  const hasPackageJson = lowerSet.has('package.json');
  const hasPackageLock = lowerSet.has('package-lock.json');
  const hasRequirementsTxt = lowerSet.has('requirements.txt') || lowerSet.has('pyproject.toml');
  const hasDockerfile = lowerSet.has('dockerfile');
  const hasIndexHtml = lowerSet.has('index.html');

  let runtimeType: ZipProjectInspection['runtimeType'] = 'nodejs';
  let detectedFramework = 'Node.js';
  let suggestedBuildCommand = '';
  let suggestedStartCommand = '';
  let suggestedPort = 3000;
  const instructions: string[] = [];

  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const scripts = pkg.scripts || {};

      if (deps.next) {
        runtimeType = 'nextjs';
        detectedFramework = 'Next.js';
        suggestedBuildCommand = scripts.build ? 'npm run build' : 'npx next build';
        suggestedStartCommand = scripts.start ? 'npm start' : 'npx next start -p $PORT';
        suggestedPort = 3000;
        instructions.push('Next.js detected. WAQAS CLOUD will install dependencies, run the production build, and start the Next.js server.');
      } else if (deps.express || deps.fastify || deps.koa || scripts.start?.includes('server') || scripts.start?.includes('tsx')) {
        runtimeType = 'nodejs';
        detectedFramework = deps.vite || deps.react ? 'Full-Stack Node.js + React' : 'Node.js';
        suggestedBuildCommand = scripts.build ? 'npm run build' : '';
        suggestedStartCommand = scripts.start ? 'npm start' : 'node server.js';
        suggestedPort = 3000;
        instructions.push('Ensure your Node.js server binds to 0.0.0.0 and reads process.env.PORT.');
      } else if (deps.vite || deps['react-scripts'] || deps.react) {
        runtimeType = 'react';
        detectedFramework = deps.vite ? 'React (Vite)' : deps['react-scripts'] ? 'React (Create React App)' : 'React';
        suggestedBuildCommand = scripts.build ? 'npm run build' : 'npx vite build';
        suggestedStartCommand = '';
        suggestedPort = 80;
        instructions.push('Frontend SPA detected. WAQAS CLOUD builds static assets and serves them with Nginx inside an isolated container.');
      } else {
        runtimeType = 'nodejs';
        detectedFramework = 'Node.js';
        suggestedBuildCommand = scripts.build ? 'npm run build' : '';
        suggestedStartCommand = scripts.start ? 'npm start' : 'node index.js';
        suggestedPort = 3000;
        instructions.push('Make sure package.json has a valid "start" script or adjust the Start Command below.');
      }
    } catch {
      instructions.push('package.json was found, but could not be parsed cleanly. Verify build and start commands manually.');
    }
  } else if (hasDockerfile) {
    runtimeType = 'dockerfile';
    detectedFramework = 'Dockerfile';
    suggestedPort = 3000;
    instructions.push('Custom Dockerfile detected. Set the container port to match EXPOSE in your Dockerfile.');
  } else if (hasRequirementsTxt) {
    runtimeType = 'python';
    detectedFramework = 'Python';
    suggestedBuildCommand = lowerSet.has('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install .';
    let reqContent = '';
    if (lowerSet.has('requirements.txt')) {
      reqContent = fs.readFileSync(path.join(targetDir, 'requirements.txt'), 'utf8').toLowerCase();
    }
    if (reqContent.includes('uvicorn') || reqContent.includes('fastapi')) {
      detectedFramework = 'Python (FastAPI / Uvicorn)';
      suggestedStartCommand = 'uvicorn main:app --host 0.0.0.0 --port 8000';
    } else if (reqContent.includes('gunicorn') || reqContent.includes('flask')) {
      detectedFramework = 'Python (Flask / Gunicorn)';
      suggestedStartCommand = reqContent.includes('gunicorn')
        ? 'gunicorn app:app --bind 0.0.0.0:8000'
        : 'python app.py';
    } else if (reqContent.includes('django')) {
      detectedFramework = 'Python (Django)';
      suggestedStartCommand = 'python manage.py runserver 0.0.0.0:8000';
    } else {
      suggestedStartCommand = 'python app.py';
    }
    suggestedPort = 8000;
    instructions.push('Python project detected. Adjust the Start Command module path (e.g. main:app or app:app) if needed.');
  } else if (hasIndexHtml) {
    runtimeType = 'static';
    detectedFramework = 'HTML / CSS / JavaScript';
    suggestedBuildCommand = '';
    suggestedStartCommand = '';
    suggestedPort = 80;
    instructions.push('Static HTML/CSS/JS project detected. Served via isolated Nginx container on port 80.');
  } else {
    runtimeType = 'static';
    detectedFramework = 'Static Files';
    suggestedPort = 80;
    instructions.push(
      'No package.json, Dockerfile, or requirements.txt found in this root directory. Check if your app sits inside a subfolder and change Root Directory above.'
    );
  }

  if (hasDockerfile && runtimeType !== 'dockerfile') {
    instructions.push('Note: A Dockerfile is also present in this directory. Switch Runtime to "Dockerfile" if you prefer using it directly.');
  }

  return {
    rootSubdir,
    detectedFramework,
    runtimeType,
    detectedFiles,
    hasPackageJson,
    hasPackageLock,
    hasRequirementsTxt,
    hasDockerfile,
    suggestedBuildCommand,
    suggestedStartCommand,
    suggestedPort,
    instructions,
    subdirectories,
  };
}
