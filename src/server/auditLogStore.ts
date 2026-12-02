/**
 * Audit logs live in the append-only `audit_logs` collection, not inside FULL_PMS_BACKUP.
 *
 * Keeping ~1.3 MB of ever-growing logs in the single state document made every state write and every cold start
 * slower, and every audit write bumped the state revision (which made concurrent check-ins fall back to big
 * uploads). Writes here are idempotent (`$setOnInsert` keyed by the log id) and never modify or delete history.
 */
import type { Db } from 'mongodb';

type AnyRec = Record<string, any>;

export const AUDIT_LOG_COLLECTION = 'audit_logs';
const APPEND_CHUNK = 500;

/** Idempotently appends audit entries (by id). Throws if MongoDB rejects the write. */
export async function appendAuditLogDocs(db: Db, entries: AnyRec[]): Promise<number> {
  const valid = (Array.isArray(entries) ? entries : []).filter((e) => e && e.id);
  if (valid.length === 0) return 0;
  const col = db.collection(AUDIT_LOG_COLLECTION);
  const nowIso = new Date().toISOString();
  let written = 0;
  for (let i = 0; i < valid.length; i += APPEND_CHUNK) {
    const chunk = valid.slice(i, i + APPEND_CHUNK);
    await col.bulkWrite(
      chunk.map((item) => {
        const { _id, ...rest } = item;
        return {
          updateOne: {
            filter: { _id: String(item.id) as any },
            update: { $setOnInsert: { ...rest, _id: String(item.id), persistedAt: item.persistedAt || nowIso } },
            upsert: true,
          },
        };
      }),
      { ordered: false }
    );
    written += chunk.length;
  }
  return written;
}

let indexesEnsured = false;
export async function ensureAuditLogIndexes(db: Db): Promise<void> {
  if (indexesEnsured) return;
  const col = db.collection(AUDIT_LOG_COLLECTION);
  await Promise.all([
    col.createIndex({ hotelId: 1, dateTime: -1 }, { name: 'hotelId_dateTime' }),
    col.createIndex({ hotelId: 1, timestamp: -1 }, { name: 'hotelId_timestamp' }),
    col.createIndex({ dateTime: -1 }, { name: 'dateTime' }),
    col.createIndex({ hotelId: 1, requestId: 1 }, { name: 'hotelId_requestId', sparse: true }),
  ]);
  indexesEnsured = true;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface AuditLogQuery {
  /** Empty/undefined = all hotels (SuperAdmin only). */
  hotelId?: string;
  limit?: number;
  skip?: number;
  /** Only logs strictly older than this ISO time (cursor pagination). */
  before?: string;
  from?: string;
  to?: string;
  search?: string;
  action?: string;
  performedBy?: string;
}

export function buildAuditLogFilter(q: AuditLogQuery): AnyRec {
  const and: AnyRec[] = [];
  if (q.hotelId) and.push({ hotelId: q.hotelId });
  const dt: AnyRec = {};
  if (q.before) dt.$lt = String(q.before);
  if (q.from) dt.$gte = String(q.from);
  if (q.to) dt.$lte = String(q.to).length <= 10 ? `${q.to}T23:59:59.999Z` : String(q.to);
  if (Object.keys(dt).length > 0) and.push({ dateTime: dt });
  const search = String(q.search || '').trim();
  if (search) {
    const re = { $regex: escapeRegex(search), $options: 'i' };
    and.push({ $or: [{ action: re }, { details: re }, { performedBy: re }, { id: re }, { dateTime: re }] });
  }
  const action = String(q.action || '').trim();
  if (action && action.toLowerCase() !== 'all') {
    and.push({ action: { $regex: escapeRegex(action), $options: 'i' } });
  }
  const performer = String(q.performedBy || '').trim();
  if (performer && performer.toLowerCase() !== 'all') {
    const re = { $regex: escapeRegex(performer), $options: 'i' };
    and.push({ $or: [{ performedBy: re }, { actorRole: re }, { actorUsername: re }] });
  }
  return and.length === 0 ? {} : and.length === 1 ? and[0] : { $and: and };
}

export async function queryAuditLogs(
  db: Db,
  q: AuditLogQuery
): Promise<{ logs: AnyRec[]; total: number }> {
  const filter = buildAuditLogFilter(q);
  const limit = Math.max(1, Math.min(500, Number(q.limit) || 100));
  const skip = Math.max(0, Number(q.skip) || 0);
  const col = db.collection(AUDIT_LOG_COLLECTION);
  const [docs, total] = await Promise.all([
    col.find(filter, { projection: { _id: 0 } }).sort({ dateTime: -1 }).skip(skip).limit(limit).toArray(),
    col.countDocuments(filter),
  ]);
  return { logs: docs as AnyRec[], total };
}

/** Recent logs of a hotel used for duplicate detection (same requestId, or same action+details within seconds). */
export async function findRecentAuditLogsForDedupe(
  db: Db,
  params: { hotelId: string; requestIds: string[]; sinceIso: string }
): Promise<AnyRec[]> {
  const or: AnyRec[] = [{ dateTime: { $gte: params.sinceIso } }];
  const reqIds = params.requestIds.filter(Boolean);
  if (reqIds.length > 0) or.push({ requestId: { $in: reqIds } });
  return (await db
    .collection(AUDIT_LOG_COLLECTION)
    .find({ hotelId: params.hotelId, $or: or }, { projection: { _id: 0 } })
    .limit(500)
    .toArray()) as AnyRec[];
}
