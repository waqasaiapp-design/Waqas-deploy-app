import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  FolderPlus,
  GitBranch,
  GitFork,
  Github,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Star,
  Trash2,
  Unlock,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import {
  GitHubInspectResult,
  GitHubRepo,
  GitHubStatusResponse,
  Project,
  RuntimeType,
  User,
} from '../types';
import { GitHubConnectWidget } from './GitHubConnectWidget';

interface GitHubViewProps {
  user: User;
  isOnline: boolean;
  initialNotice?: string | null;
  onImportedService: (serviceId: string) => void;
}

interface EnvDraft {
  key: string;
  value: string;
  isSecret: boolean;
}

export const GitHubView: React.FC<GitHubViewProps> = ({
  user,
  isOnline,
  initialNotice = null,
  onImportedService,
}) => {
  const [status, setStatus] = useState<GitHubStatusResponse | null>(null);
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [error, setError] = useState<string | null>(initialNotice);

  // Selected repo & deploy form state
  const [selectedRepo, setSelectedRepo] = useState<GitHubRepo | null>(null);
  const [repoDetailLoading, setRepoDetailLoading] = useState(false);
  const [inspection, setInspection] = useState<GitHubInspectResult | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [branch, setBranch] = useState('main');

  const [projectMode, setProjectMode] = useState<'existing' | 'new'>('new');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectEnvironment, setNewProjectEnvironment] = useState<
    'production' | 'staging' | 'development'
  >('production');

  const [serviceName, setServiceName] = useState('');
  const [runtimeType, setRuntimeType] = useState<RuntimeType>('nodejs');
  const [buildCommand, setBuildCommand] = useState('');
  const [startCommand, setStartCommand] = useState('');
  const [port, setPort] = useState(3000);
  const [autoDeploy, setAutoDeploy] = useState(true);
  const [deployNow, setDeployNow] = useState(true);

  const [envVars, setEnvVars] = useState<EnvDraft[]>([]);
  const [draftKey, setDraftKey] = useState('');
  const [draftVal, setDraftVal] = useState('');
  const [importing, setImporting] = useState(false);

  const canWrite = user.role !== 'viewer';

  const loadRepos = useCallback(async (forceRefresh = false) => {
    setLoadingRepos(true);
    setError(null);
    try {
      const [repoRes, prjRes] = await Promise.all([
        apiFetch<{ repos: GitHubRepo[] }>(`/api/github/repos${forceRefresh ? '?refresh=1' : ''}`),
        apiFetch<{ projects: Project[] }>('/api/projects'),
      ]);
      setRepos(repoRes.repos);
      setProjects(prjRes.projects);
      if (prjRes.projects.length > 0) {
        setTargetProjectId((prev) => prev || prjRes.projects[0].id);
        setProjectMode('existing');
      } else {
        setProjectMode('new');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load authorized repositories.');
    } finally {
      setLoadingRepos(false);
    }
  }, []);

  const handleStatusChange = useCallback(
    (nextStatus: GitHubStatusResponse | null) => {
      setStatus(nextStatus);
      if (nextStatus?.connected) {
        loadRepos(false);
      } else {
        setRepos([]);
        setSelectedRepo(null);
      }
    },
    [loadRepos]
  );

  useEffect(() => {
    apiFetch<{ projects: Project[] }>('/api/projects')
      .then((res) => {
        setProjects(res.projects);
        if (res.projects.length > 0) {
          setTargetProjectId((prev) => prev || res.projects[0].id);
          setProjectMode('existing');
        }
      })
      .catch(() => undefined);
  }, []);

  const runRepoInspect = async (owner: string, name: string, targetBranch: string) => {
    const res = await apiFetch<{ inspection: GitHubInspectResult }>(
      `/api/github/repos/${owner}/${name}/inspect?branch=${encodeURIComponent(targetBranch)}`
    ).catch(() => null);
    if (res?.inspection) {
      setInspection(res.inspection);
      setRuntimeType(res.inspection.runtimeType);
      setBuildCommand(res.inspection.suggestedBuildCommand);
      setStartCommand(res.inspection.suggestedStartCommand);
      setPort(res.inspection.suggestedPort);
    }
  };

  const handleSelectRepo = async (repo: GitHubRepo) => {
    setSelectedRepo(repo);
    setInspection(null);
    const cleanName = repo.name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    setServiceName(cleanName);
    setNewProjectName(cleanName);
    const defaultBranch = repo.default_branch || 'main';
    setBranch(defaultBranch);

    setRepoDetailLoading(true);
    try {
      const [owner, name] = repo.full_name.split('/');
      const [detailRes, branchRes] = await Promise.all([
        apiFetch<{ repo: GitHubRepo }>(`/api/github/repos/${owner}/${name}`).catch(() => null),
        apiFetch<{ branches: Array<{ name: string }> }>(
          `/api/github/repos/${owner}/${name}/branches`
        ).catch(() => null),
      ]);
      if (detailRes?.repo) setSelectedRepo({ ...repo, ...detailRes.repo });
      setBranches(
        branchRes?.branches && branchRes.branches.length > 0
          ? branchRes.branches.map((b) => b.name)
          : [defaultBranch]
      );
      await runRepoInspect(owner, name, defaultBranch);
    } finally {
      setRepoDetailLoading(false);
    }
  };

  const handleBranchChange = async (nextBranch: string) => {
    setBranch(nextBranch);
    if (!selectedRepo) return;
    const [owner, name] = selectedRepo.full_name.split('/');
    setRepoDetailLoading(true);
    try {
      await runRepoInspect(owner, name, nextBranch);
    } finally {
      setRepoDetailLoading(false);
    }
  };

  const handleAddDraftEnv = () => {
    const cleanKey = draftKey.trim().toUpperCase();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(cleanKey)) {
      setError('Environment key must start with a letter or underscore and use alphanumeric/underscore characters.');
      return;
    }
    setError(null);
    setEnvVars((prev) => [
      ...prev.filter((item) => item.key !== cleanKey),
      { key: cleanKey, value: draftVal, isSecret: true },
    ]);
    setDraftKey('');
    setDraftVal('');
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRepo) return;
    setImporting(true);
    setError(null);
    try {
      const res = await apiFetch<{ service: { id: string } }>('/api/github/import', {
        method: 'POST',
        json: {
          projectMode,
          projectId: projectMode === 'existing' ? targetProjectId : '',
          newProjectName: projectMode === 'new' ? newProjectName : '',
          newProjectEnvironment: newProjectEnvironment,
          serviceName,
          repoFullName: selectedRepo.full_name,
          branch,
          runtimeType,
          buildCommand,
          startCommand,
          port: Number(port) || 3000,
          autoDeploy,
          deployNow,
          envVars,
        },
      });
      onImportedService(res.service.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to deploy repository.');
    } finally {
      setImporting(false);
    }
  };

  const filteredRepos = repos.filter((r) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      r.full_name.toLowerCase().includes(q) ||
      (r.description || '').toLowerCase().includes(q) ||
      (r.language || '').toLowerCase().includes(q) ||
      (r.account_login || '').toLowerCase().includes(q)
    );
  });

  const currentStep = !status?.connected ? 1 : !selectedRepo ? 2 : 3;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
          Deploy from GitHub
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Connect your GitHub account, select an authorized repository and branch, and deploy directly to WAQAS CLOUD.
        </p>
      </div>

      {/* Railway-style 4-step workflow bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800/80 bg-[#111622] px-4 py-3 text-xs">
        {[
          { step: 1, label: 'Connect GitHub' },
          { step: 2, label: 'Select Repository' },
          { step: 3, label: 'Configure & Deploy' },
        ].map((item, idx) => {
          const done = currentStep > item.step;
          const active = currentStep === item.step;
          return (
            <React.Fragment key={item.step}>
              <div
                className={`inline-flex items-center gap-2 font-medium ${
                  done ? 'text-emerald-400' : active ? 'text-violet-300' : 'text-slate-500'
                }`}
              >
                {done ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <span
                    className={`flex h-5 w-5 items-center justify-center rounded-full border font-mono text-[11px] ${
                      active ? 'border-violet-500 text-violet-300' : 'border-slate-700 text-slate-500'
                    }`}
                  >
                    {item.step}
                  </span>
                )}
                <span>{item.label}</span>
              </div>
              {idx < 2 && <ChevronRight className="h-3.5 w-3.5 text-slate-600" />}
            </React.Fragment>
          );
        })}
      </div>

      <GitHubConnectWidget
        variant="card"
        userRole={user.role}
        isOnline={isOnline}
        externalError={error}
        onStatusChange={handleStatusChange}
      />

      {status?.connected && (
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Authorized Repository Selector */}
          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-4 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
              <div className="min-w-0">
                <h2 className="font-display text-sm font-semibold text-slate-100">
                  Authorized Repositories
                </h2>
                <p className="text-[11px] text-slate-400">
                  Showing {filteredRepos.length} of {repos.length} repositories
                  {status.connection ? ` for @${status.connection.github_username}` : ''}
                </p>
              </div>
              <button
                type="button"
                disabled={loadingRepos || !isOnline}
                onClick={() => loadRepos(true)}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#181F2E] disabled:opacity-50 cursor-pointer shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingRepos ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search repositories by name, owner, or language..."
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] py-2 pl-9 pr-3 text-xs text-slate-100 placeholder-slate-500 focus:border-violet-500 focus:outline-none"
              />
            </div>

            {loadingRepos && repos.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
                <span>Loading repositories from GitHub App installation...</span>
              </div>
            ) : filteredRepos.length === 0 ? (
              <div className="py-10 text-center space-y-2 text-xs text-slate-400">
                <Github className="mx-auto h-7 w-7 text-slate-600" />
                <p>
                  {repos.length === 0
                    ? 'No repositories authorized yet. Click Manage Access above to grant repository permissions.'
                    : 'No repositories match your search.'}
                </p>
              </div>
            ) : (
              <div className="max-h-[520px] divide-y divide-slate-800/60 overflow-y-auto rounded-lg border border-slate-800/70 bg-[#0B0F17]">
                {filteredRepos.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => handleSelectRepo(r)}
                    className={`flex w-full items-start justify-between gap-3 px-3.5 py-3 text-left text-xs transition-colors cursor-pointer ${
                      selectedRepo?.id === r.id ? 'bg-[#181F2E]' : 'hover:bg-[#111622]'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        {r.private ? (
                          <Lock className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                        ) : (
                          <Unlock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        )}
                        <span className="truncate font-mono font-medium text-slate-100">
                          {r.full_name}
                        </span>
                      </div>
                      {r.description && (
                        <p className="line-clamp-1 text-[11px] text-slate-400">{r.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500">
                        <span>{r.private ? 'Private' : 'Public'}</span>
                        <span>· {r.owner_login || r.account_login}</span>
                        <span>
                          · default <span className="font-mono text-slate-300">{r.default_branch}</span>
                        </span>
                        {r.updated_at && <span>· {formatRelativeTime(r.updated_at)}</span>}
                      </div>
                    </div>
                    <span className="shrink-0 font-medium text-violet-400">
                      {selectedRepo?.id === r.id ? 'Selected' : 'Select'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Configure & Deploy Panel */}
          <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 space-y-4 min-w-0">
            <h2 className="border-b border-slate-800/80 pb-3 font-display text-sm font-semibold text-slate-100">
              Configure Service & Deploy
            </h2>

            {!selectedRepo ? (
              <div className="py-16 text-center text-xs text-slate-400">
                Select a repository from the list to detect its framework, choose a branch, configure build/start commands, and deploy.
              </div>
            ) : (
              <div className="space-y-4">
                <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-4 space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-sm font-semibold text-slate-100">
                        {selectedRepo.full_name}
                      </div>
                      <p className="mt-1 text-slate-400">
                        {selectedRepo.description || 'No description provided.'}
                      </p>
                    </div>
                    {selectedRepo.html_url && (
                      <a
                        href={selectedRepo.html_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 shrink-0"
                      >
                        <span>GitHub</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-[11px] text-slate-400">
                    <span>{selectedRepo.private ? 'Private' : 'Public'}</span>
                    <span>Owner: {selectedRepo.owner_login || 'GitHub'}</span>
                    <span className="inline-flex items-center gap-1">
                      <Star className="h-3 w-3 text-amber-400" />
                      {selectedRepo.stargazers_count ?? 0}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <GitFork className="h-3 w-3" />
                      {selectedRepo.forks_count ?? 0}
                    </span>
                    {repoDetailLoading && <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />}
                  </div>

                  {inspection && (
                    <div className="mt-2 border-t border-slate-800/80 pt-2 text-[11px] text-slate-300">
                      Detected Stack:{' '}
                      <span className="font-semibold text-emerald-400">{inspection.detectedFramework}</span>
                      {' · '}
                      {inspection.hasDockerfile
                        ? 'Dockerfile found'
                        : inspection.hasPackageJson
                        ? 'package.json found'
                        : inspection.hasRequirementsTxt
                        ? 'requirements.txt found'
                        : 'Static / auto Dockerfile'}
                    </div>
                  )}
                </div>

                <form onSubmit={handleImport} className="space-y-4">
                  {/* Target Project vs New Project */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-medium text-slate-300">Destination Project</label>
                      <div className="flex items-center gap-2 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setProjectMode('new')}
                          className={`inline-flex items-center gap-1 rounded border px-2 py-1 cursor-pointer ${
                            projectMode === 'new'
                              ? 'border-violet-500 bg-violet-500/15 text-violet-200'
                              : 'border-slate-800 text-slate-400'
                          }`}
                        >
                          <FolderPlus className="h-3 w-3" />
                          <span>New Project</span>
                        </button>
                        {projects.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setProjectMode('existing')}
                            className={`rounded border px-2 py-1 cursor-pointer ${
                              projectMode === 'existing'
                                ? 'border-violet-500 bg-violet-500/15 text-violet-200'
                                : 'border-slate-800 text-slate-400'
                            }`}
                          >
                            Existing Project
                          </button>
                        )}
                      </div>
                    </div>

                    {projectMode === 'existing' && projects.length > 0 ? (
                      <select
                        required
                        value={targetProjectId}
                        onChange={(e) => setTargetProjectId(e.target.value)}
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100"
                      >
                        {projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.environment})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="grid gap-3 sm:grid-cols-[1fr_140px]">
                        <input
                          type="text"
                          required
                          value={newProjectName}
                          onChange={(e) => setNewProjectName(e.target.value)}
                          placeholder="New project name"
                          className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100"
                        />
                        <select
                          value={newProjectEnvironment}
                          onChange={(e) => setNewProjectEnvironment(e.target.value as any)}
                          className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100"
                        >
                          <option value="production">production</option>
                          <option value="staging">staging</option>
                          <option value="development">development</option>
                        </select>
                      </div>
                    )}
                  </div>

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
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-slate-300">
                        <span className="inline-flex items-center gap-1">
                          <GitBranch className="h-3.5 w-3.5" /> Deploy Branch
                        </span>
                      </label>
                      <select
                        value={branch}
                        onChange={(e) => handleBranchChange(e.target.value)}
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                      >
                        {(branches.length > 0 ? branches : [selectedRepo.default_branch]).map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-slate-300">
                        Runtime / Framework
                      </label>
                      <select
                        value={runtimeType}
                        onChange={(e) => setRuntimeType(e.target.value as RuntimeType)}
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100"
                      >
                        <option value="nodejs">Node.js</option>
                        <option value="react">React (Vite / SPA)</option>
                        <option value="nextjs">Next.js</option>
                        <option value="python">Python</option>
                        <option value="static">Static Website</option>
                        <option value="dockerfile">Dockerfile</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-slate-300">
                        Service Port
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={port}
                        onChange={(e) => setPort(Number(e.target.value))}
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                      />
                    </div>
                  </div>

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
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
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
                        className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 font-mono text-xs text-slate-100"
                      />
                    </div>
                  </div>

                  {/* Initial Environment Variables */}
                  <div className="rounded-lg border border-slate-800/80 bg-[#0B0F17] p-3 space-y-2.5">
                    <div className="text-xs font-medium text-slate-300">
                      Environment Variables (Optional, Encrypted)
                    </div>
                    <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                      <input
                        type="text"
                        value={draftKey}
                        onChange={(e) => setDraftKey(e.target.value)}
                        placeholder="KEY"
                        className="rounded border border-slate-800 bg-[#111622] px-2.5 py-1.5 font-mono text-xs text-slate-100"
                      />
                      <input
                        type="password"
                        value={draftVal}
                        onChange={(e) => setDraftVal(e.target.value)}
                        placeholder="Value"
                        className="rounded border border-slate-800 bg-[#111622] px-2.5 py-1.5 font-mono text-xs text-slate-100"
                      />
                      <button
                        type="button"
                        onClick={handleAddDraftEnv}
                        className="inline-flex items-center justify-center gap-1 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>Add</span>
                      </button>
                    </div>
                    {envVars.length > 0 && (
                      <div className="space-y-1 pt-1">
                        {envVars.map((item) => (
                          <div
                            key={item.key}
                            className="flex items-center justify-between rounded border border-slate-800/80 bg-[#111622] px-2.5 py-1.5 font-mono text-[11px]"
                          >
                            <span className="text-slate-200">{item.key} = ••••••••</span>
                            <button
                              type="button"
                              onClick={() =>
                                setEnvVars((prev) => prev.filter((x) => x.key !== item.key))
                              }
                              className="text-rose-400 hover:text-rose-300 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 text-xs text-slate-300">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoDeploy}
                        onChange={(e) => setAutoDeploy(e.target.checked)}
                      />
                      <span>Auto Deploy ON — automatically deploy on push to {branch}</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={deployNow}
                        onChange={(e) => setDeployNow(e.target.checked)}
                      />
                      <span>Trigger initial build &amp; deployment immediately</span>
                    </label>
                  </div>

                  <button
                    type="submit"
                    disabled={!canWrite || importing}
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                  >
                    {importing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Rocket className="h-4 w-4" />
                    )}
                    <span>{deployNow ? 'Create & Deploy Service' : 'Connect Repository'}</span>
                  </button>
                </form>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
