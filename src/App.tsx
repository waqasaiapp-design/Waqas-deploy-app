import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Database,
  FileArchive,
  FolderKanban,
  Github,
  Globe,
  History,
  LayoutDashboard,
  LogOut,
  Menu,
  RefreshCw,
  Shield,
  Sparkles,
  User as UserIcon,
  WifiOff,
  X,
} from 'lucide-react';
import { AiAssistantPanel, AiLaunchRequest } from './components/AiAssistantPanel';
import { AuthScreen } from './components/AuthScreen';
import { AdminView } from './components/AdminView';
import { DatabasesView } from './components/DatabasesView';
import { DeploymentsHistoryView } from './components/DeploymentsHistoryView';
import { DomainsView } from './components/DomainsView';
import { GitHubView } from './components/GitHubView';
import { MonitoringView } from './components/MonitoringView';
import { OverviewView } from './components/OverviewView';
import { ProfileView } from './components/ProfileView';
import { ProjectDetailView } from './components/ProjectDetailView';
import { ProjectsView } from './components/ProjectsView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { ServiceDetailView } from './components/ServiceDetailView';
import { ZipDeployView } from './components/ZipDeployView';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { apiFetch, ApiError, onSessionExpired, setMemoryAuthToken } from './lib/api';
import { AuthStateStatus, InfraStatus, User } from './types';

