/**
 * Shared ID-Proof & Corporate GSTIN Validation Utility
 * Used identically on BOTH Frontend (Check-In, Reservations, Quick Check-In, Document Editor)
 * and Backend (Express API routes & /api/db/sync) while preserving untouched historical records.
 */

export type NormalizedIdType =
  | 'aadhaar'
  | 'pan'
  | 'passport'
  | 'driving_license'
  | 'voter_id'
  | 'visa'
  | 'other';

export interface ValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

export function normalizeIdType(rawType?: string | null): NormalizedIdType {
  const s = String(rawType || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  if (!s || s.includes('aadhaar') || s.includes('aadhar') || s.includes('uidai')) {
    return 'aadhaar';
  }
  if (s === 'pan' || s.includes('pan card')) {
    return 'pan';
  }
  if (s.includes('passport')) {
    return 'passport';
  }
  if (s.includes('driving') || s === 'dl' || s.includes('licence') || s.includes('license')) {
    return 'driving_license';
  }
  if (s.includes('voter') || s.includes('epic') || s.includes('election')) {
    return 'voter_id';
  }
  if (s.includes('visa')) {
    return 'visa';
  }
  return 'other';
}

export function getIdInputHint(rawType?: string | null): {
  placeholder: string;
  maxLength: number;
  inputMode: 'numeric' | 'text';
  helperText: string;
} {
  switch (normalizeIdType(rawType)) {
    case 'aadhaar':
      return {
        placeholder: '12-digit Aadhaar (e.g. 482977319012)',
        maxLength: 14, // allows pasting 4829 7731 9012 before digit extraction
        inputMode: 'numeric',
        helperText: 'Must be exactly 12 numeric digits (no letters).',
      };
    case 'pan':
      return {
        placeholder: '10-char PAN (e.g. ABCDE1234F)',
        maxLength: 10,
        inputMode: 'text',
        helperText: 'Format: 5 letters + 4 digits + 1 letter (e.g. ABCDE1234F).',
      };
    case 'passport':
      return {
        placeholder: 'Passport No. (e.g. A1234567)',
        maxLength: 12,
        inputMode: 'text',
        helperText: '6–12 alphanumeric characters.',
      };
    case 'driving_license':
      return {
        placeholder: 'DL No. (e.g. MH12-20190012345)',
        maxLength: 20,
        inputMode: 'text',
        helperText: 'Alphanumeric Driving License number (6–20 chars).',
      };
    case 'voter_id':
      return {
        placeholder: 'Voter ID / EPIC (e.g. ABC1234567)',
        maxLength: 16,
        inputMode: 'text',
        helperText: 'Alphanumeric EPIC Voter ID (6–16 chars).',
      };
    case 'visa':
      return {
        placeholder: 'Visa Number (e.g. V12345678)',
        maxLength: 20,
        inputMode: 'text',
        helperText: 'Alphanumeric Visa reference (5–20 chars).',
      };
    default:
      return {
        placeholder: 'Enter Govt / Official ID number',
        maxLength: 30,
        inputMode: 'text',
        helperText: 'Enter valid ID reference (3–30 characters).',
      };
  }
}

/**
 * Sanitizes live typing/pasting according to the selected ID proof type.
 * For Aadhaar: strips all non-numeric characters and caps at 12 digits so letters cannot be entered.
 */
export function sanitizeIdNumberInput(rawType: string | undefined | null, rawValue: string): string {
  const val = String(rawValue ?? '');
  switch (normalizeIdType(rawType)) {
    case 'aadhaar':
      return val.replace(/\D/g, '').slice(0, 12);
    case 'pan':
      return val.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    case 'passport':
      return val.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    case 'driving_license':
      return val.toUpperCase().replace(/[^A-Z0-9\s/-]/g, '').slice(0, 20);
    case 'voter_id':
      return val.toUpperCase().replace(/[^A-Z0-9/-]/g, '').slice(0, 16);
    case 'visa':
      return val.toUpperCase().replace(/[^A-Z0-9/-]/g, '').slice(0, 20);
    default:
      return val.slice(0, 30);
  }
}

/**
 * Strict ID-type-specific validation.
 * Empty values pass unless `required: true` so optional advance-booking ID fields stay non-blocking.
 */
export function validateIdProofNumber(
  rawType: string | undefined | null,
  rawValue: string | undefined | null,
  options: { required?: boolean; guestLabel?: string } = {}
): ValidationResult {
  const trimmed = String(rawValue ?? '').trim();
  const who = options.guestLabel ? `${options.guestLabel}: ` : '';
  const type = normalizeIdType(rawType);

  if (!trimmed) {
    if (options.required) {
      return { valid: false, normalized: '', error: `${who}ID proof number is required.` };
    }
    return { valid: true, normalized: '' };
  }

  switch (type) {
    case 'aadhaar': {
      // Disallow any letters or symbols other than spacing/hyphens between digit groups
      if (/[^0-9\s-]/.test(trimmed)) {
        return {
          valid: false,
          normalized: trimmed,
          error: `${who}Invalid Aadhaar number. Aadhaar must contain exactly 12 numeric digits (letters or special characters are not allowed).`,
        };
      }
      const digitsOnly = trimmed.replace(/[\s-]/g, '');
      if (!/^\d{12}$/.test(digitsOnly)) {
        return {
          valid: false,
          normalized: digitsOnly,
          error: `${who}Invalid Aadhaar number. Aadhaar must be exactly 12 digits (entered ${digitsOnly.length} digit${digitsOnly.length === 1 ? '' : 's'}).`,
        };
      }
      return { valid: true, normalized: digitsOnly };
    }

    case 'pan': {
      const compact = trimmed.replace(/\s+/g, '').toUpperCase();
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(compact)) {
        return {
          valid: false,
          normalized: compact,
          error: `${who}Invalid PAN Card number. Expected 10-character PAN format (e.g. ABCDE1234F).`,
        };
      }
      return { valid: true, normalized: compact };
    }

    case 'passport': {
      const compact = trimmed.replace(/[\s-]+/g, '').toUpperCase();
      if (!/^[A-Z0-9]{6,12}$/.test(compact) || !/\d/.test(compact)) {
        return {
          valid: false,
          normalized: compact,
          error: `${who}Invalid Passport number. Expected 6–12 alphanumeric characters containing digits (e.g. A1234567).`,
        };
      }
      return { valid: true, normalized: compact };
    }

    case 'driving_license': {
      const clean = trimmed.replace(/\s+/g, ' ').toUpperCase();
      const digitsCount = (clean.match(/\d/g) || []).length;
      if (!/^[A-Z0-9][A-Z0-9\s/-]{5,19}$/.test(clean) || digitsCount < 4) {
        return {
          valid: false,
          normalized: clean,
          error: `${who}Invalid Driving License number. Expected 6–20 alphanumeric characters (e.g. MH12-20190012345).`,
        };
      }
      return { valid: true, normalized: clean };
    }

    case 'voter_id': {
      const compact = trimmed.replace(/\s+/g, '').toUpperCase();
      const digitsCount = (compact.match(/\d/g) || []).length;
      if (!/^[A-Z0-9/-]{6,16}$/.test(compact) || digitsCount < 3) {
        return {
          valid: false,
          normalized: compact,
          error: `${who}Invalid Voter ID (EPIC) number. Expected 6–16 alphanumeric characters (e.g. ABC1234567).`,
        };
      }
      return { valid: true, normalized: compact };
    }

    case 'visa': {
      const compact = trimmed.replace(/\s+/g, '').toUpperCase();
      if (!/^[A-Z0-9/-]{5,20}$/.test(compact) || !/\d/.test(compact)) {
        return {
          valid: false,
          normalized: compact,
          error: `${who}Invalid Visa number. Expected 5–20 alphanumeric characters.`,
        };
      }
      return { valid: true, normalized: compact };
    }

    default: {
      if (trimmed.length < 3 || trimmed.length > 30) {
        return {
          valid: false,
          normalized: trimmed,
          error: `${who}ID proof number must be between 3 and 30 characters.`,
        };
      }
      return { valid: true, normalized: trimmed };
    }
  }
}

