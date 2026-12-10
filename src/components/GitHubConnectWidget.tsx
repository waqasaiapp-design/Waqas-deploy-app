import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Github,
  Loader2,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Unlink,
  XCircle,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import { GitHubInstallationInfo, GitHubStatusResponse, UserRole } from '../types';

export type GitHubUiState =
  | 'loading'
  | 'unconfigured'
  | 'not_connected'
  | 'connecting'
  | 'connected'
  | 'failed';

interface GitHubConnectWidgetProps {
  variant?: 'card' | 'compact';
  userRole?: UserRole;
  isOnline?: boolean;
  onStatusChange?: (status: GitHubStatusResponse | null) => void;
  onOpenIntegrations?: () => void;
  externalError?: string | null;
}

function getManageInstallationUrl(inst: GitHubInstallationInfo, appSlug?: string | null): string {
  if (inst.account_type === 'Organization') {
    return `https://github.com/organizations/${encodeURIComponent(inst.account_login)}/settings/installations/${encodeURIComponent(inst.installation_id)}`;
  }
  if (inst.installation_id) {
    return `https://github.com/settings/installations/${encodeURIComponent(inst.installation_id)}`;
  }
  return appSlug ? `https://github.com/apps/${encodeURIComponent(appSlug)}` : 'https://github.com/settings/installations';
}

