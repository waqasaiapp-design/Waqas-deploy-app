import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Copy,
  ExternalLink,
  FileArchive,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCw,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import { Deployment, User } from '../types';
import { StatusLabel } from './StatusLabel';

interface DeploymentsHistoryViewProps {
  user: User;
  isOnline: boolean;
  refreshSignal?: number;
  onAskAi?: (serviceId: string, prompt?: string) => void;
  onOpenService: (serviceId: string) => void;
}

export const DeploymentsHistoryView: React.FC<DeploymentsHistoryViewProps> = ({
  user,
  isOnline,
  refreshSignal = 0,
  onAskAi,
  onOpenService,
}) => {
  const canWrite = user.role !== 'viewer';
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'building' | 'failed'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'zip' | 'git'>('all');
  const [redeployingId, setRedeployingId] = useState<string | null>(null);
  const [selectedLogs, setSelectedLogs] = useState<Deployment | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadDeployments = useCallback(async () => {
    try {
      setError(null);
      const params = new URLSearchParams();
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (sourceFilter !== 'all') params.set('sourceType', sourceFilter);
      const res = await apiFetch<{ deployments: Deployment[] }>(
        `/api/deployments${params.toString() ? `?${params.toString()}` : ''}`
      );
      setDeployments(res.deployments || []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load deployment history.');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, sourceFilter]);

  useEffect(() => {
    loadDeployments();
  }, [loadDeployments, refreshSignal]);

  const handleRedeploy = async (dep: Deployment) => {
    setRedeployingId(dep.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ deployment: Deployment }>(`/api/deployments/${dep.id}/redeploy`, {
        method: 'POST',
      });
      setNotice(`Redeploy ${res.deployment.id} queued for ${dep.service_name}.`);
      await loadDeployments();
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : 'Failed to queue redeploy.');
    } finally {
      setRedeployingId(null);
    }
  };

  const handleCopyUrl = async (id: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Deployment History
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Track ZIP and GitHub deployments, inspect build output, open live URLs, and trigger redeployments.
          </p>
        </div>
        <button
          type="button"
          onClick={loadDeployments}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-slate-800 bg-[#111622] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>Refresh</span>
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-[#111622] p-1">
          {(['all', 'running', 'building', 'failed'] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setStatusFilter(s)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium capitalize transition-colors whitespace-nowrap cursor-pointer ${
                statusFilter === s
                  ? 'bg-[#181F2E] text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {s === 'all' ? 'All Statuses' : s}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-[#111622] p-1">
          {(['all', 'zip', 'git'] as const).map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => setSourceFilter(src)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                sourceFilter === src
                  ? 'bg-[#181F2E] text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {src === 'all' ? 'All Sources' : src === 'zip' ? 'ZIP Upload' : 'GitHub'}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        {loading ? (
          <div className="h-44 animate-pulse rounded-lg bg-[#0B0F17]" />
        ) : deployments.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-400">
            No deployments match the selected filters yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800/80 text-slate-400">
                  <th className="pb-3 pr-4 font-medium">Deployment</th>
                  <th className="pb-3 pr-4 font-medium">Source</th>
                  <th className="pb-3 pr-4 font-medium">Build</th>
                  <th className="pb-3 pr-4 font-medium">Status</th>
                  <th className="pb-3 pr-4 font-medium">Live URL</th>
                  <th className="pb-3 pr-4 font-medium">Date</th>
                  <th className="pb-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {deployments.map((dep) => {
                  const srcType = dep.resolved_source_type || dep.source_type || 'git';
                  const srcLabel = dep.resolved_source_label || dep.source_label || dep.trigger_type;
                  const liveUrl = dep.service_url || (dep.status === 'running' ? dep.live_service_url : null);
                  const buildState = dep.build_status || (dep.status === 'running' ? 'succeeded' : dep.status);

                  return (
                    <tr key={dep.id} className="hover:bg-[#181F2E]/50">
                      <td className="py-3.5 pr-4">
                        <button
                          type="button"
                          onClick={() => onOpenService(dep.service_id)}
                          className="text-left font-medium text-slate-100 hover:text-violet-300 cursor-pointer"
                        >
                          {dep.service_name}
                        </button>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                          {dep.project_name} · {dep.id}
                        </div>
                      </td>

                      <td className="py-3.5 pr-4">
                        <div className="inline-flex items-center gap-1.5 text-slate-200">
                          {srcType === 'zip' ? (
                            <FileArchive className="h-3.5 w-3.5 text-violet-400" />
                          ) : (
                            <GitBranch className="h-3.5 w-3.5 text-sky-400" />
                          )}
                          <span>{srcType === 'zip' ? 'ZIP' : 'GitHub'}</span>
                        </div>
                        <div className="mt-0.5 max-w-[180px] truncate font-mono text-[11px] text-slate-500">
                          {srcLabel}
                        </div>
                      </td>

                      <td className="py-3.5 pr-4 font-mono text-[11px] text-slate-300 capitalize">
                        {buildState}
                      </td>

                      <td className="py-3.5 pr-4">
                        <StatusLabel status={dep.status} />
                      </td>

                      <td className="py-3.5 pr-4">
                        {liveUrl ? (
                          <div className="flex items-center gap-2 font-mono">
                            <a
                              href={liveUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-violet-400 hover:text-violet-300"
                            >
                              <span className="max-w-[160px] truncate">{liveUrl}</span>
                              <ExternalLink className="h-3 w-3 shrink-0" />
                            </a>
                            <button
                              type="button"
                              onClick={() =>
                                handleCopyUrl(
                                  dep.id,
                                  liveUrl.startsWith('/') ? `${window.location.origin}${liveUrl}` : liveUrl
                                )
                              }
                              className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
                              title="Copy URL"
                            >
                              <Copy className="h-3 w-3" />
                            </button>
                            {copiedId === dep.id && (
                              <span className="text-[10px] text-emerald-400">Copied</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>

                      <td className="py-3.5 pr-4 font-mono text-slate-400 tabular-nums whitespace-nowrap">
                        {formatRelativeTime(dep.created_at)}
                      </td>

                      <td className="py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedLogs(dep)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
                          >
                            <Terminal className="h-3 w-3" />
                            <span>Logs</span>
                          </button>
                          {onAskAi && dep.status === 'failed' && (
                            <button
                              type="button"
                              disabled={!isOnline}
                              onClick={() =>
                                onAskAi(
                                  dep.service_id,
                                  `Deployment ${dep.id} failed (${dep.error_message || 'check logs'}). Inspect logs and workspace files, fix the root cause, and trigger a real redeploy.`
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-violet-500/40 bg-violet-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50 cursor-pointer"
                            >
                              <Sparkles className="h-3 w-3 text-violet-400" />
                              <span>Fix with AI</span>
                            </button>
                          )}
                          {canWrite && (
                            <button
                              type="button"
                              disabled={!isOnline || redeployingId === dep.id}
                              onClick={() => handleRedeploy(dep)}
                              className="inline-flex items-center gap-1 rounded-lg bg-violet-600/90 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                            >
                              {redeployingId === dep.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <RotateCw className="h-3 w-3" />
                              )}
                              <span>Redeploy</span>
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

      {/* Build Logs Modal */}
      {selectedLogs && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border border-slate-800 bg-[#111622] p-5">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-100">
                  Build Logs · {selectedLogs.service_name}
                </h2>
                <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                  {selectedLogs.id} · {selectedLogs.status}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLogs(null)}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {selectedLogs.error_message && (
              <div className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 font-mono text-xs text-rose-200">
                {selectedLogs.error_message}
              </div>
            )}
            <pre className="mt-3 flex-1 overflow-auto rounded-lg bg-[#0B0F17] p-4 font-mono text-xs leading-relaxed text-slate-300 whitespace-pre-wrap">
              {selectedLogs.build_logs || 'No logs recorded for this deployment.'}
            </pre>
            <div className="mt-4 flex justify-end gap-2">
              {onAskAi && selectedLogs.status === 'failed' && (
                <button
                  type="button"
                  disabled={!isOnline}
                  onClick={() => {
                    const dep = selectedLogs;
                    setSelectedLogs(null);
                    onAskAi(
                      dep.service_id,
                      `Deployment ${dep.id} failed (${dep.error_message || 'check logs'}). Diagnose the root cause, apply a real fix, and redeploy.`
                    );
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-4 py-2 text-xs font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50 cursor-pointer"
                >
                  <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                  <span>Fix with AI</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  const sid = selectedLogs.service_id;
                  setSelectedLogs(null);
                  onOpenService(sid);
                }}
                className="rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
              >
                Open Service Console
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
