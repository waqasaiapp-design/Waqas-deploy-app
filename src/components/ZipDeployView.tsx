import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Cpu,
  FileArchive,
  FolderOpen,
  HardDrive,
  Info,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  apiFetch,
  ApiError,
  formatBytes,
  formatDuration,
  formatRelativeTime,
  formatSpeed,
} from '../lib/api';
import { ResumableZipController, ZipUploadProgress } from '../lib/zipUploader';
import {
  Project,
  RuntimeType,
  Service,
  UploadSessionRecord,
  User,
  ZipInspection,
  ZipUploadCapabilities,
  ZipUploadRecord,
} from '../types';

interface ZipDeployViewProps {
  user: User;
  isOnline: boolean;
  onDeployedService: (serviceId: string) => void;
}

interface EnvRow {
  key: string;
  value: string;
  isSecret: boolean;
}

export const ZipDeployView: React.FC<ZipDeployViewProps> = ({
  user,
  isOnline,
  onDeployedService,
}) => {
  const canWrite = user.role !== 'viewer';
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const resumeInputRef = useRef<HTMLInputElement | null>(null);
  const controllerRef = useRef<ResumableZipController | null>(null);

  const [capabilities, setCapabilities] = useState<ZipUploadCapabilities | null>(null);
  const [uploads, setUploads] = useState<ZipUploadRecord[]>([]);
  const [activeSessions, setActiveSessions] = useState<UploadSessionRecord[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const [dragging, setDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [resumingTargetSession, setResumingTargetSession] = useState<UploadSessionRecord | null>(null);
  const [progressState, setProgressState] = useState<ZipUploadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [activeUpload, setActiveUpload] = useState<ZipUploadRecord | null>(null);
  const [inspection, setInspection] = useState<ZipInspection | null>(null);
  const [detectingRoot, setDetectingRoot] = useState(false);

  const [projectMode, setProjectMode] = useState<'new' | 'existing'>('new');
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectEnv, setNewProjectEnv] = useState<'production' | 'staging' | 'development'>('production');
  const [serviceName, setServiceName] = useState('');
  const [rootDirectory, setRootDirectory] = useState('');
  const [runtimeType, setRuntimeType] = useState<RuntimeType>('nodejs');
  const [buildCommand, setBuildCommand] = useState('');
  const [startCommand, setStartCommand] = useState('');
  const [dockerfilePath, setDockerfilePath] = useState('Dockerfile');
  const [port, setPort] = useState(3000);
  const [cpuLimit, setCpuLimit] = useState('1');
  const [memoryLimitMb, setMemoryLimitMb] = useState(1024);
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  const [deploying, setDeploying] = useState(false);

  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;

  const loadInitialData = useCallback(async () => {
    try {
      setLoadingHistory(true);
      const [capRes, uploadsRes, sessionsRes, projectsRes] = await Promise.all([
        apiFetch<ZipUploadCapabilities>('/api/zip/capabilities'),
        apiFetch<{ uploads: ZipUploadRecord[] }>('/api/zip/uploads'),
        apiFetch<{ sessions: UploadSessionRecord[] }>('/api/zip/multipart/active'),
        apiFetch<{ projects: Project[] }>('/api/projects'),
      ]);
      setCapabilities(capRes);
      setUploads(uploadsRes.uploads || []);
      setActiveSessions(sessionsRes.sessions || []);
      const projList = projectsRes.projects || [];
      setProjects(projList);
      if (projList.length > 0 && !selectedProjectIdRef.current) {
        setSelectedProjectId(projList[0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load ZIP upload workspace.');
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    loadInitialData();
  }, [loadInitialData]);

  useEffect(() => {
    const uploadingNow =
      progressState !== null &&
      ['initializing', 'uploading', 'retrying', 'offline_wait', 'assembling'].includes(progressState.stage);
    if (!uploadingNow) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [progressState]);

  const applyInspectionDefaults = (upload: ZipUploadRecord, insp: ZipInspection) => {
    setActiveUpload(upload);
    setInspection(insp);
    setRootDirectory(insp.rootSubdir || '');
    setRuntimeType(insp.runtimeType);
    setBuildCommand(insp.suggestedBuildCommand || '');
    setStartCommand(insp.suggestedStartCommand || '');
    setPort(insp.suggestedPort || 3000);
    setDockerfilePath('Dockerfile');

    if (upload.uncompressed_size_bytes >= 250 * 1024 * 1024) {
      setCpuLimit('2');
      setMemoryLimitMb(2048);
    } else {
      setCpuLimit('1');
      setMemoryLimitMb(1024);
    }

    const baseName =
      upload.original_filename
        .replace(/\.zip$/i, '')
        .replace(/-main$|-master$/i, '')
        .replace(/[^A-Za-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'zip-app';
    setNewProjectName((prev) => prev || baseName);
    setServiceName((prev) => prev || baseName.toLowerCase());
  };

  const startUploadFlow = async (file: File, existingSession?: UploadSessionRecord) => {
    if (!canWrite) {
      setError('Viewer accounts cannot upload or deploy projects.');
      return;
    }
    if (!isOnline) {
      setError('Uploading a ZIP archive requires an active internet connection.');
      return;
    }

    setError(null);
    setSelectedFile(file);

    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('Please select a valid .zip archive file (e.g. downloaded from GitHub or zipped locally).');
      return;
    }

    const controller = new ResumableZipController(
      (prog) => {
        setProgressState(prog);
      },
      capabilities?.chunkSizeBytes
    );
    controllerRef.current = controller;

    try {
      const result = await controller.start(file, existingSession);
      if (result) {
        setNewProjectName('');
        setServiceName('');
        applyInspectionDefaults(result.upload, result.inspection);
        await loadInitialData();
      } else {
        await loadInitialData();
      }
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : err?.message || 'Failed to upload and extract ZIP.');
      await loadInitialData();
    }
  };

  const handlePauseUpload = () => {
    controllerRef.current?.pause();
  };

  const handleResumeActiveUpload = async () => {
    if (!controllerRef.current) return;
    setError(null);
    try {
      const result = await controllerRef.current.resume();
      if (result) {
        setNewProjectName('');
        setServiceName('');
        applyInspectionDefaults(result.upload, result.inspection);
        await loadInitialData();
      }
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : err?.message || 'Failed to resume upload.');
      await loadInitialData();
    }
  };

  const handleCancelActiveUpload = async () => {
    if (!controllerRef.current) return;
    await controllerRef.current.cancel();
    setProgressState(null);
    setSelectedFile(null);
    controllerRef.current = null;
    await loadInitialData();
  };

  const handleAbortStoredSession = async (sessionId: string) => {
    setError(null);
    try {
      await apiFetch(`/api/zip/multipart/${sessionId}/abort`, { method: 'POST' });
      await loadInitialData();
    } catch (err: any) {
      setError(err?.message || 'Failed to abort incomplete upload session.');
    }
  };

  const handleResumeUpload = async (uploadId: string) => {
    setError(null);
    setDetectingRoot(true);
    try {
      const res = await apiFetch<{ upload: ZipUploadRecord; inspection: ZipInspection }>(
        `/api/zip/uploads/${uploadId}`
      );
      setNewProjectName('');
      setServiceName('');
      applyInspectionDefaults(res.upload, res.inspection);
    } catch (err: any) {
      setError(err?.message || 'Unable to load extracted ZIP workspace.');
    } finally {
      setDetectingRoot(false);
    }
  };

  const handleRootDirChange = async (nextRoot: string) => {
    if (!activeUpload) return;
    setRootDirectory(nextRoot);
    setDetectingRoot(true);
    setError(null);
    try {
      const res = await apiFetch<{ upload: ZipUploadRecord; inspection: ZipInspection }>(
        `/api/zip/uploads/${activeUpload.id}/detect?rootDir=${encodeURIComponent(nextRoot)}`
      );
      setActiveUpload(res.upload);
      setInspection(res.inspection);
      setRuntimeType(res.inspection.runtimeType);
      setBuildCommand(res.inspection.suggestedBuildCommand || '');
      setStartCommand(res.inspection.suggestedStartCommand || '');
      setPort(res.inspection.suggestedPort || 3000);
    } catch (err: any) {
      setError(err?.message || 'Failed to re-detect framework in selected directory.');
    } finally {
      setDetectingRoot(false);
    }
  };

  const handleDeleteUpload = async (uploadId: string) => {
    setError(null);
    try {
      await apiFetch(`/api/zip/uploads/${uploadId}`, { method: 'DELETE' });
      if (activeUpload?.id === uploadId) {
        setActiveUpload(null);
        setInspection(null);
      }
      await loadInitialData();
    } catch (err: any) {
      setError(err?.message || 'Failed to delete ZIP workspace.');
    }
  };

  const handleAddEnvRow = () => {
    setEnvRows((prev) => [...prev, { key: '', value: '', isSecret: true }]);
  };

  const handleUpdateEnvRow = (idx: number, patch: Partial<EnvRow>) => {
    setEnvRows((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const handleRemoveEnvRow = (idx: number) => {
    setEnvRows((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleConfigureAndDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeUpload) return;

    setDeploying(true);
    setError(null);

    const validEnvs = envRows
      .filter((r) => r.key.trim().length > 0)
      .map((r) => ({
        key: r.key.trim(),
        value: r.value,
        isSecret: r.isSecret,
      }));

    try {
      const res = await apiFetch<{
        projectId: string;
        service: Service;
        deployment: { id: string } | null;
      }>(`/api/zip/uploads/${activeUpload.id}/configure`, {
        method: 'POST',
        json: {
          projectMode,
          projectId: projectMode === 'existing' ? selectedProjectId : '',
          newProjectName: projectMode === 'new' ? newProjectName.trim() : '',
          newProjectEnvironment: newProjectEnv,
          serviceName: serviceName.trim(),
          rootDirectory: rootDirectory.trim(),
          runtimeType,
          detectedFramework: inspection?.detectedFramework || runtimeType,
          buildCommand: buildCommand.trim(),
          startCommand: startCommand.trim(),
          dockerfilePath: dockerfilePath.trim() || 'Dockerfile',
          port: Number(port) || 3000,
          cpuLimit,
          memoryLimitMb: Number(memoryLimitMb) || 1024,
          deployNow: true,
          envVars: validEnvs,
        },
      });

      onDeployedService(res.service.id);
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : err?.message || 'Failed to configure ZIP deployment.');
      setDeploying(false);
    }
  };

  const isUploadingBusy =
    progressState !== null &&
    ['initializing', 'uploading', 'retrying', 'offline_wait', 'assembling'].includes(progressState.stage);
  const isPaused = progressState?.stage === 'paused';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Deploy from ZIP Archive
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Resumable, chunked upload with automatic retry, integrity verification, and zero-RAM streaming extraction for small, medium, or multi-gigabyte projects.
          </p>
        </div>

        {activeUpload && (
          <button
            type="button"
            onClick={() => {
              setActiveUpload(null);
              setInspection(null);
              setSelectedFile(null);
              setProgressState(null);
            }}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-800 bg-[#111622] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Upload Another ZIP</span>
          </button>
        )}
      </div>

      {capabilities && !activeUpload && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-slate-100 font-semibold">
              <HardDrive className="h-4 w-4 text-violet-400" />
              <span>
                {capabilities.objectStorageConfigured
                  ? `Direct Multipart Storage (${capabilities.providerLabel})`
                  : 'Resumable Chunked Streaming Mode'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-300 tabular-nums">
              <span>
                App Cap:{' '}
                <strong className="text-emerald-400">
                  {capabilities.maxApplicationLimitBytes
                    ? formatBytes(capabilities.maxApplicationLimitBytes)
                    : 'Unrestricted (No 50MB/100MB/1GB limit)'}
                </strong>
              </span>
              {capabilities.disk.usableDiskBytes !== null && (
                <span>
                  Usable Extraction Volume:{' '}
                  <strong className="text-slate-100">
                    {formatBytes(capabilities.disk.usableDiskBytes)}
                  </strong>
                </span>
              )}
              <span>
                Chunk Size: <strong>{formatBytes(capabilities.chunkSizeBytes)}</strong>
              </span>
            </div>
          </div>
          {capabilities.notes.length > 0 && (
            <div className="mt-2 space-y-1 text-slate-400 leading-relaxed">
              {capabilities.notes.map((note, idx) => (
                <p key={idx}>• {note}</p>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {!activeUpload && (
        <>
          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-6">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (isUploadingBusy || isPaused) return;
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) startUploadFlow(dropped);
              }}
              className={`rounded-xl border-2 border-dashed p-8 text-center transition-colors ${
                dragging
                  ? 'border-violet-400 bg-violet-500/10'
                  : 'border-slate-700/90 bg-[#0B0F17]'
              }`}
            >
              <Upload className="mx-auto h-9 w-9 text-violet-400" />
              <h2 className="mt-3 font-display text-base font-semibold text-slate-100">
                Drop your project .zip file here (any size)
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Accepts small, medium, and multi-GB archives (GitHub ZIPs, React, Vite, Next.js, Node.js, Python, static sites, Dockerfile). Bounded only by real disk/bucket quota.
              </p>

              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip,application/x-zip-compressed"
                className="hidden"
                onChange={(e) => {
                  const chosen = e.target.files?.[0];
                  if (chosen) startUploadFlow(chosen);
                  e.target.value = '';
                }}
              />

              <input
                ref={resumeInputRef}
                type="file"
                accept=".zip,application/zip,application/x-zip-compressed"
                className="hidden"
                onChange={(e) => {
                  const chosen = e.target.files?.[0];
                  const target = resumingTargetSession;
                  setResumingTargetSession(null);
                  if (chosen && target) {
                    startUploadFlow(chosen, target);
                  }
                  e.target.value = '';
                }}
              />

              <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  disabled={!canWrite || isUploadingBusy || isPaused || !isOnline}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-violet-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                >
                  {isUploadingBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FolderOpen className="h-4 w-4" />
                  )}
                  <span>{isUploadingBusy ? 'Uploading Chunks...' : 'Browse ZIP File'}</span>
                </button>
              </div>

              {selectedFile && progressState && (
                <div className="mx-auto mt-6 max-w-xl rounded-xl border border-slate-800 bg-[#111622] p-4 text-left text-xs space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-mono font-medium text-slate-100">
                        {selectedFile.name}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                        {formatBytes(progressState.uploadedBytes)} / {formatBytes(progressState.totalBytes)} ·{' '}
                        Chunk {progressState.completedParts}/{progressState.totalParts} ({formatBytes(progressState.chunkSizeBytes)})
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums">
                      <div className="text-sm font-semibold text-violet-300">
                        {progressState.percent.toFixed(1)}%
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {progressState.stage === 'uploading'
                          ? `${formatSpeed(progressState.speedBytesPerSec)} · ETA ${formatDuration(progressState.etaSeconds)}`
                          : progressState.stage.toUpperCase()}
                      </div>
                    </div>
                  </div>

                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full transition-all ${
                        progressState.stage === 'paused'
                          ? 'bg-amber-500'
                          : progressState.stage === 'error'
                            ? 'bg-rose-500'
                            : 'bg-violet-500'
                      }`}
                      style={{ width: `${Math.min(100, progressState.percent)}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300">
                    <span className="min-w-0 truncate">{progressState.statusDetail}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      {isUploadingBusy && progressState.stage !== 'assembling' && (
                        <button
                          type="button"
                          onClick={handlePauseUpload}
                          className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-medium text-amber-200 hover:bg-amber-500/20 cursor-pointer"
                        >
                          <Pause className="h-3 w-3" />
                          <span>Pause</span>
                        </button>
                      )}
                      {isPaused && (
                        <button
                          type="button"
                          onClick={handleResumeActiveUpload}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500 cursor-pointer"
                        >
                          <Play className="h-3 w-3" />
                          <span>Resume</span>
                        </button>
                      )}
                      {(isUploadingBusy || isPaused) && progressState.stage !== 'assembling' && (
                        <button
                          type="button"
                          onClick={handleCancelActiveUpload}
                          className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-500/20 cursor-pointer"
                        >
                          <XCircle className="h-3 w-3" />
                          <span>Cancel</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {activeSessions.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-[#111622] p-5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-100">
                    Interrupted / Resumable Uploads
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Select the same .zip file on your device to resume immediately from the last verified chunk.
                  </p>
                </div>
              </div>

              <div className="mt-4 divide-y divide-slate-800/70">
                {activeSessions.map((sess) => {
                  const pct =
                    sess.total_size_bytes > 0
                      ? Math.min(100, (sess.uploaded_bytes / sess.total_size_bytes) * 100)
                      : 0;
                  return (
                    <div
                      key={sess.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 font-medium text-slate-100">
                          <RefreshCw className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                          <span className="truncate font-mono">{sess.original_filename}</span>
                        </div>
                        <div className="font-mono text-[11px] text-slate-400 tabular-nums">
                          {formatBytes(sess.uploaded_bytes)} / {formatBytes(sess.total_size_bytes)} ({pct.toFixed(1)}%) ·{' '}
                          {sess.uploaded_parts.length}/{sess.total_parts} chunks ·{' '}
                          {sess.storage_mode === 's3_multipart' ? 'S3 Multipart' : 'Local Chunked'} ·{' '}
                          {formatRelativeTime(sess.updated_at)}
                        </div>
                        {sess.error_message && (
                          <div className="text-[11px] text-rose-300">{sess.error_message}</div>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!canWrite || isUploadingBusy || isPaused}
                          onClick={() => {
                            setResumingTargetSession(sess);
                            resumeInputRef.current?.click();
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white hover:bg-amber-500 disabled:opacity-50 cursor-pointer"
                        >
                          <Play className="h-3.5 w-3.5" />
                          <span>Select File & Resume</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleAbortStoredSession(sess.id)}
                          className="rounded-lg border border-slate-700 px-2.5 py-1.5 text-slate-300 hover:bg-rose-500/15 hover:text-rose-300 cursor-pointer"
                        >
                          Discard
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
            <h2 className="font-display text-base font-semibold text-slate-100">
              Recent ZIP Workspaces
            </h2>
            {loadingHistory ? (
              <div className="mt-4 h-24 animate-pulse rounded-lg bg-[#0B0F17]" />
            ) : uploads.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">
                No ZIP archives uploaded yet. Upload a .zip above to get started.
              </div>
            ) : (
              <div className="mt-4 divide-y divide-slate-800/70">
                {uploads.map((u) => (
                  <div
                    key={u.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 font-medium text-slate-100">
                        <FileArchive className="h-4 w-4 shrink-0 text-violet-400" />
                        <span className="truncate font-mono">{u.original_filename}</span>
                      </div>
                      <div className="text-slate-400 font-mono tabular-nums">
                        {u.detected_framework} · {formatBytes(u.archive_size_bytes)} · {u.file_count} files ·{' '}
                        {u.storage_mode === 's3_multipart' ? 'S3 Object Storage' : 'Streamed Disk'} ·{' '}
                        {formatRelativeTime(u.created_at)}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {u.service_id ? (
                        <button
                          type="button"
                          onClick={() => onDeployedService(u.service_id!)}
                          className="rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
                        >
                          Open Service
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={!canWrite || detectingRoot}
                        onClick={() => handleResumeUpload(u.id)}
                        className="rounded-lg bg-violet-600/90 px-3 py-1.5 font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                      >
                        Configure
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          onClick={() => handleDeleteUpload(u.id)}
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                          title="Delete ZIP workspace"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {activeUpload && inspection && (
        <form onSubmit={handleConfigureAndDeploy} className="space-y-6">
          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-4">
              <div>
                <div className="flex items-center gap-2 text-xs text-emerald-400 font-medium">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>Archive Integrity Verified & Extracted via Streaming</span>
                </div>
                <h2 className="mt-1 font-display text-lg font-semibold text-slate-50">
                  {activeUpload.original_filename}
                </h2>
                <div className="mt-1 font-mono text-xs text-slate-400 tabular-nums">
                  Detected Stack: <span className="text-slate-100">{inspection.detectedFramework}</span> ·{' '}
                  {activeUpload.file_count} files · {formatBytes(activeUpload.uncompressed_size_bytes)} extracted
                </div>
              </div>

              <div className="text-right font-mono text-xs text-slate-400">
                <div className="flex items-center justify-end gap-1 text-emerald-400">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>SHA-256 Verified</span>
                </div>
                <div className="text-slate-200">{activeUpload.archive_sha256.slice(0, 16)}</div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-slate-400">Detected stack components:</span>
              <span className={`rounded border px-2 py-0.5 font-mono text-[11px] ${inspection.hasPackageJson ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-slate-800 bg-[#0B0F17] text-slate-500'}`}>
                package.json: {inspection.hasPackageJson ? 'Yes' : 'No'}
              </span>
              <span className={`rounded border px-2 py-0.5 font-mono text-[11px] ${inspection.frontendDetected ? 'border-sky-500/40 bg-sky-500/10 text-sky-300' : 'border-slate-800 bg-[#0B0F17] text-slate-500'}`}>
                Frontend: {inspection.frontendDetected ? 'Detected' : 'None'}
              </span>
              <span className={`rounded border px-2 py-0.5 font-mono text-[11px] ${inspection.backendDetected ? 'border-violet-500/40 bg-violet-500/10 text-violet-300' : 'border-slate-800 bg-[#0B0F17] text-slate-500'}`}>
                Backend: {inspection.backendDetected ? 'Detected' : 'None'}
              </span>
            </div>

            <div className="text-xs text-slate-300">
              <span className="text-slate-400">Detected configuration files: </span>
              {inspection.detectedFiles.length > 0 ? (
                <span className="font-mono text-slate-100">
                  {inspection.detectedFiles.join(' · ')}
                </span>
              ) : (
                <span className="text-rose-300">None in selected root directory</span>
              )}
            </div>

            {inspection.validationErrors && inspection.validationErrors.length > 0 && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs text-rose-200 space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-rose-100">
                  <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
                  <span>Project Structure Issue Detected</span>
                </div>
                {inspection.validationErrors.map((errLine, i) => (
                  <p key={i} className="leading-relaxed">
                    • {errLine}
                  </p>
                ))}
              </div>
            )}

            {inspection.instructions.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs text-slate-300 space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-slate-100">
                  <Info className="h-3.5 w-3.5 text-violet-400" />
                  <span>Deployment Guidance</span>
                </div>
                {inspection.instructions.map((line, i) => (
                  <p key={i} className="leading-relaxed text-slate-300">
                    • {line}
                  </p>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-5">
            <h2 className="font-display text-base font-semibold text-slate-100">
              Project, Build & Resource Configuration
            </h2>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setProjectMode('new')}
                className={`min-h-[40px] rounded-lg px-4 py-2 text-xs font-semibold cursor-pointer ${
                  projectMode === 'new'
                    ? 'bg-violet-600 text-white'
                    : 'border border-slate-800 bg-[#0B0F17] text-slate-300'
                }`}
              >
                Create New Project
              </button>
              <button
                type="button"
                disabled={projects.length === 0}
                onClick={() => setProjectMode('existing')}
                className={`min-h-[40px] rounded-lg px-4 py-2 text-xs font-semibold disabled:opacity-40 cursor-pointer ${
                  projectMode === 'existing'
                    ? 'bg-violet-600 text-white'
                    : 'border border-slate-800 bg-[#0B0F17] text-slate-300'
                }`}
              >
                Add to Existing Project ({projects.length})
              </button>
            </div>

            {projectMode === 'new' ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Project Name
                  </label>
                  <input
                    type="text"
                    required
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    placeholder="my-web-app"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Environment
                  </label>
                  <select
                    value={newProjectEnv}
                    onChange={(e) => setNewProjectEnv(e.target.value as any)}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  >
                    <option value="production">Production</option>
                    <option value="staging">Staging</option>
                    <option value="development">Development</option>
                  </select>
                </div>
              </div>
            ) : (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Target Project
                </label>
                <select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.environment})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Service Name
                </label>
                <input
                  type="text"
                  required
                  value={serviceName}
                  onChange={(e) => setServiceName(e.target.value)}
                  placeholder="web-frontend"
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Root Directory {detectingRoot && '(Inspecting...)'}
                </label>
                <select
                  value={rootDirectory}
                  disabled={detectingRoot}
                  onChange={(e) => handleRootDirChange(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                >
                  {inspection.subdirectories.map((dir) => (
                    <option key={dir || '__root'} value={dir}>
                      {dir ? `./${dir}` : './ (Archive Root)'}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Runtime / Framework
                </label>
                <select
                  value={runtimeType}
                  onChange={(e) => setRuntimeType(e.target.value as RuntimeType)}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                >
                  <option value="react">React / Vite / CRA (Static SPA Build)</option>
                  <option value="nextjs">Next.js</option>
                  <option value="nodejs">Node.js Backend / Full-Stack</option>
                  <option value="python">Python (FastAPI / Flask / Django)</option>
                  <option value="static">Static HTML / CSS / JavaScript</option>
                  <option value="dockerfile">Custom Dockerfile</option>
                </select>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Container Port
                </label>
                <input
                  type="number"
                  required
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                  <Cpu className="h-3.5 w-3.5 text-violet-400" />
                  <span>Container CPU Allocation</span>
                </label>
                <select
                  value={cpuLimit}
                  onChange={(e) => setCpuLimit(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                >
                  <option value="0.5">0.5 vCPU (Small static / light API)</option>
                  <option value="1">1.0 vCPU (Standard Node / Python / React)</option>
                  <option value="2">2.0 vCPU (Large Next.js / Vite monorepo)</option>
                  <option value="4">4.0 vCPU (Heavy project build)</option>
                  <option value="8">8.0 vCPU (Maximum host allocation)</option>
                </select>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Container RAM Limit (scales Node heap automatically)
                </label>
                <select
                  value={memoryLimitMb}
                  onChange={(e) => setMemoryLimitMb(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                >
                  <option value={512}>512 MB RAM</option>
                  <option value={1024}>1,024 MB (1 GB RAM)</option>
                  <option value={2048}>2,048 MB (2 GB RAM — recommended for large Next.js/Vite builds)</option>
                  <option value={4096}>4,096 MB (4 GB RAM — heavy builds)</option>
                  <option value={8192}>8,192 MB (8 GB RAM — enterprise monorepos)</option>
                </select>
              </div>

              {runtimeType === 'dockerfile' ? (
                <div className="sm:col-span-2">
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Dockerfile Path (relative to Root Directory)
                  </label>
                  <input
                    type="text"
                    value={dockerfilePath}
                    onChange={(e) => setDockerfilePath(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                  />
                </div>
              ) : (
                <>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Build Command
                    </label>
                    <input
                      type="text"
                      value={buildCommand}
                      onChange={(e) => setBuildCommand(e.target.value)}
                      placeholder="npm run build"
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Start Command
                    </label>
                    <input
                      type="text"
                      value={startCommand}
                      onChange={(e) => setStartCommand(e.target.value)}
                      placeholder="npm start"
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2.5 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                </>
              )}
            </div>

            <div className="border-t border-slate-800/80 pt-5 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-100">
                    Environment Variables (AES-256-GCM Encrypted)
                  </h3>
                  <p className="text-xs text-slate-400">
                    Injected only into the isolated container runtime and automatically scrubbed from build logs.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleAddEnvRow}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Variable</span>
                </button>
              </div>

              {envRows.length > 0 && (
                <div className="space-y-2">
                  {envRows.map((row, idx) => (
                    <div key={idx} className="grid gap-2 sm:grid-cols-[1fr_1.4fr_auto_auto]">
                      <input
                        type="text"
                        value={row.key}
                        onChange={(e) => handleUpdateEnvRow(idx, { key: e.target.value })}
                        placeholder="VARIABLE_KEY"
                        className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                      />
                      <input
                        type={row.isSecret ? 'password' : 'text'}
                        value={row.value}
                        onChange={(e) => handleUpdateEnvRow(idx, { value: e.target.value })}
                        placeholder="Value"
                        className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                      />
                      <label className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-300">
                        <input
                          type="checkbox"
                          checked={row.isSecret}
                          onChange={(e) => handleUpdateEnvRow(idx, { isSecret: e.target.checked })}
                        />
                        <span>Secret</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => handleRemoveEnvRow(idx)}
                        className="rounded-lg p-2 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                        title="Remove variable"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-800/80 pt-4">
              <button
                type="submit"
                disabled={
                  deploying ||
                  !canWrite ||
                  !isOnline ||
                  (inspection.projectStructureValid === false && !buildCommand.trim() && !startCommand.trim())
                }
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-violet-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
              >
                {deploying ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Rocket className="h-4 w-4" />
                )}
                <span>{deploying ? 'Saving & Queuing Build...' : 'Build & Deploy App'}</span>
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
};
