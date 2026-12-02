/**
 * Durable, content-addressed media store (`media_blobs` collection) for images that used to live as base64
 * `data:` URIs inside FULL_PMS_BACKUP (website images, hotel logos, guest ID proofs…).
 *
 * - `offloadDataUris` replaces every `data:` string longer than 2 KB with `/api/media/<sha1>` and registers the bytes.
 * - A blob is "durable" once written to MongoDB. Only durable URLs may be stored in state: write paths call
 *   `offloadAndPersist`, which writes the blobs BEFORE returning the converted data (on failure the original data
 *   URIs are kept, so nothing is lost).
 * - Responses may hand out URLs for blobs that are not durable yet (persisted in the background); for those,
 *   `rehydrateNonDurable` turns an incoming URL back into the original data URI so it can never be stored dangling.
 */
import crypto from 'node:crypto';
import type { Db } from 'mongodb';

export const MEDIA_COLLECTION = 'media_blobs';
export const MEDIA_URL_PREFIX = '/api/media/';
const MIN_INLINE_BYTES = 2048;
const MAX_DEPTH = 14;

interface BlobEntry {
  mime: string;
  buf: Buffer;
  durable: boolean;
  dataUri?: string; // kept only until durable (for rehydration)
}

const blobs = new Map<string, BlobEntry>();
const pendingBackground = new Set<string>();
/** Objects/arrays already verified to contain no inline data: URIs (unchanged records keep identity). */
let cleanObjects = new WeakSet<object>();

export function parseDataUri(val: string): { mime: string; buf: Buffer; hash: string } | null {
  if (typeof val !== 'string' || val.length <= MIN_INLINE_BYTES || !val.startsWith('data:')) return null;
  const commaIdx = val.indexOf(';base64,');
  if (commaIdx <= 5 || commaIdx >= 120) return null;
  try {
    const mime = val.slice(5, commaIdx).split(';')[0] || 'application/octet-stream';
    const buf = Buffer.from(val.slice(commaIdx + 8), 'base64');
    const hash = crypto.createHash('sha1').update(val).digest('hex');
    return { mime, buf, hash };
  } catch {
    return null;
  }
}

function register(hash: string, mime: string, buf: Buffer, dataUri: string) {
  const existing = blobs.get(hash);
  if (existing) return existing;
  const entry: BlobEntry = { mime, buf, durable: false, dataUri };
  blobs.set(hash, entry);
  return entry;
}

/**
 * Pure-ish transform: returns `val` with large data: URIs replaced by media URLs (same reference when nothing
 * changed) and the hashes it introduced.
 */
