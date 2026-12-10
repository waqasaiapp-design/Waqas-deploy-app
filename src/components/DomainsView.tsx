import React, { useCallback, useEffect, useState } from 'react';
import { Globe, Loader2, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { apiFetch, ApiError } from '../lib/api';
import { CustomDomain, Project, Service, User } from '../types';
import { StatusLabel } from './StatusLabel';

interface DomainsViewProps {
  user: User;
  isOnline: boolean;
}

export const DomainsView: React.FC<DomainsViewProps> = ({ user, isOnline }) => {
  const [domains, setDomains] = useState<CustomDomain[]>([]);
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(true);
  const [domainName, setDomainName] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const canWrite = user.role !== 'viewer';

  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [domRes, prjRes] = await Promise.all([
        apiFetch<{ domains: CustomDomain[] }>('/api/domains'),
        apiFetch<{ projects: Project[] }>('/api/projects'),
      ]);
      setDomains(domRes.domains);

      const allServices: Service[] = [];
      for (const p of prjRes.projects) {
        const detail = await apiFetch<{ services: Service[] }>(`/api/projects/${p.id}`);
        for (const s of detail.services) {
          allServices.push({ ...s, project_name: p.name });
        }
      }
      setServices(allServices);
      if (allServices.length > 0 && !serviceId) {
        setServiceId(allServices[0].id);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load domains.');
    } finally {
      setLoading(false);
    }
  }, [serviceId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await apiFetch('/api/domains', {
        method: 'POST',
        json: { serviceId, domainName },
      });
      setDomainName('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to add domain.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerify = async (id: string) => {
    setVerifyingId(id);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{ lookupDetails: string; sslNote: string }>(
        `/api/domains/${id}/verify`,
        { method: 'POST' }
      );
      setFeedback(`${res.lookupDetails}. ${res.sslNote}`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Verification failed.');
    } finally {
      setVerifyingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiFetch(`/api/domains/${id}`, { method: 'DELETE' });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete domain.');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-slate-50">
          Custom Domains & SSL
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Bind custom domains to services, verify ownership via live DNS TXT lookups, and inspect Let’s Encrypt SSL state.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {feedback && (
        <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200">
          {feedback}
        </div>
      )}

      {canWrite && (
        <form
          onSubmit={handleAdd}
          className="grid gap-3 rounded-xl border border-slate-800/80 bg-[#111622] p-5 sm:grid-cols-[1.5fr_1fr_auto]"
        >
          <input
            type="text"
            required
            value={domainName}
            onChange={(e) => setDomainName(e.target.value)}
            placeholder="api.yourdomain.com"
            className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3.5 py-2 font-mono text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
          />
          <select
            required
            value={serviceId}
            onChange={(e) => setServiceId(e.target.value)}
            className="rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100"
          >
            {services.length === 0 ? (
              <option value="">No services available</option>
            ) : (
              services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.project_name} / {s.name}
                </option>
              ))
            )}
          </select>
          <button
            type="submit"
            disabled={submitting || services.length === 0 || !isOnline}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            <span>Add Domain</span>
          </button>
        </form>
      )}

      <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-5">
        {loading ? (
          <div className="py-10 text-center text-xs text-slate-400">Loading domains...</div>
        ) : domains.length === 0 ? (
          <div className="py-12 text-center">
            <Globe className="mx-auto h-7 w-7 text-slate-600" />
            <p className="mt-2 text-xs text-slate-400">No custom domains configured yet.</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-800/60">
            {domains.map((dm) => (
              <div key={dm.id} className="flex flex-wrap items-center justify-between gap-4 py-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-sm font-semibold text-slate-100">
                      {dm.domain_name}
                    </span>
                    <StatusLabel status={dm.dns_verified ? 'verified' : 'pending'} />
                  </div>
                  <div className="text-xs text-slate-400">
                    Service: {dm.project_name} / {dm.service_name} · SSL ({dm.ssl_provider}):{' '}
                    <span className="font-mono text-slate-300">{dm.ssl_status}</span>
                  </div>
                  <div className="font-mono text-xs text-slate-500">
                    TXT Record: <span className="text-slate-300">_waqas-verify.{dm.domain_name}</span> →{' '}
                    <span className="text-violet-300">{dm.verification_token}</span>
                  </div>
                </div>

                {canWrite && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={verifyingId === dm.id || !isOnline}
                      onClick={() => handleVerify(dm.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
                    >
                      {verifyingId === dm.id ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-3.5 w-3.5" />
                      )}
                      <span>Verify DNS</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(dm.id)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
                      title="Remove domain"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
