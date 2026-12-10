import { UploadSessionRecord, ZipInspection, ZipUploadRecord } from '../types';
import { API_BASE, ApiError, apiFetch, getMemoryAuthToken } from './api';

export type ZipUploadStage =
  | 'idle'
  | 'initializing'
  | 'uploading'
  | 'paused'
  | 'retrying'
  | 'offline_wait'
  | 'assembling'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface ZipUploadProgress {
  stage: ZipUploadStage;
  sessionId: string | null;
  storageMode: 's3_multipart' | 'local_chunked';
  providerLabel: string;
  uploadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  completedParts: number;
  totalParts: number;
  chunkSizeBytes: number;
  attempt: number;
  statusDetail: string;
}

export interface ZipUploadCompleteResult {
  upload: ZipUploadRecord;
  inspection: ZipInspection;
}

class PausedSignal extends Error {
  constructor() {
    super('Upload paused');
  }
}

class CancelledSignal extends Error {
  constructor() {
    super('Upload cancelled');
  }
}

class ProxyChunkTooLargeSignal extends Error {
  constructor() {
    super('Proxy rejected chunk size with HTTP 413');
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMobileOrSlowConnection(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const conn = (navigator as any).connection;
  const slowNet = Boolean(conn?.saveData || conn?.effectiveType === '2g' || conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '3g');
  return isMobile || slowNet;
}

function waitForOnline(shouldStop: () => boolean): Promise<void> {
  if (typeof window === 'undefined' || navigator.onLine) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      window.removeEventListener('online', onOnline);
      if (timer) clearInterval(timer);
    };
    const onOnline = () => {
      cleanup();
      resolve();
    };
    window.addEventListener('online', onOnline);
    timer = setInterval(() => {
      if (shouldStop() || navigator.onLine) {
        cleanup();
        resolve();
      }
    }, 500);
  });
}

export class ResumableZipController {
  private file: File | null = null;
  private session: UploadSessionRecord | null = null;
  private providerLabel = 'Streaming Storage';
  private stage: ZipUploadStage = 'idle';
  private pauseRequested = false;
  private cancelRequested = false;
  private activeXhrs = new Set<XMLHttpRequest>();
  private completedParts = new Set<number>();
  private inFlightBytes = new Map<number, number>();
  private completedPartSizes = new Map<number, number>();
  private speedBytesPerSec = 0;
  private lastSampleTime = 0;
  private lastSampleBytes = 0;
  private onProgress: (progress: ZipUploadProgress) => void;
  private preferredChunkSizeBytes?: number;

  constructor(onProgress: (progress: ZipUploadProgress) => void, preferredChunkSizeBytes?: number) {
    this.onProgress = onProgress;
    this.preferredChunkSizeBytes = preferredChunkSizeBytes;
  }

  getSessionId(): string | null {
    return this.session?.id || null;
  }

  getStage(): ZipUploadStage {
    return this.stage;
  }

