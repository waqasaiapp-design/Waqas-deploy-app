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
  hasIndexHtml: boolean;
  frontendDetected: boolean;
  backendDetected: boolean;
  projectStructureValid: boolean;
  validationErrors: string[];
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

  const rootSubdir = detectBestProjectRoot(extractedDir);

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

function scoreProjectDirectory(dirPath: string): number {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase()));
  let score = 0;
  if (files.has('package.json')) score += 100;
  if (files.has('dockerfile')) score += 80;
  if (files.has('requirements.txt') || files.has('pyproject.toml')) score += 75;
  if (files.has('index.html')) score += 50;
  if (
    files.has('server.js') ||
    files.has('server.ts') ||
    files.has('index.js') ||
    files.has('app.py') ||
    files.has('main.py') ||
    files.has('vite.config.ts') ||
    files.has('vite.config.js') ||
    files.has('next.config.js') ||
    files.has('next.config.mjs') ||
    files.has('next.config.ts')
  ) {
    score += 15;
  }
  return score;
}

export function detectBestProjectRoot(extractedDir: string): string {
  // 1. If the archive root itself contains recognizable project markers, use root
  if (scoreProjectDirectory(extractedDir) >= 50) {
    return '';
  }

  // 2. Scan depth 1..2 candidate folders for actual application root
  const candidates = listCandidateSubdirectories(extractedDir).filter((rel) => rel !== '');
  let bestRel = '';
  let bestRank = -1;

  for (const rel of candidates) {
    const abs = path.resolve(extractedDir, rel);
    const score = scoreProjectDirectory(abs);
    if (score < 50) continue;
    const depth = rel.split('/').length;
    const lower = rel.toLowerCase();
    // Prefer shallower depth and primary app/server/frontend directories over docs/examples
    const penalty = /(^|\/)(docs|examples?|samples?|tests?|__tests__|e2e)(\/|$)/.test(lower) ? 40 : 0;
    const rank = score - depth * 12 - penalty;
    if (rank > bestRank) {
      bestRank = rank;
      bestRel = rel;
    }
  }

  if (bestRel) return bestRel;

  // 3. Fallback: single non-junk top directory
  try {
    const topEntries = fs
      .readdirSync(extractedDir, { withFileTypes: true })
      .filter((d) => d.name !== '__MACOSX' && d.name !== '.DS_Store');
    if (topEntries.length === 1 && topEntries[0].isDirectory()) {
      return topEntries[0].name;
    }
  } catch {
    // ignore
  }
  return '';
}

