// Live multi-device sync.
//
// The server pushes a tiny `state_changed` event (revision + affected hotel ids) on /api/notifications/stream
// after any write. When the revision is newer than what this browser already has, we refetch the hotel's state
// (same call login uses) and apply it, so a change made on one device (e.g. a POS food bill) shows on every other
// open device within a second or two instead of only after logout/login.
//
// Safety:
// - Our own writes already update the known revision from their API response, so they do not trigger a refetch.
// - We never apply a refetch while a local save is still queued, or if a local authoritative patch landed while
//   the refetch was in flight (that would overwrite newer local data); we retry shortly instead.
// - If the stream is down or buffered by a proxy, a cheap revision probe runs every 20s while the tab is visible,
//   and on tab focus / stream reconnect.

import { fetchAllFromSupabase, getCallerSessionHeaders, hasPendingSync } from './supabaseClient';
import { getAuthoritativePatchSeq, getClientKnownStateRevision } from './billingApi';

export interface LiveStateSyncOptions {
  /** Apply freshly fetched server state (same as after login). */
  onRemoteState: (data: Record<string, any>) => void;
  /** Real connection status of the event stream. */
  onStatus?: (connected: boolean) => void;
  /** A notification arrived (refresh the bell badge). */
  onNotification?: () => void;
}

const REFETCH_DEBOUNCE_MS = 700;
const BUSY_RETRY_MS = 1500;
const FALLBACK_PROBE_MS = 20_000;

export function startLiveStateSync(opts: LiveStateSyncOptions): () => void {
  if (typeof window === 'undefined') return () => {};

  let stopped = false;
  let source: EventSource | null = null;
  let refetchTimer: number | null = null;
  let reconnectTimer: number | null = null;
  let probeTimer: number | null = null;
  let refetchRunning = false;
  let refetchAgain = false;
  let reconnectDelayMs = 2000;

  const scheduleRefetch = (delayMs = REFETCH_DEBOUNCE_MS) => {
    if (stopped) return;
    if (refetchTimer !== null) window.clearTimeout(refetchTimer);
    refetchTimer = window.setTimeout(() => {
      refetchTimer = null;
      void runRefetch();
    }, delayMs);
  };

  const runRefetch = async () => {
    if (stopped) return;
    if (refetchRunning) {
      refetchAgain = true;
      return;
    }
    if (hasPendingSync()) {
      scheduleRefetch(BUSY_RETRY_MS);
      return;
    }
    refetchRunning = true;
    try {
      const patchSeqAtStart = getAuthoritativePatchSeq();
      const data = await fetchAllFromSupabase();
      if (stopped || !data || Object.keys(data).length === 0) return;
      if (getAuthoritativePatchSeq() !== patchSeqAtStart || hasPendingSync()) {
        // A local change landed meanwhile; fetch again so we do not overwrite it with older data
        scheduleRefetch(BUSY_RETRY_MS);
        return;
      }
      opts.onRemoteState(data);
    } catch {
      scheduleRefetch(BUSY_RETRY_MS * 2);
    } finally {
      refetchRunning = false;
      if (refetchAgain) {
        refetchAgain = false;
        scheduleRefetch();
      }
    }
  };

  const considerRevision = (revision: number | null | undefined) => {
    const rev = Number(revision);
    if (!Number.isFinite(rev)) {
      scheduleRefetch();
      return;
    }
    if (rev <= getClientKnownStateRevision()) return; // already have it (e.g. our own write)
    scheduleRefetch();
  };

  const buildStreamUrl = (): string | null => {
    const headers = getCallerSessionHeaders();
    const token = headers['x-session-token'];
    if (!token) return null;
    const qs = new URLSearchParams();
    qs.set('token', token);
    if (headers['x-user-role']) qs.set('role', headers['x-user-role']);
    if (headers['x-hotel-id']) qs.set('hotelId', headers['x-hotel-id']);
    return `/api/notifications/stream?${qs.toString()}`;
  };

  const connect = () => {
    if (stopped || typeof EventSource === 'undefined') return;
    const url = buildStreamUrl();
    if (!url) {
      opts.onStatus?.(false);
      return;
    }
    const es = new EventSource(url);
    source = es;

    es.addEventListener('connected', () => {
      reconnectDelayMs = 2000;
      opts.onStatus?.(true);
      // We may have missed events while disconnected
      void probeRevision();
    });
    es.addEventListener('state_changed', (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(String(ev.data || '{}'));
        considerRevision(payload?.revision);
      } catch {
        scheduleRefetch();
      }
    });
    es.addEventListener('notification', () => {
      opts.onNotification?.();
    });
    es.onerror = () => {
      opts.onStatus?.(false);
      // Replace the browser's default reconnect loop with our own backoff (token may have changed)
      es.close();
      if (source === es) source = null;
      if (stopped) return;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, reconnectDelayMs);
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
    };
  };

  const probeRevision = async () => {
    if (stopped) return;
    const headers = getCallerSessionHeaders();
    if (!headers['x-session-token']) return;
    try {
      const res = await fetch(`/api/db/revision?_ts=${Date.now()}`, {
        cache: 'no-store',
        headers: { ...headers },
      });
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (json?.success) considerRevision(json.revision);
    } catch {
      // offline: next probe will retry
    }
  };

  const onVisibility = () => {
    if (document.visibilityState === 'visible') void probeRevision();
  };

  connect();
  probeTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void probeRevision();
  }, FALLBACK_PROBE_MS);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onVisibility);
  window.addEventListener('online', onVisibility);

  return () => {
    stopped = true;
    if (refetchTimer !== null) window.clearTimeout(refetchTimer);
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    if (probeTimer !== null) window.clearInterval(probeTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onVisibility);
    window.removeEventListener('online', onVisibility);
    if (source) source.close();
    source = null;
    opts.onStatus?.(false);
  };
}
