// Client for /api/custom-guests (guest profiles stored in the server's custom_guests collection, not inside the
// hotel record). Keeps a per-hotel in-memory cache so synchronous readers (e.g. the Check-In guest search) can use
// the latest list.
import { getCallerSessionHeaders } from './supabaseClient';

type Guest = Record<string, any>;

const cache = new Map<string, Guest[]>();

function headers(): Record<string, string> {
  return { 'Content-Type': 'application/json', ...getCallerSessionHeaders() };
}

export function getCachedCustomGuests(hotelId: string): Guest[] {
  return cache.get(hotelId) || [];
}

export async function fetchCustomGuests(hotelId: string): Promise<Guest[] | null> {
  try {
    const res = await fetch(`/api/custom-guests?hotelId=${encodeURIComponent(hotelId)}&_ts=${Date.now()}`, {
      cache: 'no-store',
      headers: headers(),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json?.success || !Array.isArray(json.guests)) return null;
    cache.set(hotelId, json.guests);
    return json.guests;
  } catch {
    return null;
  }
}

export async function saveCustomGuests(hotelId: string, guests: Guest[]): Promise<boolean> {
  if (guests.length === 0) return true;
  try {
    const res = await fetch('/api/custom-guests', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ hotelId, guests }),
    });
    if (!res.ok) return false;
    const json = await res.json();
    if (json?.success && Array.isArray(json.guests)) {
      const byId = new Map(getCachedCustomGuests(hotelId).map((g) => [String(g.id), g]));
      for (const g of json.guests) byId.set(String(g.id), g);
      cache.set(hotelId, Array.from(byId.values()));
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function deleteCustomGuestApi(hotelId: string, guestId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/custom-guests/${encodeURIComponent(guestId)}?hotelId=${encodeURIComponent(hotelId)}`, {
      method: 'DELETE',
      headers: headers(),
    });
    if (!res.ok) return false;
    cache.set(
      hotelId,
      getCachedCustomGuests(hotelId).filter((g) => String(g.id) !== guestId)
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Persists the difference between two versions of a hotel's guest list (new/edited → POST, removed → DELETE).
 * Returns false if any call failed (caller can fall back to the legacy path).
 */
export async function syncCustomGuestDiff(hotelId: string, before: Guest[], after: Guest[]): Promise<boolean> {
  const beforeById = new Map(before.map((g) => [String(g.id), g]));
  const afterIds = new Set(after.map((g) => String(g.id)));
  const changed = after.filter((g) => {
    const prev = beforeById.get(String(g.id));
    return !prev || JSON.stringify(prev) !== JSON.stringify(g);
  });
  const removed = before.filter((g) => !afterIds.has(String(g.id)));
  let ok = await saveCustomGuests(hotelId, changed);
  for (const g of removed) {
    ok = (await deleteCustomGuestApi(hotelId, String(g.id))) && ok;
  }
  return ok;
}
