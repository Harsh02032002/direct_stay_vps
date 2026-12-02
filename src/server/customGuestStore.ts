/**
 * Manually registered guest profiles (`hotels[].customGuests`) live in the `custom_guests` collection instead of
 * inside each hotel record of FULL_PMS_BACKUP (where they made `hotels` ~1.4 MB).
 *
 * Documents: { _id: "<hotelId>::<guestId>", id, hotelId, ...guest fields, updatedAt }.
 * Bulk moves from state (old clients, migration) are insert-only: a stale device can neither wipe nor overwrite
 * guests stored here. Deleting is an explicit DELETE, kept as a tombstone (`deletedAt`) so a stale list cannot
 * bring the guest back; nothing is physically removed.
 */
import type { Db } from 'mongodb';

type AnyRec = Record<string, any>;

export const CUSTOM_GUESTS_COLLECTION = 'custom_guests';

export function customGuestDocId(hotelId: string, guestId: string): string {
  return `${hotelId}::${guestId}`;
}

function cleanGuest(hotelId: string, guest: AnyRec, nowIso: string): AnyRec {
  const { _id, ...rest } = guest || {};
  const id = String(rest.id || `custom_gst_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  return { ...rest, id, hotelId, updatedAt: rest.updatedAt || nowIso };
}

let indexesEnsured = false;
export async function ensureCustomGuestIndexes(db: Db): Promise<void> {
  if (indexesEnsured) return;
  await db.collection(CUSTOM_GUESTS_COLLECTION).createIndex({ hotelId: 1 }, { name: 'hotelId' });
  indexesEnsured = true;
}

export async function listCustomGuests(db: Db, hotelId: string): Promise<AnyRec[]> {
  return (await db
    .collection(CUSTOM_GUESTS_COLLECTION)
    .find({ hotelId, deletedAt: { $exists: false } }, { projection: { _id: 0 } })
    .sort({ createdAt: -1, updatedAt: -1 })
    .toArray()) as AnyRec[];
}

/**
 * Stores guests of one hotel. `insertOnly` (default, for bulk moves) never touches an existing document (edited or
 * deleted); `replace` is for explicit create/edit from the API. Never deletes. Throws on failure.
 */
export async function upsertCustomGuests(
  db: Db,
  hotelId: string,
  guests: AnyRec[],
  mode: 'insertOnly' | 'replace' = 'insertOnly'
): Promise<AnyRec[]> {
  const nowIso = new Date().toISOString();
  const valid = (Array.isArray(guests) ? guests : []).filter((g) => g && typeof g === 'object' && (g.name || g.mobile));
  if (valid.length === 0) return [];
  const docs = valid.map((g) => cleanGuest(hotelId, g, nowIso));
  const col = db.collection(CUSTOM_GUESTS_COLLECTION);
  for (let i = 0; i < docs.length; i += 500) {
    await col.bulkWrite(
      docs.slice(i, i + 500).map((d) =>
        mode === 'replace'
          ? {
              replaceOne: {
                filter: { _id: customGuestDocId(hotelId, d.id) as any },
                replacement: { ...d, _id: customGuestDocId(hotelId, d.id) },
                upsert: true,
              },
            }
          : {
              updateOne: {
                filter: { _id: customGuestDocId(hotelId, d.id) as any },
                update: { $setOnInsert: { ...d, _id: customGuestDocId(hotelId, d.id) } },
                upsert: true,
              },
            }
      ) as any,
      { ordered: false }
    );
  }
  return docs;
}

export async function updateCustomGuest(db: Db, hotelId: string, guestId: string, patch: AnyRec): Promise<AnyRec | null> {
  const { _id, id, hotelId: _h, ...fields } = patch || {};
  const res: any = await db.collection(CUSTOM_GUESTS_COLLECTION).findOneAndUpdate(
    { _id: customGuestDocId(hotelId, guestId) as any, deletedAt: { $exists: false } },
    { $set: { ...fields, updatedAt: new Date().toISOString() } },
    { returnDocument: 'after', projection: { _id: 0 } }
  );
  return (res && 'value' in res ? res.value : res) || null;
}

/** Soft delete (tombstone): hidden from lists, cannot be resurrected by stale bulk syncs, data kept. */
export async function deleteCustomGuest(db: Db, hotelId: string, guestId: string): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const res = await db.collection(CUSTOM_GUESTS_COLLECTION).updateOne(
    { _id: customGuestDocId(hotelId, guestId) as any },
    { $set: { deletedAt: nowIso, updatedAt: nowIso }, $setOnInsert: { id: guestId, hotelId } },
    { upsert: true }
  );
  return res.matchedCount > 0 || res.upsertedCount > 0;
}

/**
 * Splits `hotels` into hotels without `customGuests` plus the guests per hotel to store in the collection.
 * Hotels without the field keep their object identity.
 */
export function extractCustomGuestsFromHotels(hotels: any): { hotels: any; guestsByHotel: Map<string, AnyRec[]> } {
  const guestsByHotel = new Map<string, AnyRec[]>();
  if (!Array.isArray(hotels)) return { hotels, guestsByHotel };
  let changed = false;
  const next = hotels.map((h: any) => {
    if (!h || typeof h !== 'object' || !('customGuests' in h)) return h;
    changed = true;
    const { customGuests, ...rest } = h;
    if (Array.isArray(customGuests) && customGuests.length > 0 && h.id) {
      guestsByHotel.set(String(h.id), customGuests);
    }
    return rest;
  });
  return { hotels: changed ? next : hotels, guestsByHotel };
}

/**
 * For write paths: stores the guests first, then returns hotels without the field. If storing fails, returns the
 * ORIGINAL hotels so no guest is lost.
 */
export async function moveCustomGuestsOutOfHotels(db: Db | null, hotels: any): Promise<{ hotels: any; moved: number }> {
  const { hotels: stripped, guestsByHotel } = extractCustomGuestsFromHotels(hotels);
  if (stripped === hotels) return { hotels, moved: 0 };
  if (guestsByHotel.size === 0) return { hotels: stripped, moved: 0 }; // only empty arrays to drop
  if (!db) return { hotels, moved: 0 };
  try {
    let moved = 0;
    for (const [hotelId, guests] of guestsByHotel) {
      moved += (await upsertCustomGuests(db, hotelId, guests)).length;
    }
    return { hotels: stripped, moved };
  } catch (err: any) {
    console.warn('[CustomGuests] could not store guests; keeping them on the hotel record:', err?.message || err);
    return { hotels, moved: 0 };
  }
}
