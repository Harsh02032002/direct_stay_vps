/**
 * Live state-change detection for multi-device sync.
 *
 * Every write path (authoritative mutations, /api/db/sync, remote reloads) ends by replacing the in-memory
 * FULL_PMS_BACKUP snapshot. Comparing the previous and next snapshot by object identity tells us which hotels
 * were touched, so the server can push a tiny `state_changed` event only to that hotel's open browsers, which
 * then refetch their state. Unchanged records keep their object identity across mutations, so the diff is cheap.
 */

type AnyRec = Record<string, any>;

/** Non-array keys that are global (not tenant-scoped); a change to any of them affects every hotel. */
const GLOBAL_OBJECT_KEYS_IGNORED = new Set<string>(['_stateRevision', '_pendingPatchRev', 'auditLogs']);

/** Keys whose change alone never needs a browser refetch (audit logs are read via /api/audit-logs). */
const NON_RELEVANT_KEYS = new Set<string>(['_pendingPatchRev', 'auditLogs']);

/**
 * False only when nothing but non-relevant keys changed (e.g. audit logs moved out to their collection).
 * A `_stateRevision` bump counts as relevant: it marks a real write even if arrays were mutated in place.
 */
export function hasRelevantChange(prev: AnyRec | null | undefined, next: AnyRec | null | undefined): boolean {
  if (!prev || !next) return true;
  const keys = new Set<string>([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    if (NON_RELEVANT_KEYS.has(key)) continue;
    if (prev[key] !== next[key]) return true;
  }
  return false;
}

/**
 * Returns the hotel ids whose records differ between two state snapshots, or `null` when the change cannot be
 * attributed to specific hotels (global settings, records without a hotelId, or a full reload), meaning
 * "notify everyone".
 */
export function detectChangedHotelIds(prev: AnyRec | null | undefined, next: AnyRec | null | undefined): string[] | null {
  if (!prev || !next) return null;
  const hotelIds = new Set<string>();
  const keys = new Set<string>([...Object.keys(prev), ...Object.keys(next)]);

  for (const key of keys) {
    if (GLOBAL_OBJECT_KEYS_IGNORED.has(key)) continue;
    const a = prev[key];
    const b = next[key];
    if (a === b) continue;

    if (!Array.isArray(a) && !Array.isArray(b)) {
      // Global object/scalar (e.g. systemWebsite, packages config) changed
      return null;
    }

    const prevArr: any[] = Array.isArray(a) ? a : [];
    const nextArr: any[] = Array.isArray(b) ? b : [];
    const prevRefs = new Set<any>(prevArr);
    const nextRefs = new Set<any>(nextArr);

    const collect = (item: any): boolean => {
      if (!item || typeof item !== 'object') return false;
      const hid = key === 'hotels' ? item.id : item.hotelId;
      if (!hid) return false;
      hotelIds.add(String(hid));
      return true;
    };

    for (const item of nextArr) {
      if (prevRefs.has(item)) continue;
      if (!collect(item)) return null;
    }
    for (const item of prevArr) {
      if (nextRefs.has(item)) continue;
      if (!collect(item)) return null;
    }
  }

  return Array.from(hotelIds);
}

export interface StateChangedEvent {
  revision: number;
  /** null = all hotels */
  hotelIds: string[] | null;
  at: string;
}

/**
 * Polls a snapshot getter and calls `emit` whenever the snapshot object changes. Polling the in-memory
 * reference is O(1) per tick; the diff only runs when a write actually happened.
 */
export function startStateChangeWatcher(params: {
  getSnapshot: () => { data: AnyRec } | null;
  getRevision: (data: AnyRec) => number;
  emit: (evt: StateChangedEvent) => void;
  intervalMs?: number;
}): () => void {
  let lastSnapshot = params.getSnapshot();
  const timer = setInterval(() => {
    try {
      const current = params.getSnapshot();
      if (!current || current === lastSnapshot) return;
      const previous = lastSnapshot;
      lastSnapshot = current;
      if (!previous) return; // first load after boot: nothing for open clients to catch up on
      if (previous.data === current.data) return;
      if (!hasRelevantChange(previous.data, current.data)) return; // e.g. audit logs moved to their collection
      const detected = detectChangedHotelIds(previous.data, current.data);
      // A new snapshot with no attributable record change usually means an array was mutated in place
      // (shared reference), so the diff cannot see it: notify everyone rather than miss an update.
      const hotelIds = detected && detected.length === 0 ? null : detected;
      params.emit({
        revision: params.getRevision(current.data),
        hotelIds,
        at: new Date().toISOString(),
      });
    } catch (err: any) {
      console.warn('[LiveSync] state watcher warning:', err?.message || err);
    }
  }, params.intervalMs ?? 500);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();
  return () => clearInterval(timer);
}
