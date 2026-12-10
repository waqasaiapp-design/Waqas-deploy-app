import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Edit3,
  FolderKanban,
  Loader2,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import { Project, User } from '../types';
import { GitHubConnectWidget } from './GitHubConnectWidget';

interface ProjectsViewProps {
  user: User;
  isOnline: boolean;
  onOpenProject: (projectId: string) => void;
  onOpenGitHub: () => void;
}

export const ProjectsView: React.FC<ProjectsViewProps> = ({
  user,
  isOnline,
  onOpenProject,
  onOpenGitHub,
}) => {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newEnv, setNewEnv] = useState<'production' | 'staging' | 'development'>('production');
  const [saving, setSaving] = useState(false);

  const [renameTarget, setRenameTarget] = useState<Project | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);

  const canWrite = user.role !== 'viewer';

  const loadProjects = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<{ projects: Project[] }>('/api/projects');
      setProjects(res.projects);
    } catch (err: any) {
      setError(err?.message || 'Failed to load projects.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch<{ project: Project }>('/api/projects', {
        method: 'POST',
        json: { name: newName, description: newDesc, environment: newEnv },
      });
      setShowCreateModal(false);
      setNewName('');
      setNewDesc('');
      onOpenProject(res.project.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create project.');
    } finally {
      setSaving(false);
    }
  };

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    setSaving(true);
    try {
      await apiFetch(`/api/projects/${renameTarget.id}`, {
        method: 'PATCH',
        json: { name: renameValue },
      });
      setRenameTarget(null);
      await loadProjects();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Rename failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setSaving(true);
    try {
      await apiFetch(`/api/projects/${deleteTarget.id}`, { method: 'DELETE' });
      setDeleteTarget(null);
      await loadProjects();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Delete failed.');
    } finally {
      setSaving(false);
    }
  };

  const filtered = projects.filter(
    (p) =>
      p.name.toLowerCase().includes(search.toLowerCase()) ||
      p.slug.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
            Projects
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Organize services, databases, and environment deployments per workspace.
          </p>
        </div>

        {canWrite && (
          <button
            type="button"
            disabled={!isOnline}
            onClick={() => setShowCreateModal(true)}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            <span>Create Project</span>
          </button>
        )}
      </div>

      <GitHubConnectWidget
        variant="compact"
        userRole={user.role}
        isOnline={isOnline}
        onOpenIntegrations={onOpenGitHub}
      />

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      <div className="relative max-w-sm">
        <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter projects..."
          className="w-full rounded-lg border border-slate-800 bg-[#111622] py-2 pl-9 pr-3 text-sm text-slate-100 placeholder-slate-500 focus:border-violet-500 focus:outline-none"
        />
      </div>

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[...Array(3)].map((_, i) => (
            <div key={i} className="h-36 animate-pulse rounded-xl border border-slate-800/80 bg-[#111622]" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-12 text-center">
          <FolderKanban className="mx-auto h-8 w-8 text-slate-600" />
          <h3 className="mt-3 font-display text-base font-semibold text-slate-200">
            No projects found
          </h3>
          <p className="mt-1 text-sm text-slate-400">
            Create a project to start adding Node.js, React, Next.js, Python, or Docker services.
          </p>
          {canWrite && (
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              <span>Create First Project</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((project) => (
            <div
              key={project.id}
              className="flex flex-col justify-between rounded-xl border border-slate-800/80 bg-[#111622] p-5 transition-colors hover:border-slate-700"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenProject(project.id)}
                    className="text-left font-display text-base font-semibold text-slate-100 hover:text-violet-300 cursor-pointer"
                  >
                    {project.name}
                  </button>
                  {canWrite && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setRenameTarget(project);
                          setRenameValue(project.name);
                        }}
                        className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
                        title="Rename project"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(project)}
                        className="rounded p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                        title="Delete project"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="mt-1 text-xs text-slate-400">
                  {project.environment} · <span className="font-mono">{project.slug}</span>
                </div>
                {project.description && (
                  <p className="mt-2.5 line-clamp-2 text-xs text-slate-400">{project.description}</p>
                )}
              </div>

              <div className="mt-5 flex items-center justify-between border-t border-slate-800/80 pt-3 text-xs text-slate-400">
                <span className="font-mono tabular-nums">
                  {project.service_count ?? 0} services · {project.database_count ?? 0} DBs
                </span>
                <button
                  type="button"
                  onClick={() => onOpenProject(project.id)}
                  className="font-medium text-violet-400 hover:text-violet-300 cursor-pointer"
                >
                  Open · {formatRelativeTime(project.updated_at)}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create Project Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#111622] p-6">
            <h2 className="font-display text-lg font-semibold text-slate-100">Create Project</h2>
            <form onSubmit={handleCreate} className="mt-4 space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">Project Name</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="commerce-api"
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">Environment</label>
                <select
                  value={newEnv}
                  onChange={(e) => setNewEnv(e.target.value as any)}
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                >
                  <option value="production">production</option>
                  <option value="staging">staging</option>
                  <option value="development">development</option>
                </select>
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300">Description</label>
                <textarea
                  rows={2}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Optional project notes"
                  className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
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
                  <span>Create Project</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-xl border border-slate-800 bg-[#111622] p-6">
            <h2 className="font-display text-lg font-semibold text-slate-100">Rename Project</h2>
            <form onSubmit={handleRename} className="mt-4 space-y-4">
              <input
                type="text"
                required
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRenameTarget(null)}
                  className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
                >
                  Save Name
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-xl border border-rose-500/30 bg-[#111622] p-6">
            <h2 className="font-display text-lg font-semibold text-slate-100">Delete Project</h2>
            <p className="mt-2 text-sm text-slate-300">
              Delete <strong>{deleteTarget.name}</strong>? This removes all associated services, deployments, databases, and environment variables.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleDelete}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 cursor-pointer"
              >
                Confirm Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
