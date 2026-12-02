/**
 * Backup / restore helpers for the PMS state.
 *
 * - `saveStateSnapshot` keeps a full copy of FULL_PMS_BACKUP in `pms_state_snapshots` before any migration
 *   touches it, so a migration can always be undone.
 * - `mergeHotelFromBackup` restores ONE hotel's records from an older copy of the state into the current state
 *   without touching any other hotel (used by scripts/restore-state.ts).
 */
import type { Db } from 'mongodb';

type AnyRec = Record<string, any>;

export const STATE_SNAPSHOT_COLLECTION = 'pms_state_snapshots';

/**
 * Copies the current FULL_PMS_BACKUP document into `pms_state_snapshots` once per `reason` (idempotent).
 * Returns the snapshot id, or null when there was nothing to copy. Throws if the copy could not be written,
 * so callers must not continue a migration when this fails.
 */
export async function saveStateSnapshot(db: Db, reason: string): Promise<string | null> {
  const snapshots = db.collection(STATE_SNAPSHOT_COLLECTION);
  const existing = await snapshots.findOne({ reason }, { projection: { _id: 1 } });
  if (existing) return String(existing._id);
  const current = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  if (!current || !current.data) return null;
  const takenAt = new Date().toISOString();
  const id = `${reason}__${takenAt}`;
  await snapshots.insertOne({
    _id: id as any,
    reason,
    takenAt,
    sourceUpdatedAt: current.updatedAt || null,
    stateRevision: Number(current.data?._stateRevision || 0),
    data: current.data,
  });
  return id;
}

/** Arrays whose records belong to a hotel: `hotels` by `id`, everything else by `hotelId`. */
function isHotelScopedArray(key: string, arr: unknown): arr is AnyRec[] {
  if (!Array.isArray(arr)) return false;
  if (key === 'hotels') return true;
  return arr.some((item) => item && typeof item === 'object' && 'hotelId' in item);
}

function belongsToHotel(key: string, item: any, hotelId: string): boolean {
  if (!item || typeof item !== 'object') return false;
  return String(key === 'hotels' ? item.id : item.hotelId) === hotelId;
}

export interface HotelRestorePlan {
  data: AnyRec;
  changes: Array<{ key: string; currentCount: number; restoredCount: number }>;
}

/**
 * Returns a new state where every hotel-scoped array has this hotel's records replaced by the backup's
 * records for that hotel. Records of all other hotels and all global keys stay exactly as they are now.
 */
export function mergeHotelFromBackup(current: AnyRec, backup: AnyRec, hotelId: string): HotelRestorePlan {
  const next: AnyRec = { ...current };
  const changes: HotelRestorePlan['changes'] = [];
  const keys = new Set<string>([...Object.keys(current || {}), ...Object.keys(backup || {})]);
  for (const key of keys) {
    const cur = current?.[key];
    const bak = backup?.[key];
    if (!isHotelScopedArray(key, cur) && !isHotelScopedArray(key, bak)) continue;
    const curArr: AnyRec[] = Array.isArray(cur) ? cur : [];
    const bakArr: AnyRec[] = Array.isArray(bak) ? bak : [];
    const currentForHotel = curArr.filter((i) => belongsToHotel(key, i, hotelId));
    const restoredForHotel = bakArr.filter((i) => belongsToHotel(key, i, hotelId));
    if (currentForHotel.length === 0 && restoredForHotel.length === 0) continue;
    next[key] = [...restoredForHotel, ...curArr.filter((i) => !belongsToHotel(key, i, hotelId))];
    changes.push({ key, currentCount: currentForHotel.length, restoredCount: restoredForHotel.length });
  }
  return { data: next, changes };
}