export function offloadDataUris(val: any, newHashes: Set<string> = new Set(), depth = 0): any {
  if (depth > MAX_DEPTH || val === null || val === undefined) return val;
  if (typeof val === 'string') {
    const parsed = parseDataUri(val);
    if (!parsed) return val;
    register(parsed.hash, parsed.mime, parsed.buf, val);
    newHashes.add(parsed.hash);
    return `${MEDIA_URL_PREFIX}${parsed.hash}`;
  }
  if (typeof val !== 'object') return val;
  if (cleanObjects.has(val)) return val;
  let changed = false;
  let result: any;
  if (Array.isArray(val)) {
    result = val.map((item) => {
      const next = offloadDataUris(item, newHashes, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
  } else {
    result = {};
    for (const [k, v] of Object.entries(val)) {
      const next = offloadDataUris(v, newHashes, depth + 1);
      if (next !== v) changed = true;
      result[k] = next;
    }
  }
  if (!changed) {
    cleanObjects.add(val);
    return val;
  }
  cleanObjects.add(result);
  return result;
}

/** Writes the given blobs to MongoDB (idempotent). Throws on failure. */
export async function persistBlobs(db: Db, hashes: Iterable<string>): Promise<number> {
  const todo = Array.from(hashes).filter((h) => blobs.get(h) && !blobs.get(h)!.durable);
  if (todo.length === 0) return 0;
  const col = db.collection(MEDIA_COLLECTION);
  const nowIso = new Date().toISOString();
  for (let i = 0; i < todo.length; i += 50) {
    const chunk = todo.slice(i, i + 50);
    await col.bulkWrite(
      chunk.map((hash) => {
        const e = blobs.get(hash)!;
        return {
          updateOne: {
            filter: { _id: hash as any },
            update: { $setOnInsert: { _id: hash, mime: e.mime, buf: e.buf, size: e.buf.length, createdAt: nowIso } },
            upsert: true,
          },
        };
      }),
      { ordered: false }
    );
  }
  for (const hash of todo) {
    const e = blobs.get(hash);
    if (e) {
      e.durable = true;
      delete e.dataUri;
    }
    pendingBackground.delete(hash);
  }
  return todo.length;
}

/**
 * For write paths: converts data: URIs to media URLs and makes the blobs durable first.
 * If persisting fails, returns the ORIGINAL value (data URIs kept) — never a dangling URL.
 */
export async function offloadAndPersist<T>(
  db: Db | null,
  val: T
): Promise<{ value: T; moved: number; hashes: string[] }> {
  if (!db) return { value: val, moved: 0, hashes: [] };
  const hashes = new Set<string>();
  const next = offloadDataUris(val, hashes);
  if (hashes.size === 0) return { value: val, moved: 0, hashes: [] };
  try {
    await persistBlobs(db, hashes);
    return { value: next, moved: hashes.size, hashes: Array.from(hashes) };
  } catch (err: any) {
    console.warn('[Media] could not persist blobs; keeping inline data:', err?.message || err);
    return { value: val, moved: 0, hashes: [] };
  }
}

export function isDurable(hash: string): boolean {
  return Boolean(blobs.get(hash)?.durable);
}

/**
 * Synchronous conversion that only succeeds when every blob it needs is already durable (used to update the RAM
 * state after a flush persisted them). Returns null when some data: URI is not durable yet.
 */
export function offloadIfAllDurable<T>(val: T): T | null {
  const hashes = new Set<string>();
  const next = offloadDataUris(val, hashes);
  for (const h of hashes) if (!isDurable(h)) return null;
  return next;
}

/** For responses: converts to URLs and persists new blobs in the background. */
export function offloadForResponse<T>(db: Db | null, val: T): T {
  const hashes = new Set<string>();
  const next = offloadDataUris(val, hashes);
  if (db && hashes.size > 0) {
    const fresh = Array.from(hashes).filter((h) => !pendingBackground.has(h) && !blobs.get(h)?.durable);
    if (fresh.length > 0) {
      fresh.forEach((h) => pendingBackground.add(h));
      persistBlobs(db, fresh).catch(() => fresh.forEach((h) => pendingBackground.delete(h)));
    }
  }
  return next;
}

/** Turns URLs of not-yet-durable blobs in an incoming payload back into their data URIs. */
export function rehydrateNonDurable(val: any, depth = 0): any {
  if (depth > MAX_DEPTH || val === null || val === undefined) return val;
  if (typeof val === 'string') {
    if (!val.startsWith(MEDIA_URL_PREFIX)) return val;
    const hash = val.slice(MEDIA_URL_PREFIX.length).split('?')[0].trim();
    const e = blobs.get(hash);
    return e && !e.durable && e.dataUri ? e.dataUri : val;
  }
  if (typeof val !== 'object') return val;
  let changed = false;
  if (Array.isArray(val)) {
    const mapped = val.map((item) => {
      const next = rehydrateNonDurable(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : val;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    const next = rehydrateNonDurable(v, depth + 1);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? out : val;
}

export function hasNonDurableBlobs(): boolean {
  for (const e of blobs.values()) if (!e.durable) return true;
  return false;
}

/** RAM first, then MongoDB (cached). */
export async function loadBlob(db: Db | null, hash: string): Promise<{ mime: string; buf: Buffer } | null> {
  const e = blobs.get(hash);
  if (e) return { mime: e.mime, buf: e.buf };
  if (!db || !/^[a-f0-9]{40}$/.test(hash)) return null;
  const doc: any = await db.collection(MEDIA_COLLECTION).findOne({ _id: hash as any });
  if (!doc) return null;
  const raw = doc.buf;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw?.buffer || raw?.value?.(true) || []);
  blobs.set(hash, { mime: String(doc.mime || 'application/octet-stream'), buf, durable: true });
  return { mime: String(doc.mime || 'application/octet-stream'), buf };
}

export function mediaBlobCount(): number {
  return blobs.size;
}

/** Test helper. */
export function __resetMediaStoreForTests() {
  blobs.clear();
  pendingBackground.clear();
  cleanObjects = new WeakSet<object>();
}