export function inspectExtractedDirectory(extractedDir: string, rootSubdir = ''): ZipProjectInspection {
  const targetDir = resolveSubdirWithin(extractedDir, rootSubdir);
  const subdirectories = listCandidateSubdirectories(extractedDir);

  const rootItems = fs.readdirSync(targetDir, { withFileTypes: true });
  const fileNames = rootItems.filter((i) => i.isFile()).map((i) => i.name);
  const dirNames = new Set(rootItems.filter((i) => i.isDirectory()).map((i) => i.name.toLowerCase()));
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
    'server.js',
    'server.ts',
    'app.py',
    'main.py',
  ];

  const detectedFiles = fileNames.filter((name) =>
    interestingConfigs.some((cfg) => cfg.toLowerCase() === name.toLowerCase())
  );

  const hasPackageJson = lowerSet.has('package.json');
  const hasPackageLock = lowerSet.has('package-lock.json');
  const hasRequirementsTxt = lowerSet.has('requirements.txt') || lowerSet.has('pyproject.toml');
  const hasDockerfile = lowerSet.has('dockerfile');
  const hasIndexHtml =
    lowerSet.has('index.html') ||
    fs.existsSync(path.join(targetDir, 'dist', 'index.html')) ||
    fs.existsSync(path.join(targetDir, 'build', 'index.html'));

  let frontendDetected = false;
  let backendDetected = false;
  let projectStructureValid = true;
  const validationErrors: string[] = [];

  for (const sub of ['frontend', 'client', 'web', 'ui']) {
    if (dirNames.has(sub)) {
      const subDir = path.join(targetDir, sub);
      if (
        fs.existsSync(path.join(subDir, 'package.json')) ||
        fs.existsSync(path.join(subDir, 'index.html'))
      ) {
        frontendDetected = true;
      }
    }
  }
  for (const sub of ['backend', 'server', 'api']) {
    if (dirNames.has(sub)) {
      const subDir = path.join(targetDir, sub);
      if (
        fs.existsSync(path.join(subDir, 'package.json')) ||
        fs.existsSync(path.join(subDir, 'requirements.txt'))
      ) {
        backendDetected = true;
      }
    }
  }

  let runtimeType: ZipProjectInspection['runtimeType'] = 'nodejs';
  let detectedFramework = 'Node.js';
  let suggestedBuildCommand = '';
  let suggestedStartCommand = '';
  let suggestedPort = 3000;
  const instructions: string[] = [];

  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        throw new Error('package.json root value must be a JSON object.');
      }
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const scripts = pkg.scripts || {};

      const hasNodeEntryFile = [
        'server.js',
        'server.mjs',
        'server.cjs',
        'index.js',
        'app.js',
        'main.js',
        'server.ts',
        'src/server.ts',
        'index.ts',
        'src/index.ts',
        'dist/index.js',
        'dist/server.js',
      ].some((rel) => fs.existsSync(path.join(targetDir, rel)));

      const hasFrontendDeps = Boolean(
        deps.vite || deps.react || deps['react-dom'] || deps.next || deps.vue || deps['@angular/core'] || deps.svelte
      );
      const hasBackendDeps = Boolean(
        deps.express ||
          deps.fastify ||
          deps.koa ||
          deps.hono ||
          deps['@nestjs/core'] ||
          scripts.start?.includes('server') ||
          scripts.start?.includes('tsx') ||
          lowerSet.has('server.js') ||
          lowerSet.has('server.ts')
      );

      if (hasFrontendDeps) frontendDetected = true;
      if (hasBackendDeps) backendDetected = true;

      if (deps.next) {
        runtimeType = 'nextjs';
        detectedFramework = 'Next.js';
        suggestedBuildCommand = scripts.build ? 'npm run build' : 'npx next build';
        suggestedStartCommand = scripts.start ? 'npm start' : 'npx next start -p $PORT';
        suggestedPort = 3000;
        instructions.push('Next.js detected. WAQAS CLOUD will install dependencies, run the production build, and start the Next.js server.');
      } else if (hasBackendDeps) {
        runtimeType = 'nodejs';
        backendDetected = true;
        detectedFramework = deps.vite || deps.react ? 'Full-Stack Node.js + React' : 'Node.js';
        suggestedBuildCommand = scripts.build ? 'npm run build' : '';
        if (scripts.start) {
          suggestedStartCommand = 'npm start';
        } else {
          const detectedEntry = ['server.js', 'server.ts', 'index.js', 'app.js', 'src/server.ts', 'src/index.ts'].find(
            (rel) => fs.existsSync(path.join(targetDir, rel))
          );
          suggestedStartCommand = detectedEntry
            ? detectedEntry.endsWith('.ts')
              ? `tsx ${detectedEntry}`
              : `node ${detectedEntry}`
            : '';
        }
        suggestedPort = 3000;
        instructions.push('Ensure your Node.js server binds to 0.0.0.0 and reads process.env.PORT.');
      } else if (deps.vite || deps['react-scripts'] || deps.react || deps.vue || deps.svelte) {
        runtimeType = 'react';
        frontendDetected = true;
        detectedFramework = deps.vite ? 'React (Vite)' : deps['react-scripts'] ? 'React (Create React App)' : 'React / Frontend SPA';
        suggestedBuildCommand = scripts.build ? 'npm run build' : 'npx vite build';
        suggestedStartCommand = '';
        suggestedPort = 80;
        instructions.push('Frontend SPA detected. WAQAS CLOUD builds static assets and serves them with isolated static HTTP routing.');
      } else {
        runtimeType = 'nodejs';
        backendDetected = hasNodeEntryFile;
        detectedFramework = 'Node.js';
        suggestedBuildCommand = scripts.build ? 'npm run build' : '';
        if (scripts.start) {
          suggestedStartCommand = 'npm start';
        } else {
          const detectedEntry = ['server.js', 'server.ts', 'index.js', 'app.js', 'main.js', 'src/server.ts', 'src/index.ts'].find(
            (rel) => fs.existsSync(path.join(targetDir, rel))
          );
          suggestedStartCommand = detectedEntry
            ? detectedEntry.endsWith('.ts')
              ? `tsx ${detectedEntry}`
              : `node ${detectedEntry}`
            : '';
        }
        suggestedPort = 3000;
        if (!suggestedStartCommand && !hasIndexHtml) {
          projectStructureValid = false;
          validationErrors.push(
            'package.json has no "start" script and no server entrypoint (server.js, server.ts, index.js, or index.html) was found. Enter a Start Command or pick another Root Directory.'
          );
        } else {
          instructions.push('Make sure package.json has a valid "start" script or adjust the Start Command below.');
        }
      }
    } catch (err: any) {
      projectStructureValid = false;
      validationErrors.push(
        `package.json is invalid or unreadable (${err?.message || 'JSON parse error'}). Fix package.json syntax before deploying.`
      );
      instructions.push('package.json was found, but could not be parsed cleanly. Fix package.json or select another Root Directory.');
    }
  } else if (hasDockerfile) {
    runtimeType = 'dockerfile';
    detectedFramework = 'Dockerfile';
    backendDetected = true;
    suggestedPort = 3000;
    instructions.push('Custom Dockerfile detected. Set the container port to match EXPOSE in your Dockerfile.');
  } else if (hasRequirementsTxt) {
    runtimeType = 'python';
    detectedFramework = 'Python';
    backendDetected = true;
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
      suggestedStartCommand = lowerSet.has('main.py') ? 'python3 main.py' : 'python3 app.py';
    }
    suggestedPort = 8000;
    instructions.push('Python project detected. Adjust the Start Command module path (e.g. main:app or app:app) if needed.');
  } else if (hasIndexHtml) {
    runtimeType = 'static';
    frontendDetected = true;
    detectedFramework = 'HTML / CSS / JavaScript';
    suggestedBuildCommand = '';
    suggestedStartCommand = '';
    suggestedPort = 80;
    instructions.push('Static HTML/CSS/JS project detected. Served via isolated HTTP server.');
  } else {
    runtimeType = 'static';
    detectedFramework = 'Unrecognized / Missing Entrypoint';
    suggestedPort = 80;
    projectStructureValid = false;
    const altRoots = subdirectories
      .filter((s) => s !== '' && s !== rootSubdir && scoreProjectDirectory(path.resolve(extractedDir, s)) >= 50)
      .slice(0, 4);
    if (altRoots.length > 0) {
      validationErrors.push(
        `No package.json, Dockerfile, requirements.txt, or index.html found in "${rootSubdir || '/'}". Try selecting one of these detected folders in Root Directory: ${altRoots.map((r) => `./${r}`).join(', ')}.`
      );
    } else {
      validationErrors.push(
        'Missing project files: no package.json, index.html, requirements.txt, or Dockerfile was found in this archive directory.'
      );
    }
    instructions.push(
      'No package.json, Dockerfile, requirements.txt, or index.html found in this root directory. Switch Root Directory above if your app sits in a subfolder.'
    );
  }

  if (frontendDetected && backendDetected && detectedFiles.length > 0) {
    instructions.push('Both frontend and backend project components were identified in this workspace.');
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
    hasIndexHtml,
    frontendDetected,
    backendDetected,
    projectStructureValid,
    validationErrors,
    suggestedBuildCommand,
    suggestedStartCommand,
    suggestedPort,
    instructions,
    subdirectories,
  };
}
