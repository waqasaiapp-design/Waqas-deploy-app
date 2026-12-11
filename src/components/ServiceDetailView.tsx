import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileArchive,
  GitBranch,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCw,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import {
  ContainerStat,
  CustomDomain,
  Deployment,
  EnvVar,
  Service,
  ServiceReachabilityResult,
  User,
} from '../types';
import { StatusLabel } from './StatusLabel';

interface ServiceDetailResponse {
  service: Service;
  deployments: Deployment[];
  envVars: EnvVar[];
  domains: CustomDomain[];
  liveContainerStat: ContainerStat | null;
  dockerAvailable: boolean;
  dockerNote: string | null;
  executionMode?: 'docker' | 'local_process';
}

interface ServiceDetailViewProps {
  serviceId: string;
  user: User;
  isOnline: boolean;
  refreshSignal?: number;
  onAskAi?: (serviceId: string, prompt?: string) => void;
  onBack: (projectId?: string) => void;
}

export const ServiceDetailView: React.FC<ServiceDetailViewProps> = ({
  serviceId,
  user,
  isOnline,
  refreshSignal = 0,
  onAskAi,
  onBack,
}) => {
  const [data, setData] = useState<ServiceDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'deployments' | 'live' | 'logs' | 'env' | 'settings'>('deployments');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Runtime logs state
  const [runtimeLogs, setRuntimeLogs] = useState('');
  const [runtimeLogError, setRuntimeLogError] = useState<string | null>(null);
  const [selectedDeploymentLogs, setSelectedDeploymentLogs] = useState<Deployment | null>(null);

  // Live App & Reachability probe + Custom Domains state
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ServiceReachabilityResult | null>(null);
  const [newDomainName, setNewDomainName] = useState('');
  const [addingDomain, setAddingDomain] = useState(false);
  const [verifyingDomainId, setVerifyingDomainId] = useState<string | null>(null);

  // Env vars state
  const [envKey, setEnvKey] = useState('');
  const [envVal, setEnvVal] = useState('');
  const [envSecret, setEnvSecret] = useState(true);
  const [revealedMap, setRevealedMap] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Service settings state
  const [editAutoDeploy, setEditAutoDeploy] = useState(false);
  const [editBranch, setEditBranch] = useState('main');
  const [editBuildCmd, setEditBuildCmd] = useState('');
  const [editStartCmd, setEditStartCmd] = useState('');
  const [editPort, setEditPort] = useState(3000);
  const [savingSettings, setSavingSettings] = useState(false);

  const canWrite = user.role !== 'viewer';

  const loadDetail = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<ServiceDetailResponse>(`/api/services/${serviceId}`);
      setData(res);
      setEditAutoDeploy(Boolean(res.service.auto_deploy));
      setEditBranch(res.service.branch || 'main');
      setEditBuildCmd(res.service.build_command || '');
      setEditStartCmd(res.service.start_command || '');
      setEditPort(Number(res.service.port || 3000));
      if (res.deployments.length > 0) {
        setSelectedDeploymentLogs((prev) => {
          if (!prev) return res.deployments[0];
          return res.deployments.find((d) => d.id === prev.id) || res.deployments[0];
        });
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load service.');
    } finally {
      setLoading(false);
    }
  }, [serviceId]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail, refreshSignal]);

  // Poll automatically while building or queued
  useEffect(() => {
    if (!data) return;
    if (data.service.status === 'queued' || data.service.status === 'building') {
      const timer = setInterval(loadDetail, 2500);
      return () => clearInterval(timer);
    }
  }, [data, loadDetail]);

  const loadRuntimeLogs = async () => {
    try {
      const res = await apiFetch<{ ok: boolean; logs: string; error?: string }>(
        `/api/services/${serviceId}/logs`
      );
      setRuntimeLogs(res.logs || '');
      setRuntimeLogError(res.ok ? null : res.error || 'No container logs available.');
    } catch (err: any) {
      setRuntimeLogError(err?.message || 'Failed to read logs.');
    }
  };

  const handleDeploy = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ deployment: Deployment; queueBackend: string }>(
        `/api/services/${serviceId}/deploy`,
        { method: 'POST' }
      );
      setSelectedDeploymentLogs(res.deployment);
      setNotice(`Deployment ${res.deployment.id} queued via ${res.queueBackend} queue.`);
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to queue deployment.');
    } finally {
      setBusy(false);
    }
  };

  const handleAction = async (action: 'start' | 'stop' | 'restart') => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ ok: boolean; status: string }>(`/api/services/${serviceId}/action`, {
        method: 'POST',
        json: { action },
      });
      setNotice(`Service ${action} completed (${res.status}).`);
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to ${action} service.`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteService = async () => {
    setBusy(true);
    try {
      const projectId = data?.service.project_id;
      await apiFetch(`/api/services/${serviceId}`, { method: 'DELETE' });
      onBack(projectId);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed.');
      setBusy(false);
    }
  };

  const handleCheckReachability = async () => {
    setProbing(true);
    setError(null);
    try {
      const res = await apiFetch<ServiceReachabilityResult>(`/api/services/${serviceId}/health-check`, {
        method: 'POST',
      });
      setProbeResult(res);
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : 'Reachability check failed.');
    } finally {
      setProbing(false);
    }
  };

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddingDomain(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/domains', {
        method: 'POST',
        json: { serviceId, domainName: newDomainName.trim().toLowerCase() },
      });
      setNewDomainName('');
      setNotice('Custom domain added. Configure the TXT record below and click Verify DNS.');
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to add domain.');
    } finally {
      setAddingDomain(false);
    }
  };

  const handleVerifyDomain = async (domainId: string) => {
    setVerifyingDomainId(domainId);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ dnsVerified: boolean; lookupDetails: string; sslNote: string }>(
        `/api/domains/${domainId}/verify`,
        { method: 'POST' }
      );
      setNotice(`${res.lookupDetails} ${res.sslNote}`);
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'DNS verification failed.');
    } finally {
      setVerifyingDomainId(null);
    }
  };

  const handleRemoveDomain = async (domainId: string) => {
    try {
      await apiFetch(`/api/domains/${domainId}`, { method: 'DELETE' });
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to remove domain.');
    }
  };

  const handleAddEnv = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiFetch(`/api/services/${serviceId}/env`, {
        method: 'PUT',
        json: { key: envKey.trim(), value: envVal, isSecret: envSecret },
      });
      setEnvKey('');
      setEnvVal('');
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save environment variable.');
    }
  };

  const handleRevealEnv = async (envId: string) => {
    if (revealedMap[envId] !== undefined) {
      const next = { ...revealedMap };
      delete next[envId];
      setRevealedMap(next);
      return;
    }
    try {
      const res = await apiFetch<{ value: string }>(`/api/services/${serviceId}/env/${envId}/reveal`, {
        method: 'POST',
      });
      setRevealedMap((prev) => ({ ...prev, [envId]: res.value }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to reveal secret.');
    }
  };

  const handleDeleteEnv = async (envId: string) => {
    try {
      await apiFetch(`/api/services/${serviceId}/env/${envId}`, { method: 'DELETE' });
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed.');
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/services/${serviceId}`, {
        method: 'PATCH',
        json: {
          autoDeploy: editAutoDeploy,
          branch: editBranch.trim(),
          buildCommand: editBuildCmd.trim(),
          startCommand: editStartCmd.trim(),
          port: Number(editPort) || 3000,
        },
      });
      setNotice('Service deployment settings saved.');
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save service settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  if (loading) {
    return <div className="h-64 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />;
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
        {error || 'Service not found.'}
      </div>
    );
  }

  const {
    service,
    deployments,
    envVars,
    domains,
    liveContainerStat,
    dockerAvailable,
    dockerNote,
    executionMode,
  } = data;
  const isLocalMode = executionMode === 'local_process' || !dockerAvailable;
  const isZipSource = service.source_type === 'zip' || Boolean(service.zip_upload_id);
  const verifiedDomain = domains.find((d) => Boolean(d.dns_verified));
  const rawPublicUrl =
    service.status === 'running'
      ? verifiedDomain
        ? `${verifiedDomain.ssl_status === 'active' ? 'https' : 'http'}://${verifiedDomain.domain_name}`
        : service.service_url
      : null;
  const primaryPublicUrl =
    rawPublicUrl && rawPublicUrl.startsWith('/') && typeof window !== 'undefined'
      ? `${window.location.origin}${rawPublicUrl}`
      : rawPublicUrl;

  const latestDep = selectedDeploymentLogs || deployments[0] || null;
  const latestDepLogs = latestDep?.build_logs || '';
  const buildPhaseIndex = !latestDep
    ? 0
    : latestDep.status === 'running'
    ? 4
    : latestDepLogs.includes('[health]')
    ? 4
    : latestDep.build_status === 'succeeded' ||
      latestDepLogs.includes('[local-runtime] Starting') ||
      latestDepLogs.includes('[docker] Starting')
    ? 3
    : latestDep.status === 'building' ||
      latestDepLogs.includes('[local-runtime] Installing') ||
      latestDepLogs.includes('[docker] Installing')
    ? 2
    : latestDep.status === 'queued'
    ? 1
    : 1;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <button
            type="button"
            onClick={() => onBack(service.project_id)}
            className="mb-2 inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to {service.project_name || 'Project'}</span>
          </button>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
              {service.name}
            </h1>
            <StatusLabel status={service.status} />
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs text-slate-400">
            <span className="inline-flex items-center gap-1 text-slate-200">
              {isZipSource ? <FileArchive className="h-3.5 w-3.5 text-violet-400" /> : <GitBranch className="h-3.5 w-3.5 text-sky-400" />}
              {isZipSource ? `ZIP (${service.repo_full_name || 'archive.zip'})` : `Git (${service.branch})`}
            </span>
            <span>·</span>
            <span>{service.detected_framework || service.runtime_type}</span>
            <span>·</span>
            <span>port {service.port}</span>
            {service.root_directory ? (
              <>
                <span>·</span>
                <span>root ./{service.root_directory}</span>
              </>
            ) : null}
            {service.container_id ? (
              <>
                <span>·</span>
                <span>container {service.container_id}</span>
              </>
            ) : null}
          </div>
        </div>

        {canWrite && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || !isOnline}
              onClick={handleDeploy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
              <span>{deployments.length > 0 ? 'Redeploy' : 'Deploy'}</span>
            </button>
            <button
              type="button"
              disabled={busy || !isOnline}
              onClick={() => handleAction('start')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111622] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" />
              <span>Start</span>
            </button>
            <button
              type="button"
              disabled={busy || !isOnline}
              onClick={() => handleAction('stop')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111622] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] disabled:opacity-50 cursor-pointer"
            >
              <Square className="h-3.5 w-3.5" />
              <span>Stop</span>
            </button>
            <button
              type="button"
              disabled={busy || !isOnline}
              onClick={() => handleAction('restart')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111622] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] disabled:opacity-50 cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span>Restart</span>
            </button>
            {onAskAi && (
              <button
                type="button"
                disabled={!isOnline}
                onClick={() => onAskAi(service.id)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-3 py-2 text-xs font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                <span>AI Fixer</span>
              </button>
            )}
          </div>
        )}
      </div>

      {!dockerAvailable && (
        <div className="rounded-xl border border-sky-500/30 bg-[#111622] p-4 text-xs text-sky-200">
          <div className="font-semibold">Local Process Runtime Active (Non-Containerized Sandbox)</div>
          <p className="mt-1 text-slate-300">
            Docker Engine is not present in this environment ({dockerNote || 'daemon unavailable'}), so WAQAS CLOUD executes real dependency installation, production builds, and HTTP servers directly via Node.js / Python / Static Local Process Runtime with a live proxy URL. Docker is only required for container isolation and Managed PostgreSQL.
          </p>
        </div>
      )}

      {!isOnline && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
          Offline Mode: Deployment, Start, Stop, and Env mutations require an active internet connection.
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {service.last_error && (
        <div className="rounded-xl border border-rose-500/30 bg-[#111622] p-4 text-xs text-rose-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold text-rose-200">Latest Deployment / Runtime Error</div>
            {onAskAi && (
              <button
                type="button"
                disabled={!isOnline}
                onClick={() =>
                  onAskAi(
                    service.id,
                    `Inspect the latest failure ("${service.last_error}"), diagnose the root cause from build/runtime logs and workspace files, apply the real fix, and redeploy this service.`
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
              >
                <Sparkles className="h-3 w-3" />
                <span>Fix with AI</span>
              </button>
            )}
          </div>
          <p className="mt-1.5 font-mono leading-relaxed">{service.last_error}</p>
        </div>
      )}

      {/* Deployment Result Summary Card */}
      <div
        className={`rounded-xl border p-5 space-y-4 ${
          service.status === 'running'
            ? 'border-emerald-500/35 bg-[#111622]'
            : service.status === 'failed'
            ? 'border-rose-500/35 bg-[#111622]'
            : 'border-slate-800/80 bg-[#111622]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div className="flex items-center gap-2.5">
            {service.status === 'running' ? (
              <CheckCircle2 className="h-5 w-5 text-emerald-400" />
            ) : service.status === 'failed' ? (
              <AlertCircle className="h-5 w-5 text-rose-400" />
            ) : service.status === 'queued' || service.status === 'building' ? (
              <Loader2 className="h-5 w-5 animate-spin text-violet-400" />
            ) : (
              <FileArchive className="h-5 w-5 text-slate-400" />
            )}
            <div>
              <h2 className="font-display text-base font-semibold text-slate-50">
                Deployment Result
              </h2>
              <p className="text-xs text-slate-400">
                {service.status === 'running'
                  ? 'Application processed, built, health-verified, and serving live traffic.'
                  : service.status === 'failed'
                  ? 'Deployment failed. Inspect the error below and retry or ask AI to fix.'
                  : service.status === 'queued' || service.status === 'building'
                  ? 'Processing archive, installing dependencies, and starting application...'
                  : 'Service is currently inactive. Deploy or Start to launch a live URL.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canWrite && service.status === 'failed' && (
              <button
                type="button"
                disabled={busy || !isOnline}
                onClick={handleDeploy}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
              >
                <RotateCw className="h-3.5 w-3.5" />
                <span>Retry</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
          <div className="rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3">
            <div className="text-slate-400">{isZipSource ? 'Uploaded ZIP File' : 'Source Repository'}</div>
            <div className="mt-1 truncate font-mono font-medium text-slate-100" title={service.repo_full_name || service.repo_url || '—'}>
              {service.repo_full_name || service.repo_url || '—'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3">
            <div className="text-slate-400">Application Name</div>
            <div className="mt-1 truncate font-medium text-slate-100">{service.name}</div>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3">
            <div className="text-slate-400">Processing Status</div>
            <div className="mt-1 font-mono font-medium text-slate-100 capitalize">
              {latestDep?.build_status === 'succeeded'
                ? 'Verified & Built'
                : latestDep?.build_status === 'failed'
                ? 'Failed'
                : latestDep?.build_status || (isZipSource ? 'Extracted' : 'Ready')}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3">
            <div className="text-slate-400">Deployment Status</div>
            <div className="mt-1">
              <StatusLabel status={service.status} />
            </div>
          </div>
        </div>

        {primaryPublicUrl ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-[#0B0F17] p-3.5">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-emerald-300">Verified Application URL</div>
              <div className="mt-0.5 truncate font-mono text-xs sm:text-sm text-slate-100">
                {primaryPublicUrl}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(primaryPublicUrl);
                  setCopiedUrl(true);
                  setTimeout(() => setCopiedUrl(false), 1800);
                }}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111622] px-3.5 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-800 cursor-pointer"
              >
                <Copy className="h-3.5 w-3.5" />
                <span>{copiedUrl ? 'COPIED!' : 'COPY LINK'}</span>
              </button>
              <a
                href={primaryPublicUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <span>OPEN APP</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs text-slate-400">
            {service.status === 'queued' || service.status === 'building'
              ? 'Waiting for build and live HTTP health verification to complete before assigning application URL...'
              : service.status === 'failed'
              ? 'Application URL is not available because the deployment failed. Fix the error or click Retry.'
              : 'Application URL will appear here once the service is deployed and running.'}
          </div>
        )}
      </div>

      {/* Service Metadata & Live Container Metrics Strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Public Service URL</div>
          <div className="mt-1.5 truncate font-mono text-xs text-slate-100">
            {primaryPublicUrl ? (
              <a
                href={primaryPublicUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-violet-400 hover:text-violet-300"
              >
                <span>{primaryPublicUrl}</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : (
              <span className="text-slate-500">Not assigned (not running)</span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Container Limits</div>
          <div className="mt-1.5 font-mono text-xs text-slate-100 tabular-nums">
            {service.cpu_limit} vCPU · {service.memory_limit_mb} MB RAM
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">
            {isLocalMode ? 'Measured Process CPU / RAM' : 'Measured Container CPU / RAM'}
          </div>
          <div className="mt-1.5 font-mono text-xs text-slate-100 tabular-nums">
            {liveContainerStat
              ? `${liveContainerStat.cpuPercent} · ${liveContainerStat.memUsage}`
              : service.status === 'running'
              ? 'Process active'
              : 'No active process running'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">
            {isLocalMode ? 'Internal Runtime Endpoint' : 'Measured Net I/O'}
          </div>
          <div className="mt-1.5 font-mono text-xs text-slate-100 tabular-nums">
            {liveContainerStat
              ? liveContainerStat.netIO
              : service.host_port && service.status === 'running'
              ? `127.0.0.1:${service.host_port}`
              : 'Idle'}
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-slate-800/80 pb-2">
        {(
          [
            ['deployments', 'Build & Deployments'],
            ['live', 'Live App & Domain'],
            ['logs', 'Runtime Logs'],
            ['env', `Environment Variables (${envVars.length})`],
            ['settings', 'Service Settings'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              setActiveTab(key);
              if (key === 'logs') loadRuntimeLogs();
            }}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === key
                ? 'bg-[#181F2E] text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeTab === 'deployments' && (
        <div className="space-y-6">
          {/* Build & Deployment Pipeline Progress */}
          {latestDep && (
            <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-800/80">
                <div>
                  <h2 className="font-display text-sm font-semibold text-slate-100">
                    Build &amp; Container Pipeline · {latestDep.id}
                  </h2>
                  <p className="mt-0.5 font-mono text-xs text-slate-400">
                    Source: {isZipSource ? 'ZIP Workspace' : 'GitHub'} · Status: {latestDep.status}
                  </p>
                </div>
                {canWrite && latestDep.status === 'failed' && (
                  <div className="flex flex-wrap items-center gap-2">
                    {onAskAi && (
                      <button
                        type="button"
                        disabled={busy || !isOnline}
                        onClick={() =>
                          onAskAi(
                            service.id,
                            `Deployment ${latestDep.id} failed. Inspect the build logs and workspace files, fix the root cause, and trigger a real redeploy.`
                          )
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-3.5 py-2 text-xs font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50 cursor-pointer"
                      >
                        <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                        <span>Fix with AI</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy || !isOnline}
                      onClick={handleDeploy}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                      <span>Retry Build</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="mt-4 grid gap-3 sm:grid-cols-4 text-xs">
                {[
                  { step: 1, title: '1. Source Prepared', desc: isZipSource ? 'Archive validated & staged' : 'Repository verified' },
                  {
                    step: 2,
                    title: '2. Install & Build',
                    desc: isLocalMode ? 'Real dependency install & build' : 'Isolated Docker image build',
                  },
                  {
                    step: 3,
                    title: isLocalMode ? '3. Runtime Process' : '3. Isolated Container',
                    desc: isLocalMode ? 'Local HTTP/app process started' : 'CPU/RAM limits enforced',
                  },
                  { step: 4, title: '4. Health & Live URL', desc: 'HTTP/TCP reachability check' },
                ].map((stage) => {
                  const isFailedHere = latestDep.status === 'failed' && buildPhaseIndex === stage.step;
                  const isDone = buildPhaseIndex > stage.step || (latestDep.status === 'running' && stage.step === 4);
                  const isActive = latestDep.status === 'building' && buildPhaseIndex === stage.step;
                  return (
                    <div
                      key={stage.step}
                      className={`rounded-lg border p-3 ${
                        isFailedHere
                          ? 'border-rose-500/40 bg-rose-500/10'
                          : isDone
                          ? 'border-emerald-500/30 bg-emerald-500/10'
                          : isActive
                          ? 'border-violet-500/40 bg-violet-500/10'
                          : 'border-slate-800 bg-[#0B0F17]'
                      }`}
                    >
                      <div className="font-medium text-slate-100">{stage.title}</div>
                      <div className="mt-1 text-[11px] text-slate-400">{stage.desc}</div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800/80">
                <h2 className="font-display text-sm font-semibold text-slate-100">Deployment History</h2>
                <button
                  type="button"
                  onClick={loadDetail}
                  className="text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
              {deployments.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  No deployments triggered yet. Click Deploy to start a real build.
                </div>
              ) : (
                <div className="mt-3 divide-y divide-slate-800/60">
                  {deployments.map((dep) => (
                    <div
                      key={dep.id}
                      onClick={() => setSelectedDeploymentLogs(dep)}
                      className={`cursor-pointer rounded-lg px-2 py-3 text-xs transition-colors ${
                        selectedDeploymentLogs?.id === dep.id ? 'bg-[#181F2E]' : 'hover:bg-[#181F2E]/50'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-slate-200">{dep.id}</span>
                        <StatusLabel status={dep.status} />
                      </div>
                      <div className="mt-1 flex items-center justify-between text-slate-500">
                        <span>
                          {dep.trigger_type}
                          {dep.commit_sha ? ` · ${dep.commit_sha}` : ''}
                        </span>
                        <span className="font-mono tabular-nums">{formatRelativeTime(dep.created_at)}</span>
                      </div>
                      {dep.error_message && (
                        <div className="mt-1.5 text-rose-400">{dep.error_message}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
                <div className="flex items-center gap-2">
                  <Terminal className="h-4 w-4 text-slate-400" />
                  <h2 className="font-display text-sm font-semibold text-slate-100">
                    Build Output {selectedDeploymentLogs ? `(${selectedDeploymentLogs.id})` : ''}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('logs');
                    loadRuntimeLogs();
                  }}
                  className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800 hover:text-white cursor-pointer"
                >
                  Open Runtime Logs
                </button>
              </div>
              {selectedDeploymentLogs?.build_logs?.includes('[runtime-log-tail]') && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3">
                  <div className="mb-1 text-[11px] font-semibold text-rose-200">
                    Runtime Process Crash Tail
                  </div>
                  <pre className="max-h-44 overflow-auto font-mono text-[11px] leading-relaxed text-rose-100 whitespace-pre-wrap">
                    {selectedDeploymentLogs.build_logs.split('[runtime-log-tail]')[1]?.trim()}
                  </pre>
                </div>
              )}
              <pre className="max-h-96 overflow-auto rounded-lg bg-[#0B0F17] p-4 font-mono text-xs leading-relaxed text-slate-300 whitespace-pre-wrap">
                {selectedDeploymentLogs?.build_logs || 'Select a deployment to inspect build logs.'}
              </pre>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'live' && (
        <div className="space-y-6">
          {/* Live Application URL & Reachability Check */}
          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 pb-4">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-100">
                  Live Application Endpoint
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  Real container endpoint or verified custom HTTPS domain assigned to this service.
                </p>
              </div>
              <button
                type="button"
                disabled={probing || !isOnline}
                onClick={handleCheckReachability}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F17] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {probing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Activity className="h-3.5 w-3.5 text-violet-400" />
                )}
                <span>Test Live Reachability</span>
              </button>
            </div>

            {primaryPublicUrl ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0B0F17] p-4">
                <div className="min-w-0">
                  <div className="text-[11px] text-slate-400">Assigned Application URL</div>
                  <div className="mt-1 truncate font-mono text-sm text-violet-300">
                    {primaryPublicUrl}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(primaryPublicUrl);
                      setCopiedUrl(true);
                      setTimeout(() => setCopiedUrl(false), 1500);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    <span>{copiedUrl ? 'Copied' : 'Copy URL'}</span>
                  </button>
                  <a
                    href={primaryPublicUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500"
                  >
                    <span>Open App</span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-4 text-xs text-slate-400">
                No live application URL has been assigned yet because this service is not currently running. Click Deploy or Start to launch the application and receive a live URL.
              </div>
            )}

            {probeResult && (
              <div
                className={`rounded-lg border p-3.5 text-xs ${
                  probeResult.reachable
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                }`}
              >
                <div className="flex items-center gap-2 font-semibold">
                  {probeResult.reachable ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : (
                    <AlertCircle className="h-4 w-4 text-rose-400" />
                  )}
                  <span>
                    {probeResult.reachable
                      ? `Live & Reachable (HTTP ${probeResult.statusCode} · ${probeResult.latencyMs}ms)`
                      : 'Endpoint Unreachable'}
                  </span>
                </div>
                <p className="mt-1 font-mono text-[11px] opacity-90">{probeResult.detail}</p>
              </div>
            )}
          </div>

          {/* Custom Domain & HTTPS / SSL Settings */}
          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-slate-800/80 pb-3">
              <Globe className="h-4 w-4 text-violet-400" />
              <div>
                <h2 className="font-display text-base font-semibold text-slate-100">
                  Custom Domains &amp; HTTPS / SSL
                </h2>
                <p className="text-xs text-slate-400">
                  Attach a custom domain, verify ownership via DNS TXT record, and provision Let&apos;s Encrypt TLS when Certbot/reverse-proxy is enabled.
                </p>
              </div>
            </div>

            {canWrite && (
              <form onSubmit={handleAddDomain} className="flex flex-wrap gap-3">
                <input
                  type="text"
                  required
                  value={newDomainName}
                  onChange={(e) => setNewDomainName(e.target.value)}
                  placeholder="app.yourdomain.com"
                  className="min-w-[240px] flex-1 rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={addingDomain || !isOnline}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                >
                  {addingDomain ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  <span>Attach Domain</span>
                </button>
              </form>
            )}

            {domains.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">
                No custom domains attached to this service yet.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/70">
                {domains.map((dm) => (
                  <div key={dm.id} className="py-3.5 text-xs space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <ShieldCheck
                          className={`h-4 w-4 ${
                            dm.dns_verified ? 'text-emerald-400' : 'text-amber-400'
                          }`}
                        />
                        <span className="font-mono text-sm text-slate-100">{dm.domain_name}</span>
                        <span className="font-mono text-[11px] text-slate-400">
                          · DNS {dm.dns_verified ? 'Verified' : 'Pending'} · SSL {dm.ssl_status}
                        </span>
                      </div>
                      {canWrite && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={verifyingDomainId === dm.id || !isOnline}
                            onClick={() => handleVerifyDomain(dm.id)}
                            className="rounded-lg border border-slate-700 px-3 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                          >
                            {verifyingDomainId === dm.id ? 'Checking DNS...' : 'Verify DNS'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveDomain(dm.id)}
                            className="rounded p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                            title="Remove domain"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5 font-mono text-[11px] text-slate-300">
                      TXT Host: <span className="text-slate-100">_waqas-verify.{dm.domain_name}</span> · Value:{' '}
                      <span className="text-violet-300">{dm.verification_token}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'logs' && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Live Container Runtime Logs
            </h2>
            <button
              type="button"
              onClick={loadRuntimeLogs}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Refresh Logs</span>
            </button>
          </div>
          {runtimeLogError ? (
            <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
              {runtimeLogError}
            </div>
          ) : (
            <pre className="mt-4 max-h-[420px] overflow-auto rounded-lg bg-[#0B0F17] p-4 font-mono text-xs leading-relaxed text-slate-300 whitespace-pre-wrap">
              {runtimeLogs || 'Container produced no log lines.'}
            </pre>
          )}
        </div>
      )}

      {activeTab === 'env' && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-5">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Encrypted Environment Variables
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Values are encrypted at rest with AES-256-GCM and masked in the UI. Secret reveals are recorded in the audit log.
            </p>
          </div>

          {canWrite && (
            <form onSubmit={handleAddEnv} className="grid gap-3 sm:grid-cols-[1fr_1.5fr_auto_auto]">
              <input
                type="text"
                required
                value={envKey}
                onChange={(e) => setEnvKey(e.target.value)}
                placeholder="DATABASE_URL"
                className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
              />
              <input
                type={envSecret ? 'password' : 'text'}
                required
                value={envVal}
                onChange={(e) => setEnvVal(e.target.value)}
                placeholder="Variable value"
                className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
              />
              <label className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={envSecret}
                  onChange={(e) => setEnvSecret(e.target.checked)}
                />
                <span>Secret</span>
              </label>
              <button
                type="submit"
                disabled={!isOnline}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Save</span>
              </button>
            </form>
          )}

          {envVars.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              No environment variables configured for this service.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800/80 text-slate-400">
                    <th className="pb-2.5 font-medium">Key</th>
                    <th className="pb-2.5 font-medium">Value</th>
                    <th className="pb-2.5 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {envVars.map((v) => {
                    const revealed = revealedMap[v.id];
                    return (
                      <tr key={v.id}>
                        <td className="py-3 pr-4 font-mono text-slate-200">{v.key}</td>
                        <td className="py-3 pr-4 font-mono text-slate-400">
                          {revealed !== undefined ? revealed : v.value}
                        </td>
                        <td className="py-3 text-right">
                          <div className="inline-flex items-center gap-2">
                            {v.is_secret && canWrite && (
                              <button
                                type="button"
                                onClick={() => handleRevealEnv(v.id)}
                                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
                                title={revealed !== undefined ? 'Hide' : 'Reveal secret'}
                              >
                                {revealed !== undefined ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            )}
                            {canWrite && (
                              <button
                                type="button"
                                onClick={() => handleDeleteEnv(v.id)}
                                className="rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                                title="Delete variable"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'settings' && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 text-xs">
            <div>
              <span className="text-slate-400">Source ({isZipSource ? 'ZIP Archive' : 'Repository'})</span>
              <div className="mt-1 font-mono text-slate-200 break-all">
                {service.repo_full_name || service.repo_url || '—'}
              </div>
            </div>
            <div>
              <span className="text-slate-400">Framework &amp; Dockerfile</span>
              <div className="mt-1 font-mono text-slate-200">
                {service.detected_framework || service.runtime_type} · {service.dockerfile_path}
              </div>
            </div>
          </div>

          {canWrite && (
            <form onSubmit={handleSaveSettings} className="space-y-4 border-t border-slate-800/80 pt-5">
              {!isZipSource && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5">
                  <div>
                    <div className="text-xs font-semibold text-slate-100">
                      Automatic GitHub Push Deployments
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-400">
                      Automatically queue a new deployment whenever commits are pushed to branch{' '}
                      <code className="font-mono text-slate-200">{editBranch}</code>.
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editAutoDeploy}
                      onChange={(e) => setEditAutoDeploy(e.target.checked)}
                    />
                    <span>{editAutoDeploy ? 'Auto Deploy ON' : 'Auto Deploy OFF'}</span>
                  </label>
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-2">
                {!isZipSource && (
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">Branch</label>
                    <input
                      type="text"
                      required
                      value={editBranch}
                      onChange={(e) => setEditBranch(e.target.value)}
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                    />
                  </div>
                )}
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Port</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={editPort}
                    onChange={(e) => setEditPort(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Build Command
                  </label>
                  <input
                    type="text"
                    value={editBuildCmd}
                    onChange={(e) => setEditBuildCmd(e.target.value)}
                    placeholder="Auto-detected"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Start Command
                  </label>
                  <input
                    type="text"
                    value={editStartCmd}
                    onChange={(e) => setEditStartCmd(e.target.value)}
                    placeholder="Auto-detected"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={savingSettings || !isOnline}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
              >
                {savingSettings && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Save Service Settings</span>
              </button>
            </form>
          )}

          {canWrite && (
            <div className="border-t border-slate-800/80 pt-5">
              <h3 className="font-display text-sm font-semibold text-rose-300">Danger Zone</h3>
              <p className="mt-1 text-xs text-slate-400">
                Deleting this service stops and removes its Docker container, deployment history, and environment variables.
              </p>
              {!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="mt-3 rounded-lg border border-rose-500/40 px-4 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                >
                  Delete Service
                </button>
              ) : (
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleDeleteService}
                    className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 cursor-pointer"
                  >
                    Confirm Permanent Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
