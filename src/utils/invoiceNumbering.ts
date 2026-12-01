/**
 * DirectStay PMS — Dynamic GST & Non-GST Invoice Numbering Engine
 *
 * Maintains independent, hotel-specific, financial-year-aware sequences:
 *   - GST Tax Invoice series (e.g. GST-0001, GST-0002, ...)
 *   - Non-GST / Bill of Supply series (e.g. BOS-0001, BOS-0002, ...)
 *
 * Statutory & Compliance guarantees:
 *   - Zero hardcoded hotel IDs, prefixes, or starting numbers (100% hotel-configurable).
 *   - Enforces GST Rule 46 maximum 16-character statutory limit.
 *   - Independent counters per (hotelId, series, financialYear).
 *   - Never renumbers historical invoices, never reuses cancelled numbers, never allocates on drafts.
 */

export type InvoiceNumberSeries = 'GST' | 'NON_GST';

export const MAX_STATUTORY_INVOICE_NUMBER_LENGTH = 16;

export const STANDARD_EXEMPTION_REASONS = [
  'Exempt Supply (CGST Notification 12/2017)',
  'Unregistered Supplier / Below GST Threshold',
  'Composition Scheme Dealer (Sec 10 CGST Act)',
  'Non-Taxable / Pure Reimbursement / Fine Only',
  'Zero-Rated / SEZ Supply Under LUT',
] as const;

export interface InvoiceNumberingSettings {
  gstPrefix: string;
  gstStartingNumber: number;
  nonGstPrefix: string;
  nonGstStartingNumber: number;
  numberPadding: number;
  separator: '-' | '/';
  financialYearStartMonth: number; // 1..12 (4 = April for Indian FY Apr–Mar)
  financialYearLabel?: string; // Optional manual override e.g. '2026-27'
  includeFinancialYearInNumber: boolean;
  autoResetOnFinancialYear: boolean;
}

export const DEFAULT_INVOICE_NUMBERING_SETTINGS: InvoiceNumberingSettings = {
  gstPrefix: 'GST',
  gstStartingNumber: 1,
  nonGstPrefix: 'BOS',
  nonGstStartingNumber: 1,
  numberPadding: 4,
  separator: '-',
  financialYearStartMonth: 4,
  financialYearLabel: '',
  includeFinancialYearInNumber: false,
  autoResetOnFinancialYear: true,
};

type AnyRec = Record<string, any>;

const toPosInt = (v: unknown, fallback: number, min = 1, max = 99999999): number => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
};

/**
 * Sanitizes an invoice prefix to GST Rule 46 allowed characters: A-Z, 0-9, '-', '/'
 * and strips leading/trailing separators.
 */
export function sanitizeInvoicePrefix(raw: unknown, fallback = 'GST'): string {
  const cleaned = String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9/-]/g, '')
    .replace(/^[-/]+|[-/]+$/g, '');
  return cleaned || fallback;
}

/**
 * Resolves financial year label (e.g. "2026-27" for Apr–Mar, or "2026" for Jan–Dec)
 * and a compact FY token suitable for staying within the 16-char GST limit.
 */
export function resolveDynamicFinancialYear(
  date: Date = new Date(),
  startMonth = 4,
  overrideLabel?: string
): { fyLabel: string; compactFy: string; startYear: number } {
  const istParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const istYear = Number(istParts.find((p) => p.type === 'year')?.value) || date.getFullYear();
  const istMonth = Number(istParts.find((p) => p.type === 'month')?.value) || date.getMonth() + 1;

  const override = String(overrideLabel || '').trim();
  if (override && /^\d{4}(?:-\d{2})?$/.test(override)) {
    const startYear = Number(override.slice(0, 4)) || istYear;
    const compactFy = override.includes('-')
      ? `${override.slice(2, 4)}${override.slice(5, 7)}`
      : override.slice(2, 4);
    return { fyLabel: override, compactFy, startYear };
  }

  const m = Math.min(12, Math.max(1, Math.floor(Number(startMonth) || 4)));
  const year = istYear;
  const month1Based = istMonth;

  if (m === 1) {
    return {
      fyLabel: `${year}`,
      compactFy: String(year).slice(-2),
      startYear: year,
    };
  }

  const startYear = month1Based >= m ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  const startShort = String(startYear % 100).padStart(2, '0');
  return {
    fyLabel: `${startYear}-${endShort}`,
    compactFy: `${startShort}${endShort}`,
    startYear,
  };
}

