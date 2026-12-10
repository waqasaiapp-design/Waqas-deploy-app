import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';

export interface ObjectStorageConfig {
  configured: boolean;
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle: boolean;
  prefix: string;
  providerLabel: string;
}

export function getObjectStorageConfig(): ObjectStorageConfig {
  const bucket = process.env.S3_BUCKET?.trim() || '';
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim() || '';
  const region = process.env.S3_REGION?.trim() || 'auto';
  const endpoint = process.env.S3_ENDPOINT?.trim() || undefined;
  const forcePathStyle = process.env.S3_FORCE_PATH_STYLE === 'true' || Boolean(endpoint);
  const prefix = (process.env.S3_KEY_PREFIX?.trim() || 'waqas-zip-uploads').replace(/^\/+|\/+$/g, '');

  const configured = Boolean(bucket && accessKeyId && secretAccessKey);
  let providerLabel = 'Local Disk Chunked Streaming (No S3 Configured)';
  if (configured) {
    if (endpoint?.includes('r2.cloudflarestorage.com')) {
      providerLabel = `Cloudflare R2 (${bucket})`;
    } else if (endpoint?.includes('backblazeb2.com')) {
      providerLabel = `Backblaze B2 (${bucket})`;
    } else if (endpoint) {
      providerLabel = `S3-Compatible Object Storage (${bucket})`;
    } else {
      providerLabel = `AWS S3 (${bucket})`;
    }
  }

  return {
    configured,
    bucket,
    region,
    endpoint,
    forcePathStyle,
    prefix,
    providerLabel,
  };
}

let cachedClient: { key: string; client: S3Client } | null = null;

function getS3Client(): { client: S3Client; config: ObjectStorageConfig } {
  const config = getObjectStorageConfig();
  if (!config.configured) {
    throw new Error('Object storage is not configured (S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY required).');
  }
  const accessKeyId = process.env.S3_ACCESS_KEY_ID!.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY!.trim();
  const cacheKey = `${config.bucket}|${config.region}|${config.endpoint || ''}|${config.forcePathStyle}|${accessKeyId}`;
  if (!cachedClient || cachedClient.key !== cacheKey) {
    cachedClient = {
      key: cacheKey,
      client: new S3Client({
        region: config.region,
        endpoint: config.endpoint,
        forcePathStyle: config.forcePathStyle,
        credentials: {
          accessKeyId,
          secretAccessKey,
        },
      }),
    };
  }
  return { client: cachedClient.client, config };
}

export async function createS3MultipartUpload(opts: {
  userId: string;
  sessionId: string;
  filename: string;
}): Promise<{ bucket: string; key: string; uploadId: string }> {
  const { client, config } = getS3Client();
  const safeUser = opts.userId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeName = path.basename(opts.filename).replace(/[^A-Za-z0-9._-]/g, '_');
  const key = `${config.prefix}/${safeUser}/${opts.sessionId}/${safeName}`;

  const out = await client.send(
    new CreateMultipartUploadCommand({
      Bucket: config.bucket,
      Key: key,
      ContentType: 'application/zip',
    })
  );

  if (!out.UploadId) {
    throw new Error('Object storage failed to return a multipart UploadId.');
  }

  return {
    bucket: config.bucket,
    key,
    uploadId: out.UploadId,
  };
}

export async function getPresignedPartUploadUrl(opts: {
  key: string;
  uploadId: string;
  partNumber: number;
  expiresInSeconds?: number;
}): Promise<string> {
  const { client, config } = getS3Client();
  const cmd = new UploadPartCommand({
    Bucket: config.bucket,
    Key: opts.key,
    UploadId: opts.uploadId,
    PartNumber: opts.partNumber,
  });
  return getSignedUrl(client, cmd, { expiresIn: opts.expiresInSeconds || 900 });
}

export async function listUploadedS3Parts(opts: {
  key: string;
  uploadId: string;
}): Promise<Array<{ partNumber: number; etag: string; size: number }>> {
  const { client, config } = getS3Client();
  const parts: Array<{ partNumber: number; etag: string; size: number }> = [];
  let marker: string | undefined;

  while (true) {
    const out = await client.send(
      new ListPartsCommand({
        Bucket: config.bucket,
        Key: opts.key,
        UploadId: opts.uploadId,
        PartNumberMarker: marker,
      })
    );
    for (const p of out.Parts || []) {
      if (p.PartNumber && p.ETag) {
        parts.push({
          partNumber: p.PartNumber,
          etag: p.ETag.replace(/"/g, ''),
          size: Number(p.Size || 0),
        });
      }
    }
    if (!out.IsTruncated || !out.NextPartNumberMarker) break;
    marker = String(out.NextPartNumberMarker);
  }

  parts.sort((a, b) => a.partNumber - b.partNumber);
  return parts;
}

export async function completeS3MultipartUpload(opts: {
  key: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
}): Promise<void> {
  const { client, config } = getS3Client();
  const sorted = [...opts.parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => ({
      PartNumber: p.partNumber,
      ETag: p.etag.startsWith('"') ? p.etag : `"${p.etag}"`,
    }));

  await client.send(
    new CompleteMultipartUploadCommand({
      Bucket: config.bucket,
      Key: opts.key,
      UploadId: opts.uploadId,
      MultipartUpload: { Parts: sorted },
    })
  );
}

export async function abortS3MultipartUpload(opts: {
  key: string;
  uploadId: string;
}): Promise<void> {
  const { client, config } = getS3Client();
  try {
    await client.send(
      new AbortMultipartUploadCommand({
        Bucket: config.bucket,
        Key: opts.key,
        UploadId: opts.uploadId,
      })
    );
  } catch {
    // Ignore if already aborted or completed
  }
}

export async function deleteS3Object(key: string): Promise<void> {
  const config = getObjectStorageConfig();
  if (!config.configured || !key) return;
  try {
    const { client } = getS3Client();
    await client.send(
      new DeleteObjectCommand({
        Bucket: config.bucket,
        Key: key,
      })
    );
  } catch {
    // Best-effort cleanup
  }
}

export async function streamS3ObjectToFile(opts: {
  key: string;
  destFilePath: string;
  maxAllowedBytes?: number;
}): Promise<{ bytesWritten: number; sha256: string }> {
  const { client, config } = getS3Client();
  fs.mkdirSync(path.dirname(opts.destFilePath), { recursive: true });

  const out = await client.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: opts.key,
    })
  );

  if (!out.Body) {
    throw new Error('Object storage returned an empty stream for completed upload.');
  }

  const nodeStream =
    out.Body instanceof Readable
      ? out.Body
      : Readable.fromWeb(out.Body as unknown as Parameters<typeof Readable.fromWeb>[0]);

  const hash = crypto.createHash('sha256');
  let bytesWritten = 0;

  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytesWritten += chunk.length;
      if (opts.maxAllowedBytes && bytesWritten > opts.maxAllowedBytes) {
        cb(new Error('Downloaded archive exceeded server storage safety limit.'));
        return;
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  await pipeline(nodeStream, meter, fs.createWriteStream(opts.destFilePath, { mode: 0o600 }));
  return {
    bytesWritten,
    sha256: hash.digest('hex'),
  };
}
