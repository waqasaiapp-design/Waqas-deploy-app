import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { NextFunction, Request, Response, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { encryptSecret, generateId } from '../crypto.ts';
import { dbExecute, dbQuery, dbQueryOne } from '../db.ts';
import { checkDocker } from '../infraProbe.ts';
import { AuthRequest, recordAuditLog, requireAuth, requireWriteRole } from '../middleware.ts';
import {
  abortS3MultipartUpload,
  completeS3MultipartUpload,
  createS3MultipartUpload,
  deleteS3Object,
  getObjectStorageConfig,
  getPresignedPartUploadUrl,
  listUploadedS3Parts,
  streamS3ObjectToFile,
} from '../objectStorage.ts';
import { enqueueDeployment } from '../queue.ts';
import {
  assembleChunksToFile,
  assertDiskSpaceAvailable,
  DEFAULT_CHUNK_SIZE_BYTES,
  formatBytesServer,
  getConfiguredMaxZipBytes,
  getStorageCapacityInfo,
  getZipStagingBaseDir,
  inspectExtractedDirectory,
  InsufficientStorageError,
  resolveSubdirWithin,
  validateAndExtractZipFile,
} from '../zipEngine.ts';

const router = Router();
router.use(requireAuth);

const INCOMPLETE_UPLOAD_TTL_HOURS = Math.max(
  1,
  Number(process.env.WAQAS_INCOMPLETE_UPLOAD_TTL_HOURS || 24)
);

function getConfiguredMulterUpload() {
  const configuredMax = getConfiguredMaxZipBytes();
  return multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        const tmpDir = path.join(getZipStagingBaseDir(), 'direct');
        fs.mkdirSync(tmpDir, { recursive: true });
        cb(null, tmpDir);
      },
      filename: (_req, file, cb) => {
        const safe = path.basename(file.originalname || 'archive.zip').replace(/[^A-Za-z0-9._-]/g, '_');
        cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safe}`);
      },
    }),
    limits: configuredMax ? { fileSize: configuredMax, files: 1 } : { files: 1 },
  });
}

function handleZipUploadMiddleware(req: Request, res: Response, next: NextFunction) {
  const uploader = getConfiguredMulterUpload();
  uploader.single('archive')(req, res, (err: any) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        const configuredMax = getConfiguredMaxZipBytes();
        return res.status(413).json({
          error: `ZIP file exceeds the operator-configured ${configuredMax ? formatBytesServer(configuredMax) : ''} upload limit. Use resumable multipart upload or unset WAQAS_MAX_ZIP_BYTES.`,
        });
      }
      return res.status(400).json({ error: `Upload rejected: ${err.message}` });
    }
    if (err) {
      return res.status(400).json({ error: err?.message || 'Failed to read uploaded file.' });
    }
    next();
  });
}

function sanitizeUploadRecord(row: Record<string, any>) {
  let detectedFiles: string[] = [];
  try {
    detectedFiles = JSON.parse(row.detected_files_json || '[]');
  } catch {
    detectedFiles = [];
  }
  return {
    id: row.id,
    user_id: row.user_id,
    original_filename: row.original_filename,
    archive_size_bytes: Number(row.archive_size_bytes || 0),
    archive_sha256: row.archive_sha256,
    root_subdir: row.root_subdir || '',
    file_count: Number(row.file_count || 0),
    uncompressed_size_bytes: Number(row.uncompressed_size_bytes || 0),
    detected_framework: row.detected_framework || 'Unknown',
    detected_runtime: row.detected_runtime || 'nodejs',
    detected_files: detectedFiles,
    suggested_build_command: row.suggested_build_command || '',
    suggested_start_command: row.suggested_start_command || '',
    suggested_port: Number(row.suggested_port || 3000),
    storage_mode: row.storage_mode || 'local_chunked',
    s3_bucket: row.s3_bucket || null,
    s3_key: row.s3_key || null,
    status: row.status,
    error_message: row.error_message || null,
    service_id: row.service_id || null,
    created_at: row.created_at,
  };
}

function sanitizeUploadSession(row: Record<string, any>, uploadedParts: number[] = [], uploadedBytes = 0) {
  return {
    id: row.id,
    user_id: row.user_id,
    original_filename: row.original_filename,
    total_size_bytes: Number(row.total_size_bytes || 0),
    chunk_size_bytes: Number(row.chunk_size_bytes || DEFAULT_CHUNK_SIZE_BYTES),
    total_parts: Number(row.total_parts || 0),
    storage_mode: row.storage_mode as 's3_multipart' | 'local_chunked',
    status: row.status,
    zip_upload_id: row.zip_upload_id || null,
    error_message: row.error_message || null,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    uploaded_parts: uploadedParts,
    uploaded_bytes: uploadedBytes,
  };
}

async function authorizeUpload(uploadId: string, user: AuthRequest['user']) {
  const row = await dbQueryOne<Record<string, any>>('SELECT * FROM zip_uploads WHERE id = $1', [uploadId]);
  if (!row) return { status: 404 as const, error: 'ZIP upload workspace not found.' };
  if (row.user_id !== user!.id && user!.role !== 'super_admin') {
    return { status: 403 as const, error: 'Access denied to this ZIP workspace.' };
  }
  return { status: 200 as const, upload: row };
}

async function authorizeSession(sessionId: string, user: AuthRequest['user']) {
  const row = await dbQueryOne<Record<string, any>>('SELECT * FROM upload_sessions WHERE id = $1', [sessionId]);
  if (!row) return { status: 404 as const, error: 'Upload session not found or already cleaned up.' };
  if (row.user_id !== user!.id && user!.role !== 'super_admin') {
    return { status: 403 as const, error: 'Access denied to this upload session.' };
  }
  return { status: 200 as const, session: row };
}

router.get('/capabilities', async (_req: AuthRequest, res) => {
  try {
    const obj = getObjectStorageConfig();
    const disk = getStorageCapacityInfo();
    const maxAppBytes = getConfiguredMaxZipBytes();

    const effectiveLocalChunk = Math.min(DEFAULT_CHUNK_SIZE_BYTES, 2 * 1024 * 1024);
    const activeChunkSize = obj.configured ? DEFAULT_CHUNK_SIZE_BYTES : effectiveLocalChunk;

    const notes: string[] = [];
    if (obj.configured) {
      notes.push(
        `${obj.providerLabel} is active. Browser chunks upload directly to object storage via signed multipart URLs without passing file bytes through the API server.`
      );
      if (disk.usableDiskBytes !== null) {
        notes.push(
          `App server temporary extraction volume currently has ${formatBytesServer(disk.usableDiskBytes)} usable space (${formatBytesServer(disk.reserveBytes)} reserved).`
        );
      }
    } else {
      notes.push(
        `Resumable chunked disk streaming is active (${formatBytesServer(activeChunkSize)} parts) to avoid HTTP 413 proxy limits and mobile connection drops.`
      );
      if (disk.usableDiskBytes !== null) {
        notes.push(
          `Maximum single archive + extraction is bounded by real available disk space (${formatBytesServer(disk.usableDiskBytes)} usable). Configure S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY for direct object storage.`
        );
      }
    }

    res.json({
      storageMode: obj.configured ? 's3_multipart' : 'local_chunked',
      objectStorageConfigured: obj.configured,
      providerLabel: obj.providerLabel,
      chunkSizeBytes: activeChunkSize,
      maxApplicationLimitBytes: maxAppBytes,
      disk,
      incompleteUploadTtlHours: INCOMPLETE_UPLOAD_TTL_HOURS,
      notes,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to inspect ZIP upload capabilities.' });
  }
});

const initMultipartSchema = z.object({
  filename: z.string().trim().min(1).max(260),
  totalSizeBytes: z.number().finite().int().min(22),
  chunkSizeBytes: z.number().finite().int().min(512 * 1024).max(128 * 1024 * 1024).optional(),
  archiveSha256Expected: z.string().trim().regex(/^[a-fA-F0-9]{64}$/).optional(),
});

router.post('/multipart/init', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = initMultipartSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid multipart upload initialization request.' });
  }

  const { filename, totalSizeBytes, archiveSha256Expected } = parsed.data;
  const originalName = path.basename(filename);
  if (!originalName.toLowerCase().endsWith('.zip')) {
    return res.status(400).json({ error: 'Only .zip archive files are supported.' });
  }

  const configuredMax = getConfiguredMaxZipBytes();
  if (configuredMax !== null && totalSizeBytes > configuredMax) {
    return res.status(413).json({
      error: `Archive (${formatBytesServer(totalSizeBytes)}) exceeds operator-configured limit (${formatBytesServer(configuredMax)}).`,
    });
  }

  const obj = getObjectStorageConfig();
  const storageMode: 's3_multipart' | 'local_chunked' = obj.configured ? 's3_multipart' : 'local_chunked';

  let chunkSizeBytes =
    parsed.data.chunkSizeBytes ||
    (storageMode === 's3_multipart' ? DEFAULT_CHUNK_SIZE_BYTES : Math.min(DEFAULT_CHUNK_SIZE_BYTES, 2 * 1024 * 1024));
  if (storageMode === 's3_multipart') {
    const minS3Part = 5 * 1024 * 1024;
    if (chunkSizeBytes < minS3Part) chunkSizeBytes = minS3Part;
    if (Math.ceil(totalSizeBytes / chunkSizeBytes) > 9500) {
      chunkSizeBytes = Math.ceil(totalSizeBytes / 9000);
    }
  } else {
    chunkSizeBytes = Math.min(16 * 1024 * 1024, Math.max(512 * 1024, chunkSizeBytes));
  }

  const totalParts = Math.max(1, Math.ceil(totalSizeBytes / chunkSizeBytes));
  const sessionId = generateId('ups');
  const expiresAt = new Date(Date.now() + INCOMPLETE_UPLOAD_TTL_HOURS * 3600_000).toISOString();

  try {
    assertDiskSpaceAvailable(
      storageMode === 'local_chunked' ? totalSizeBytes + chunkSizeBytes : totalSizeBytes,
      `ZIP upload "${originalName}"`,
      getZipStagingBaseDir()
    );

    let s3Bucket: string | null = null;
    let s3Key: string | null = null;
    let s3UploadId: string | null = null;
    let stagingDir: string | null = null;

    if (storageMode === 's3_multipart') {
      const s3Init = await createS3MultipartUpload({
        userId: req.user!.id,
        sessionId,
        filename: originalName,
      });
      s3Bucket = s3Init.bucket;
      s3Key = s3Init.key;
      s3UploadId = s3Init.uploadId;
    } else {
      const safeUser = req.user!.id.replace(/[^A-Za-z0-9_-]/g, '');
      stagingDir = path.resolve(getZipStagingBaseDir(), safeUser, sessionId);
      fs.mkdirSync(path.join(stagingDir, 'parts'), { recursive: true });
    }

    await dbExecute(
      `INSERT INTO upload_sessions (
        id, user_id, original_filename, total_size_bytes, chunk_size_bytes, total_parts,
        storage_mode, s3_bucket, s3_key, s3_upload_id, staging_dir, archive_sha256_expected,
        status, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'active', $13)`,
      [
        sessionId,
        req.user!.id,
        originalName,
        totalSizeBytes,
        chunkSizeBytes,
        totalParts,
        storageMode,
        s3Bucket,
        s3Key,
        s3UploadId,
        stagingDir,
        archiveSha256Expected || null,
        expiresAt,
      ]
    );

    const row = await dbQueryOne<Record<string, any>>('SELECT * FROM upload_sessions WHERE id = $1', [sessionId]);
    res.status(201).json({
      session: row ? sanitizeUploadSession(row, [], 0) : null,
      providerLabel: obj.providerLabel,
    });
  } catch (err: any) {
    if (err instanceof InsufficientStorageError) {
      return res.status(507).json({ error: err.message });
    }
    res.status(400).json({ error: err?.message || 'Failed to initialize resumable ZIP upload session.' });
  }
});

router.get('/multipart/active', async (req: AuthRequest, res) => {
  try {
    const rows = await dbQuery<Record<string, any>>(
      `SELECT * FROM upload_sessions
       WHERE user_id = $1 AND status IN ('active', 'failed')
       ORDER BY updated_at DESC
       LIMIT 15`,
      [req.user!.id]
    );
    const sessions = [];
    for (const row of rows) {
      const parts = await dbQuery<{ part_number: number; size_bytes: number }>(
        'SELECT part_number, size_bytes FROM upload_session_parts WHERE session_id = $1 ORDER BY part_number ASC',
        [row.id]
      );
      const uploadedParts = parts.map((p) => Number(p.part_number));
      const uploadedBytes = parts.reduce((acc, p) => acc + Number(p.size_bytes || 0), 0);
      sessions.push(sanitizeUploadSession(row, uploadedParts, uploadedBytes));
    }
    res.json({ sessions });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to load active upload sessions.' });
  }
});

router.get('/multipart/:sessionId', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeSession(req.params.sessionId, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    const session = authz.session;

    let uploadedParts: number[] = [];
    let uploadedBytes = 0;

    if (session.storage_mode === 's3_multipart' && session.s3_key && session.s3_upload_id && session.status === 'active') {
      try {
        const s3Parts = await listUploadedS3Parts({
          key: session.s3_key,
          uploadId: session.s3_upload_id,
        });
        uploadedParts = s3Parts.map((p) => p.partNumber);
        uploadedBytes = s3Parts.reduce((acc, p) => acc + p.size, 0);
      } catch {
        const parts = await dbQuery<{ part_number: number; size_bytes: number }>(
          'SELECT part_number, size_bytes FROM upload_session_parts WHERE session_id = $1 ORDER BY part_number ASC',
          [session.id]
        );
        uploadedParts = parts.map((p) => Number(p.part_number));
        uploadedBytes = parts.reduce((acc, p) => acc + Number(p.size_bytes || 0), 0);
      }
    } else {
      const parts = await dbQuery<{ part_number: number; size_bytes: number }>(
        'SELECT part_number, size_bytes FROM upload_session_parts WHERE session_id = $1 ORDER BY part_number ASC',
        [session.id]
      );
      uploadedParts = parts.map((p) => Number(p.part_number));
      uploadedBytes = parts.reduce((acc, p) => acc + Number(p.size_bytes || 0), 0);
    }

    res.json({
      session: sanitizeUploadSession(session, uploadedParts, uploadedBytes),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to query upload session state.' });
  }
});

router.post('/multipart/:sessionId/sign-part', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeSession(req.params.sessionId, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    const session = authz.session;

    if (session.status !== 'active') {
      return res.status(409).json({ error: `Upload session is ${session.status} and cannot accept parts.` });
    }
    if (session.storage_mode !== 's3_multipart' || !session.s3_key || !session.s3_upload_id) {
      return res.status(400).json({ error: 'This upload session is not configured for S3 presigned multipart upload.' });
    }

    const partNumber = Number(req.body?.partNumber);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > Number(session.total_parts)) {
      return res.status(400).json({ error: `Invalid partNumber (expected 1..${session.total_parts}).` });
    }

    const url = await getPresignedPartUploadUrl({
      key: session.s3_key,
      uploadId: session.s3_upload_id,
      partNumber,
    });

    res.json({ partNumber, url });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to sign multipart upload URL.' });
  }
});

router.post('/multipart/:sessionId/record-part', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeSession(req.params.sessionId, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    const session = authz.session;

    const partNumber = Number(req.body?.partNumber);
    const sizeBytes = Number(req.body?.sizeBytes);
    const etag = String(req.body?.etag || '').replace(/"/g, '').trim();
    const sha256 = typeof req.body?.sha256 === 'string' ? req.body.sha256.trim() : null;

    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > Number(session.total_parts)) {
      return res.status(400).json({ error: 'Invalid partNumber.' });
    }
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || !etag) {
      return res.status(400).json({ error: 'sizeBytes and etag are required.' });
    }

    await dbExecute(
      `INSERT INTO upload_session_parts (id, session_id, part_number, size_bytes, etag, sha256)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (session_id, part_number) DO UPDATE SET
         size_bytes = EXCLUDED.size_bytes,
         etag = EXCLUDED.etag,
         sha256 = EXCLUDED.sha256`,
      [generateId('prt'), session.id, partNumber, sizeBytes, etag, sha256]
    );
    await dbExecute('UPDATE upload_sessions SET updated_at = NOW() WHERE id = $1', [session.id]);

    res.json({ ok: true, partNumber });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to record uploaded part.' });
  }
});

class ChunkTooLargeError extends Error {
  statusCode = 413;
}

async function handleMultipartPartUpload(req: AuthRequest, res: Response) {
  let reqAbortedBeforePipeline = false;
  const earlyReqErrHandler = () => {
    reqAbortedBeforePipeline = true;
  };
  req.on('error', earlyReqErrHandler);

  try {
    const authz = await authorizeSession(req.params.sessionId, req.user);
    if (authz.status !== 200) {
      req.off('error', earlyReqErrHandler);
      return res.status(authz.status).json({ error: authz.error });
    }
    const session = authz.session;

    if (reqAbortedBeforePipeline || req.destroyed) {
      req.off('error', earlyReqErrHandler);
      if (!res.headersSent) {
        return res.status(499).json({ error: 'Chunk upload paused or interrupted by client.' });
      }
      return;
    }

    if (session.status !== 'active' && session.status !== 'failed') {
      req.off('error', earlyReqErrHandler);
      return res.status(409).json({ error: `Upload session is ${session.status} and cannot accept parts.` });
    }
    if (session.storage_mode !== 'local_chunked' || !session.staging_dir) {
      req.off('error', earlyReqErrHandler);
      return res.status(400).json({ error: 'This upload session uses direct object storage upload, not local chunk streaming.' });
    }

    const partNumber = Number(req.params.partNumber);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > Number(session.total_parts)) {
      req.off('error', earlyReqErrHandler);
      return res.status(400).json({ error: `Invalid partNumber (expected 1..${session.total_parts}).` });
    }

    const maxChunkBytes = Number(session.chunk_size_bytes) + 64 * 1024;
    const partsDir = path.join(session.staging_dir, 'parts');
    fs.mkdirSync(partsDir, { recursive: true });

    const partPath = path.join(partsDir, `part_${partNumber}.bin`);
    const tmpPartPath = `${partPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    try {
      assertDiskSpaceAvailable(Number(session.chunk_size_bytes), `chunk #${partNumber}`, partsDir);
    } catch (err: any) {
      req.off('error', earlyReqErrHandler);
      return res.status(507).json({ error: err.message });
    }

    const hash = crypto.createHash('sha256');
    let bytesReceived = 0;

    const chunkGuard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytesReceived += chunk.length;
        if (bytesReceived > maxChunkBytes) {
          cb(
            new ChunkTooLargeError(
              `Chunk #${partNumber} exceeds negotiated chunk size (${formatBytesServer(session.chunk_size_bytes)}).`
            )
          );
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    req.off('error', earlyReqErrHandler);

    try {
      await pipeline(req, chunkGuard, fs.createWriteStream(tmpPartPath, { mode: 0o600 }));

      if (bytesReceived === 0) {
        try {
          if (fs.existsSync(tmpPartPath)) fs.unlinkSync(tmpPartPath);
        } catch {
          // ignore
        }
        return res.status(400).json({ error: `Chunk #${partNumber} is empty.` });
      }

      fs.renameSync(tmpPartPath, partPath);
      const sha256 = hash.digest('hex');

      await dbExecute(
        `INSERT INTO upload_session_parts (id, session_id, part_number, size_bytes, etag, sha256)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (session_id, part_number) DO UPDATE SET
           size_bytes = EXCLUDED.size_bytes,
           etag = EXCLUDED.etag,
           sha256 = EXCLUDED.sha256`,
        [generateId('prt'), session.id, partNumber, bytesReceived, sha256, sha256]
      );
      await dbExecute("UPDATE upload_sessions SET status = 'active', error_message = NULL, updated_at = NOW() WHERE id = $1", [
        session.id,
      ]);

      res.json({
        ok: true,
        partNumber,
        sizeBytes: bytesReceived,
        etag: sha256,
        sha256,
      });
    } catch (err: any) {
      try {
        if (fs.existsSync(tmpPartPath)) fs.unlinkSync(tmpPartPath);
      } catch {
        // ignore
      }
      if (res.headersSent) return;
      if (err instanceof ChunkTooLargeError) {
        return res.status(413).json({ error: err.message });
      }
      if (err?.code === 'ENOSPC') {
        return res.status(507).json({ error: 'Server disk space exhausted while writing uploaded chunk.' });
      }
      if (err?.code === 'ERR_STREAM_PREMATURE_CLOSE' || req.destroyed) {
        return res.status(499).json({ error: 'Chunk upload paused or interrupted by client.' });
      }
      res.status(400).json({ error: err?.message || 'Failed to stream chunk to disk.' });
    }
  } catch (outerErr: any) {
    req.off('error', earlyReqErrHandler);
    if (!res.headersSent) {
      res.status(500).json({ error: outerErr?.message || 'Failed to process uploaded chunk.' });
    }
  }
}

router.put('/multipart/:sessionId/parts/:partNumber', requireWriteRole, handleMultipartPartUpload);
router.post('/multipart/:sessionId/parts/:partNumber', requireWriteRole, handleMultipartPartUpload);

router.post('/multipart/:sessionId/complete', requireWriteRole, async (req: AuthRequest, res) => {
  const authz = await authorizeSession(req.params.sessionId, req.user);
  if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
  const session = authz.session;

  if (session.status === 'completed' && session.zip_upload_id) {
    const existing = await dbQueryOne<Record<string, any>>('SELECT * FROM zip_uploads WHERE id = $1', [
      session.zip_upload_id,
    ]);
    if (existing && existing.extracted_dir && fs.existsSync(existing.extracted_dir)) {
      const inspection = inspectExtractedDirectory(existing.extracted_dir, existing.root_subdir || '');
      return res.status(201).json({ upload: sanitizeUploadRecord(existing), inspection });
    }
  }
  if (session.status === 'aborted' || session.status === 'expired') {
    return res.status(410).json({ error: `Upload session is ${session.status}. Please start a new upload.` });
  }

  const totalParts = Number(session.total_parts);
  const totalSizeBytes = Number(session.total_size_bytes);
  const uploadId = generateId('zip');
  const tempWorkDir = path.resolve(getZipStagingBaseDir(), 'assembling', session.id);
  const tempZipPath = path.join(tempWorkDir, 'archive.zip');

  await dbExecute("UPDATE upload_sessions SET status = 'assembling', error_message = NULL, updated_at = NOW() WHERE id = $1", [
    session.id,
  ]);

  try {
    fs.mkdirSync(tempWorkDir, { recursive: true });
    let archiveSha256 = '';
    let storageLocationLabel = '';

    if (session.storage_mode === 's3_multipart') {
      if (!session.s3_key || !session.s3_upload_id) {
        throw new Error('Missing S3 multipart session identifiers.');
      }
      const s3Parts = await listUploadedS3Parts({
        key: session.s3_key,
        uploadId: session.s3_upload_id,
      });
      if (s3Parts.length < totalParts) {
        const present = new Set(s3Parts.map((p) => p.partNumber));
        const missing: number[] = [];
        for (let i = 1; i <= totalParts; i++) {
          if (!present.has(i)) missing.push(i);
        }
        throw new Error(`Missing ${missing.length} object storage chunk(s) (first missing: #${missing[0]}). Resume upload first.`);
      }

      await completeS3MultipartUpload({
        key: session.s3_key,
        uploadId: session.s3_upload_id,
        parts: s3Parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
      });

      const cap = getStorageCapacityInfo(tempWorkDir);
      assertDiskSpaceAvailable(totalSizeBytes, 'downloading uploaded archive from object storage', tempWorkDir);
      const streamed = await streamS3ObjectToFile({
        key: session.s3_key,
        destFilePath: tempZipPath,
        maxAllowedBytes: cap.usableDiskBytes ?? undefined,
      });
      if (streamed.bytesWritten !== totalSizeBytes) {
        throw new Error(
          `Integrity check failed: object storage returned ${streamed.bytesWritten} bytes, expected ${totalSizeBytes} bytes.`
        );
      }
      archiveSha256 = streamed.sha256;
      storageLocationLabel = `s3://${session.s3_bucket}/${session.s3_key}`;
    } else {
      if (!session.staging_dir) {
        throw new Error('Local staging directory missing.');
      }
      const partsDir = path.join(session.staging_dir, 'parts');
      assertDiskSpaceAvailable(totalSizeBytes, 'assembling uploaded chunks', tempWorkDir);

      const assembled = await assembleChunksToFile({
        partsDir,
        totalParts,
        expectedTotalBytes: totalSizeBytes,
        destFilePath: tempZipPath,
        unlinkPartsAfterAppend: true,
      });
      archiveSha256 = assembled.sha256;
      storageLocationLabel = 'cleaned-after-extraction';

      fs.rmSync(session.staging_dir, { recursive: true, force: true });
    }

    if (session.archive_sha256_expected && session.archive_sha256_expected.toLowerCase() !== archiveSha256.toLowerCase()) {
      throw new Error(
        `Archive SHA-256 mismatch: expected ${session.archive_sha256_expected.slice(0, 12)}, got ${archiveSha256.slice(0, 12)}.`
      );
    }

    const extracted = await validateAndExtractZipFile({
      zipFilePath: tempZipPath,
      userId: req.user!.id,
      uploadId,
      precomputedSha256: archiveSha256,
      storageLocationLabel,
      removeSourceZipAfterExtract: process.env.WAQAS_KEEP_RAW_ZIP !== 'true',
    });

    const inspection = inspectExtractedDirectory(extracted.extractedDir, extracted.rootSubdir);

    await dbExecute(
      `INSERT INTO zip_uploads (
        id, user_id, original_filename, archive_size_bytes, archive_sha256,
        storage_zip_path, extracted_dir, root_subdir, file_count, uncompressed_size_bytes,
        detected_framework, detected_runtime, detected_files_json,
        suggested_build_command, suggested_start_command, suggested_port,
        storage_mode, s3_bucket, s3_key, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'extracted')`,
      [
        uploadId,
        req.user!.id,
        session.original_filename,
        extracted.archiveSizeBytes,
        extracted.archiveSha256,
        extracted.storageZipPath,
        extracted.extractedDir,
        inspection.rootSubdir,
        extracted.fileCount,
        extracted.uncompressedSizeBytes,
        inspection.detectedFramework,
        inspection.runtimeType,
        JSON.stringify(inspection.detectedFiles),
        inspection.suggestedBuildCommand,
        inspection.suggestedStartCommand,
        inspection.suggestedPort,
        session.storage_mode,
        session.s3_bucket || null,
        session.s3_key || null,
      ]
    );

    await dbExecute(
      "UPDATE upload_sessions SET status = 'completed', zip_upload_id = $1, updated_at = NOW() WHERE id = $2",
      [uploadId, session.id]
    );

    fs.rmSync(tempWorkDir, { recursive: true, force: true });

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'zip.uploaded',
      resourceType: 'zip_upload',
      resourceId: uploadId,
      details: {
        sessionId: session.id,
        storageMode: session.storage_mode,
        filename: session.original_filename,
        sizeBytes: extracted.archiveSizeBytes,
        fileCount: extracted.fileCount,
        detectedFramework: inspection.detectedFramework,
      },
      ipAddress: req.ip,
    });

    const saved = await dbQueryOne<Record<string, any>>('SELECT * FROM zip_uploads WHERE id = $1', [uploadId]);
    res.status(201).json({
      upload: saved ? sanitizeUploadRecord(saved) : null,
      inspection,
    });
  } catch (err: any) {
    fs.rmSync(tempWorkDir, { recursive: true, force: true });
    if (session.staging_dir) {
      fs.rmSync(session.staging_dir, { recursive: true, force: true });
    }
    const message = err?.message || 'Failed to verify and extract uploaded ZIP archive.';
    await dbExecute(
      "UPDATE upload_sessions SET status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2",
      [message, session.id]
    );
    if (err instanceof InsufficientStorageError) {
      return res.status(507).json({ error: message });
    }
    res.status(400).json({ error: message });
  }
});