/**
 * Normalizes dynamic invoice numbering settings from hotel settings / billing settings
 * without hardcoding hotel IDs or overriding configured hotel values.
 */
export function normalizeInvoiceNumberingSettings(
  ...sources: Array<AnyRec | null | undefined>
): InvoiceNumberingSettings {
  const merged: AnyRec = {};
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const nested =
      src.invoiceNumberingSettings && typeof src.invoiceNumberingSettings === 'object'
        ? src.invoiceNumberingSettings
        : null;
    for (const obj of [src, nested]) {
      if (!obj) continue;
      for (const key of Object.keys(obj)) {
        const val = obj[key];
        if (val !== undefined && val !== null && val !== '') {
          merged[key] = val;
        }
      }
    }
  }

  const gstPrefix = sanitizeInvoicePrefix(
    merged.gstPrefix ?? merged.gstInvoicePrefix,
    DEFAULT_INVOICE_NUMBERING_SETTINGS.gstPrefix
  );
  const nonGstPrefix = sanitizeInvoicePrefix(
    merged.nonGstPrefix ?? merged.nonGstInvoicePrefix ?? merged.bosPrefix,
    DEFAULT_INVOICE_NUMBERING_SETTINGS.nonGstPrefix
  );

  const sepRaw = String(merged.separator ?? DEFAULT_INVOICE_NUMBERING_SETTINGS.separator).trim();
  const separator: '-' | '/' = sepRaw === '/' ? '/' : '-';

  const numberPadding = toPosInt(
    merged.numberPadding ?? merged.invoiceNumberPadding,
    DEFAULT_INVOICE_NUMBERING_SETTINGS.numberPadding,
    1,
    8
  );
  const gstStartingNumber = toPosInt(
    merged.gstStartingNumber ?? merged.gstStartNumber,
    DEFAULT_INVOICE_NUMBERING_SETTINGS.gstStartingNumber,
    1
  );
  const nonGstStartingNumber = toPosInt(
    merged.nonGstStartingNumber ?? merged.nonGstStartNumber,
    DEFAULT_INVOICE_NUMBERING_SETTINGS.nonGstStartingNumber,
    1
  );
  const financialYearStartMonth = toPosInt(
    merged.financialYearStartMonth,
    DEFAULT_INVOICE_NUMBERING_SETTINGS.financialYearStartMonth,
    1,
    12
  );

  return {
    gstPrefix,
    gstStartingNumber,
    nonGstPrefix,
    nonGstStartingNumber,
    numberPadding,
    separator,
    financialYearStartMonth,
    financialYearLabel: String(merged.financialYearLabel || '').trim(),
    includeFinancialYearInNumber: Boolean(merged.includeFinancialYearInNumber),
    autoResetOnFinancialYear:
      merged.autoResetOnFinancialYear !== undefined
        ? Boolean(merged.autoResetOnFinancialYear)
        : DEFAULT_INVOICE_NUMBERING_SETTINGS.autoResetOnFinancialYear,
  };
}

/**
 * Formats an invoice number for a specific series while enforcing the statutory 16-char limit.
 * Examples:
 *   - Default:            GST-0001 / BOS-0001
 *   - With FY enabled:    GST-2627-0001 / BOS-2627-0001 (13 chars <= 16)
 *   - With split suffix:  GST-0001-F (10 chars <= 16)
 */