type ActiveRoute =
  | { view: 'overview' }
  | { view: 'zip-deploy' }
  | { view: 'projects' }
  | { view: 'project'; projectId: string }
  | { view: 'service'; serviceId: string }
  | { view: 'deployments' }
  | { view: 'databases' }
  | { view: 'domains' }
  | { view: 'github' }
  | { view: 'monitoring' }
  | { view: 'admin' }
  | { view: 'profile' };

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStateStatus>('checking');
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [route, setRoute] = useState<ActiveRoute>({ view: 'overview' });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [infraStatus, setInfraStatus] = useState<InfraStatus | null>(null);
  const [githubRedirectNotice, setGithubRedirectNotice] = useState<string | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLaunchRequest, setAiLaunchRequest] = useState<AiLaunchRequest | null>(null);
  const [serviceRefreshTick, setServiceRefreshTick] = useState(0);
  const isOnline = useOnlineStatus();

  const verifySession = useCallback(async () => {
    setAuthStatus('checking');
    setVerificationError(null);
    try {
      const [meRes, sysRes] = await Promise.all([
        apiFetch<{ user: User }>('/api/auth/me'),
        apiFetch<InfraStatus>('/api/system/status').catch(() => null),
      ]);
      if (sysRes) setInfraStatus(sysRes);
      setUser(meRes.user);
      setAuthStatus('authenticated');
      setSessionNotice(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setMemoryAuthToken(null);
        setUser(null);
        setAuthStatus('unauthenticated');
      } else if (err instanceof ApiError && err.status === 403) {
        setMemoryAuthToken(null);
        setUser(null);
        setSessionNotice(err.message);
        setAuthStatus('session_expired');
      } else {
        setVerificationError(
          err instanceof Error
            ? err.message
            : 'Unable to reach WAQAS CLOUD authentication server.'
        );
        setAuthStatus('verification_failed');
      }
    }
  }, []);

  useEffect(() => {
    verifySession();
  }, [verifySession]);

  // Handle redirect return from full-page GitHub OAuth (mobile/popup-blocked fallback)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ghState = params.get('github');
    if (ghState === 'connected' || ghState === 'failed') {
      setRoute({ view: 'github' });
      if (ghState === 'failed') {
        setGithubRedirectNotice('GitHub authorization was cancelled or failed. Please try again.');
      }
      params.delete('github');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }
  }, []);

  // Listen for genuine 401 session expiration events during active use
  useEffect(() => {
    return onSessionExpired(({ message }) => {
      setUser(null);
      setSessionNotice(message || 'Your session expired. Please sign in again.');
      setAuthStatus('session_expired');
    });
  }, []);

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', skipSessionExpiryHandling: true });
    } catch {
      // ignore
    }
    setMemoryAuthToken(null);
    setUser(null);
    setSessionNotice(null);
    setAuthStatus('unauthenticated');
    setRoute({ view: 'overview' });
  };

  if (authStatus === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0B0F17] text-sm text-slate-400">
        Verifying WAQAS CLOUD session...
      </div>
    );
  }

  if (authStatus === 'verification_failed' && !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0B0F17] p-4 text-slate-100">
        <div className="w-full max-w-md rounded-xl border border-rose-500/30 bg-[#111622] p-6 space-y-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
            <div>
              <h1 className="font-display text-base font-semibold text-slate-50">
                Session Verification Failed
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-slate-300">
                {verificationError ||
                  'Could not verify your session with the server. Your session has not been cleared — please retry.'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={verifySession}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Retry Verification</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMemoryAuthToken(null);
                setAuthStatus('unauthenticated');
              }}
              className="inline-flex min-h-[40px] items-center rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 cursor-pointer"
            >
              Return to Sign In
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthScreen
        authStatus={authStatus}
        sessionNotice={sessionNotice}
        onAuthenticated={(u) => {
          setUser(u);
          setAuthStatus('authenticated');
          setSessionNotice(null);
          apiFetch<InfraStatus>('/api/system/status')
            .then((sysRes) => setInfraStatus(sysRes))
            .catch(() => undefined);
        }}
      />
    );
  }

  const navItems: Array<{ id: ActiveRoute['view']; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview', icon: <LayoutDashboard className="h-4 w-4" /> },
    { id: 'zip-deploy', label: 'Deploy ZIP', icon: <FileArchive className="h-4 w-4" /> },
    { id: 'projects', label: 'Projects', icon: <FolderKanban className="h-4 w-4" /> },
    { id: 'deployments', label: 'Deployments', icon: <History className="h-4 w-4" /> },
    { id: 'databases', label: 'PostgreSQL', icon: <Database className="h-4 w-4" /> },
    { id: 'domains', label: 'Domains', icon: <Globe className="h-4 w-4" /> },
    { id: 'github', label: 'GitHub', icon: <Github className="h-4 w-4" /> },
    { id: 'monitoring', label: 'Monitoring', icon: <Activity className="h-4 w-4" /> },
    ...(user.role === 'super_admin'
      ? [{ id: 'admin' as const, label: 'Super Admin', icon: <Shield className="h-4 w-4" /> }]
      : []),
    { id: 'profile', label: 'Profile', icon: <UserIcon className="h-4 w-4" /> },
  ];

  const isNavActive = (id: ActiveRoute['view']) => {
    if (id === 'projects' && (route.view === 'project' || route.view === 'service')) return true;
    return route.view === id;
  };

  const navigateTo = (view: ActiveRoute['view']) => {
    setRoute({ view } as ActiveRoute);
    setMobileMenuOpen(false);
  };

  const openAiAssistant = (opts?: { serviceId?: string | null; prompt?: string; autoApplyFixes?: boolean }) => {
    setAiOpen(true);
    if (opts?.prompt || opts?.serviceId !== undefined) {
      setAiLaunchRequest({
        id: Date.now() + Math.floor(Math.random() * 1000),
        serviceId: opts?.serviceId ?? (route.view === 'service' ? route.serviceId : null),
        prompt: opts?.prompt,
        autoApplyFixes: opts?.autoApplyFixes,
      });
    }
  };

  const breadcrumbLabel = (() => {
    switch (route.view) {
      case 'overview':
        return 'Overview';
      case 'zip-deploy':
        return 'Deploy from ZIP Archive';
      case 'projects':
        return 'Projects';
      case 'project':
        return 'Projects / Workspace';
      case 'service':
        return 'Projects / Service Console';
      case 'deployments':
        return 'Deployment History';
      case 'databases':
        return 'Managed PostgreSQL';
      case 'domains':
        return 'Custom Domains & SSL';
      case 'github':
        return 'Integrations / GitHub';
      case 'monitoring':
        return 'Resource Monitoring';
      case 'admin':
        return 'Super Admin Console';
      case 'profile':
        return 'Account Settings & Security';
    }
  })();

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col md:flex-row">
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex md:w-64 md:shrink-0 md:flex-col border-r border-slate-800/80 bg-[#0D121C]">
        <div className="flex h-16 items-center gap-2.5 border-b border-slate-800/80 px-5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-violet-500/30 bg-[#111622]">
            <Cloud className="h-4 w-4 text-violet-400" />
          </div>
          <span className="font-display text-base font-bold tracking-tight text-slate-50 whitespace-nowrap">
            WAQAS CLOUD
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {navItems.map((item) => {
            const active = isNavActive(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(item.id)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-[#181F2E] text-white'
                    : 'text-slate-400 hover:bg-[#111622] hover:text-slate-200'
                }`}
              >
                <span className={active ? 'text-violet-400' : 'text-slate-500'}>{item.icon}</span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-800/80 p-4 space-y-3">
          {infraStatus?.localDevelopmentMode && (
            <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              Local Development Mode
            </div>
          )}
          <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-400">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>Authenticated Session</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-slate-200">{user.name}</div>
              <div className="truncate font-mono text-[11px] text-slate-500">{user.role}</div>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
              title="Sign Out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar (strictly <= 64px height for mobile sticky cap) */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-slate-800/80 bg-[#0B0F17]/95 px-4 backdrop-blur sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800 md:hidden cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="truncate text-xs font-medium text-slate-400">
              <span className="font-display font-semibold text-slate-200 md:hidden">WAQAS CLOUD · </span>
              {breadcrumbLabel}
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => openAiAssistant()}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-3 py-1.5 text-xs font-semibold text-violet-200 hover:bg-violet-500/25 whitespace-nowrap shrink-0 cursor-pointer"
              title="Open WAQAS CLOUD AI Assistant"
            >
              <Sparkles className="h-3.5 w-3.5 text-violet-400" />
              <span className="hidden xs:inline sm:inline">AI Fixer</span>
            </button>
            <PWAInstallButton compact />
            <button
              type="button"
              onClick={() => navigateTo('zip-deploy')}
              className="hidden sm:inline-flex items-center rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Deploy ZIP
            </button>
          </div>
        </header>

        {/* Offline Banner */}
        {!isOnline && (
          <div className="flex items-center justify-center gap-2 border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs font-medium text-amber-200">
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span>
              Offline Mode — Cached shell active. Deployments, container actions, and DNS checks require an internet connection.
            </span>
          </div>
        )}

        <main className="mx-auto w-full max-w-7xl flex-1 p-4 pb-20 sm:p-6 md:pb-8">
          {route.view === 'overview' && (
            <OverviewView
              userRole={user.role}
              isOnline={isOnline}
              onNavigateProject={(projectId) => setRoute({ view: 'project', projectId })}
              onNavigateService={(serviceId) => setRoute({ view: 'service', serviceId })}
              onNavigateTab={(tab) => navigateTo(tab as ActiveRoute['view'])}
            />
          )}

          {route.view === 'zip-deploy' && (
            <ZipDeployView
              user={user}
              isOnline={isOnline}
              onDeployedService={(serviceId) => setRoute({ view: 'service', serviceId })}
            />
          )}

          {route.view === 'projects' && (
            <ProjectsView
              user={user}
              isOnline={isOnline}
              onOpenProject={(projectId) => setRoute({ view: 'project', projectId })}
              onOpenGitHub={() => navigateTo('github')}
            />
          )}

          {route.view === 'project' && (
            <ProjectDetailView
              projectId={route.projectId}
              user={user}
              isOnline={isOnline}
              onBack={() => setRoute({ view: 'projects' })}
              onOpenService={(serviceId) => setRoute({ view: 'service', serviceId })}
              onOpenDatabases={() => setRoute({ view: 'databases' })}
            />
          )}

          {route.view === 'service' && (
            <ServiceDetailView
              serviceId={route.serviceId}
              user={user}
              isOnline={isOnline}
              refreshSignal={serviceRefreshTick}
              onAskAi={(sid, prompt) =>
                openAiAssistant({ serviceId: sid, prompt, autoApplyFixes: user.role !== 'viewer' })
              }
              onBack={(projectId) =>
                projectId
                  ? setRoute({ view: 'project', projectId })
                  : setRoute({ view: 'projects' })
              }
            />
          )}

          {route.view === 'deployments' && (
            <DeploymentsHistoryView
              user={user}
              isOnline={isOnline}
              refreshSignal={serviceRefreshTick}
              onAskAi={(sid, prompt) =>
                openAiAssistant({ serviceId: sid, prompt, autoApplyFixes: user.role !== 'viewer' })
              }
              onOpenService={(serviceId) => setRoute({ view: 'service', serviceId })}
            />
          )}

          {route.view === 'databases' && <DatabasesView user={user} isOnline={isOnline} />}

          {route.view === 'domains' && <DomainsView user={user} isOnline={isOnline} />}

          {route.view === 'github' && (
            <GitHubView
              user={user}
              isOnline={isOnline}
              initialNotice={githubRedirectNotice}
              onImportedService={(serviceId) => setRoute({ view: 'service', serviceId })}
            />
          )}

          {route.view === 'monitoring' && <MonitoringView />}

          {route.view === 'admin' && user.role === 'super_admin' && <AdminView />}

          {route.view === 'profile' && (
            <ProfileView
              user={user}
              isOnline={isOnline}
              onUserUpdated={(updated) => setUser(updated)}
              onOpenGitHub={() => navigateTo('github')}
            />
          )}
        </main>
      </div>

      {/* Mobile Slide-Over Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-10 flex w-72 flex-col border-r border-slate-800 bg-[#0D121C]">
            <div className="flex h-14 items-center justify-between border-b border-slate-800 px-4">
              <div className="flex items-center gap-2">
                <Cloud className="h-4 w-4 text-violet-400" />
                <span className="font-display text-sm font-bold text-slate-50">WAQAS CLOUD</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-800"
                aria-label="Close navigation menu"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 p-3 overflow-y-auto">
              {navItems.map((item) => {
                const active = isNavActive(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigateTo(item.id)}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-3 text-sm font-medium cursor-pointer ${
                      active ? 'bg-[#181F2E] text-white' : 'text-slate-400 hover:bg-[#111622]'
                    }`}
                  >
                    <span className={active ? 'text-violet-400' : 'text-slate-500'}>{item.icon}</span>
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-slate-800 p-4 space-y-2">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span>Authenticated Session</span>
              </div>
              <div className="flex items-center justify-between">
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-slate-200">{user.name}</div>
                  <div className="truncate font-mono text-[11px] text-slate-500">{user.email}</div>
                </div>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="rounded-lg p-2 text-slate-400 hover:bg-slate-800"
                  title="Sign Out"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Railway-style Global AI Assistant Drawer */}
      <AiAssistantPanel
        open={aiOpen}
        user={user}
        isOnline={isOnline}
        defaultServiceId={route.view === 'service' ? route.serviceId : null}
        launchRequest={aiLaunchRequest}
        onClose={() => setAiOpen(false)}
        onServiceMutated={() => setServiceRefreshTick((t) => t + 1)}
        onOpenService={(serviceId) => setRoute({ view: 'service', serviceId })}
      />
    </div>
  );
}
