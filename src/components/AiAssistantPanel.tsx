import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  Loader2,
  Send,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { apiFetch, ApiError, formatRelativeTime } from '../lib/api';
import { AiAppliedAction, AiChatMessage, User } from '../types';

interface AiContextServiceOption {
  id: string;
  name: string;
  status: string;
  runtime_type: string;
  source_type?: string;
  last_error?: string | null;
  project_id: string;
  project_name: string;
}

export interface AiLaunchRequest {
  id: number;
  serviceId?: string | null;
  prompt?: string;
  autoApplyFixes?: boolean;
}

interface AiAssistantPanelProps {
  open: boolean;
  user: User;
  isOnline: boolean;
  defaultServiceId?: string | null;
  launchRequest?: AiLaunchRequest | null;
  onClose: () => void;
  onServiceMutated?: (serviceIds: string[]) => void;
  onOpenService?: (serviceId: string) => void;
}

function renderInlineFormatting(line: string, keyPrefix: string): React.ReactNode[] {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((segment, idx) => {
    if (segment.startsWith('`') && segment.endsWith('`') && segment.length >= 2) {
      return (
        <code
          key={`${keyPrefix}-c-${idx}`}
          className="rounded bg-slate-900/90 px-1.5 py-0.5 font-mono text-[11px] text-violet-300 border border-slate-800"
        >
          {segment.slice(1, -1)}
        </code>
      );
    }
    if (segment.startsWith('**') && segment.endsWith('**') && segment.length >= 4) {
      return (
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-slate-50">
          {segment.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={`${keyPrefix}-t-${idx}`}>{segment}</React.Fragment>;
  });
}

function SafeMessageBody({ content }: { content: string }) {
  const blocks = content.split(/(```[\s\S]*?```)/g);
  return (
    <div className="space-y-2 text-xs leading-relaxed text-slate-200 break-words">
      {blocks.map((block, bIdx) => {
        if (block.startsWith('```') && block.endsWith('```')) {
          const inner = block.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
          return (
            <pre
              key={`blk-${bIdx}`}
              className="overflow-x-auto rounded-lg border border-slate-800 bg-[#0B0F17] p-3 font-mono text-[11px] text-slate-300 whitespace-pre-wrap"
            >
              {inner.trim()}
            </pre>
          );
        }
        const lines = block.split('\n');
        return (
          <div key={`blk-${bIdx}`} className="space-y-1">
            {lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) return <div key={`ln-${bIdx}-${lIdx}`} className="h-1" />;
              if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
                return (
                  <div key={`ln-${bIdx}-${lIdx}`} className="flex items-start gap-2 pl-1">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-violet-400" />
                    <span>{renderInlineFormatting(trimmed.slice(2), `${bIdx}-${lIdx}`)}</span>
                  </div>
                );
              }
              return (
                <p key={`ln-${bIdx}-${lIdx}`}>
                  {renderInlineFormatting(line, `${bIdx}-${lIdx}`)}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export const AiAssistantPanel: React.FC<AiAssistantPanelProps> = ({
  open,
  user,
  isOnline,
  defaultServiceId = null,
  launchRequest = null,
  onClose,
  onServiceMutated,
  onOpenService,
}) => {
  const canWrite = user.role !== 'viewer';
  const [selectedServiceId, setSelectedServiceId] = useState<string>(defaultServiceId || '');
  const [services, setServices] = useState<AiContextServiceOption[]>([]);
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [autoApplyFixes, setAutoApplyFixes] = useState<boolean>(canWrite);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<{ configured: boolean; model: string } | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const lastLaunchIdRef = useRef<number>(0);

  useEffect(() => {
    if (defaultServiceId !== undefined && defaultServiceId !== null) {
      setSelectedServiceId(defaultServiceId);
    }
  }, [defaultServiceId]);

  const loadContextAndStatus = useCallback(async () => {
    try {
      const [statusRes, ctxRes] = await Promise.all([
        apiFetch<{ configured: boolean; model: string }>('/api/ai/status'),
        apiFetch<{ services: AiContextServiceOption[] }>('/api/ai/context'),
      ]);
      setAiStatus(statusRes);
      setServices(ctxRes.services || []);
    } catch {
      // handled gracefully when sending
    }
  }, []);

  const loadHistory = useCallback(async (svcId: string) => {
    setLoadingHistory(true);
    setError(null);
    try {
      const qs = svcId ? `?serviceId=${encodeURIComponent(svcId)}` : '';
      const res = await apiFetch<{ messages: AiChatMessage[] }>(`/api/ai/history${qs}`);
      setMessages(res.messages || []);
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : 'Failed to load AI troubleshooting history.');
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    loadContextAndStatus();
  }, [open, loadContextAndStatus]);

  useEffect(() => {
    if (!open) return;
    loadHistory(selectedServiceId);
  }, [open, selectedServiceId, loadHistory]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const sendPrompt = useCallback(
    async (
      promptText: string,
      overrideServiceId?: string | null,
      overrideAutoFix?: boolean,
      isAutoLaunch = false
    ) => {
      const trimmed = promptText.trim();
      if (!trimmed || sending || !isOnline) return;

      const targetServiceId =
        overrideServiceId !== undefined ? overrideServiceId || null : selectedServiceId || null;
      const shouldFix =
        canWrite && (overrideAutoFix !== undefined ? overrideAutoFix : autoApplyFixes);

      const optimisticUser: AiChatMessage = {
        id: `temp-${Date.now()}`,
        serviceId: targetServiceId,
        projectId: null,
        role: 'user',
        content: trimmed,
        actions: [],
        createdAt: new Date().toISOString(),
      };

      setMessages((prev) => [...prev, optimisticUser]);
      if (!isAutoLaunch) setInput('');
      setSending(true);
      setError(null);

      try {
        const res = await apiFetch<{
          message: AiChatMessage;
          actions: AiAppliedAction[];
          mutatedServiceIds: string[];
        }>('/api/ai/assist', {
          method: 'POST',
          json: {
            message: trimmed,
            serviceId: targetServiceId,
            autoApplyFixes: shouldFix,
          },
        });

        setMessages((prev) => [...prev, res.message]);
        if (res.mutatedServiceIds && res.mutatedServiceIds.length > 0) {
          onServiceMutated?.(res.mutatedServiceIds);
          loadContextAndStatus();
        }
      } catch (err: any) {
        setMessages((prev) => prev.filter((m) => m.id !== optimisticUser.id));
        if (!isAutoLaunch) {
          setInput(trimmed);
        }
        const detail =
          err instanceof ApiError
            ? err.message
            : err instanceof Error && err.message
            ? err.message
            : 'Unable to reach AI Assistant server. Please verify the server is running and try again.';
        setError(detail);
      } finally {
        setSending(false);
      }
    },
    [autoApplyFixes, canWrite, isOnline, loadContextAndStatus, onServiceMutated, selectedServiceId, sending]
  );

  // Handle contextual "Fix with AI" launch requests from ServiceDetailView / DeploymentsHistoryView
  useEffect(() => {
    if (!open || !launchRequest || launchRequest.id === lastLaunchIdRef.current) return;
    lastLaunchIdRef.current = launchRequest.id;
    const nextSvc = launchRequest.serviceId || '';
    setSelectedServiceId(nextSvc);
    if (launchRequest.autoApplyFixes !== undefined && canWrite) {
      setAutoApplyFixes(launchRequest.autoApplyFixes);
    }
    if (launchRequest.prompt) {
      const timer = setTimeout(() => {
        sendPrompt(launchRequest.prompt!, nextSvc || null, launchRequest.autoApplyFixes, true);
      }, 120);
      return () => clearTimeout(timer);
    }
  }, [open, launchRequest, canWrite, sendPrompt]);

  const handleClearHistory = async () => {
    setError(null);
    try {
      const qs = selectedServiceId ? `?serviceId=${encodeURIComponent(selectedServiceId)}` : '';
      await apiFetch(`/api/ai/history${qs}`, { method: 'DELETE' });
      setMessages([]);
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : 'Failed to clear history.');
    }
  };

  if (!open) return null;

  const activeServiceObj = services.find((s) => s.id === selectedServiceId) || null;
  const quickPrompts = selectedServiceId
    ? [
        'Inspect logs, find the root cause, apply a real fix, and redeploy this service.',
        'Check package.json, start command, and port binding for issues.',
        'Mera app fail ho raha hai — real error check kar ke theek aur redeploy karo.',
      ]
    : [
        'Check all my services and report any failing deployments or runtime issues.',
        'Check WAQAS CLOUD platform health and runtime status.',
        'Mere failed services inspect kar ke unka problem fix karo.',
      ];

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="fixed inset-0 bg-black/65 backdrop-blur-sm" onClick={onClose} />

      <aside className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-[#0D121C] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-violet-500/40 bg-violet-500/15">
              <Sparkles className="h-4 w-4 text-violet-400" />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-sm font-bold text-slate-50 truncate">
                WAQAS CLOUD AI Assistant
              </h2>
              <p className="text-[11px] text-slate-400 truncate">
                Real log inspection, config &amp; code repair, and live redeployment
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleClearHistory}
                disabled={sending}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50 cursor-pointer"
                title="Clear conversation"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
              aria-label="Close AI Assistant"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Scope & Mode Controls */}
        <div className="border-b border-slate-800/80 bg-[#111622] px-4 py-3 sm:px-5 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedServiceId}
              onChange={(e) => setSelectedServiceId(e.target.value)}
              disabled={sending}
              className="min-w-[200px] flex-1 rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-violet-500 focus:outline-none"
            >
              <option value="">All Workspace Services (Global Scope)</option>
              {services.map((svc) => (
                <option key={svc.id} value={svc.id}>
                  {svc.project_name} / {svc.name} ({svc.status})
                </option>
              ))}
            </select>

            {activeServiceObj && onOpenService && (
              <button
                type="button"
                onClick={() => {
                  onOpenService(activeServiceObj.id);
                  onClose();
                }}
                className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-2 text-[11px] font-medium text-slate-300 hover:bg-slate-800 hover:text-white cursor-pointer"
              >
                Open Console
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={canWrite && autoApplyFixes}
                disabled={!canWrite || sending}
                onChange={(e) => setAutoApplyFixes(e.target.checked)}
              />
              <span className="inline-flex items-center gap-1">
                <Wrench className="h-3 w-3 text-violet-400" />
                <span>
                  {canWrite
                    ? autoApplyFixes
                      ? 'Auto-Fix & Redeploy Enabled'
                      : 'Diagnose Only (No Mutations)'
                    : 'Viewer Mode (Diagnose Only)'}
                </span>
              </span>
            </label>
          </div>
        </div>

        {/* Messages Feed */}
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-5 space-y-4">
          {!error && aiStatus && !aiStatus.configured && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200 leading-relaxed">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <span>
                AI Assistant needs <code className="font-mono text-amber-100">GEMINI_API_KEY</code> in your hosting environment variables (for example Railway Service &rarr; Variables) to respond on this domain.
              </span>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200 leading-relaxed">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {loadingHistory ? (
            <div className="space-y-3">
              <div className="h-16 animate-pulse rounded-xl bg-[#111622]" />
              <div className="h-24 animate-pulse rounded-xl bg-[#111622]" />
            </div>
          ) : messages.length === 0 ? (
            <div className="space-y-4 py-4">
              <div className="rounded-xl border border-slate-800/80 bg-[#111622] p-4 text-xs leading-relaxed text-slate-300">
                <div className="font-display font-semibold text-slate-100">
                  Real Deployment &amp; Runtime Troubleshooter
                </div>
                <p className="mt-1.5 text-slate-400">
                  Ask in English, Urdu, or Roman Urdu. The assistant reads your live build logs, runtime logs, environment keys, and project files, diagnoses failures, applies verified fixes, and triggers a real redeploy.
                </p>
              </div>

              <div className="space-y-2">
                <div className="text-[11px] font-medium text-slate-400">Quick Actions</div>
                {quickPrompts.map((qp) => (
                  <button
                    key={qp}
                    type="button"
                    disabled={sending || !isOnline}
                    onClick={() => sendPrompt(qp)}
                    className="block w-full rounded-lg border border-slate-800 bg-[#111622] px-3.5 py-2.5 text-left text-xs text-slate-200 hover:border-violet-500/50 hover:bg-[#181F2E] disabled:opacity-50 cursor-pointer"
                  >
                    {qp}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[92%] rounded-xl px-4 py-3 ${
                    msg.role === 'user'
                      ? 'bg-violet-600/20 border border-violet-500/30 text-slate-100'
                      : 'w-full bg-[#111622] border border-slate-800/80 text-slate-200'
                  }`}
                >
                  {msg.role === 'assistant' && msg.actions && msg.actions.length > 0 && (
                    <div className="mb-3 space-y-1.5 border-b border-slate-800/80 pb-3">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        Executed Diagnostics &amp; Real Fixes
                      </div>
                      {msg.actions.map((act, idx) => (
                        <div
                          key={`${msg.id}-act-${idx}`}
                          className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                            !act.ok
                              ? 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                              : act.category === 'fix'
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                              : 'border-slate-800 bg-[#0B0F17] text-slate-300'
                          }`}
                        >
                          {!act.ok ? (
                            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                          ) : act.category === 'fix' ? (
                            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          ) : (
                            <Eye className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="font-medium">{act.summary}</div>
                            {act.detail && (
                              <div className="mt-0.5 font-mono text-[10px] opacity-85 break-all">
                                {act.detail}
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {msg.role === 'user' ? (
                    <p className="text-xs leading-relaxed whitespace-pre-wrap">{msg.content}</p>
                  ) : (
                    <SafeMessageBody content={msg.content} />
                  )}

                  <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
                    <span>{msg.role === 'user' ? 'You' : 'WAQAS CLOUD AI'}</span>
                    <span className="font-mono">{formatRelativeTime(msg.createdAt)}</span>
                  </div>
                </div>
              </div>
            ))
          )}

          {sending && (
            <div className="flex items-center gap-2.5 rounded-xl border border-violet-500/30 bg-[#111622] px-4 py-3 text-xs text-violet-200">
              <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
              <span>Inspecting logs, workspace files, and applying real fixes...</span>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        {/* Input Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendPrompt(input);
          }}
          className="border-t border-slate-800 bg-[#111622] p-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:p-4"
        >
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendPrompt(input);
                }
              }}
              disabled={sending || !isOnline}
              placeholder={
                !isOnline
                  ? 'Offline — connect to the internet to use AI troubleshooting'
                  : 'Describe the problem or ask AI to inspect & fix your app...'
              }
              className="flex-1 resize-none rounded-lg border border-slate-800 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-violet-500 focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={sending || !input.trim() || !isOnline}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-violet-600 text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
              aria-label="Send message to AI Assistant"
            >
              {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
};