export function formatDynamicInvoiceNumber(params: {
  series: InvoiceNumberSeries;
  sequence: number;
  settings: InvoiceNumberingSettings;
  date?: Date;
  suffix?: string;
}): { invoiceNumber: string; financialYear: string; sequence: number } {
  const { series, settings } = params;
  const seq = Math.max(1, Math.floor(Number(params.sequence) || 1));
  const sep = settings.separator === '/' ? '/' : '-';
  const prefix = sanitizeInvoicePrefix(
    series === 'GST' ? settings.gstPrefix : settings.nonGstPrefix,
    series === 'GST' ? 'GST' : 'BOS'
  );
  const padded = String(seq).padStart(Math.max(1, Math.min(8, settings.numberPadding || 4)), '0');
  const fy = resolveDynamicFinancialYear(
    params.date || new Date(),
    settings.financialYearStartMonth,
    settings.financialYearLabel
  );
  const cleanSuffix = String(params.suffix || '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');

  let candidate = settings.includeFinancialYearInNumber
    ? `${prefix}${sep}${fy.compactFy}${sep}${padded}${cleanSuffix}`
    : `${prefix}${sep}${padded}${cleanSuffix}`;

  // Hard statutory GST Rule 46 compliance: never exceed 16 characters
  if (candidate.length > MAX_STATUTORY_INVOICE_NUMBER_LENGTH) {
    // Try omitting FY separator first, then shortening prefix cleanly while keeping sequence intact
    if (settings.includeFinancialYearInNumber) {
      const compactNoSep = `${prefix}${fy.compactFy}${sep}${padded}${cleanSuffix}`;
      if (compactNoSep.length <= MAX_STATUTORY_INVOICE_NUMBER_LENGTH) {
        candidate = compactNoSep;
      } else {
        const roomForPrefix = Math.max(
          1,
          MAX_STATUTORY_INVOICE_NUMBER_LENGTH - (`${sep}${fy.compactFy}${sep}${padded}${cleanSuffix}`.length)
        );
        candidate = `${prefix.slice(0, roomForPrefix)}${sep}${fy.compactFy}${sep}${padded}${cleanSuffix}`;
      }
    }
    if (candidate.length > MAX_STATUTORY_INVOICE_NUMBER_LENGTH) {
      const roomForPrefix = Math.max(
        1,
        MAX_STATUTORY_INVOICE_NUMBER_LENGTH - (`${sep}${padded}${cleanSuffix}`.length)
      );
      candidate = `${prefix.slice(0, roomForPrefix)}${sep}${padded}${cleanSuffix}`;
    }
  }

  return {
    invoiceNumber: candidate.slice(0, MAX_STATUTORY_INVOICE_NUMBER_LENGTH),
    financialYear: fy.fyLabel,
    sequence: seq,
  };
}

export interface InvoiceNumberingValidationResult {
  valid: boolean;
  errors: string[];
  sampleGstNumber: string;
  sampleNonGstNumber: string;
}

/**
 * Validates hotel invoice numbering configuration:
 * - Allowed characters only (A-Z, 0-9, -, /)
 * - Distinct GST & Non-GST prefixes (independent series cannot collide)
 * - Within statutory 16-character limit (GST Rule 46)
 * - Starting numbers cannot be set <= highest already-issued sequence for that prefix/FY
 */
