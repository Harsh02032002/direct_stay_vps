// Saves a guest's ID proof (type, number, front/back photos) into their registered guest profile
// (/api/custom-guests), matched by mobile number, so the next check-in can reuse it and the Guest Profile shows it.
import { fetchCustomGuests, getCachedCustomGuests, saveCustomGuests } from './customGuestsApi';

type Guest = Record<string, any>;

export function mobileKey(mobile: unknown): string {
  return String(mobile || '').replace(/\D/g, '').slice(-10);
}

export interface GuestIdDetails {
  name: string;
  mobile: string;
  email?: string;
  nationality?: string;
  address?: string;
  city?: string;
  state?: string;
  country?: string;
  companyName?: string;
  gstNumber?: string;
  idType?: string;
  idTypeLabel?: string;
  idNumber?: string;
  idProofFileName?: string;
  idProofFileData?: string;
  idProofBackFileName?: string;
  idProofBackFileData?: string;
}

/** Merges new details over an existing profile without wiping fields (or photos) that were not provided now. */
export function mergeGuestIdProfile(existing: Guest | null, d: GuestIdDetails, nowIso = new Date().toISOString()): Guest {
  const base: Guest = existing
    ? { ...existing }
    : {
        id: `custom_gst_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        nationality: 'Indian',
        isVip: false,
        notes: '',
        totalStays: 0,
        totalSpent: 0,
        pendingBalance: 0,
        currentStatus: 'Registered',
        idVerified: false,
        history: [],
        createdAt: nowIso.slice(0, 10),
      };
  const set = (key: string, value: unknown) => {
    const v = typeof value === 'string' ? value.trim() : value;
    if (v !== undefined && v !== null && v !== '') base[key] = v;
  };
  set('name', d.name);
  set('mobile', d.mobile);
  set('email', d.email);
  set('nationality', d.nationality);
  set('address', d.address);
  set('city', d.city);
  set('state', d.state);
  set('country', d.country);
  set('companyName', d.companyName);
  set('gstNumber', d.gstNumber);
  const idNum = String(d.idNumber || '').trim();
  if (idNum) {
    set('idType', d.idType);
    set('idTypeLabel', d.idType === 'Other' ? d.idTypeLabel : '');
    set('idNumber', idNum);
    if (d.idType === 'Aadhaar') set('aadhaarNumber', idNum);
    if (d.idType === 'Passport') set('passportNumber', idNum);
    if (d.idType === 'PAN') set('panNumber', idNum.toUpperCase());
  }
  if (d.idProofFileData) {
    set('idProofFileData', d.idProofFileData);
    set('idProofFileName', d.idProofFileName);
  }
  if (d.idProofBackFileData) {
    set('idProofBackFileData', d.idProofBackFileData);
    set('idProofBackFileName', d.idProofBackFileName);
  }
  if (idNum || d.idProofFileData) base.idVerified = true;
  base.updatedAt = nowIso;
  return base;
}

/**
 * Creates/updates the guest's profile with their ID details. Only runs when there is something ID-related to save.
 * Returns true on success (false if offline / not signed in; the check-in itself is unaffected).
 */
export async function saveGuestIdToProfile(hotelId: string, d: GuestIdDetails): Promise<boolean> {
  if (!hotelId || !mobileKey(d.mobile) || !String(d.name || '').trim()) return false;
  if (!String(d.idNumber || '').trim() && !d.idProofFileData && !d.idProofBackFileData) return false;
  let list = getCachedCustomGuests(hotelId);
  if (list.length === 0) list = (await fetchCustomGuests(hotelId)) || [];
  const key = mobileKey(d.mobile);
  const existing = list.find((g) => mobileKey(g?.mobile) === key) || null;
  return saveCustomGuests(hotelId, [mergeGuestIdProfile(existing, d)]);
}

/** ID photos for a guest: their saved profile first, else the latest stay that has one. */
export function findGuestIdImages(
  mobile: unknown,
  profiles: Guest[],
  stays: Guest[]
): { front?: string; back?: string; idType?: string; idTypeLabel?: string; idNumber?: string } {
  const key = mobileKey(mobile);
  if (!key) return {};
  const profile = (profiles || []).find((g) => mobileKey(g?.mobile) === key && (g.idProofFileData || g.idProofBackFileData));
  if (profile) {
    return {
      front: profile.idProofFileData,
      back: profile.idProofBackFileData,
      idType: profile.idType,
      idTypeLabel: profile.idTypeLabel,
      idNumber: profile.idNumber,
    };
  }
  const stay = (stays || [])
    .filter((c) => mobileKey(c?.mobile) === key && (c.idProofFileData || c.idProofBackFileData))
    .sort((a, b) => String(b.checkInDate || '').localeCompare(String(a.checkInDate || '')))[0];
  return stay
    ? { front: stay.idProofFileData, back: stay.idProofBackFileData, idType: stay.idType, idNumber: stay.idNumber }
    : {};
}
