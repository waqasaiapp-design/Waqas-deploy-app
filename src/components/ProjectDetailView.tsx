import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Box,
  Database,
  ExternalLink,
  FileArchive,
  GitBranch,
  Globe,
  Loader2,
  Plus,
  RotateCw,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import {
  AuditLog,
  CustomDomain,
  Deployment,
  ManagedDatabase,
  Project,
  RuntimeType,
  Service,
  User,
} from '../types';
import { StatusLabel } from './StatusLabel';

interface ProjectDetailResponse {
  project: Project;
  services: Service[];
  databases: ManagedDatabase[];
  deployments: Deployment[];
  activity: AuditLog[];
  domains?: CustomDomain[];
  envCounts?: Array<{ service_id: string; total: number }>;
}

interface ProjectDetailViewProps {
  projectId: string;
  user: User;
  isOnline: boolean;
  onBack: () => void;
  onOpenService: (serviceId: string) => void;
  onOpenDatabases: () => void;
}

export const ProjectDetailView: React.FC<ProjectDetailViewProps> = ({
  projectId,
  user,
  isOnline,
  onBack,
  onOpenService,
  onOpenDatabases,
}) => {
  const [data, setData] = useState<ProjectDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyServiceId, setBusyServiceId] = useState<string | null>(null);
  const [selectedDeployment, setSelectedDeployment] = useState<Deployment | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const [showAddService, setShowAddService] = useState(false);
  const [svcName, setSvcName] = useState('');
  const [runtimeType, setRuntimeType] = useState<RuntimeType>('nodejs');
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('main');
  const [port, setPort] = useState(3000);
  const [buildCommand, setBuildCommand] = useState('');
  const [startCommand, setStartCommand] = useState('');
  const [dockerfilePath, setDockerfilePath] = useState('Dockerfile');
  const [saving, setSaving] = useState(false);

  const canWrite = user.role !== 'viewer';

  const loadDetail = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<ProjectDetailResponse>(`/api/projects/${projectId}`);
      setData(res);
      if (res.deployments.length > 0) {
        setSelectedDeployment((prev) =>
          prev ? res.deployments.find((d) => d.id === prev.id) || res.deployments[0] : res.deployments[0]
        );
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load project.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  const handleQuickServiceAction = async (
    e: React.MouseEvent,
    svcId: string,
    action: 'deploy' | 'restart' | 'stop'
  ) => {
    e.stopPropagation();
    setBusyServiceId(svcId);
    setError(null);
    setNotice(null);
    try {
      if (action === 'deploy') {
        const res = await apiFetch<{ deployment: Deployment }>(`/api/services/${svcId}/deploy`, {
          method: 'POST',
        });
        setNotice(`Redeploy queued (${res.deployment.id}).`);
      } else {
        await apiFetch(`/api/services/${svcId}/action`, {
          method: 'POST',
          json: { action },
        });
        setNotice(`Container ${action} completed.`);
      }
      await loadDetail();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to ${action} service.`);
    } finally {
      setBusyServiceId(null);
    }
  };

  const handleDeleteProject = async () => {
    setDeletingProject(true);
    setError(null);
    try {
      await apiFetch(`/api/projects/${projectId}`, { method: 'DELETE' });
      onBack();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete project.');
      setDeletingProject(false);
    }
  };

  const handleCreateService = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch<{ service: Service }>('/api/services', {
        method: 'POST',
        json: {
          projectId,
          name: svcName,
          runtimeType,
          repoUrl,
          branch,
          port: Number(port) || 3000,
          buildCommand,
          startCommand,
          dockerfilePath,
        },
      });
      setShowAddService(false);
      setSvcName('');
      setRepoUrl('');
      onOpenService(res.service.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create service.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="h-64 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />;
  }

  if (!data) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>Back to Projects</span>
        </button>
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
          {error || 'Project not found.'}
        </div>
      </div>
    );
  }

  const domains = data.domains || [];
  const envCountMap = new Map<string, number>();
  for (const row of data.envCounts || []) {
    envCountMap.set(row.service_id, Number(row.total || 0));
  }
  const totalEnvVars = Array.from(envCountMap.values()).reduce((sum, n) => sum + n, 0);
  const runningCount = data.services.filter((s) => s.status === 'running').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="mb-2 inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Projects</span>
          </button>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            {data.project.name}
          </h1>
          <p className="mt-1 text-xs text-slate-400">
            {data.project.environment} · <span className="font-mono">{data.project.slug}</span>
            {data.project.description ? ` · ${data.project.description}` : ''}
          </p>
        </div>

        {canWrite && (
          <button
            type="button"
            disabled={!isOnline}
            onClick={() => setShowAddService(true)}
            className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            <span>Add Service</span>
          </button>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* Project Summary Strip */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Services</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {runningCount} <span className="text-xs font-normal text-slate-500">/ {data.services.length} running</span>
          </div>
        </div>
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">PostgreSQL Instances</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {data.databases.length}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Custom Domains</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {domains.length}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Encrypted Env Vars</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {totalEnvVars}
          </div>
        </div>
      </div>

      {/* Services Canvas */}
      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
          <h2 className="font-display text-base font-semibold text-slate-100">Services &amp; Application URLs</h2>
          <span className="font-mono text-xs text-slate-400 tabular-nums">
            {data.services.length} configured
          </span>
        </div>

        {data.services.length === 0 ? (
          <div className="py-10 text-center">
            <Box className="mx-auto h-7 w-7 text-slate-600" />
            <p className="mt-2 text-sm text-slate-400">
              No services in this project yet. Add a Node.js, React, Next.js, Python, Static, or Dockerfile service.
            </p>
          </div>
        ) : (
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {data.services.map((svc) => {
              const isZip = svc.source_type === 'zip' || Boolean(svc.zip_upload_id);
              const envCount = envCountMap.get(svc.id) || 0;
              return (
                <div
                  key={svc.id}
                  onClick={() => onOpenService(svc.id)}
                  className="flex cursor-pointer flex-col justify-between rounded-xl border border-slate-800 bg-[#0B0F17] p-4 transition-colors hover:border-violet-500/50"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-display text-sm font-semibold text-slate-100">{svc.name}</div>
                      <StatusLabel status={svc.status} />
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-xs text-slate-400">
                      {isZip ? (
                        <FileArchive className="h-3.5 w-3.5 text-violet-400" />
                      ) : (
                        <GitBranch className="h-3.5 w-3.5 text-sky-400" />
                      )}
                      <span>{svc.detected_framework || svc.runtime_type}</span>
                      <span>·</span>
                      <span>port {svc.port}</span>
                      <span>·</span>
                      <span>{envCount} env</span>
                    </div>
                    {svc.status === 'running' && svc.service_url && (
                      <div className="mt-2 inline-flex items-center gap-1 font-mono text-xs text-violet-400">
                        <span className="truncate">{svc.service_url}</span>
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </div>
                    )}
                    {svc.last_error && (
                      <p className="mt-2 line-clamp-2 text-xs text-rose-400">{svc.last_error}</p>
                    )}
                  </div>

                  {canWrite && (
                    <div className="mt-3 flex items-center gap-2 border-t border-slate-800/70 pt-3 text-[11px]">
                      <button
                        type="button"
                        disabled={!isOnline || busyServiceId === svc.id}
                        onClick={(e) => handleQuickServiceAction(e, svc.id, 'deploy')}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                      >
                        <RotateCw className="h-3 w-3" />
                        <span>Redeploy</span>
                      </button>
                      <button
                        type="button"
                        disabled={!isOnline || !svc.container_name || busyServiceId === svc.id}
                        onClick={(e) => handleQuickServiceAction(e, svc.id, 'restart')}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                      >
                        <span>Restart</span>
                      </button>
                      <button
                        type="button"
                        disabled={!isOnline || !svc.container_name || busyServiceId === svc.id}
                        onClick={(e) => handleQuickServiceAction(e, svc.id, 'stop')}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                      >
                        <Square className="h-3 w-3" />
                        <span>Stop</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Build Logs & Deployment History */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <h2 className="border-b border-slate-800/80 pb-3 font-display text-base font-semibold text-slate-100">
            Deployment History
          </h2>
          {data.deployments.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              No deployments executed for this project yet.
            </div>
          ) : (
            <div className="mt-3 divide-y divide-slate-800/60">
              {data.deployments.slice(0, 8).map((dep) => (
                <div
                  key={dep.id}
                  onClick={() => setSelectedDeployment(dep)}
                  className={`flex cursor-pointer items-center justify-between rounded-lg px-2 py-2.5 text-xs ${
                    selectedDeployment?.id === dep.id ? 'bg-[#181F2E]' : 'hover:bg-[#181F2E]/50'
                  }`}
                >
                  <div>
                    <div className="font-medium text-slate-100">{dep.service_name}</div>
                    <div className="font-mono text-slate-500">
                      {dep.id} · {dep.source_type === 'zip' ? 'ZIP' : 'GitHub'}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <StatusLabel status={dep.status} />
                    <span className="font-mono text-slate-400 tabular-nums">
                      {formatRelativeTime(dep.created_at)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <div className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-slate-400" />
              <h2 className="font-display text-base font-semibold text-slate-100">
                Build Logs {selectedDeployment ? `(${selectedDeployment.service_name})` : ''}
              </h2>
            </div>
            {selectedDeployment && (
              <button
                type="button"
                onClick={() => onOpenService(selectedDeployment.service_id)}
                className="text-xs font-medium text-violet-400 hover:text-violet-300 cursor-pointer"
              >
                Open Service
              </button>
            )}
          </div>
          <pre className="mt-3 max-h-64 overflow-auto rounded-lg bg-[#0B0F17] p-3.5 font-mono text-xs leading-relaxed text-slate-300 whitespace-pre-wrap">
            {selectedDeployment?.build_logs || 'Select a deployment to inspect build logs.'}
          </pre>
        </div>
      </div>

      {/* Databases & Domain Settings */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <h2 className="font-display text-base font-semibold text-slate-100">
              PostgreSQL Instances
            </h2>
            <button
              type="button"
              onClick={onOpenDatabases}
              className="text-xs font-medium text-violet-400 hover:text-violet-300 cursor-pointer"
            >
              Manage Databases
            </button>
          </div>
          {data.databases.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              No PostgreSQL instances attached to this project.
            </div>
          ) : (
            <div className="mt-3 divide-y divide-slate-800/60">
              {data.databases.map((db) => (
                <div key={db.id} className="flex items-center justify-between py-3 text-xs">
                  <div className="flex items-center gap-2.5">
                    <Database className="h-4 w-4 text-slate-500" />
                    <div>
                      <div className="font-medium text-slate-100">{db.name}</div>
                      <div className="font-mono text-slate-500">
                        {db.host}:{db.port}/{db.db_name}
                      </div>
                    </div>
                  </div>
                  <StatusLabel status={db.status} />
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <h2 className="font-display text-base font-semibold text-slate-100">
              Domain Settings
            </h2>
            <span className="font-mono text-xs text-slate-400">{domains.length} attached</span>
          </div>
          {domains.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              No custom domains attached yet. Open any service &rarr; Live App &amp; Domain to attach a domain.
            </div>
          ) : (
            <div className="mt-3 divide-y divide-slate-800/60">
              {domains.map((dm) => (
                <div
                  key={dm.id}
                  onClick={() => onOpenService(dm.service_id)}
                  className="flex cursor-pointer items-center justify-between py-3 text-xs hover:bg-[#181F2E]/50"
                >
                  <div className="flex items-center gap-2.5">
                    <Globe className="h-4 w-4 text-violet-400" />
                    <div>
                      <div className="font-mono text-slate-100">{dm.domain_name}</div>
                      <div className="text-slate-500">{dm.service_name}</div>
                    </div>
                  </div>
                  <span className="font-mono text-[11px] text-slate-300">
                    {dm.dns_verified ? 'Verified' : 'Pending DNS'} · SSL {dm.ssl_status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Delete Project Danger Zone */}
      {canWrite && (
        <div className="rounded-xl border border-rose-500/25 bg-[#111622] p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="font-display text-sm font-semibold text-rose-300">Delete Project</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Permanently removes this project, all services, deployment history, containers, and databases.
              </p>
            </div>
            {!confirmDeleteProject ? (
              <button
                type="button"
                disabled={!isOnline}
                onClick={() => setConfirmDeleteProject(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-3.5 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/10 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete Project</span>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={deletingProject}
                  onClick={handleDeleteProject}
                  className="rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-500 cursor-pointer"
                >
                  {deletingProject ? 'Deleting...' : 'Confirm Delete'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteProject(false)}
                  className="rounded-lg border border-slate-700 px-3.5 py-2 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add Service Modal */}
      {showAddService && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-slate-800 bg-[#111622] p-6">
            <h2 className="font-display text-lg font-semibold text-slate-100">Add Service</h2>
            <form onSubmit={handleCreateService} className="mt-4 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Service Name</label>
                  <input
                    type="text"
                    required
                    value={svcName}
                    onChange={(e) => setSvcName(e.target.value)}
                    placeholder="web-api"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Runtime</label>
                  <select
                    value={runtimeType}
                    onChange={(e) => setRuntimeType(e.target.value as RuntimeType)}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  >
                    <option value="nodejs">Node.js</option>
                    <option value="react">React (Vite/SPA)</option>
                    <option value="nextjs">Next.js</option>
                    <option value="python">Python</option>
                    <option value="static">Static Website</option>
                    <option value="dockerfile">Dockerfile</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Git Repository HTTPS URL
                </label>
                <input
                  type="url"
                  required
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                  placeholder="https://github.com/username/repository.git"
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Branch</label>
                  <input
                    type="text"
                    required
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Container Port</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  />
                </div>
              </div>

              {runtimeType === 'dockerfile' ? (
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Dockerfile Path</label>
                  <input
                    type="text"
                    value={dockerfilePath}
                    onChange={(e) => setDockerfilePath(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                  />
                </div>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Build Command (optional)
                    </label>
                    <input
                      type="text"
                      value={buildCommand}
                      onChange={(e) => setBuildCommand(e.target.value)}
                      placeholder="npm run build"
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Start Command (optional)
                    </label>
                    <input
                      type="text"
                      value={startCommand}
                      onChange={(e) => setStartCommand(e.target.value)}
                      placeholder="npm start"
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddService(false)}
                  className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
                >
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Create Service</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
