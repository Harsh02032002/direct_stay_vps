// Audit logs live in the server's `audit_logs` collection (not in the state document). This hook loads them from
// GET /api/audit-logs when an audit screen opens and merges them with whatever logs are already in client state,
// so nothing disappears: if the request fails or the role may not read the API, the state logs are shown as before.
import { useEffect, useMemo, useState } from 'react';
import type { AuditLog } from '../types';
import { getCallerSessionHeaders } from './supabaseClient';

const toMs = (log: any): number => {
  const t = Date.parse(String(log?.dateTime || log?.persistedAt || ''));
  return Number.isFinite(t) ? t : 0;
};

export function mergeAuditLogLists(primary: AuditLog[], secondary: AuditLog[]): AuditLog[] {
  const byId = new Map<string, AuditLog>();
  for (const log of [...(primary || []), ...(secondary || [])]) {
    if (!log) continue;
    const id = String((log as any).id || '');
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, log);
  }
  return Array.from(byId.values()).sort((a, b) => toMs(b) - toMs(a));
}

export function useServerAuditLogs(
  fallbackLogs: AuditLog[],
  opts: { enabled?: boolean; hotelId?: string; limit?: number } = {}
): { logs: AuditLog[]; loading: boolean; fromServer: boolean } {
  const enabled = opts.enabled !== false;
  const [serverLogs, setServerLogs] = useState<AuditLog[] | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const headers = getCallerSessionHeaders();
    if (!headers['x-session-token']) return;
    let cancelled = false;
    const qs = new URLSearchParams({ limit: String(opts.limit || 500) });
    if (opts.hotelId) qs.set('hotelId', opts.hotelId);
    setLoading(true);
    fetch(`/api/audit-logs?${qs.toString()}`, { cache: 'no-store', headers: { ...headers } })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (cancelled) return;
        if (json?.success && Array.isArray(json.logs)) setServerLogs(json.logs as AuditLog[]);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, opts.hotelId, opts.limit]);

  const logs = useMemo(
    () => (serverLogs ? mergeAuditLogLists(serverLogs, fallbackLogs || []) : fallbackLogs || []),
    [serverLogs, fallbackLogs]
  );
  return { logs, loading, fromServer: Boolean(serverLogs) };
}