  private emit(extra: Partial<ZipUploadProgress> = {}) {
    const totalBytes = this.file?.size || this.session?.total_size_bytes || 0;
    const totalParts = this.session?.total_parts || 0;

    let uploadedBytes = 0;
    for (const partNo of this.completedParts) {
      uploadedBytes += this.completedPartSizes.get(partNo) || this.getPartExpectedSize(partNo);
    }
    for (const [partNo, loaded] of this.inFlightBytes.entries()) {
      if (!this.completedParts.has(partNo)) {
        uploadedBytes += loaded;
      }
    }
    if (totalBytes > 0) {
      uploadedBytes = Math.min(totalBytes, uploadedBytes);
    }

    const now = Date.now();
    if (this.stage === 'uploading') {
      if (this.lastSampleTime === 0) {
        this.lastSampleTime = now;
        this.lastSampleBytes = uploadedBytes;
      } else {
        const dtSec = (now - this.lastSampleTime) / 1000;
        if (dtSec >= 0.45) {
          const deltaBytes = Math.max(0, uploadedBytes - this.lastSampleBytes);
          const instantSpeed = deltaBytes / dtSec;
          this.speedBytesPerSec =
            this.speedBytesPerSec > 0 ? this.speedBytesPerSec * 0.65 + instantSpeed * 0.35 : instantSpeed;
          this.lastSampleTime = now;
          this.lastSampleBytes = uploadedBytes;
        }
      }
    } else if (this.stage !== 'retrying') {
      this.speedBytesPerSec = 0;
      this.lastSampleTime = 0;
    }

    const remainingBytes = Math.max(0, totalBytes - uploadedBytes);
    const etaSeconds =
      this.stage === 'uploading' && this.speedBytesPerSec > 1024
        ? remainingBytes / this.speedBytesPerSec
        : null;

    const percent =
      this.stage === 'completed'
        ? 100
        : totalBytes > 0
          ? Math.min(99.9, Number(((uploadedBytes / totalBytes) * 100).toFixed(1)))
          : 0;

    this.onProgress({
      stage: this.stage,
      sessionId: this.session?.id || null,
      storageMode: this.session?.storage_mode || 'local_chunked',
      providerLabel: this.providerLabel,
      uploadedBytes,
      totalBytes,
      percent,
      speedBytesPerSec: this.speedBytesPerSec,
      etaSeconds,
      completedParts: this.completedParts.size,
      totalParts,
      chunkSizeBytes: this.session?.chunk_size_bytes || this.preferredChunkSizeBytes || 5 * 1024 * 1024,
      attempt: extra.attempt ?? 1,
      statusDetail: extra.statusDetail ?? '',
      ...extra,
    });
  }

  private getPartExpectedSize(partNumber: number): number {
    if (!this.session) return 0;
    const chunkSize = this.session.chunk_size_bytes;
    const total = this.session.total_size_bytes;
    const start = (partNumber - 1) * chunkSize;
    return Math.max(0, Math.min(chunkSize, total - start));
  }

  pause() {
    if (this.stage !== 'uploading' && this.stage !== 'retrying' && this.stage !== 'offline_wait') {
      return;
    }
    this.pauseRequested = true;
    this.stage = 'paused';
    for (const xhr of this.activeXhrs) {
      xhr.abort();
    }
    this.activeXhrs.clear();
    this.inFlightBytes.clear();
    this.emit({
      stage: 'paused',
      statusDetail: 'Upload paused. Progress saved safely — click Resume to continue from this chunk.',
    });
  }

  async cancel() {
    this.cancelRequested = true;
    this.pauseRequested = false;
    this.stage = 'cancelled';
    for (const xhr of this.activeXhrs) {
      xhr.abort();
    }
    this.activeXhrs.clear();
    this.inFlightBytes.clear();

    if (this.session?.id) {
      try {
        await apiFetch(`/api/zip/multipart/${this.session.id}/abort`, { method: 'POST' });
      } catch {
        // Ignore cleanup failures if session already expired
      }
    }

    this.emit({
      stage: 'cancelled',
      statusDetail: 'Upload cancelled and temporary chunks cleaned up.',
    });
  }

  async start(file: File, existingSession?: UploadSessionRecord): Promise<ZipUploadCompleteResult | null> {
    this.file = file;
    this.pauseRequested = false;
    this.cancelRequested = false;
    this.completedParts.clear();
    this.completedPartSizes.clear();
    this.inFlightBytes.clear();
    this.speedBytesPerSec = 0;
    this.lastSampleTime = 0;

    if (existingSession) {
      if (existingSession.total_size_bytes !== file.size) {
        throw new ApiError(
          `Selected file size (${file.size} bytes) does not match interrupted session "${existingSession.original_filename}" (${existingSession.total_size_bytes} bytes). Select the exact same ZIP archive to resume.`,
          400
        );
      }
      this.stage = 'initializing';
      this.session = existingSession;
      this.emit({ stage: 'initializing', statusDetail: 'Refreshing uploaded chunk state from server...' });

      const fresh = await apiFetch<{ session: UploadSessionRecord }>(`/api/zip/multipart/${existingSession.id}`);
      this.session = fresh.session;
      this.hydrateCompletedParts(fresh.session);
    } else {
      await this.initFreshSession(this.preferredChunkSizeBytes);
    }

    return this.runUploadLoop();
  }

