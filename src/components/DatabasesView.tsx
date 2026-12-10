import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Database,
  Eye,
  KeyRound,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { apiFetch, ApiError, formatBytes, formatRelativeTime } from '../lib/api';
import { DatabaseBackup, InfraStatus, ManagedDatabase, Project, User } from '../types';
import { StatusLabel } from './StatusLabel';

interface DatabasesViewProps {
  user: User;
  isOnline: boolean;
}

export const DatabasesView: React.FC<DatabasesViewProps> = ({ user, isOnline }) => {
  const [databases, setDatabases] = useState<ManagedDatabase[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [dockerAvailable, setDockerAvailable] = useState(true);
  const [dockerDetail, setDockerDetail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);

  const [selectedDb, setSelectedDb] = useState<ManagedDatabase | null>(null);
  const [backups, setBackups] = useState<DatabaseBackup[]>([]);
  const [revealedCreds, setRevealedCreds] = useState<{
    host: string;
    port: number;
    database: string;
    username: string;
    password: string;
    connectionUri: string;
  } | null>(null);

  const canWrite = user.role !== 'viewer';

  const loadAll = useCallback(async () => {
    try {
      setError(null);
      const [dbRes, prjRes, sysRes] = await Promise.all([
        apiFetch<{ databases: ManagedDatabase[] }>('/api/databases'),
        apiFetch<{ projects: Project[] }>('/api/projects'),
        apiFetch<InfraStatus>('/api/system/status'),
      ]);
      setDatabases(dbRes.databases);
      setProjects(prjRes.projects);
      setDockerAvailable(sysRes.docker.available);
      setDockerDetail(sysRes.docker.detail);
      if (prjRes.projects.length > 0 && !projectId) {
        setProjectId(prjRes.projects[0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load databases.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const openDetail = async (db: ManagedDatabase) => {
    setSelectedDb(db);
    setRevealedCreds(null);
    try {
      const res = await apiFetch<{ backups: DatabaseBackup[] }>(`/api/databases/${db.id}`);
      setBackups(res.backups);
    } catch {
      setBackups([]);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/databases', {
        method: 'POST',
        json: { projectId, name },
      });
      setShowCreate(false);
      setName('');
      setNotice('PostgreSQL instance provisioned and running.');
      await loadAll();
    } catch (err) {
      setShowCreate(false);
      setError(err instanceof ApiError ? err.message : 'Provisioning failed.');
      await loadAll();
    } finally {
      setCreating(false);
    }
  };

  const handleRevealCreds = async (dbId: string) => {
    try {
      const res = await apiFetch<NonNullable<typeof revealedCreds>>(
        `/api/databases/${dbId}/reveal-credentials`,
        { method: 'POST' }
      );
      setRevealedCreds(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to reveal credentials.');
    }
  };

  const handleResetPassword = async (dbId: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/databases/${dbId}/reset-password`, { method: 'POST' });
      setRevealedCreds(null);
      setNotice('Database password rotated and encrypted.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Password rotation failed.');
    }
  };

  const handleBackup = async (dbId: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/databases/${dbId}/backups`, { method: 'POST' });
      setNotice('Database backup completed.');
      if (selectedDb) await openDetail(selectedDb);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Backup failed.');
    }
  };

  const handleRestore = async (dbId: string, backupId: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/databases/${dbId}/backups/${backupId}/restore`, { method: 'POST' });
      setNotice('Database restored from backup.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Restore failed.');
    }
  };

  const handleDelete = async (dbId: string) => {
    try {
      await apiFetch(`/api/databases/${dbId}`, { method: 'DELETE' });
      if (selectedDb?.id === dbId) setSelectedDb(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Managed PostgreSQL
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Provision isolated PostgreSQL containers, rotate encrypted credentials, and run pg_dump backups.
          </p>
        </div>

        {canWrite && projects.length > 0 && (
          <button
            type="button"
            disabled={!isOnline || !dockerAvailable}
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            <span>Create PostgreSQL Instance</span>
          </button>
        )}
      </div>

      {!dockerAvailable && (
        <div className="rounded-xl border border-amber-500/30 bg-[#111622] p-4 text-xs text-amber-200">
          <div className="font-semibold">Managed PostgreSQL Provisioning Disabled (Docker Unavailable)</div>
          <p className="mt-1 text-slate-300">
            {dockerDetail || 'Docker Engine is not running in this environment.'} Install and start Docker Desktop / Docker Engine locally to spin up isolated PostgreSQL containers. WAQAS CLOUD never creates fake databases.
          </p>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          <h2 className="border-b border-slate-800/80 pb-3 font-display text-sm font-semibold text-slate-100">
            Database Instances
          </h2>
          {loading ? (
            <div className="py-10 text-center text-xs text-slate-400">Loading databases...</div>
          ) : databases.length === 0 ? (
            <div className="py-10 text-center">
              <Database className="mx-auto h-7 w-7 text-slate-600" />
              <p className="mt-2 text-xs text-slate-400">
                {projects.length === 0
                  ? 'Create a project first before provisioning a PostgreSQL database.'
                  : 'No PostgreSQL instances created yet.'}
              </p>
            </div>
          ) : (
            <div className="mt-3 divide-y divide-slate-800/60">
              {databases.map((db) => (
                <div
                  key={db.id}
                  onClick={() => openDetail(db)}
                  className={`cursor-pointer rounded-lg px-3 py-3 text-xs transition-colors ${
                    selectedDb?.id === db.id ? 'bg-[#181F2E]' : 'hover:bg-[#181F2E]/50'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-100">{db.name}</span>
                    <StatusLabel status={db.status} />
                  </div>
                  <div className="mt-1 font-mono text-slate-400">
                    {db.project_name} · {db.host}:{db.port}/{db.db_name}
                  </div>
                  {db.last_error && (
                    <div className="mt-1.5 text-amber-400">{db.last_error}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
          {!selectedDb ? (
            <div className="py-16 text-center text-xs text-slate-400">
              Select a PostgreSQL instance to inspect connection info, rotate passwords, or manage backups.
            </div>
          ) : (
            <div className="space-y-5">
              <div className="flex items-start justify-between border-b border-slate-800/80 pb-3">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-100">
                    {selectedDb.name}
                  </h2>
                  <p className="mt-0.5 font-mono text-xs text-slate-400">
                    {selectedDb.db_user} @ {selectedDb.host}:{selectedDb.port}/{selectedDb.db_name}
                  </p>
                </div>
                {canWrite && (
                  <button
                    type="button"
                    onClick={() => handleDelete(selectedDb.id)}
                    className="rounded p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                    title="Delete instance"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs">
                <div className="text-slate-400">Connection URI (Credentials Masked)</div>
                <div className="mt-1.5 break-all font-mono text-slate-200">
                  {revealedCreds
                    ? revealedCreds.connectionUri
                    : `postgresql://${selectedDb.db_user}:••••••••••••@${selectedDb.host}:${selectedDb.port}/${selectedDb.db_name}`}
                </div>
                {canWrite && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleRevealCreds(selectedDb.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
                    >
                      <Eye className="h-3.5 w-3.5" />
                      <span>Reveal Password</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResetPassword(selectedDb.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      <span>Reset Password</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleBackup(selectedDb.id)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-violet-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      <span>Backup Now</span>
                    </button>
                  </div>
                )}
              </div>

              <div>
                <h3 className="font-display text-xs font-semibold text-slate-300">
                  Backups (pg_dump)
                </h3>
                {backups.length === 0 ? (
                  <p className="mt-2 text-xs text-slate-500">No backups recorded yet.</p>
                ) : (
                  <div className="mt-2 divide-y divide-slate-800/60">
                    {backups.map((b) => (
                      <div key={b.id} className="flex items-center justify-between py-2.5 text-xs">
                        <div>
                          <div className="font-mono text-slate-200">{b.filename}</div>
                          <div className="text-slate-500 tabular-nums">
                            {formatBytes(b.size_bytes)} · {formatRelativeTime(b.created_at)}
                          </div>
                        </div>
                        {canWrite && (
                          <button
                            type="button"
                            onClick={() => handleRestore(selectedDb.id, b.id)}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>Restore</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#111622] p-6">
            <h2 className="font-display text-lg font-semibold text-slate-100">
              Create PostgreSQL Instance
            </h2>
            <form onSubmit={handleCreate} className="mt-4 space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">Project</label>
                <select
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">
                  Instance Name
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="primary-pg"
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-sm text-slate-100"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="rounded-lg border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
                >
                  {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Provision PostgreSQL</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
