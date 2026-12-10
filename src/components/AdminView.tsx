import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Save, Shield } from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import { AuditLog, InfraStatus, Project, Service, User, UserRole } from '../types';
import { StatusLabel } from './StatusLabel';

interface AdminOverviewResponse {
  users: User[];
  projects: Project[];
  services: Service[];
  auditLogs: AuditLog[];
  settings: Record<string, string>;
  infra: InfraStatus;
}

export const AdminView: React.FC = () => {
  const [data, setData] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'users' | 'workloads' | 'workers' | 'quotas' | 'audit'>('users');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Quota form state
  const [maxProjects, setMaxProjects] = useState(10);
  const [maxServices, setMaxServices] = useState(15);
  const [defaultCpu, setDefaultCpu] = useState('0.5');
  const [defaultMem, setDefaultMem] = useState(512);
  const [regEnabled, setRegEnabled] = useState(true);
  const [maintMode, setMaintMode] = useState(false);

  const loadAdmin = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<AdminOverviewResponse>('/api/admin/overview');
      setData(res);
      setMaxProjects(Number(res.settings.max_projects_per_user || 10));
      setMaxServices(Number(res.settings.max_services_per_project || 15));
      setDefaultCpu(res.settings.default_cpu_limit || '0.5');
      setDefaultMem(Number(res.settings.default_memory_mb || 512));
      setRegEnabled(res.settings.registration_enabled !== 'false');
      setMaintMode(res.settings.maintenance_mode === 'true');
    } catch (err: any) {
      setError(err?.message || 'Failed to load Super Admin panel.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAdmin();
  }, [loadAdmin]);

  const handleUserUpdate = async (
    userId: string,
    updates: { role?: UserRole; status?: 'active' | 'suspended'; email_verified?: boolean }
  ) => {
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/admin/users/${userId}`, {
        method: 'PATCH',
        json: updates,
      });
      setNotice('User account updated.');
      await loadAdmin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update user.');
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/admin/settings', {
        method: 'PUT',
        json: {
          max_projects_per_user: Number(maxProjects),
          max_services_per_project: Number(maxServices),
          default_cpu_limit: defaultCpu,
          default_memory_mb: Number(defaultMem),
          registration_enabled: regEnabled,
          maintenance_mode: maintMode,
        },
      });
      setNotice('Platform quotas and settings saved.');
      await loadAdmin();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save settings.');
    }
  };

  if (loading) {
    return <div className="h-64 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />;
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
        {error || 'Super Admin access required.'}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-violet-400" />
            <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
              Super Admin Console
            </h1>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Server-authorized user management, deployment workers, quotas, and immutable audit logs.
          </p>
        </div>

        <button
          type="button"
          onClick={loadAdmin}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#111622] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>Refresh</span>
        </button>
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

      <div className="flex flex-wrap gap-1 border-b border-slate-800/80 pb-2">
        {(
          [
            ['users', `Users (${data.users.length})`],
            ['workloads', `Projects & Services (${data.services.length})`],
            ['workers', `Workers & Health (${data.infra.workers.length})`],
            ['quotas', 'Quotas & Settings'],
            ['audit', `Audit Logs (${data.auditLogs.length})`],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
              tab === k ? 'bg-[#181F2E] text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'users' && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400">
                <th className="pb-2.5 font-medium">User</th>
                <th className="pb-2.5 font-medium">Role</th>
                <th className="pb-2.5 font-medium">Status</th>
                <th className="pb-2.5 font-medium">Verified</th>
                <th className="pb-2.5 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td className="py-3 pr-4">
                    <div className="font-medium text-slate-100">{u.name}</div>
                    <div className="font-mono text-slate-500">{u.email}</div>
                  </td>
                  <td className="py-3 pr-4">
                    <select
                      value={u.role}
                      onChange={(e) => handleUserUpdate(u.id, { role: e.target.value as UserRole })}
                      className="rounded border border-slate-800 bg-[#0B0F17] px-2 py-1 font-mono text-xs text-slate-200"
                    >
                      <option value="super_admin">super_admin</option>
                      <option value="developer">developer</option>
                      <option value="viewer">viewer</option>
                    </select>
                  </td>
                  <td className="py-3 pr-4">
                    <StatusLabel status={u.status} />
                  </td>
                  <td className="py-3 pr-4 font-mono text-slate-300">
                    {u.email_verified ? 'Yes' : 'No'}
                  </td>
                  <td className="py-3 text-right space-x-2">
                    {!u.email_verified && (
                      <button
                        type="button"
                        onClick={() => handleUserUpdate(u.id, { email_verified: true })}
                        className="rounded border border-slate-700 px-2.5 py-1 text-slate-200 hover:bg-slate-800 cursor-pointer"
                      >
                        Verify
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        handleUserUpdate(u.id, {
                          status: u.status === 'active' ? 'suspended' : 'active',
                        })
                      }
                      className={`rounded border px-2.5 py-1 cursor-pointer ${
                        u.status === 'active'
                          ? 'border-rose-500/40 text-rose-300 hover:bg-rose-500/10'
                          : 'border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10'
                      }`}
                    >
                      {u.status === 'active' ? 'Suspend' : 'Activate'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'workloads' && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400">
                <th className="pb-2.5 font-medium">Service</th>
                <th className="pb-2.5 font-medium">Project / Owner</th>
                <th className="pb-2.5 font-medium">Runtime</th>
                <th className="pb-2.5 font-medium">Status</th>
                <th className="pb-2.5 font-medium text-right">Port / URL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {data.services.map((s) => (
                <tr key={s.id}>
                  <td className="py-3 pr-4 font-medium text-slate-100">{s.name}</td>
                  <td className="py-3 pr-4 text-slate-400">
                    {s.project_name} · <span className="font-mono">{s.owner_email}</span>
                  </td>
                  <td className="py-3 pr-4 font-mono text-slate-300">{s.runtime_type}</td>
                  <td className="py-3 pr-4">
                    <StatusLabel status={s.status} />
                  </td>
                  <td className="py-3 text-right font-mono text-slate-400">
                    {s.service_url || `:${s.port}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'workers' && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[
              data.infra.docker,
              data.infra.redis,
              data.infra.git,
              data.infra.githubOAuth,
              data.infra.smtp,
              data.infra.certbot,
            ].map((dep) => (
              <div key={dep.name} className="rounded-xl border border-slate-800/80 bg-[#111622] p-4">
                <div className="flex items-center justify-between">
                  <span className="font-display text-sm font-semibold text-slate-100">{dep.name}</span>
                  <StatusLabel status={dep.available ? 'active' : 'unavailable'} />
                </div>
                <p className="mt-2 text-xs text-slate-400 break-words">{dep.detail}</p>
              </div>
            ))}
          </div>

          {data.infra.setupGuides?.find((g) => g.dependency.includes('GitHub App')) && (
            <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-2">
              <h2 className="font-display text-sm font-semibold text-slate-100">
                GitHub App Integration (Platform Owner Setup)
              </h2>
              <p className="text-xs text-slate-400">
                {data.infra.setupGuides.find((g) => g.dependency.includes('GitHub App'))?.summary}
              </p>
              <ul className="space-y-1 text-xs text-slate-300 font-mono">
                {data.infra.setupGuides
                  .find((g) => g.dependency.includes('GitHub App'))
                  ?.instructions.map((step, idx) => (
                    <li key={idx} className="break-all">
                      • {step}
                    </li>
                  ))}
              </ul>
            </div>
          )}

          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 overflow-x-auto">
            <h2 className="mb-3 font-display text-sm font-semibold text-slate-100">
              Registered Deployment Workers
            </h2>
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800/80 text-slate-400">
                  <th className="pb-2.5 font-medium">Worker ID</th>
                  <th className="pb-2.5 font-medium">Mode</th>
                  <th className="pb-2.5 font-medium">Docker</th>
                  <th className="pb-2.5 font-medium">Redis</th>
                  <th className="pb-2.5 font-medium text-right">Last Heartbeat</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {data.infra.workers.map((w) => (
                  <tr key={w.worker_id}>
                    <td className="py-3 pr-3 text-slate-100">{w.worker_id}</td>
                    <td className="py-3 pr-3 text-slate-300">{w.mode} (PID {w.pid})</td>
                    <td className="py-3 pr-3 text-slate-300">
                      {w.docker_available ? 'Connected' : 'Unavailable'}
                    </td>
                    <td className="py-3 pr-3 text-slate-300">
                      {w.redis_connected ? 'Connected' : 'DB Queue'}
                    </td>
                    <td className="py-3 text-right text-slate-400 tabular-nums">
                      {formatRelativeTime(w.last_seen_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'quotas' && (
        <form
          onSubmit={handleSaveSettings}
          className="max-w-xl space-y-4 rounded-xl border border-slate-800/80 bg-[#111622] p-6"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Max Projects / User
              </label>
              <input
                type="number"
                min={1}
                value={maxProjects}
                onChange={(e) => setMaxProjects(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Max Services / Project
              </label>
              <input
                type="number"
                min={1}
                value={maxServices}
                onChange={(e) => setMaxServices(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Default Container CPU Limit
              </label>
              <input
                type="text"
                value={defaultCpu}
                onChange={(e) => setDefaultCpu(e.target.value)}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Default Container RAM (MB)
              </label>
              <input
                type="number"
                min={128}
                step={64}
                value={defaultMem}
                onChange={(e) => setDefaultMem(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100"
              />
            </div>
          </div>

          <div className="space-y-2 pt-2 text-xs text-slate-300">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={regEnabled}
                onChange={(e) => setRegEnabled(e.target.checked)}
              />
              <span>Allow new user registration</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={maintMode}
                onChange={(e) => setMaintMode(e.target.checked)}
              />
              <span>Platform maintenance mode banner</span>
            </label>
          </div>

          <button
            type="submit"
            className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
          >
            <Save className="h-3.5 w-3.5" />
            <span>Save Platform Settings</span>
          </button>
        </form>
      )}

      {tab === 'audit' && (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400">
                <th className="pb-2.5 font-medium">Action</th>
                <th className="pb-2.5 font-medium">Actor</th>
                <th className="pb-2.5 font-medium">Resource</th>
                <th className="pb-2.5 font-medium text-right">Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-mono">
              {data.auditLogs.map((log) => (
                <tr key={log.id}>
                  <td className="py-2.5 pr-4 text-slate-100">{log.action}</td>
                  <td className="py-2.5 pr-4 text-slate-300">{log.user_email}</td>
                  <td className="py-2.5 pr-4 text-slate-400">
                    {log.resource_type} {log.resource_id || ''}
                  </td>
                  <td className="py-2.5 text-right text-slate-500 tabular-nums">
                    {formatRelativeTime(log.created_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