router.post('/multipart/:sessionId/abort', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeSession(req.params.sessionId, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    const session = authz.session;

    if (session.storage_mode === 's3_multipart' && session.s3_key && session.s3_upload_id) {
      await abortS3MultipartUpload({
        key: session.s3_key,
        uploadId: session.s3_upload_id,
      });
    }
    if (session.staging_dir) {
      fs.rmSync(session.staging_dir, { recursive: true, force: true });
    }

    await dbExecute("UPDATE upload_sessions SET status = 'aborted', updated_at = NOW() WHERE id = $1", [session.id]);
    await dbExecute('DELETE FROM upload_session_parts WHERE session_id = $1', [session.id]);
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to abort upload session.' });
  }
});

router.post('/upload', requireWriteRole, handleZipUploadMiddleware, async (req: AuthRequest, res) => {
  const file = req.file;
  if (!file || !file.path) {
    return res.status(400).json({ error: 'Please select a .zip archive file to upload.' });
  }

  const originalName = path.basename(file.originalname || 'project.zip');
  if (!originalName.toLowerCase().endsWith('.zip')) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // ignore
    }
    return res.status(400).json({ error: 'Only .zip archive files are supported.' });
  }

  const uploadId = generateId('zip');
  try {
    const extracted = await validateAndExtractZipFile({
      zipFilePath: file.path,
      userId: req.user!.id,
      uploadId,
      removeSourceZipAfterExtract: process.env.WAQAS_KEEP_RAW_ZIP !== 'true',
    });

    const inspection = inspectExtractedDirectory(extracted.extractedDir, extracted.rootSubdir);

    await dbExecute(
      `INSERT INTO zip_uploads (
        id, user_id, original_filename, archive_size_bytes, archive_sha256,
        storage_zip_path, extracted_dir, root_subdir, file_count, uncompressed_size_bytes,
        detected_framework, detected_runtime, detected_files_json,
        suggested_build_command, suggested_start_command, suggested_port, storage_mode, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'local_chunked', 'extracted')`,
      [
        uploadId,
        req.user!.id,
        originalName,
        extracted.archiveSizeBytes,
        extracted.archiveSha256,
        extracted.storageZipPath,
        extracted.extractedDir,
        inspection.rootSubdir,
        extracted.fileCount,
        extracted.uncompressedSizeBytes,
        inspection.detectedFramework,
        inspection.runtimeType,
        JSON.stringify(inspection.detectedFiles),
        inspection.suggestedBuildCommand,
        inspection.suggestedStartCommand,
        inspection.suggestedPort,
      ]
    );

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'zip.uploaded',
      resourceType: 'zip_upload',
      resourceId: uploadId,
      details: {
        filename: originalName,
        sizeBytes: extracted.archiveSizeBytes,
        fileCount: extracted.fileCount,
        detectedFramework: inspection.detectedFramework,
      },
      ipAddress: req.ip,
    });

    const saved = await dbQueryOne<Record<string, any>>('SELECT * FROM zip_uploads WHERE id = $1', [uploadId]);
    res.status(201).json({
      upload: saved ? sanitizeUploadRecord(saved) : null,
      inspection,
    });
  } catch (err: any) {
    try {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    } catch {
      // ignore
    }
    console.error('ZIP upload validation/extraction error:', err?.message || err);
    if (err instanceof InsufficientStorageError) {
      return res.status(507).json({ error: err.message });
    }
    res.status(400).json({ error: err?.message || 'Failed to validate and extract ZIP archive.' });
  }
});