export function validateInvoiceNumberingSettings(
  settings: InvoiceNumberingSettings,
  opts?: {
    date?: Date;
    maxExistingGstSeq?: number;
    maxExistingNonGstSeq?: number;
    allowSameStartIfUnused?: boolean;
  }
): InvoiceNumberingValidationResult {
  const errors: string[] = [];
  const prefixPattern = /^[A-Z0-9][A-Z0-9/-]*$/;

  const gstP = sanitizeInvoicePrefix(settings.gstPrefix, '');
  const nonGstP = sanitizeInvoicePrefix(settings.nonGstPrefix, '');

  if (!gstP || !prefixPattern.test(gstP)) {
    errors.push('GST invoice prefix must contain only letters, digits, "-" or "/".');
  }
  if (!nonGstP || !prefixPattern.test(nonGstP)) {
    errors.push('Non-GST invoice prefix must contain only letters, digits, "-" or "/".');
  }
  if (gstP && nonGstP && gstP.toUpperCase() === nonGstP.toUpperCase()) {
    errors.push('GST prefix and Non-GST (Bill of Supply) prefix must be different so both series stay independent.');
  }

  if (!Number.isInteger(settings.numberPadding) || settings.numberPadding < 1 || settings.numberPadding > 8) {
    errors.push('Number padding must be between 1 and 8 digits.');
  }
  if (!Number.isInteger(settings.gstStartingNumber) || settings.gstStartingNumber < 1) {
    errors.push('GST starting number must be a positive integer (>= 1).');
  }
  if (!Number.isInteger(settings.nonGstStartingNumber) || settings.nonGstStartingNumber < 1) {
    errors.push('Non-GST starting number must be a positive integer (>= 1).');
  }
  if (
    !Number.isInteger(settings.financialYearStartMonth) ||
    settings.financialYearStartMonth < 1 ||
    settings.financialYearStartMonth > 12
  ) {
    errors.push('Financial year start month must be between 1 (January) and 12 (December).');
  }
  if (settings.financialYearLabel && !/^\d{4}(?:-\d{2})?$/.test(settings.financialYearLabel.trim())) {
    errors.push('Financial year label must match YYYY-YY (e.g. 2026-27) or YYYY.');
  }

  const sep = settings.separator === '/' ? '/' : '-';
  const fy = resolveDynamicFinancialYear(
    opts?.date || new Date(),
    settings.financialYearStartMonth,
    settings.financialYearLabel
  );
  const padWidth = Math.max(1, Math.min(8, settings.numberPadding || 4));
  const gstRawLen = (
    settings.includeFinancialYearInNumber
      ? `${gstP}${sep}${fy.compactFy}${sep}${String(settings.gstStartingNumber).padStart(padWidth, '0')}`
      : `${gstP}${sep}${String(settings.gstStartingNumber).padStart(padWidth, '0')}`
  ).length;
  const nonGstRawLen = (
    settings.includeFinancialYearInNumber
      ? `${nonGstP}${sep}${fy.compactFy}${sep}${String(settings.nonGstStartingNumber).padStart(padWidth, '0')}`
      : `${nonGstP}${sep}${String(settings.nonGstStartingNumber).padStart(padWidth, '0')}`
  ).length;

  if (gstRawLen > MAX_STATUTORY_INVOICE_NUMBER_LENGTH) {
    errors.push(
      `GST invoice number format exceeds the ${MAX_STATUTORY_INVOICE_NUMBER_LENGTH}-character statutory limit (${gstRawLen} chars). Shorten prefix or padding.`
    );
  }
  if (nonGstRawLen > MAX_STATUTORY_INVOICE_NUMBER_LENGTH) {
    errors.push(
      `Non-GST invoice number format exceeds the ${MAX_STATUTORY_INVOICE_NUMBER_LENGTH}-character statutory limit (${nonGstRawLen} chars). Shorten prefix or padding.`
    );
  }

  const maxGst = Math.max(0, Number(opts?.maxExistingGstSeq || 0));
  const maxNonGst = Math.max(0, Number(opts?.maxExistingNonGstSeq || 0));
  if (maxGst > 0 && settings.gstStartingNumber <= maxGst) {
    errors.push(
      `GST starting number (${settings.gstStartingNumber}) cannot be <= highest issued GST sequence (${maxGst}) for this financial year (would risk duplicate invoices).`
    );
  }
  if (maxNonGst > 0 && settings.nonGstStartingNumber <= maxNonGst) {
    errors.push(
      `Non-GST starting number (${settings.nonGstStartingNumber}) cannot be <= highest issued Non-GST sequence (${maxNonGst}) for this financial year (would risk duplicate invoices).`
    );
  }

  const sampleGstNumber = formatDynamicInvoiceNumber({
    series: 'GST',
    sequence: settings.gstStartingNumber,
    settings,
    date: opts?.date,
  }).invoiceNumber;
  const sampleNonGstNumber = formatDynamicInvoiceNumber({
    series: 'NON_GST',
    sequence: settings.nonGstStartingNumber,
    settings,
    date: opts?.date,
  }).invoiceNumber;

  return {
    valid: errors.length === 0,
    errors,
    sampleGstNumber,
    sampleNonGstNumber,
  };
}

/**
 * Determines the legally applicable invoice series ('GST' vs 'NON_GST') and checks compliance:
 * - Taxable supplies on a GST-registered hotel MUST use the GST Tax Invoice series unless
 *   legally exempt (with an explicit exemption reason).
 * - Exempt / Non-GST / Unregistered hotel bills use the NON_GST (Bill of Supply) series.
 */