export function sanitizeGstinInput(rawValue: string): string {
  return String(rawValue ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 15);
}

// Official Indian 15-character GSTIN format:
// 2-digit valid state/territory code (01-38, 97, 99) + 10-char PAN + 1 entity code + 'Z' + 1 checksum char
const INDIAN_GSTIN_REGEX =
  /^(0[1-9]|[1-2][0-9]|3[0-8]|97|99)[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/**
 * Separate Corporate GSTIN validator (frontend + backend).
 * Validates strictly whenever a GSTIN is provided (or required).
 */
export function validateCorporateGstin(
  rawGstin: string | undefined | null,
  options: { required?: boolean; label?: string } = {}
): ValidationResult {
  const compact = String(rawGstin ?? '').trim().replace(/\s+/g, '').toUpperCase();
  const label = options.label || 'Corporate GSTIN';

  if (!compact) {
    if (options.required) {
      return { valid: false, normalized: '', error: `${label} is required.` };
    }
    return { valid: true, normalized: '' };
  }

  if (!INDIAN_GSTIN_REGEX.test(compact)) {
    return {
      valid: false,
      normalized: compact,
      error: `Invalid ${label}. Must be a valid 15-character Indian GSTIN (e.g. 27AABCU9603R1ZM).`,
    };
  }
  return { valid: true, normalized: compact };
}

function normalizeCompare(v: unknown): string {
  return String(v ?? '').trim();
}

function isHistoricalIdUnchanged(
  nextType: unknown,
  nextNum: unknown,
  prevType: unknown,
  prevNum: unknown
): boolean {
  return (
    normalizeCompare(nextType).toLowerCase() === normalizeCompare(prevType).toLowerCase() &&
    normalizeCompare(nextNum) === normalizeCompare(prevNum)
  );
}

/**
 * Backend payload validator for Booking / GuestCheckIn records.
 * - Strictly validates newly created records OR records whose ID proof / Corporate GSTIN was modified.
 * - Preserves untouched historical records already stored in MongoDB without blocking sync.
 */
export function validateBookingOrCheckinRecord(
  record: Record<string, any>,
  existingRecord?: Record<string, any> | null
): { valid: boolean; error?: string } {
  if (!record || typeof record !== 'object') return { valid: true };
  // Skip validation on deleted/cancelled/checked-out untouched status transitions if IDs didn't change
  const recLabel = String(record.guestName || record.customerName || record.bookingNo || record.id || 'Guest').trim();

  // 1. Primary ID (idType + idNumber)
  const nextIdType = record.idType || (record.aadhaarNumber && !record.passportNumber ? 'Aadhaar' : record.passportNumber ? 'Passport' : undefined);
  const nextIdNum = record.idNumber ?? '';
  const prevIdType = existingRecord
    ? existingRecord.idType || (existingRecord.aadhaarNumber && !existingRecord.passportNumber ? 'Aadhaar' : existingRecord.passportNumber ? 'Passport' : undefined)
    : undefined;
  const prevIdNum = existingRecord ? (existingRecord.idNumber ?? '') : undefined;

  if (
    normalizeCompare(nextIdNum) &&
    (!existingRecord || !isHistoricalIdUnchanged(nextIdType, nextIdNum, prevIdType, prevIdNum))
  ) {
    const res = validateIdProofNumber(nextIdType || 'Aadhaar', String(nextIdNum), {
      guestLabel: recLabel,
    });
    if (!res.valid) return { valid: false, error: res.error };
  }

  // 2. Explicit aadhaarNumber field (always 12 numeric digits when newly set or modified)
  const nextAadhaar = normalizeCompare(record.aadhaarNumber);
  const prevAadhaar = existingRecord ? normalizeCompare(existingRecord.aadhaarNumber) : '';
  if (nextAadhaar && (!existingRecord || nextAadhaar !== prevAadhaar)) {
    const res = validateIdProofNumber('Aadhaar', nextAadhaar, { guestLabel: recLabel });
    if (!res.valid) return { valid: false, error: res.error };
  }

  // 3. Explicit passportNumber field when newly set or modified
  const nextPassport = normalizeCompare(record.passportNumber);
  const prevPassport = existingRecord ? normalizeCompare(existingRecord.passportNumber) : '';
  if (
    nextPassport &&
    nextPassport !== 'PASS-SPECIFIED' &&
    (!existingRecord || nextPassport !== prevPassport)
  ) {
    const res = validateIdProofNumber('Passport', nextPassport, { guestLabel: recLabel });
    if (!res.valid) return { valid: false, error: res.error };
  }

  // 4. guests[] (Integrated Hub BookingRecord.guests)
  if (Array.isArray(record.guests)) {
    const prevGuests: any[] = Array.isArray(existingRecord?.guests) ? existingRecord.guests : [];
    for (let i = 0; i < record.guests.length; i++) {
      const g = record.guests[i];
      if (!g || typeof g !== 'object') continue;
      const gNum = normalizeCompare(g.documentNumber);
      if (!gNum) continue;
      const gType = g.documentType || 'Aadhaar Card';
      const prevG =
        prevGuests.find((pg) => pg && pg.id && g.id && pg.id === g.id) || prevGuests[i];
      if (!existingRecord || !prevG || !isHistoricalIdUnchanged(gType, gNum, prevG.documentType, prevG.documentNumber)) {
        const res = validateIdProofNumber(gType, gNum, {
          guestLabel: String(g.name || `Guest #${i + 1}`),
        });
        if (!res.valid) return { valid: false, error: res.error };
      }
    }
  }

  // 5. secondaryGuests[] (CheckInFormView companion guests)
  if (Array.isArray(record.secondaryGuests)) {
    const prevSec: any[] = Array.isArray(existingRecord?.secondaryGuests)
      ? existingRecord.secondaryGuests
      : [];
    for (let i = 0; i < record.secondaryGuests.length; i++) {
      const sg = record.secondaryGuests[i];
      if (!sg || typeof sg !== 'object') continue;
      const sgNum = normalizeCompare(sg.idNumber || sg.aadhaarNumber || sg.passportNumber);
      if (!sgNum) continue;
      const sgType = sg.idType || (sg.passportNumber && !sg.aadhaarNumber ? 'Passport' : 'Aadhaar');
      const prevSg = prevSec[i];
      const prevSgNum = prevSg
        ? normalizeCompare(prevSg.idNumber || prevSg.aadhaarNumber || prevSg.passportNumber)
        : '';
      const prevSgType = prevSg
        ? prevSg.idType || (prevSg.passportNumber && !prevSg.aadhaarNumber ? 'Passport' : 'Aadhaar')
        : '';
      if (!existingRecord || !prevSg || !isHistoricalIdUnchanged(sgType, sgNum, prevSgType, prevSgNum)) {
        const res = validateIdProofNumber(sgType, sgNum, {
          guestLabel: String(sg.fullName || `Companion Guest #${i + 1}`),
        });
        if (!res.valid) return { valid: false, error: res.error };
      }
    }
  }

  // 6. Separate Corporate GSTIN Validation (when corporate booking or GSTIN entered/updated)
  const isCorporate =
    String(record.bookingType || '').toLowerCase() === 'corporate' ||
    String(record.bookingCategory || '').toLowerCase() === 'corporate' ||
    Boolean(normalizeCompare(record.companyName)) ||
    Boolean(normalizeCompare(record.companyGst)) ||
    Boolean(normalizeCompare(record.guestGstNumber));

  if (isCorporate) {
    const nextGst = normalizeCompare(
      record.companyGst || record.guestGstNumber || record.gstNumber
    );
    const prevGst = existingRecord
      ? normalizeCompare(
          existingRecord.companyGst || existingRecord.guestGstNumber || existingRecord.gstNumber
        )
      : '';
    if (nextGst && (!existingRecord || nextGst !== prevGst)) {
      const gstRes = validateCorporateGstin(nextGst, {
        label: `Corporate GSTIN (${recLabel})`,
      });
      if (!gstRes.valid) return { valid: false, error: gstRes.error };
    }
  }

  return { valid: true };
}