router.get('/uploads', async (req: AuthRequest, res) => {
  try {
    const isAdmin = req.user!.role === 'super_admin';
    const rows = isAdmin
      ? await dbQuery<Record<string, any>>('SELECT * FROM zip_uploads ORDER BY created_at DESC LIMIT 40')
      : await dbQuery<Record<string, any>>(
          'SELECT * FROM zip_uploads WHERE user_id = $1 ORDER BY created_at DESC LIMIT 40',
          [req.user!.id]
        );
    res.json({ uploads: rows.map(sanitizeUploadRecord) });
  } catch (err) {
    console.error('List ZIP uploads error:', err);
    res.status(500).json({ error: 'Failed to load uploaded ZIP archives.' });
  }
});

router.get('/uploads/:id', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeUpload(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const row = authz.upload;
    if (!row.extracted_dir || !fs.existsSync(row.extracted_dir)) {
      return res.status(410).json({
        error: 'Extracted workspace is no longer available on disk. Please upload the ZIP file again.',
      });
    }

    const inspection = inspectExtractedDirectory(row.extracted_dir, row.root_subdir || '');
    res.json({ upload: sanitizeUploadRecord(row), inspection });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to inspect ZIP workspace.' });
  }
});

router.get('/uploads/:id/detect', async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeUpload(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const row = authz.upload;
    if (!row.extracted_dir || !fs.existsSync(row.extracted_dir)) {
      return res.status(410).json({
        error: 'Extracted workspace is no longer available on disk. Please upload the ZIP file again.',
      });
    }

    const rootDir = typeof req.query.rootDir === 'string' ? req.query.rootDir.trim() : '';
    resolveSubdirWithin(row.extracted_dir, rootDir);
    const inspection = inspectExtractedDirectory(row.extracted_dir, rootDir);

    await dbExecute(
      `UPDATE zip_uploads
       SET root_subdir = $1,
           detected_framework = $2,
           detected_runtime = $3,
           detected_files_json = $4,
           suggested_build_command = $5,
           suggested_start_command = $6,
           suggested_port = $7
       WHERE id = $8`,
      [
        inspection.rootSubdir,
        inspection.detectedFramework,
        inspection.runtimeType,
        JSON.stringify(inspection.detectedFiles),
        inspection.suggestedBuildCommand,
        inspection.suggestedStartCommand,
        inspection.suggestedPort,
        row.id,
      ]
    );

    const updated = await dbQueryOne<Record<string, any>>('SELECT * FROM zip_uploads WHERE id = $1', [row.id]);
    res.json({
      upload: updated ? sanitizeUploadRecord(updated) : sanitizeUploadRecord(row),
      inspection,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to detect project configuration for root directory.' });
  }
});

const configureZipSchema = z.object({
  projectMode: z.enum(['new', 'existing']).default('new'),
  projectId: z.string().optional().default(''),
  newProjectName: z.string().trim().max(64).optional().default(''),
  newProjectEnvironment: z.enum(['production', 'staging', 'development']).optional().default('production'),
  serviceName: z.string().trim().min(2).max(60),
  rootDirectory: z.string().trim().max(240).optional().default(''),
  runtimeType: z.enum(['nodejs', 'react', 'nextjs', 'python', 'static', 'dockerfile']),
  detectedFramework: z.string().trim().max(80).optional().default(''),
  buildCommand: z.string().trim().max(240).optional().default(''),
  startCommand: z.string().trim().max(240).optional().default(''),
  dockerfilePath: z.string().trim().max(120).optional().default('Dockerfile'),
  port: z.number().int().min(1).max(65535).default(3000),
  cpuLimit: z.string().trim().regex(/^\d+(\.\d+)?$/).optional(),
  memoryLimitMb: z.number().int().min(128).max(32768).optional(),
  deployNow: z.boolean().optional().default(true),
  envVars: z
    .array(
      z.object({
        key: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'Invalid environment key'),
        value: z.string().max(8192),
        isSecret: z.boolean().optional().default(true),
      })
    )
    .optional()
    .default([]),
});