export const GitHubConnectWidget: React.FC<GitHubConnectWidgetProps> = ({
  variant = 'card',
  userRole = 'developer',
  isOnline = true,
  onStatusChange,
  onOpenIntegrations,
  externalError = null,
}) => {
  const [status, setStatus] = useState<GitHubStatusResponse | null>(null);
  const [uiState, setUiState] = useState<GitHubUiState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [refreshingPerms, setRefreshingPerms] = useState(false);
  const [copiedField, setCopiedField] = useState<'callback' | 'setup' | 'webhook' | null>(null);
  const [pendingAuthUrl, setPendingAuthUrl] = useState<string | null>(null);
  const [showAdminSetup, setShowAdminSetup] = useState(variant === 'card' && userRole === 'super_admin');

  const isSuperAdmin = userRole === 'super_admin';

  const loadStatus = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<GitHubStatusResponse>('/api/github/status');
      setStatus(res);
      if (res.connected) {
        setUiState('connected');
        setPendingAuthUrl(null);
        setShowAdminSetup(false);
      } else if (!res.configured) {
        setUiState('unconfigured');
      } else {
        setUiState('not_connected');
      }
      onStatusChange?.(res);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Unable to check GitHub connection.';
      setError(msg);
      setUiState('failed');
      onStatusChange?.(null);
    }
  }, [onStatusChange]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (externalError) {
      setError(externalError);
      setUiState('failed');
    }
  }, [externalError]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (
        !event.origin.endsWith('.run.app') &&
        !event.origin.includes('localhost') &&
        !event.origin.includes('127.0.0.1') &&
        event.origin !== window.location.origin
      ) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS' && event.data?.provider === 'github') {
        setPendingAuthUrl(null);
        loadStatus();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR' && event.data?.provider === 'github') {
        setPendingAuthUrl(null);
        setError(String(event.data?.error || 'GitHub authorization was not completed.'));
        setUiState('failed');
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [loadStatus]);

  useEffect(() => {
    if (uiState !== 'connecting') return;
    const handleReturn = () => {
      if (document.visibilityState === 'visible') {
        loadStatus();
      }
    };
    window.addEventListener('focus', handleReturn);
    document.addEventListener('visibilitychange', handleReturn);
    return () => {
      window.removeEventListener('focus', handleReturn);
      document.removeEventListener('visibilitychange', handleReturn);
    };
  }, [uiState, loadStatus]);

  const startGitHubFlow = async (action: 'install' | 'oauth' = 'install') => {
    setError(null);
    setPendingAuthUrl(null);

    if (status && !status.configured) {
      setUiState('unconfigured');
      if (isSuperAdmin) {
        setShowAdminSetup(true);
      } else {
        setError('GitHub App integration has not been configured by the platform administrator yet.');
      }
      return;
    }

    const popup = window.open('', 'waqas_github_oauth', 'width=720,height=780');
    setUiState('connecting');

    try {
      const { url } = await apiFetch<{ url: string }>(
        `/api/github/auth/url?action=${action}&returnTo=${encodeURIComponent('/?github=connected')}`
      );

      if (popup && !popup.closed) {
        popup.location.replace(url);
        const poll = window.setInterval(() => {
          if (popup.closed) {
            window.clearInterval(poll);
            loadStatus();
          }
        }, 600);
      } else {
        setPendingAuthUrl(url);
      }
    } catch (err) {
      if (popup && !popup.closed) {
        popup.close();
      }
      if (err instanceof ApiError && err.status === 503) {
        setUiState('unconfigured');
        if (isSuperAdmin) setShowAdminSetup(true);
        setError(err.message);
        await loadStatus();
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Unable to start GitHub authorization.');
      setUiState('failed');
    }
  };

  const handleRefreshPermissions = async () => {
    setRefreshingPerms(true);
    setError(null);
    try {
      await apiFetch('/api/github/refresh', { method: 'POST' });
      await loadStatus();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to refresh GitHub permissions.');
    } finally {
      setRefreshingPerms(false);
    }
  };

  const handleDisconnect = async () => {
    setError(null);
    setUiState('connecting');
    try {
      await apiFetch('/api/github/disconnect', { method: 'DELETE' });
      await loadStatus();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to disconnect GitHub.');
      setUiState('failed');
    }
  };

  const copyText = async (value: string | undefined, field: 'callback' | 'setup' | 'webhook') => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const activeInstallation =
    status?.installations?.find((i) => i.status === 'active') || status?.installations?.[0] || null;

  const renderStatusText = () => {
    switch (uiState) {
      case 'loading':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Checking</span>
          </span>
        );
      case 'unconfigured':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap">
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>Admin Configuration Pending</span>
          </span>
        );
      case 'connecting':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Authorizing on GitHub</span>
          </span>
        );
      case 'connected':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 whitespace-nowrap">
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>Connected</span>
          </span>
        );
      case 'failed':
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-400 whitespace-nowrap">
            <XCircle className="h-3.5 w-3.5" />
            <span>Authorization Incomplete</span>
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
            <Github className="h-3.5 w-3.5" />
            <span>Not Connected</span>
          </span>
        );
    }
  };

  const renderOwnerAdminSetup = () => {
    if (!status || status.configured || !isSuperAdmin || !showAdminSetup) return null;
    return (
      <div className="rounded-lg border border-amber-500/30 bg-[#0B0F17] p-4 text-xs leading-relaxed text-slate-300 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold text-amber-200">
            <ShieldCheck className="h-4 w-4 shrink-0 text-amber-400" />
            <span>Platform Owner Setup: Configure One GitHub App for WAQAS CLOUD</span>
          </div>
          <a
            href="https://github.com/settings/apps/new"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[11px] font-medium text-violet-300 hover:text-violet-200"
          >
            <span>Create GitHub App</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>

        <p className="text-slate-400">
          Only the platform administrator completes this once. Normal WAQAS CLOUD users will simply click{' '}
          <strong className="text-slate-200">Connect GitHub</strong>.
        </p>

        <div className="space-y-2">
          <div>
            <div className="mb-1 text-[11px] font-medium text-slate-400">Callback URL (Request user authorization during installation):</div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#111622] px-3 py-2">
              <code className="font-mono text-[11px] text-violet-300 break-all">{status.callbackUrl}</code>
              <button
                type="button"
                onClick={() => copyText(status.callbackUrl, 'callback')}
                className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 cursor-pointer shrink-0"
              >
                {copiedField === 'callback' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                <span>{copiedField === 'callback' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>

          {status.setupUrl && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-400">Setup URL (Redirect after installation/permission updates):</div>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#111622] px-3 py-2">
                <code className="font-mono text-[11px] text-emerald-300 break-all">{status.setupUrl}</code>
                <button
                  type="button"
                  onClick={() => copyText(status.setupUrl, 'setup')}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 cursor-pointer shrink-0"
                >
                  {copiedField === 'setup' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  <span>{copiedField === 'setup' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          )}

          {status.webhookUrl && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-400">Webhook URL (Auto Deploy on Push & Installation Sync):</div>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#111622] px-3 py-2">
                <code className="font-mono text-[11px] text-sky-300 break-all">{status.webhookUrl}</code>
                <button
                  type="button"
                  onClick={() => copyText(status.webhookUrl, 'webhook')}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 cursor-pointer shrink-0"
                >
                  {copiedField === 'webhook' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  <span>{copiedField === 'webhook' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {status.missingVars && status.missingVars.length > 0 && (
          <div className="text-[11px] text-slate-400">
            Missing server environment variables:{' '}
            <code className="font-mono text-amber-300">{status.missingVars.join(', ')}</code>
          </div>
        )}
      </div>
    );
  };

  if (variant === 'compact') {
    return (
      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {status?.connected && status.connection?.avatar_url ? (
              <img
                src={status.connection.avatar_url}
                alt={status.connection.github_username}
                className="h-10 w-10 rounded-lg border border-slate-700 object-cover shrink-0"
              />
            ) : (
              <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-800 bg-[#0B0F17] shrink-0">
                <Github className="h-5 w-5 text-slate-200" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-display text-sm font-semibold text-slate-100">GitHub</span>
                {renderStatusText()}
              </div>
              <div className="text-xs text-slate-400 truncate">
                {status?.connected && status.connection
                  ? `@${status.connection.github_username}${
                      activeInstallation
                        ? ` · ${activeInstallation.account_login} (${activeInstallation.repository_selection === 'all' ? 'All repositories' : 'Selected repositories'})`
                        : ''
                    }`
                  : status && !status.configured
                  ? 'Awaiting one-time GitHub App configuration by platform administrator.'
                  : 'Authorize GitHub once to browse repositories, select a branch, and deploy.'}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {status?.connected ? (
              <>
                {onOpenIntegrations && (
                  <button
                    type="button"
                    onClick={onOpenIntegrations}
                    className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 whitespace-nowrap cursor-pointer"
                  >
                    <Github className="h-4 w-4" />
                    <span>Deploy from GitHub</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleDisconnect}
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-rose-500/40 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/10 whitespace-nowrap cursor-pointer"
                >
                  <Unlink className="h-3.5 w-3.5" />
                  <span>Disconnect</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!isOnline || uiState === 'connecting' || uiState === 'loading'}
                onClick={() => startGitHubFlow('install')}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-violet-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-violet-500 disabled:opacity-50 whitespace-nowrap cursor-pointer"
              >
                {uiState === 'connecting' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Github className="h-4 w-4" />
                )}
                <span>Connect GitHub</span>
              </button>
            )}
          </div>
        </div>

        {pendingAuthUrl && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-500/30 bg-violet-500/10 p-3 text-xs text-violet-100">
            <span>Popup blocked by browser. Continue in a new tab to authorize GitHub:</span>
            <a
              href={pendingAuthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500"
            >
              <span>Continue to GitHub</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
            {error}
          </div>
        )}

        {renderOwnerAdminSetup()}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 sm:p-6 space-y-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-3.5 min-w-0">
          {status?.connected && status.connection?.avatar_url ? (
            <img
              src={status.connection.avatar_url}
              alt={status.connection.github_username}
              className="h-12 w-12 rounded-xl border border-slate-700 object-cover shrink-0"
            />
          ) : (
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-slate-800 bg-[#0B0F17] shrink-0">
              <Github className="h-6 w-6 text-slate-200" />
            </div>
          )}

          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="font-display text-base font-semibold text-slate-100">
                GitHub Account & App Installation
              </h2>
              {renderStatusText()}
            </div>

            {status?.connected && status.connection ? (
              <div className="space-y-1 text-xs text-slate-300">
                <p>
                  Authorized as{' '}
                  <span className="font-mono font-semibold text-white">
                    @{status.connection.github_username}
                  </span>{' '}
                  · connected {formatRelativeTime(status.connection.connected_at)}
                </p>
                {status.installations && status.installations.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                    {status.installations.map((inst) => (
                      <span key={inst.installation_id}>
                        Installation: <strong className="text-slate-200">{inst.account_login}</strong> ({inst.account_type}) ·{' '}
                        <span className={inst.status === 'active' ? 'text-emerald-400' : 'text-amber-400'}>
                          {inst.status}
                        </span>{' '}
                        · {inst.repository_selection === 'all' ? 'All repositories' : 'Selected repositories'}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-amber-300">
                    No active GitHub App installation detected yet — click Manage Access or Reconnect to grant repository access.
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-slate-400">
                {status && !status.configured
                  ? 'GitHub App integration is waiting for one-time server configuration by the platform administrator.'
                  : 'Connect your GitHub account or organization once to grant repository access, deploy from any branch, and enable automatic push deployments.'}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {status?.connected ? (
            <>
              {activeInstallation && (
                <a
                  href={getManageInstallationUrl(activeInstallation, status.appSlug)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F17] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] whitespace-nowrap"
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  <span>Manage Access</span>
                  <ExternalLink className="h-3 w-3 text-slate-400" />
                </a>
              )}
              <button
                type="button"
                disabled={refreshingPerms || !isOnline}
                onClick={handleRefreshPermissions}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F17] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#181F2E] disabled:opacity-50 whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingPerms ? 'animate-spin' : ''}`} />
                <span>Refresh Permissions</span>
              </button>
              <button
                type="button"
                disabled={!isOnline || uiState === 'connecting'}
                onClick={() => startGitHubFlow('install')}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/10 px-3.5 py-2 text-xs font-medium text-violet-200 hover:bg-violet-500/20 whitespace-nowrap cursor-pointer"
              >
                <Github className="h-3.5 w-3.5" />
                <span>Reconnect</span>
              </button>
              <button
                type="button"
                onClick={handleDisconnect}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-rose-500/40 px-3.5 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/10 whitespace-nowrap cursor-pointer"
              >
                <Unlink className="h-3.5 w-3.5" />
                <span>Disconnect GitHub</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!isOnline || uiState === 'connecting' || uiState === 'loading'}
              onClick={() => startGitHubFlow('install')}
              className="inline-flex min-h-[46px] w-full sm:w-auto items-center justify-center gap-2.5 rounded-lg bg-violet-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-violet-500 disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              {uiState === 'connecting' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Github className="h-4 w-4" />
              )}
              <span>Connect GitHub</span>
            </button>
          )}
        </div>
      </div>

      {pendingAuthUrl && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-500/30 bg-violet-500/10 p-3 text-xs text-violet-100">
          <span>Browser blocked the popup. Continue to GitHub authorization in a new tab:</span>
          <a
            href={pendingAuthUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 font-semibold text-white hover:bg-violet-500"
          >
            <span>Open GitHub Authorization</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {renderOwnerAdminSetup()}
    </div>
  );
};
