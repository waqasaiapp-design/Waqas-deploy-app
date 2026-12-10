import React, { useState } from 'react';
import { CheckCircle2, Loader2, Save, ShieldCheck } from 'lucide-react';
import { apiFetch, ApiError } from '../lib/api';
import { User } from '../types';
import { GitHubConnectWidget } from './GitHubConnectWidget';
import { PWAInstallButton } from './PWAInstallButton';

interface ProfileViewProps {
  user: User;
  isOnline?: boolean;
  onUserUpdated: (user: User) => void;
  onOpenGitHub?: () => void;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  user,
  isOnline = true,
  onUserUpdated,
  onOpenGitHub,
}) => {
  const [name, setName] = useState(user.name);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const res = await apiFetch<{ user: User }>('/api/auth/profile', {
        method: 'PATCH',
        json: {
          name,
          currentPassword: currentPassword || undefined,
          newPassword: newPassword || undefined,
        },
      });
      onUserUpdated(res.user);
      setCurrentPassword('');
      setNewPassword('');
      setMessage('Profile updated securely.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Update failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleVerifyEmail = async () => {
    setVerifying(true);
    setError(null);
    setMessage(null);
    try {
      const res = await apiFetch<{ email_verified: boolean; mode: string }>('/api/auth/verify-email', {
        method: 'POST',
        json: {},
      });
      onUserUpdated({ ...user, email_verified: res.email_verified });
      setMessage('Email marked as verified.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Verification failed.');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
          Account Settings & Security
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Manage your credentials, connected GitHub account, verification status, and PWA installation.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {message && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
          {message}
        </div>
      )}

      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="font-mono text-xs text-slate-400">
            Role: <span className="text-violet-300">{user.role}</span> · Status:{' '}
            <span className="text-emerald-400">{user.status}</span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-sm text-slate-200">
            <span>{user.email}</span>
            {user.email_verified ? (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" /> Verified
              </span>
            ) : (
              <button
                type="button"
                disabled={verifying}
                onClick={handleVerifyEmail}
                className="inline-flex items-center gap-1 rounded border border-amber-500/40 px-2 py-0.5 text-xs text-amber-300 hover:bg-amber-500/10 cursor-pointer"
              >
                <ShieldCheck className="h-3 w-3" />
                <span>{verifying ? 'Verifying...' : 'Verify Email'}</span>
              </button>
            )}
          </div>
        </div>
        <PWAInstallButton />
      </div>

      {/* Connected Accounts: GitHub Connect in Account Settings */}
      <GitHubConnectWidget
        variant="card"
        userRole={user.role}
        isOnline={isOnline}
        onOpenIntegrations={onOpenGitHub}
      />

      <form
        onSubmit={handleSave}
        className="space-y-4 rounded-xl border border-slate-800/80 bg-[#111622] p-6"
      >
        <div>
          <label className="mb-1.5 block text-xs font-medium text-slate-300">Display Name</label>
          <input
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2 text-sm text-slate-100"
          />
        </div>

        <div className="border-t border-slate-800/80 pt-4">
          <h2 className="font-display text-sm font-semibold text-slate-200">Change Password</h2>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs text-slate-400">Current Password</label>
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2 text-sm text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs text-slate-400">New Password (min 8 chars)</label>
              <input
                type="password"
                minLength={8}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2 text-sm text-slate-100"
              />
            </div>
          </div>
        </div>

        <button
          type="submit"
          disabled={saving}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 cursor-pointer"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          <span>Save Changes</span>
        </button>
      </form>
    </div>
  );
};
