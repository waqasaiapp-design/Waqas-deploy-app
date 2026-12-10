import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Cloud,
  Loader2,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { apiFetch, ApiError, setMemoryAuthToken } from '../lib/api';
import { AuthStateStatus, User } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

interface AuthScreenProps {
  onAuthenticated: (user: User) => void;
  authStatus?: AuthStateStatus;
  sessionNotice?: string | null;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  onAuthenticated,
  authStatus = 'unauthenticated',
  sessionNotice = null,
}) => {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [bootstrapLoading, setBootstrapLoading] = useState(true);
  const [firstRunSetup, setFirstRunSetup] = useState(false);
  const [requiresBootstrapPasscode, setRequiresBootstrapPasscode] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(true);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [adminBootstrapPasscode, setAdminBootstrapPasscode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verificationFailed, setVerificationFailed] = useState(false);

  useEffect(() => {
    let mounted = true;
    apiFetch('/api/auth/bootstrap-status')
      .then((res) => {
        if (!mounted) return;
        setFirstRunSetup(Boolean(res.firstRunSetupRequired));
        setRequiresBootstrapPasscode(Boolean(res.requiresBootstrapPasscode));
        setRegistrationEnabled(res.registrationEnabled !== false);
        if (res.firstRunSetupRequired) {
          setMode('signup');
        }
      })
      .catch(() => {
        // Ignore transient probe error
      })
      .finally(() => {
        if (mounted) setBootstrapLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const verifyCurrentSession = async () => {
    setError(null);
    setVerificationFailed(false);
    setSubmitting(true);
    try {
      const meRes = await apiFetch<{ user: User }>('/api/auth/me');
      onAuthenticated(meRes.user);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setMemoryAuthToken(null);
        setError(err.message || 'Session could not be verified. Please sign in again.');
      } else {
        setVerificationFailed(true);
        setError('Session Verification Failed — server or database did not respond.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setVerificationFailed(false);
    setSubmitting(true);

    try {
      const endpoint = mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const payload =
        mode === 'signup'
          ? { name, email, password, adminBootstrapPasscode: adminBootstrapPasscode || undefined }
          : { email, password };

      const res = await apiFetch<{ token: string; user: User }>(endpoint, {
        method: 'POST',
        json: payload,
      });

      setMemoryAuthToken(res.token);

      // Explicitly verify the persisted session via /api/auth/me before entering dashboard
      const meRes = await apiFetch<{ user: User }>('/api/auth/me');
      onAuthenticated(meRes.user);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status >= 500) {
          setVerificationFailed(true);
        }
        setError(err.message);
      } else {
        setVerificationFailed(true);
        setError('Unable to reach WAQAS CLOUD server to verify session.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col justify-between px-4 py-8 sm:px-6">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between gap-8">
        <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-violet-500/30 bg-[#111622]">
            <Cloud className="h-5 w-5 text-violet-400" />
          </div>
          <span className="font-display text-lg font-bold tracking-tight text-slate-50">
            WAQAS CLOUD
          </span>
        </div>
        <PWAInstallButton />
      </header>

      <main className="mx-auto my-auto w-full max-w-md py-10">
        <div className="mb-8">
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50 sm:text-3xl">
            {firstRunSetup
              ? 'Initialize Super Admin'
              : mode === 'login'
              ? 'Sign in to WAQAS CLOUD'
              : 'Create your cloud account'}
          </h1>
          <p className="mt-2 text-sm text-slate-400">
            Your Projects. Your Cloud. Your Control.
          </p>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#111622] p-6 sm:p-7">
          {bootstrapLoading ? (
            <div className="flex items-center gap-3 py-8 text-sm text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
              <span>Checking control-plane status...</span>
            </div>
          ) : (
            <>
              {authStatus === 'session_expired' && sessionNotice && !error && (
                <div className="mb-5 flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div>
                    <div className="font-semibold text-amber-100">Session Expired</div>
                    <div className="mt-0.5">{sessionNotice}</div>
                  </div>
                </div>
              )}

              {firstRunSetup && (
                <div className="mb-5 flex items-start gap-3 rounded-lg border border-violet-500/30 bg-violet-500/10 p-3.5 text-xs leading-relaxed text-violet-200">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-violet-400" />
                  <div>
                    First-run setup detected. The first account registered becomes the platform{' '}
                    <strong className="font-semibold text-white">Super Admin</strong>.
                  </div>
                </div>
              )}

              {!firstRunSetup && registrationEnabled && (
                <div className="mb-6 grid grid-cols-2 gap-1 rounded-lg bg-[#0B0F17] p-1 border border-slate-800/80">
                  <button
                    type="button"
                    onClick={() => {
                      setMode('login');
                      setError(null);
                    }}
                    className={`rounded-md py-2 text-xs font-semibold transition-colors cursor-pointer ${
                      mode === 'login'
                        ? 'bg-[#181F2E] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Sign In
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('signup');
                      setError(null);
                    }}
                    className={`rounded-md py-2 text-xs font-semibold transition-colors cursor-pointer ${
                      mode === 'signup'
                        ? 'bg-[#181F2E] text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Create Account
                  </button>
                </div>
              )}

              {error && (
                <div className="mb-5 flex items-start justify-between gap-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    <span>{error}</span>
                  </div>
                  {verificationFailed && (
                    <button
                      type="button"
                      onClick={verifyCurrentSession}
                      className="inline-flex items-center gap-1 rounded border border-rose-400/40 px-2 py-1 text-[11px] font-medium text-rose-100 hover:bg-rose-500/20 shrink-0 cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>Retry</span>
                    </button>
                  )}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4">
                {mode === 'signup' && (
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Full Name
                    </label>
                    <input
                      type="text"
                      required
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Waqas Ahmed"
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
                    />
                  </div>
                )}

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Email Address
                  </label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@domain.com"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">
                    Password
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimum 8 characters"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
                  />
                </div>

                {firstRunSetup && requiresBootstrapPasscode && (
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">
                      Admin Bootstrap Passcode
                    </label>
                    <input
                      type="password"
                      required
                      value={adminBootstrapPasscode}
                      onChange={(e) => setAdminBootstrapPasscode(e.target.value)}
                      placeholder="Configured ADMIN_BOOTSTRAP_PASSCODE"
                      className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-violet-500 disabled:opacity-60 cursor-pointer"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      <span>
                        {firstRunSetup
                          ? 'Create Super Admin Account'
                          : mode === 'login'
                          ? 'Sign In'
                          : 'Create Account'}
                      </span>
                      <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              </form>
            </>
          )}
        </div>
      </main>

      <footer className="mx-auto w-full max-w-5xl text-center text-xs text-slate-500">
        WAQAS CLOUD · Scrypt Password Hashing · Encrypted Secrets · Docker Deployment Engine
      </footer>
    </div>
  );
};