export function resolveLegalInvoiceSeries(params: {
  gstEnabled?: boolean;
  isWithoutGst?: boolean;
  totalTax?: number;
  taxableAmount?: number;
  invoiceType?: string;
  hotelGstNumber?: string;
  hotelIsGstEnabled?: boolean;
  exemptionReason?: string;
  isExemptTransaction?: boolean;
}): {
  series: InvoiceNumberSeries;
  invoiceType: 'Tax Invoice' | 'Bill of Supply';
  isWithoutGst: boolean;
  requiresExemptionReason: boolean;
  exemptionReason?: string;
  complianceError?: string;
} {
  const hotelHasGst =
    params.hotelIsGstEnabled !== false && Boolean(String(params.hotelGstNumber || '').trim());
  const requestedNonGst =
    params.isWithoutGst === true ||
    params.gstEnabled === false ||
    String(params.invoiceType || '').toLowerCase().trim() === 'bill of supply' ||
    params.isExemptTransaction === true;
  const hasPositiveTax = Number(params.totalTax || 0) > 0;
  const cleanReason = String(params.exemptionReason || '').trim();

  // Never classify an invoice carrying positive GST tax as Non-GST
  if (hasPositiveTax) {
    return {
      series: 'GST',
      invoiceType: 'Tax Invoice',
      isWithoutGst: false,
      requiresExemptionReason: false,
    };
  }

  if (!requestedNonGst && params.gstEnabled !== false) {
    return {
      series: 'GST',
      invoiceType: 'Tax Invoice',
      isWithoutGst: false,
      requiresExemptionReason: false,
    };
  }

  // Non-GST / Bill of Supply selected:
  // If hotel is GST-registered and there is a non-zero supply value, require an explicit legal exemption reason
  // (prevent arbitrary GST bypass on taxable transactions!).
  const requiresExemptionReason =
    hotelHasGst && Number(params.taxableAmount || 0) > 0 && params.isExemptTransaction !== false;
  const complianceError =
    requiresExemptionReason && !cleanReason
      ? 'An exemption reason is required to issue a Non-GST Bill of Supply on a GST-registered property.'
      : undefined;

  return {
    series: 'NON_GST',
    invoiceType: 'Bill of Supply',
    isWithoutGst: true,
    requiresExemptionReason,
    exemptionReason: cleanReason || undefined,
    complianceError,
  };
}

/**
 * Classifies an existing invoice record as 'GST' or 'NON_GST' (ignoring Credit Notes & Draft Folios).
 */
export function classifyExistingInvoiceSeries(inv: AnyRec | null | undefined): InvoiceNumberSeries | null {
  if (!inv) return null;
  const idStr = String(inv.id || '').trim();
  const numU = String(inv.invoiceNumber || '').toUpperCase().trim();
  if (!numU || idStr.startsWith('FOLIO-') || numU.startsWith('FOLIO/') || numU.startsWith('CN/')) {
    return null;
  }
  if (inv.isCreditNote === true || String(inv.invoiceType || '').toLowerCase().trim() === 'credit note') {
    return null;
  }
  if (inv.invoiceSeries === 'GST' || inv.invoiceSeries === 'NON_GST') {
    return inv.invoiceSeries;
  }
  if (
    inv.isWithoutGst === true ||
    String(inv.invoiceType || '').toLowerCase().trim() === 'bill of supply' ||
    (inv.gstRate !== undefined && Number(inv.gstRate) <= 0) ||
    (inv.gstRate === undefined && Number(inv.gst ?? inv.taxAmount ?? inv.totalTax ?? 0) <= 0)
  ) {
    return 'NON_GST';
  }
  return 'GST';
}

/**
 * Extracts the sequence integer from an invoice number if it belongs to the given prefix.
 * Handles dynamic formats (`GST-0001`, `GST/0001`, `GST-2627-0001`, `BOS-0002-F`)
 * as well as legacy formats (`INV/1/2026-27`, `INV/2/2026-27-F`).
 */
