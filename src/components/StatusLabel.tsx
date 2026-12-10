import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  PauseCircle,
  XCircle,
} from 'lucide-react';

interface StatusLabelProps {
  status: string;
}

export const StatusLabel: React.FC<StatusLabelProps> = ({ status }) => {
  const normalized = status.toLowerCase();

  if (normalized === 'running' || normalized === 'active' || normalized === 'completed' || normalized === 'verified') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        <span className="capitalize">{status}</span>
      </span>
    );
  }

  if (normalized === 'building' || normalized === 'provisioning') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        <span className="capitalize">{status}</span>
      </span>
    );
  }

  if (normalized === 'queued' || normalized === 'pending') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400 whitespace-nowrap">
        <Clock className="h-3.5 w-3.5 shrink-0" />
        <span className="capitalize">{status}</span>
      </span>
    );
  }

  if (normalized === 'failed' || normalized === 'error' || normalized === 'suspended') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-400 whitespace-nowrap">
        <XCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="capitalize">{status}</span>
      </span>
    );
  }

  if (normalized === 'unavailable' || normalized === 'unsupported') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        <span className="capitalize">{status}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
      <PauseCircle className="h-3.5 w-3.5 shrink-0" />
      <span className="capitalize">{status}</span>
    </span>
  );
};
