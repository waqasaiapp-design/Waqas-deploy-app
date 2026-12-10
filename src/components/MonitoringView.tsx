import React, { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, Cpu, HardDrive, RefreshCw } from 'lucide-react';
import { apiFetch, formatBytes } from '../lib/api';
import { ContainerStat, DependencyCheck, HostTelemetry } from '../types';

interface MetricsResponse {
  hostTelemetry: HostTelemetry;
  docker: DependencyCheck;
  containerStats: {
    available: boolean;
    containers: ContainerStat[];
    error?: string;
  };
  measuredAt: string;
}

export const MonitoringView: React.FC = () => {
  const [data, setData] = useState<MetricsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(false);

  const loadMetrics = useCallback(async () => {
    try {
      const res = await apiFetch<MetricsResponse>('/api/system/metrics');
      setData(res);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMetrics();
  }, [loadMetrics]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(loadMetrics, 4000);
    return () => clearInterval(timer);
  }, [autoRefresh, loadMetrics]);

  if (loading || !data) {
    return <div className="h-64 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />;
  }

  const { hostTelemetry: host, docker, containerStats, measuredAt } = data;
  const uptimeHours = Math.floor(host.uptimeSeconds / 3600);
  const uptimeMins = Math.floor((host.uptimeSeconds % 3600) / 60);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Resource Monitoring
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Measured host OS & Docker container telemetry. Last sampled{' '}
            <span className="font-mono text-slate-300">{new Date(measuredAt).toLocaleTimeString()}</span>.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-[#111622] px-3 py-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            <span>Auto-sample (4s)</span>
          </label>
          <button
            type="button"
            onClick={loadMetrics}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#111622] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Sample Now</span>
          </button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>CPU Load Average</span>
            <Cpu className="h-4 w-4 text-slate-500" />
          </div>
          <div className="mt-2 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {host.loadAvg1m} / {host.loadAvg5m} / {host.loadAvg15m}
          </div>
          <div className="mt-1 text-xs text-slate-500">{host.cpuCores} logical cores</div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="text-xs text-slate-400">RAM Usage</div>
          <div className="mt-2 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {host.memoryUsedPercent}%
          </div>
          <div className="mt-1 font-mono text-xs text-slate-500 tabular-nums">
            {formatBytes(host.memoryUsedBytes)} / {formatBytes(host.memoryTotalBytes)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Disk Usage</span>
            <HardDrive className="h-4 w-4 text-slate-500" />
          </div>
          <div className="mt-2 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {host.diskUsedPercent !== null ? `${host.diskUsedPercent}%` : 'N/A'}
          </div>
          <div className="mt-1 font-mono text-xs text-slate-500 tabular-nums">
            {host.diskUsedBytes !== null
              ? `${formatBytes(host.diskUsedBytes)} / ${formatBytes(host.diskTotalBytes)}`
              : 'Unavailable'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Host Uptime</span>
            <Activity className="h-4 w-4 text-slate-500" />
          </div>
          <div className="mt-2 font-mono text-xl font-semibold text-slate-50 tabular-nums">
            {uptimeHours}h {uptimeMins}m
          </div>
          <div className="mt-1 truncate text-xs text-slate-500">{host.hostname}</div>
        </div>
      </div>

      {/* Container / Runtime Process Stats */}
      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        <h2 className="border-b border-slate-800/80 pb-3 font-display text-base font-semibold text-slate-100">
          {docker.available ? 'Docker Container Telemetry' : 'Local Runtime Process Telemetry'}
        </h2>

        {!docker.available && (
          <div className="mt-4 flex items-start gap-3 rounded-lg border border-sky-500/30 bg-sky-500/10 p-4 text-xs text-sky-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
            <div>
              <div className="font-semibold">Local Process Runtime Active (Docker Engine Unavailable)</div>
              <p className="mt-1 text-slate-300">
                {docker.detail} Metrics below reflect real OS process measurements for active web apps running via Local Process Runtime.
              </p>
            </div>
          </div>
        )}

        {containerStats.containers.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">
            {docker.available
              ? `Docker Engine ${docker.version} is connected, with 0 active waqas-* containers running.`
              : '0 active local runtime processes currently running.'}
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800/80 text-slate-400">
                  <th className="pb-2.5 font-medium">Runtime / Container</th>
                  <th className="pb-2.5 font-medium">CPU</th>
                  <th className="pb-2.5 font-medium">Memory</th>
                  <th className="pb-2.5 font-medium">Bind / Net I/O</th>
                  <th className="pb-2.5 font-medium text-right">Block I/O</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono tabular-nums">
                {containerStats.containers.map((c) => (
                  <tr key={c.containerId}>
                    <td className="py-3 pr-3 text-slate-100">
                      {c.name} <span className="text-slate-500">({c.containerId})</span>
                    </td>
                    <td className="py-3 pr-3 text-slate-200">{c.cpuPercent}</td>
                    <td className="py-3 pr-3 text-slate-200">
                      {c.memUsage} {c.memPercent !== '-' ? `(${c.memPercent})` : ''}
                    </td>
                    <td className="py-3 pr-3 text-slate-300">{c.netIO}</td>
                    <td className="py-3 text-right text-slate-300">{c.blockIO}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