export function parseInvoiceSequenceForPrefix(
  invoiceNumber: string,
  expectedPrefix?: string
): { matchedPrefix: boolean; sequence: number } {
  const raw = String(invoiceNumber || '').trim().toUpperCase();
  if (!raw || raw.startsWith('CN/') || raw.startsWith('FOLIO/')) {
    return { matchedPrefix: false, sequence: 0 };
  }
  // Strip optional split-bill suffix like "-F" or "-R"
  const base = raw.replace(/-(?:F|R)$/i, '');
  const cleanExp = expectedPrefix ? sanitizeInvoicePrefix(expectedPrefix, '') : '';

  if (cleanExp) {
    const escaped = cleanExp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Match: PREFIX[-/]0001  OR  PREFIX[-/]2627[-/]0001  OR  PREFIX/1/2026-27
    const mDirect = base.match(new RegExp(`^${escaped}[-/](?:\\d{2,4}(?:-\\d{2})?[-/])?(\\d+)$`));
    if (mDirect) {
      return { matchedPrefix: true, sequence: Number(mDirect[1]) || 0 };
    }
    const mLegacy = base.match(new RegExp(`^${escaped}/(\\d+)/\\d{2,4}(?:-\\d{2})?$`));
    if (mLegacy) {
      return { matchedPrefix: true, sequence: Number(mLegacy[1]) || 0 };
    }
    return { matchedPrefix: false, sequence: 0 };
  }

  const mLegacyAny = base.match(/\/(\d+)\/\d{2,4}(?:-\d{2})?$/);
  if (mLegacyAny) return { matchedPrefix: true, sequence: Number(mLegacyAny[1]) || 0 };
  const mTail = base.match(/[-/](\d+)$/);
  return mTail ? { matchedPrefix: true, sequence: Number(mTail[1]) || 0 } : { matchedPrefix: false, sequence: 0 };
}

/**
 * Scans existing invoices for a specific hotel, series, prefix, and (when auto-reset is enabled) FY
 * to compute the highest already-issued sequence number without interfering with the other series.
 * Note: Includes Cancelled and Superseded invoices so cancelled numbers are NEVER reused!
 */
export function getMaxSequenceForSeries(params: {
  existingInvoices: AnyRec[];
  series: InvoiceNumberSeries;
  settings: InvoiceNumberingSettings;
  hotelId?: string;
  date?: Date;
}): { maxSequence: number; usedNumbers: Set<string>; financialYear: string } {
  const { existingInvoices, series, settings, hotelId } = params;
  const fy = resolveDynamicFinancialYear(
    params.date || new Date(),
    settings.financialYearStartMonth,
    settings.financialYearLabel
  );
  const targetPrefix = series === 'GST' ? settings.gstPrefix : settings.nonGstPrefix;
  const usedNumbers = new Set<string>();
  let maxSequence = 0;

  for (const inv of existingInvoices || []) {
    if (!inv || !inv.invoiceNumber) continue;
    if (hotelId && inv.hotelId && String(inv.hotelId) !== String(hotelId)) continue;
    const numU = String(inv.invoiceNumber).trim().toUpperCase();
    if (!numU || numU.startsWith('CN/') || numU.startsWith('FOLIO/')) continue;
    usedNumbers.add(numU);

    // Filter to matching series OR matching prefix so GST and Non-GST stay 100% independent
    const invSeries = classifyExistingInvoiceSeries(inv);
    const parsed = parseInvoiceSequenceForPrefix(numU, targetPrefix);
    if (!parsed.matchedPrefix) continue;
    if (invSeries && invSeries !== series) continue;

    // If FY auto-reset is ON, only count invoices belonging to this financial year
    if (settings.autoResetOnFinancialYear) {
      const invFy = String(inv.financialYear || '').trim();
      if (invFy) {
        if (invFy !== fy.fyLabel) continue;
      } else {
        const rawDate = String(inv.dateCreated || inv.date || inv.createdAt || '').slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          const [yStr, mStr, dStr] = rawDate.split('-');
          // Noon IST (06:30 UTC) prevents timezone day/month boundary shifts across servers
          const parsedDt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr), 6, 30, 0));
          if (!Number.isNaN(parsedDt.getTime())) {
            const derivedFy = resolveDynamicFinancialYear(
              parsedDt,
              settings.financialYearStartMonth
            ).fyLabel;
            if (derivedFy !== fy.fyLabel) continue;
          }
        }
      }
    }

    if (parsed.sequence > maxSequence && parsed.sequence < 100000000) {
      maxSequence = parsed.sequence;
    }
  }

  return { maxSequence, usedNumbers, financialYear: fy.fyLabel };
}

/**
 * Pure synchronous fallback allocator (used by client preview/offline fallback or unit tests).
 * Strictly separates GST and Non-GST series, skips any used/cancelled number, and enforces <= 16 chars.
 */
