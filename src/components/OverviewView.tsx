import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Cpu,
  Database,
  ExternalLink,
  FileArchive,
  FolderKanban,
  GitBranch,
  HardDrive,
  History,
  RefreshCw,
  Server,
  Upload,
} from 'lucide-react';
import { apiFetch, formatBytes, formatRelativeTime } from '../lib/api';
import { AuditLog, ContainerStat, Deployment, InfraStatus, Service, UserRole } from '../types';
import { StatusLabel } from './StatusLabel';
import { GitHubConnectWidget } from './GitHubConnectWidget';

interface DashboardResponse {
  stats: {
    totalProjects: number;
    activeServices: number;
    totalServices: number;
    runningDeployments: number;
    failedDeployments: number;
    databaseInstances: number;
  };
  recentActivity: AuditLog[];
  recentDeployments: Deployment[];
  runningServices?: Service[];
  infra: InfraStatus;
  containerStats: {
    available: boolean;
    containers: ContainerStat[];
    error?: string;
  };
}

interface OverviewViewProps {
  userRole?: UserRole;
  isOnline?: boolean;
  onNavigateProject: (projectId: string) => void;
  onNavigateService: (serviceId: string) => void;
  onNavigateTab: (tab: string) => void;
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  userRole = 'developer',
  isOnline = true,
  onNavigateService,
  onNavigateTab,
}) => {
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<DashboardResponse>('/api/system/dashboard');
      setData(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to load dashboard overview.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
          {[...Array(5)].map((_, idx) => (
            <div key={idx} className="h-24 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />
          ))}
        </div>
        <div className="h-64 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-6 text-sm text-rose-200">
        {error || 'Unable to load dashboard.'}
      </div>
    );
  }

  const { stats, infra, recentDeployments, recentActivity, runningServices = [] } = data;
  const host = infra.hostTelemetry;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Platform Overview
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Live database-backed metrics, verified infrastructure diagnostics, and quick deployment workflows.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={loadOverview}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-800 bg-[#111622] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigateTab('zip-deploy')}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Upload ZIP &amp; Deploy</span>
          </button>
        </div>
      </div>

      {/* Deploy a New App Section */}
      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              Deploy a New App
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Launch from a GitHub ZIP download, connect a GitHub repository, or manage an existing project.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('deployments')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-violet-400 hover:text-violet-300 cursor-pointer"
          >
            <History className="h-3.5 w-3.5" />
            <span>Deployment History</span>
          </button>
        </div>

        <div className="mt-4 grid gap-4 md:grid-cols-3">
          <button
            type="button"
            onClick={() => onNavigateTab('zip-deploy')}
            className="flex flex-col items-start rounded-xl border border-slate-800 bg-[#0B0F17] p-4 text-left transition-colors hover:border-violet-500/60 hover:bg-[#141A29] cursor-pointer"
          >
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-violet-500/30 bg-violet-500/10 text-violet-300">
              <FileArchive className="h-4 w-4" />
            </div>
            <div className="mt-3 font-display text-sm font-semibold text-slate-100">
              Upload ZIP &amp; Deploy
            </div>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Upload any project or GitHub ZIP archive. Auto-detects React, Vite, Next.js, Node.js, Python, or Dockerfile.
            </p>
          </button>

          <button
            type="button"
            onClick={() => onNavigateTab('github')}
            className="flex flex-col items-start rounded-xl border border-slate-800 bg-[#0B0F17] p-4 text-left transition-colors hover:border-violet-500/60 hover:bg-[#141A29] cursor-pointer"
          >
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-300">
              <GitBranch className="h-4 w-4" />
            </div>
            <div className="mt-3 font-display text-sm font-semibold text-slate-100">
              Connect GitHub Repository
            </div>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Authorize with WAQAS CLOUD GitHub App, browse repositories and branches, and enable push auto-deploys.
            </p>
          </button>

          <button
            type="button"
            onClick={() => onNavigateTab('projects')}
            className="flex flex-col items-start rounded-xl border border-slate-800 bg-[#0B0F17] p-4 text-left transition-colors hover:border-violet-500/60 hover:bg-[#141A29] cursor-pointer"
          >
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-300">
              <FolderKanban className="h-4 w-4" />
            </div>
            <div className="mt-3 font-display text-sm font-semibold text-slate-100">
              Import Existing Project
            </div>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">
              Open your existing projects, attach managed PostgreSQL databases, manage custom domains, or add services.
            </p>
          </button>
        </div>
      </div>

      {/* GitHub Integration Quick Connect on Main Dashboard */}
      <GitHubConnectWidget
        variant="compact"
        userRole={userRole}
        isOnline={isOnline}
        onOpenIntegrations={() => onNavigateTab('github')}
      />

      {/* Local Development Mode & Dependency Setup Guide */}
      {infra.localDevelopmentMode && (
        <div className="rounded-xl border border-amber-500/30 bg-[#111622] p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div>
                <h2 className="font-display text-sm font-semibold text-amber-200">
                  Free Local Development Mode Active
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  Running safely with zero required external credentials. Server keys are auto-generated and persisted securely on the server, and optional infrastructure features disable gracefully until configured.
                </p>
              </div>
            </div>
            <div className="font-mono text-xs text-slate-300">
              DB: <span className="text-amber-300">{infra.database.mode === 'postgresql' ? 'PostgreSQL' : 'Local SQLite'}</span>
              {' · '}
              Secrets:{' '}
              <span className="text-emerald-300">
                {infra.secrets?.sessionSecretSource === 'env' ? 'Env Configured' : 'Persisted Local'}
              </span>
            </div>
          </div>

          {infra.setupGuides && infra.setupGuides.length > 0 && (
            <div className="grid gap-3 border-t border-slate-800/80 pt-4 sm:grid-cols-2">
              {infra.setupGuides.map((guide) => (
                <div key={guide.dependency} className="rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-100">{guide.dependency}</span>
                    <span
                      className={`font-mono text-[11px] ${
                        guide.status === 'ready'
                          ? 'text-emerald-400'
                          : guide.status === 'local_fallback'
                          ? 'text-sky-400'
                          : 'text-amber-400'
                      }`}
                    >
                      {guide.status === 'ready'
                        ? 'Connected'
                        : guide.status === 'local_fallback'
                        ? 'Local Fallback'
                        : 'Disabled'}
                    </span>
                  </div>
                  <p className="mt-1 text-slate-400">{guide.summary}</p>
                  {guide.instructions.length > 0 && (
                    <ul className="mt-2 space-y-1 border-t border-slate-800/70 pt-2 text-[11px] text-slate-300">
                      {guide.instructions.map((step, i) => (
                        <li key={i}>• {step}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Real Database-Backed KPI Strip */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Total Projects</span>
            <FolderKanban className="h-4 w-4 text-slate-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-50">
            {stats.totalProjects}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Active Services</span>
            <Server className="h-4 w-4 text-slate-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-50">
            {stats.activeServices}
            <span className="ml-1.5 text-xs font-normal text-slate-500">/ {stats.totalServices}</span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Running Deployments</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-emerald-400">
            {stats.runningDeployments}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">Failed Deployments</div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-rose-400">
            {stats.failedDeployments}
          </div>
        </div>

        <div className="col-span-2 rounded-xl border border-slate-800/80 bg-[#111622] p-4 lg:col-span-1">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Database Instances</span>
            <Database className="h-4 w-4 text-slate-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-50">
            {stats.databaseInstances}
          </div>
        </div>
      </div>

      {/* Running Applications */}
      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <h2 className="font-display text-base font-semibold text-slate-100">
            Running Applications
          </h2>
          <span className="font-mono text-xs text-slate-400 tabular-nums">
            {runningServices.length} live
          </span>
        </div>

        {runningServices.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            No applications are currently running. Upload a ZIP or connect a GitHub repository to deploy a live service.
          </div>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {runningServices.map((svc) => (
              <div
                key={svc.id}
                className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#0B0F17] p-4"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onNavigateService(svc.id)}
                      className="text-left font-display text-sm font-semibold text-slate-100 hover:text-violet-300 cursor-pointer"
                    >
                      {svc.name}
                    </button>
                    <StatusLabel status={svc.status} />
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-slate-400">
                    {svc.project_name} · {svc.detected_framework || svc.runtime_type} ·{' '}
                    {svc.source_type === 'zip' ? 'ZIP' : 'GitHub'}
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-800/70 pt-3 text-xs">
                  {svc.service_url ? (
                    <a
                      href={svc.service_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-w-0 items-center gap-1 font-mono text-violet-400 hover:text-violet-300"
                    >
                      <span className="truncate">{svc.service_url}</span>
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  ) : (
                    <span className="text-slate-500">No URL assigned</span>
                  )}
                  <button
                    type="button"
                    onClick={() => onNavigateService(svc.id)}
                    className="shrink-0 text-slate-300 hover:text-white cursor-pointer"
                  >
                    Manage
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Measured Resource Usage (Real OS Telemetry) */}
      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-4">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              Measured Host Resource Usage
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              {host.hostname} · {host.platform} ({host.arch})
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('monitoring')}
            className="inline-flex items-center gap-1 text-xs font-medium text-violet-400 hover:text-violet-300 cursor-pointer"
          >
            <span>Open Telemetry Console</span>
            <ArrowUpRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="mt-4 grid gap-6 sm:grid-cols-3">
          <div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5" />
                CPU Load (1m / 5m)
              </span>
              <span className="font-mono text-slate-200 tabular-nums">
                {host.loadAvg1m} / {host.loadAvg5m} ({host.cpuCores} cores)
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-violet-500"
                style={{ width: `${Math.min(100, Math.round((host.loadAvg1m / Math.max(1, host.cpuCores)) * 100))}%` }}
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Memory Used</span>
              <span className="font-mono text-slate-200 tabular-nums">
                {formatBytes(host.memoryUsedBytes)} / {formatBytes(host.memoryTotalBytes)} ({host.memoryUsedPercent}%)
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div className="h-full bg-sky-500" style={{ width: `${host.memoryUsedPercent}%` }} />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <HardDrive className="h-3.5 w-3.5" />
                Disk Used
              </span>
              <span className="font-mono text-slate-200 tabular-nums">
                {host.diskUsedBytes !== null
                  ? `${formatBytes(host.diskUsedBytes)} / ${formatBytes(host.diskTotalBytes)} (${host.diskUsedPercent}%)`
                  : 'Unavailable'}
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-emerald-500"
                style={{ width: `${host.diskUsedPercent ?? 0}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Recent Deployments & Activity */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-slate-100">
              Recent Deployments
            </h2>
            <button
              type="button"
              onClick={() => onNavigateTab('deployments')}
              className="inline-flex items-center gap-1 text-xs font-medium text-violet-400 hover:text-violet-300 cursor-pointer"
            >
              <span>Full History</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
          {recentDeployments.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              No deployments recorded yet. Upload a ZIP or create a project to deploy.
            </div>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800/80 text-slate-400">
                    <th className="pb-2.5 font-medium">Service</th>
                    <th className="pb-2.5 font-medium">Status</th>
                    <th className="pb-2.5 font-medium text-right">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {recentDeployments.map((dep) => (
                    <tr
                      key={dep.id}
                      onClick={() => onNavigateService(dep.service_id)}
                      className="cursor-pointer transition-colors hover:bg-[#181F2E]"
                    >
                      <td className="py-3 pr-3">
                        <div className="font-medium text-slate-100">{dep.service_name}</div>
                        <div className="text-slate-500">
                          {dep.project_name} · {dep.source_type === 'zip' ? 'ZIP' : 'GitHub'}
                          {dep.source_label ? ` (${dep.source_label})` : ` · ${dep.trigger_type}`}
                        </div>
                      </td>
                      <td className="py-3 pr-3">
                        <StatusLabel status={dep.status} />
                      </td>
                      <td className="py-3 text-right font-mono text-slate-400 tabular-nums">
                        {formatRelativeTime(dep.created_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <h2 className="font-display text-base font-semibold text-slate-100">
            Recent Activity
          </h2>
          {recentActivity.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              No recent activity recorded.
            </div>
          ) : (
            <div className="mt-4 divide-y divide-slate-800/60">
              {recentActivity.slice(0, 8).map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-4 py-2.5 text-xs">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-slate-200">{item.action}</div>
                    <div className="truncate text-slate-500">
                      {item.user_email} · {item.resource_type}
                      {item.resource_id ? ` (${item.resource_id})` : ''}
                    </div>
                  </div>
                  <div className="shrink-0 font-mono text-slate-400 tabular-nums">
                    {formatRelativeTime(item.created_at)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