  async resume(): Promise<ZipUploadCompleteResult | null> {
    if (!this.file || !this.session) {
      throw new ApiError('No paused upload session to resume.', 400);
    }
    this.pauseRequested = false;
    this.cancelRequested = false;
    this.stage = 'initializing';
    this.emit({ stage: 'initializing', statusDetail: 'Checking saved chunks on server...' });

    const fresh = await apiFetch<{ session: UploadSessionRecord }>(`/api/zip/multipart/${this.session.id}`);
    this.session = fresh.session;
    this.hydrateCompletedParts(fresh.session);

    return this.runUploadLoop();
  }

  private hydrateCompletedParts(session: UploadSessionRecord) {
    this.completedParts.clear();
    this.completedPartSizes.clear();
    for (const partNo of session.uploaded_parts || []) {
      this.completedParts.add(partNo);
      this.completedPartSizes.set(partNo, this.getPartExpectedSize(partNo));
    }
  }

  private async initFreshSession(chunkSizeOverride?: number) {
    if (!this.file) throw new Error('No file selected.');
    this.stage = 'initializing';
    this.emit({ stage: 'initializing', statusDetail: 'Initializing resumable upload session...' });

    const mobileOrSlow = isMobileOrSlowConnection();
    const effectiveOverride =
      chunkSizeOverride ??
      (mobileOrSlow && (!this.preferredChunkSizeBytes || this.preferredChunkSizeBytes <= 5 * 1024 * 1024)
        ? 1024 * 1024
        : this.preferredChunkSizeBytes);

    const res = await apiFetch<{ session: UploadSessionRecord; providerLabel: string }>('/api/zip/multipart/init', {
      method: 'POST',
      json: {
        filename: this.file.name,
        totalSizeBytes: this.file.size,
        chunkSizeBytes: effectiveOverride,
      },
    });
    this.session = res.session;
    this.providerLabel = res.providerLabel || (res.session.storage_mode === 's3_multipart' ? 'S3 Object Storage' : 'Chunked Disk Stream');
    this.hydrateCompletedParts(res.session);
  }