export function allocateDynamicInvoiceNumberLocal(params: {
  existingInvoices: AnyRec[];
  series: InvoiceNumberSeries;
  settings: InvoiceNumberingSettings;
  hotelId?: string;
  date?: Date;
  suffix?: string;
}): { invoiceNumber: string; sequence: number; financialYear: string; series: InvoiceNumberSeries } {
  const { existingInvoices, series, settings, hotelId, date, suffix } = params;
  const startNum = series === 'GST' ? settings.gstStartingNumber : settings.nonGstStartingNumber;
  const { maxSequence, usedNumbers, financialYear } = getMaxSequenceForSeries({
    existingInvoices,
    series,
    settings,
    hotelId,
    date,
  });

  let seq = Math.max(startNum, maxSequence + 1);
  for (let guard = 0; guard < 1000; guard++) {
    const formatted = formatDynamicInvoiceNumber({
      series,
      sequence: seq,
      settings,
      date,
      suffix,
    });
    if (!usedNumbers.has(formatted.invoiceNumber.toUpperCase())) {
      return {
        invoiceNumber: formatted.invoiceNumber,
        sequence: seq,
        financialYear,
        series,
      };
    }
    seq += 1;
  }

  const fallback = formatDynamicInvoiceNumber({ series, sequence: seq, settings, date, suffix });
  return {
    invoiceNumber: fallback.invoiceNumber,
    sequence: seq,
    financialYear,
    series,
  };
}

/**
 * Authoritative backend atomic invoice number allocation via POST /api/invoices/allocate.
 * - Reprints / already-numbered finalized invoices ALWAYS preserve their existing invoiceNumber.
 * - Drafts (isFinalizing === false) NEVER consume a sequence number.
 * - Concurrency-safe across simultaneous multi-staff billing via MongoDB invoice_counters + unique invoice_registry.
 */
export async function requestAtomicInvoiceNumber(params: {
  existingInvoiceNumber?: string | null;
  isFinalizing: boolean;
  series: InvoiceNumberSeries;
  hotelId?: string | null;
  invoiceId?: string | null;
  bookingId?: string | null;
  suffix?: string;
  exemptionReason?: string;
  date?: Date;
  settings?: InvoiceNumberingSettings;
  existingInvoices?: AnyRec[];
}): Promise<{ invoiceNumber: string; sequence?: number; financialYear?: string; series: InvoiceNumberSeries }> {
  const existing = String(params.existingInvoiceNumber || '').trim();
  if (existing && !existing.toUpperCase().startsWith('FOLIO/')) {
    return { invoiceNumber: existing, series: params.series };
  }
  if (!params.isFinalizing) {
    return { invoiceNumber: '', series: params.series };
  }

  if (typeof fetch === 'function') {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (typeof window !== 'undefined') {
        const token =
          window.sessionStorage?.getItem('pms_session_token') ||
          window.sessionStorage?.getItem('pms_auth_token') ||
          window.localStorage?.getItem('pms_auth_token');
        const role = window.sessionStorage?.getItem('pms_role') || '';
        if (token) {
          headers.Authorization = `Bearer ${token}`;
          headers['x-session-token'] = token;
        }
        if (role) headers['x-user-role'] = role;
        if (params.hotelId) {
          headers['x-hotel-id'] = String(params.hotelId);
          headers['x-target-hotel-id'] = String(params.hotelId);
        }
      }

      const res = await fetch('/api/invoices/allocate', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          hotelId: params.hotelId || undefined,
          series: params.series,
          invoiceId: params.invoiceId || undefined,
          bookingId: params.bookingId || undefined,
          suffix: params.suffix || undefined,
          exemptionReason: params.exemptionReason || undefined,
          invoiceDate: params.date ? params.date.toISOString() : undefined,
        }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.success && typeof json.invoiceNumber === 'string' && json.invoiceNumber.trim()) {
          return {
            invoiceNumber: json.invoiceNumber.trim(),
            sequence: Number(json.sequence) || undefined,
            financialYear: String(json.financialYear || '') || undefined,
            series: params.series,
          };
        }
      }
    } catch {
      // Offline / unreachable: fall back to deterministic local series allocator
    }
  }

  const local = allocateDynamicInvoiceNumberLocal({
    existingInvoices: params.existingInvoices || [],
    series: params.series,
    settings: params.settings || DEFAULT_INVOICE_NUMBERING_SETTINGS,
    hotelId: params.hotelId || undefined,
    date: params.date,
    suffix: params.suffix,
  });
  return local;
}