router.post('/uploads/:id/configure', requireWriteRole, async (req: AuthRequest, res) => {
  const parsed = configureZipSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid ZIP project configuration.' });
  }

  const data = parsed.data;

  try {
    const authz = await authorizeUpload(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });
    const uploadRow = authz.upload;

    if (!uploadRow.extracted_dir || !fs.existsSync(uploadRow.extracted_dir)) {
      return res.status(410).json({ error: 'Extracted ZIP files are missing on disk. Please upload the ZIP again.' });
    }

    resolveSubdirWithin(uploadRow.extracted_dir, data.rootDirectory || '');
    const structureInspection = inspectExtractedDirectory(uploadRow.extracted_dir, data.rootDirectory || '');

    if (!structureInspection.projectStructureValid && !data.buildCommand && !data.startCommand) {
      return res.status(400).json({
        error:
          structureInspection.validationErrors[0] ||
          'Uploaded ZIP directory does not contain a valid runnable project (missing package.json, index.html, requirements.txt, or Dockerfile).',
      });
    }
    if (data.runtimeType === 'dockerfile' && !structureInspection.hasDockerfile) {
      return res.status(400).json({
        error: `Selected runtime is Dockerfile, but "${data.dockerfilePath || 'Dockerfile'}" was not found in root "./${data.rootDirectory || ''}".`,
      });
    }
    if (data.runtimeType === 'static' && !structureInspection.hasIndexHtml && !data.startCommand) {
      return res.status(400).json({
        error: `Static runtime requires an index.html file in root "./${data.rootDirectory || ''}" (or a custom Start Command).`,
      });
    }

    let targetProjectId = data.projectId;

    if (data.projectMode === 'new') {
      const quotaRow = await dbQueryOne<{ value: string }>(
        "SELECT value FROM platform_settings WHERE key = 'max_projects_per_user'"
      );
      const maxProjects = Number(quotaRow?.value || 10);
      const countRow = await dbQueryOne<{ total: number }>(
        'SELECT COUNT(*) AS total FROM projects WHERE user_id = $1',
        [req.user!.id]
      );
      if (req.user!.role !== 'super_admin' && Number(countRow?.total || 0) >= maxProjects) {
        return res.status(403).json({ error: `Project quota reached (${maxProjects} max per account).` });
      }

      const derivedName =
        data.newProjectName.trim() ||
        uploadRow.original_filename.replace(/\.zip$/i, '').slice(0, 50) ||
        'zip-project';
      if (derivedName.length < 2) {
        return res.status(400).json({ error: 'Project name must be at least 2 characters.' });
      }

      const slugBase = derivedName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
      const slug = `${slugBase}-${crypto.randomBytes(2).toString('hex')}`;
      targetProjectId = generateId('prj');

      await dbExecute(
        `INSERT INTO projects (id, user_id, name, slug, description, environment)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          targetProjectId,
          req.user!.id,
          derivedName,
          slug,
          `Deployed from ZIP archive ${uploadRow.original_filename}`,
          data.newProjectEnvironment,
        ]
      );

      await recordAuditLog({
        userId: req.user!.id,
        userEmail: req.user!.email,
        action: 'project.created',
        resourceType: 'project',
        resourceId: targetProjectId,
        details: { name: derivedName, source: 'zip_upload', uploadId: uploadRow.id },
        ipAddress: req.ip,
      });
    } else {
      if (!targetProjectId) {
        return res.status(400).json({ error: 'Select a target project.' });
      }
      const project = await dbQueryOne<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM projects WHERE id = $1',
        [targetProjectId]
      );
      if (!project) return res.status(404).json({ error: 'Target project not found.' });
      if (project.user_id !== req.user!.id && req.user!.role !== 'super_admin') {
        return res.status(403).json({ error: 'Access denied to target project.' });
      }

      const svcQuotaRow = await dbQueryOne<{ value: string }>(
        "SELECT value FROM platform_settings WHERE key = 'max_services_per_project'"
      );
      const maxServices = Number(svcQuotaRow?.value || 15);
      const svcCountRow = await dbQueryOne<{ total: number }>(
        'SELECT COUNT(*) AS total FROM services WHERE project_id = $1',
        [project.id]
      );
      if (req.user!.role !== 'super_admin' && Number(svcCountRow?.total || 0) >= maxServices) {
        return res.status(403).json({ error: `Service quota reached (${maxServices} max per project).` });
      }
    }

    const cpuRow = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'default_cpu_limit'"
    );
    const memRow = await dbQueryOne<{ value: string }>(
      "SELECT value FROM platform_settings WHERE key = 'default_memory_mb'"
    );

    const chosenCpu = data.cpuLimit
      ? String(Math.min(8, Math.max(0.25, Number(data.cpuLimit))))
      : cpuRow?.value || '0.5';
    const chosenMemMb = data.memoryLimitMb
      ? Math.min(32768, Math.max(256, data.memoryLimitMb))
      : Number(memRow?.value || 512);

    const serviceId = generateId('svc');
    const frameworkLabel = data.detectedFramework || uploadRow.detected_framework || data.runtimeType;

    await dbExecute(
      `INSERT INTO services (
        id, project_id, name, runtime_type, source_type, zip_upload_id, root_directory, detected_framework,
        repo_url, repo_full_name, branch, auto_deploy, dockerfile_path, build_command, start_command,
        port, cpu_limit, memory_limit_mb, status
      ) VALUES ($1, $2, $3, $4, 'zip', $5, $6, $7, '', $8, 'zip-upload', $9, $10, $11, $12, $13, $14, $15, 'idle')`,
      [
        serviceId,
        targetProjectId,
        data.serviceName,
        data.runtimeType,
        uploadRow.id,
        data.rootDirectory || '',
        frameworkLabel,
        uploadRow.original_filename,
        false,
        data.dockerfilePath || 'Dockerfile',
        data.buildCommand || '',
        data.startCommand || '',
        data.port,
        chosenCpu,
        chosenMemMb,
      ]
    );

    for (const envItem of data.envVars) {
      await dbExecute(
        `INSERT INTO env_vars (id, service_id, key, value_encrypted, is_secret)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (service_id, key) DO UPDATE SET
           value_encrypted = EXCLUDED.value_encrypted,
           is_secret = EXCLUDED.is_secret,
           updated_at = NOW()`,
        [generateId('env'), serviceId, envItem.key, encryptSecret(envItem.value), envItem.isSecret]
      );
    }

    await dbExecute(
      "UPDATE zip_uploads SET status = 'configured', service_id = $1, root_subdir = $2 WHERE id = $3",
      [serviceId, data.rootDirectory || '', uploadRow.id]
    );

    const docker = await checkDocker();
    let deployment = null;

    if (data.deployNow) {
      const deploymentId = generateId('dep');
      await dbExecute(
        `INSERT INTO deployments (
          id, service_id, trigger_type, source_type, source_label, build_status, status, build_logs
        ) VALUES ($1, $2, 'zip_upload', 'zip', $3, 'queued', 'queued', $4)`,
        [
          deploymentId,
          serviceId,
          uploadRow.original_filename,
          `[${new Date().toISOString()}] Deployment ${deploymentId} queued from ZIP "${uploadRow.original_filename}" (${frameworkLabel}, CPU: ${chosenCpu}, RAM: ${chosenMemMb} MB)\n`,
        ]
      );
      await dbExecute("UPDATE services SET status = 'queued', updated_at = NOW() WHERE id = $1", [serviceId]);
      await enqueueDeployment(deploymentId);
      deployment = await dbQueryOne('SELECT * FROM deployments WHERE id = $1', [deploymentId]);
    }

    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'zip.configured_service',
      resourceType: 'service',
      resourceId: serviceId,
      details: {
        uploadId: uploadRow.id,
        filename: uploadRow.original_filename,
        runtimeType: data.runtimeType,
        cpuLimit: chosenCpu,
        memoryLimitMb: chosenMemMb,
        deployNow: data.deployNow,
      },
      ipAddress: req.ip,
    });

    const service = await dbQueryOne('SELECT * FROM services WHERE id = $1', [serviceId]);
    res.status(201).json({
      projectId: targetProjectId,
      service,
      deployment,
      dockerAvailable: docker.available,
      dockerDetail: docker.detail,
    });
  } catch (err: any) {
    console.error('Configure ZIP project error:', err);
    res.status(400).json({ error: err?.message || 'Failed to configure ZIP deployment.' });
  }
});

router.delete('/uploads/:id', requireWriteRole, async (req: AuthRequest, res) => {
  try {
    const authz = await authorizeUpload(req.params.id, req.user);
    if (authz.status !== 200) return res.status(authz.status).json({ error: authz.error });

    const row = authz.upload;
    if (row.s3_key) {
      await deleteS3Object(row.s3_key);
    }
    if (row.extracted_dir) {
      const workspaceDir = path.dirname(row.extracted_dir);
      try {
        fs.rmSync(workspaceDir, { recursive: true, force: true });
      } catch {
        // ignore disk cleanup failure
      }
    }

    await dbExecute('DELETE FROM zip_uploads WHERE id = $1', [row.id]);
    await recordAuditLog({
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'zip.deleted',
      resourceType: 'zip_upload',
      resourceId: row.id,
      details: { filename: row.original_filename },
      ipAddress: req.ip,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete ZIP upload error:', err);
    res.status(500).json({ error: 'Failed to delete ZIP workspace.' });
  }
});

export async function cleanupIncompleteZipUploads(): Promise<void> {
  try {
    const nowIso = new Date().toISOString();
    const expiredSessions = await dbQuery<Record<string, any>>(
      `SELECT * FROM upload_sessions
       WHERE status IN ('active', 'failed', 'assembling') AND expires_at < $1`,
      [nowIso]
    );

    for (const sess of expiredSessions) {
      if (sess.storage_mode === 's3_multipart' && sess.s3_key && sess.s3_upload_id) {
        await abortS3MultipartUpload({ key: sess.s3_key, uploadId: sess.s3_upload_id });
      }
      if (sess.staging_dir) {
        try {
          fs.rmSync(sess.staging_dir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      await dbExecute("UPDATE upload_sessions SET status = 'expired', updated_at = NOW() WHERE id = $1", [sess.id]);
      await dbExecute('DELETE FROM upload_session_parts WHERE session_id = $1', [sess.id]);
    }

    const directDir = path.join(getZipStagingBaseDir(), 'direct');
    if (fs.existsSync(directDir)) {
      const cutoff = Date.now() - 2 * 3600_000;
      for (const name of fs.readdirSync(directDir)) {
        const full = path.join(directDir, name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
    }

    const assemblingDir = path.join(getZipStagingBaseDir(), 'assembling');
    if (fs.existsSync(assemblingDir)) {
      const cutoff = Date.now() - 2 * 3600_000;
      for (const name of fs.readdirSync(assemblingDir)) {
        const full = path.join(assemblingDir, name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    console.warn('[WAQAS CLOUD] Incomplete ZIP cleanup sweep warning:', err instanceof Error ? err.message : err);
  }
}

let sweeperStarted = false;
export function startZipCleanupSweeper() {
  if (sweeperStarted) return;
  sweeperStarted = true;
  cleanupIncompleteZipUploads().catch(() => {});
  const timer = setInterval(() => {
    cleanupIncompleteZipUploads().catch(() => {});
  }, 30 * 60_000);
  timer.unref?.();
}

export default router;