  private async runUploadLoop(): Promise<ZipUploadCompleteResult | null> {
    if (!this.file || !this.session) return null;

    this.stage = 'uploading';
    this.lastSampleTime = Date.now();
    this.lastSampleBytes = Array.from(this.completedParts).reduce(
      (acc, p) => acc + (this.completedPartSizes.get(p) || this.getPartExpectedSize(p)),
      0
    );

    this.emit({
      stage: 'uploading',
      statusDetail:
        this.session.storage_mode === 's3_multipart'
          ? `Uploading directly to ${this.providerLabel} (${this.session.total_parts} parts)...`
          : `Streaming resumable chunks (${this.session.total_parts} parts)...`,
    });

    const missingParts: number[] = [];
    for (let partNo = 1; partNo <= this.session.total_parts; partNo++) {
      if (!this.completedParts.has(partNo)) {
        missingParts.push(partNo);
      }
    }

    const concurrency =
      this.session.storage_mode === 's3_multipart'
        ? isMobileOrSlowConnection()
          ? 2
          : 3
        : isMobileOrSlowConnection()
          ? 1
          : 2;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < missingParts.length) {
        if (this.cancelRequested) throw new CancelledSignal();
        if (this.pauseRequested) throw new PausedSignal();

        const idx = cursor++;
        const partNumber = missingParts[idx];
        await this.uploadSinglePartWithRetry(partNumber);
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, missingParts.length)) }, () => worker()));
    } catch (err: any) {
      if (err instanceof PausedSignal || this.pauseRequested) {
        return null;
      }
      if (err instanceof CancelledSignal || this.cancelRequested) {
        return null;
      }
      if (err instanceof ProxyChunkTooLargeSignal && this.session.storage_mode === 'local_chunked') {
        const nextSize =
          this.session.chunk_size_bytes > 2 * 1024 * 1024
            ? 2 * 1024 * 1024
            : this.session.chunk_size_bytes > 1024 * 1024
              ? 1024 * 1024
              : 512 * 1024;
        if (nextSize < this.session.chunk_size_bytes) {
          try {
            await apiFetch(`/api/zip/multipart/${this.session.id}/abort`, { method: 'POST' });
          } catch {
            // ignore
          }
          this.completedParts.clear();
          this.completedPartSizes.clear();
          this.inFlightBytes.clear();
          await this.initFreshSession(nextSize);
          return this.runUploadLoop();
        }
      }
      this.stage = 'error';
      const message = err?.message || 'Chunk upload failed.';
      this.emit({ stage: 'error', statusDetail: message });
      throw err;
    }

    if (this.pauseRequested) return null;
    if (this.cancelRequested) return null;

    this.stage = 'assembling';
    this.emit({
      stage: 'assembling',
      statusDetail:
        this.session.storage_mode === 's3_multipart'
          ? 'Finalizing object storage multipart upload, verifying SHA-256 & streaming extraction...'
          : 'Verifying integrity (SHA-256), validating ZIP safety & streaming extraction...',
    });

    const result = await apiFetch<ZipUploadCompleteResult>(`/api/zip/multipart/${this.session.id}/complete`, {
      method: 'POST',
    });

    this.stage = 'completed';
    this.emit({
      stage: 'completed',
      percent: 100,
      uploadedBytes: this.file.size,
      etaSeconds: 0,
      statusDetail: 'Archive verified and extracted securely.',
    });

    return result;
  }

  private async uploadSinglePartWithRetry(partNumber: number): Promise<void> {
    if (!this.file || !this.session) return;

    const maxAttempts = 6;
    const start = (partNumber - 1) * this.session.chunk_size_bytes;
    const end = Math.min(this.file.size, start + this.session.chunk_size_bytes);
    const chunkBlob = this.file.slice(start, end);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.cancelRequested) throw new CancelledSignal();
      if (this.pauseRequested) throw new PausedSignal();

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        this.stage = 'offline_wait';
        this.emit({
          stage: 'offline_wait',
          attempt,
          statusDetail: `Internet disconnected on chunk #${partNumber}. Waiting for connection to resume automatically...`,
        });
        await waitForOnline(() => this.pauseRequested || this.cancelRequested);
        if (this.cancelRequested) throw new CancelledSignal();
        if (this.pauseRequested) throw new PausedSignal();
        this.stage = 'uploading';
      }

      try {
        if (this.session.storage_mode === 's3_multipart') {
          const signed = await apiFetch<{ partNumber: number; url: string }>(
            `/api/zip/multipart/${this.session.id}/sign-part`,
            {
              method: 'POST',
              json: { partNumber },
            }
          );

          const { etag } = await this.xhrSendChunk('PUT', signed.url, chunkBlob, partNumber, false);
          if (!etag) {
            throw new ApiError(
              'Object storage bucket CORS did not expose the ETag header. Add ExposeHeaders: ["ETag"] to bucket CORS rules.',
              400
            );
          }

          await apiFetch(`/api/zip/multipart/${this.session.id}/record-part`, {
            method: 'POST',
            json: {
              partNumber,
              sizeBytes: chunkBlob.size,
              etag,
            },
          });
        } else {
          const url = `${API_BASE}/api/zip/multipart/${this.session.id}/parts/${partNumber}`;
          await this.xhrSendChunk('POST', url, chunkBlob, partNumber, true);
        }

        this.inFlightBytes.delete(partNumber);
        this.completedParts.add(partNumber);
        this.completedPartSizes.set(partNumber, chunkBlob.size);
        this.stage = 'uploading';
        this.emit({
          stage: 'uploading',
          attempt: 1,
          statusDetail:
            this.session.storage_mode === 's3_multipart'
              ? `Direct upload to ${this.providerLabel}: ${this.completedParts.size}/${this.session.total_parts} chunks`
              : `Chunk ${this.completedParts.size}/${this.session.total_parts} stored securely`,
        });
        return;
      } catch (err: any) {
        this.inFlightBytes.delete(partNumber);
        if (this.cancelRequested) throw new CancelledSignal();
        if (this.pauseRequested) throw new PausedSignal();
        if (err instanceof ProxyChunkTooLargeSignal) throw err;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 507 || err.status === 410)) {
          throw err;
        }
        if (attempt >= maxAttempts) {
          throw err;
        }

        const backoffMs = Math.min(25_000, 1000 * Math.pow(2, attempt - 1));
        this.stage = 'retrying';
        this.emit({
          stage: 'retrying',
          attempt: attempt + 1,
          statusDetail: `Chunk #${partNumber} interrupted (${err?.message || 'network error'}). Retrying automatically in ${Math.round(backoffMs / 1000)}s (attempt ${attempt + 1}/${maxAttempts})...`,
        });
        await delay(backoffMs);
      }
    }
  }

  private xhrSendChunk(
    method: 'PUT' | 'POST',
    url: string,
    chunkBlob: Blob,
    partNumber: number,
    withAppAuthHeaders: boolean
  ): Promise<{ etag: string | null }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      this.activeXhrs.add(xhr);

      xhr.open(method, url, true);
      xhr.timeout = 180_000;
      if (withAppAuthHeaders) {
        xhr.withCredentials = true;
        xhr.setRequestHeader('X-Requested-With', 'waqas-cloud');
        const token = getMemoryAuthToken();
        if (token) {
          xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        }
      }
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) {
          this.inFlightBytes.set(partNumber, Math.min(chunkBlob.size, ev.loaded));
          this.emit();
        }
      };

      xhr.onload = () => {
        this.activeXhrs.delete(xhr);
        if (xhr.status >= 200 && xhr.status < 300) {
          const etagHeader = xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag');
          let jsonEtag: string | null = null;
          if (!etagHeader && xhr.responseText) {
            try {
              const parsed = JSON.parse(xhr.responseText);
              jsonEtag = parsed?.etag || null;
            } catch {
              jsonEtag = null;
            }
          }
          resolve({ etag: (etagHeader || jsonEtag || '').replace(/"/g, '').trim() || null });
          return;
        }

        if (xhr.status === 413 && withAppAuthHeaders && this.completedParts.size === 0) {
          reject(new ProxyChunkTooLargeSignal());
          return;
        }

        let errMsg = `Chunk #${partNumber} failed (HTTP ${xhr.status})`;
        let parsed: Record<string, unknown> = {};
        if (xhr.responseText) {
          try {
            parsed = JSON.parse(xhr.responseText);
            if (typeof parsed.error === 'string' && parsed.error) {
              errMsg = parsed.error;
            }
          } catch {
            // ignore non-JSON proxy error text
          }
        }
        reject(new ApiError(errMsg, xhr.status, parsed));
      };

      xhr.onerror = () => {
        this.activeXhrs.delete(xhr);
        reject(new ApiError(`Network interrupted on chunk #${partNumber}.`, 0));
      };

      xhr.ontimeout = () => {
        this.activeXhrs.delete(xhr);
        reject(new ApiError(`Chunk #${partNumber} timed out. Retrying...`, 0));
      };

      xhr.onabort = () => {
        this.activeXhrs.delete(xhr);
        reject(this.cancelRequested ? new CancelledSignal() : new PausedSignal());
      };

      xhr.send(chunkBlob);
    });
  }
}
