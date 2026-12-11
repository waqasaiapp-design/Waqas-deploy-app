// In-memory auth token store (never stored in localStorage or sessionStorage)
let memoryAuthToken: string | null = null;

type SessionExpiredListener = (info: { message: string; code?: string }) => void;
const sessionExpiredListeners = new Set<SessionExpiredListener>();

export function onSessionExpired(listener: SessionExpiredListener): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

export function setMemoryAuthToken(token: string | null) {
  memoryAuthToken = token;
}

export function getMemoryAuthToken(): string | null {
  return memoryAuthToken;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  data: Record<string, unknown>;

  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = typeof data?.code === 'string' ? data.code : undefined;
    this.data = data;
  }
}

export const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') || '';

export async function apiFetch<T = any>(
  path: string,
  options: RequestInit & { json?: unknown; skipSessionExpiryHandling?: boolean } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'waqas-cloud',
    ...(options.headers as Record<string, string> | undefined),
  };

  if (memoryAuthToken) {
    headers['Authorization'] = `Bearer ${memoryAuthToken}`;
  }

  let body = options.body;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  }

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
      body,
      credentials: 'include',
    });
  } catch (networkErr: any) {
    throw new ApiError(
      networkErr?.name === 'AbortError'
        ? 'Request timed out waiting for the WAQAS CLOUD server.'
        : 'Unable to reach the WAQAS CLOUD server. Check your internet connection or server status.',
      0,
      { code: 'NETWORK_ERROR', cause: networkErr?.message }
    );
  }

  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    const trimmed = text.trim();
    const isHtml = /^<!doctype html/i.test(trimmed) || /^<html/i.test(trimmed);
    const cleaned = isHtml
      ? `Server gateway returned HTTP ${res.status} (${res.statusText || 'unexpected HTML response'}). Please retry shortly.`
      : trimmed.slice(0, 300) || `Unexpected server response (${res.status})`;
    data = { error: cleaned };
  }

  if (!res.ok) {
    const err = new ApiError(data?.error || `Request failed (${res.status})`, res.status, data);
    const isAuthCredentialEndpoint =
      path.startsWith('/api/auth/login') ||
      path.startsWith('/api/auth/signup') ||
      path.startsWith('/api/auth/me') ||
      path.startsWith('/api/github/');

    if (res.status === 401 && !options.skipSessionExpiryHandling && !isAuthCredentialEndpoint) {
      memoryAuthToken = null;
      sessionExpiredListeners.forEach((cb) =>
        cb({ message: err.message, code: err.code })
      );
    }
    throw err;
  }

  return data as T;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return 'N/A';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '—';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso.endsWith('Z') || iso.includes('+') ? iso : `${iso.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return iso;
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return `${Math.max(0, diffSec)}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return date.toLocaleDateString();
}

export function uploadZipWithProgress<T = any>(
  file: File,
  onProgress: (percent: number) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const url = `${API_BASE}/api/zip/upload`;
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'waqas-cloud');
    if (memoryAuthToken) {
      xhr.setRequestHeader('Authorization', `Bearer ${memoryAuthToken}`);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      let data: any = {};
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        data = { error: xhr.responseText || 'Unexpected server response.' };
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve(data as T);
        return;
      }

      const err = new ApiError(data?.error || `Upload failed (${xhr.status})`, xhr.status, data);
      if (xhr.status === 401) {
        memoryAuthToken = null;
        sessionExpiredListeners.forEach((cb) => cb({ message: err.message, code: err.code }));
      }
      reject(err);
    };

    xhr.onerror = () => {
      reject(new ApiError('Network error while uploading ZIP archive.', 0));
    };

    const form = new FormData();
    form.append('archive', file);
    xhr.send(form);
  });
}
