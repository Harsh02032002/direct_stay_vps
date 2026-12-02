/**
 * DirectStay — High-level billing API used by EVERY screen (Web /admin hub, legacy screens, Mobile).
 * buildStayBill()     => one call: collect folio + calculate bill
 * buildInvoiceRecord()=> legacy `Invoice` shaped object (saved to DB) from a BillResult
 * toInvoicePrintData()/toGrcPrintData() => data for the PDF-replica print templates
 */
import {
  BillCharge,
  BillChargeKind,
  BillPayment,
  BillResult,
  BillSettings,
  calculateBill,
  formatDateLabel,
  formatGrcNumber,
  formatInvoiceNumber,
  nextInvoiceSequence,
  normalizeBillSettings,
  r2,
} from './billCalculator';
import { collectStayCharges, CollectStayInput, CollectStayResult, stayNights } from './folioCollector';
import { GrcPrintData, InvoicePrintData, PrintHotel } from './printTemplates';
import {
  allocateDynamicInvoiceNumberLocal,
  DEFAULT_INVOICE_NUMBERING_SETTINGS,
  InvoiceNumberSeries,
  normalizeInvoiceNumberingSettings,
  requestAtomicInvoiceNumber,
  resolveLegalInvoiceSeries,
} from './invoiceNumbering';
export {
  allocateDynamicInvoiceNumberLocal,
  requestAtomicInvoiceNumber,
  resolveLegalInvoiceSeries,
};

type AnyRec = Record<string, any>;

export interface StayBill {
  folio: CollectStayResult;
  bill: BillResult;
  settings: BillSettings;
}

export function buildStayBill(input: Omit<CollectStayInput, 'settings'> & { settings?: BillSettings; hotelSettings?: AnyRec | null; taxSettings?: AnyRec | null }): StayBill {
  const baseSettings = input.settings || normalizeBillSettings(input.taxSettings, input.hotelSettings);
  const recordInclusive =
    (input.checkin as AnyRec)?.roomRateIncludesGst !== undefined
      ? Boolean((input.checkin as AnyRec).roomRateIncludesGst)
      : (input.booking as AnyRec)?.roomRateIncludesGst !== undefined
      ? Boolean((input.booking as AnyRec).roomRateIncludesGst)
      : baseSettings.roomRateIncludesGst;
  const settings: BillSettings =
    recordInclusive === baseSettings.roomRateIncludesGst
      ? baseSettings
      : { ...baseSettings, roomRateIncludesGst: recordInclusive };
  const folio = collectStayCharges({ ...input, settings });
  const bill = calculateBill({
    charges: folio.charges,
    payments: folio.payments,
    discount: folio.discount,
    gstEnabled: folio.gstEnabled,
    settings,
  });
  return { folio, bill, settings };
}

/**
 * Allocates the next invoice number for a hotel using independent dynamic GST vs Non-GST series:
 *   - GST series:     e.g. GST-0001, GST-0002, ...
 *   - Non-GST series: e.g. BOS-0001, BOS-0002, ...
 * Generating a GST invoice never increments the Non-GST counter, and vice versa.
 */
export function allocateInvoiceNumber(
  existingInvoices: AnyRec[],
  settings: BillSettings,
  date = new Date(),
  opts?: {
    series?: InvoiceNumberSeries;
    gstEnabled?: boolean;
    isWithoutGst?: boolean;
    hotelId?: string;
    suffix?: string;
  }
): { invoiceNumber: string; sequence: number; financialYear: string; series: InvoiceNumberSeries } {
  const resolvedSeries: InvoiceNumberSeries =
    opts?.series ||
    (opts?.isWithoutGst === true || opts?.gstEnabled === false ? 'NON_GST' : 'GST');
  const numberingSettings =
    settings?.invoiceNumbering || normalizeInvoiceNumberingSettings(settings) || DEFAULT_INVOICE_NUMBERING_SETTINGS;

  return allocateDynamicInvoiceNumberLocal({
    existingInvoices,
    series: resolvedSeries,
    settings: numberingSettings,
    hotelId: opts?.hotelId,
    date,
    suffix: opts?.suffix,
  });
}

export function allocateGrcNumber(existingGrcNumbers: Array<string | undefined>, settings: BillSettings, date = new Date()): string {
  const seq = nextInvoiceSequence(existingGrcNumbers, settings.nextGrcSequence);
  return formatGrcNumber(settings.grcPrefix, seq, date);
}

/**
 * Authoritative backend-controlled atomic GRC allocation via POST /api/grc/allocate.
 * - If the stay already has a persisted GRC, returns it unchanged (never silently renumbers).
 * - Never fabricates independent client-side sequence numbers; if offline, returns '' so
 *   backend /api/db/sync allocates atomically on persistence.
 */
export async function requestAtomicGrcNumber(params: {
  existingGrc?: string | null;
  checkinId?: string | null;
  bookingId?: string | null;
  settings: BillSettings;
  financialYear?: string;
}): Promise<string> {
  const existing = String(params.existingGrc || '').trim();
  if (existing) return existing;

  if (typeof fetch === 'function') {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (typeof window !== 'undefined') {
        const token =
          window.sessionStorage?.getItem('pms_auth_token') ||
          window.localStorage?.getItem('pms_auth_token');
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch('/api/grc/allocate', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          checkinId: params.checkinId || undefined,
          bookingId: params.bookingId || undefined,
          prefix: params.settings.grcPrefix,
          financialYear: params.financialYear || undefined,
        }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.success && typeof json.grcNumber === 'string' && json.grcNumber.trim()) {
          return json.grcNumber.trim();
        }
      }
    } catch {
      // Offline / unreachable: leave empty so backend /api/db/sync assigns atomically
    }
  }
  return '';
}

/** Converts a BillResult into the persisted legacy `Invoice` record shape (all fields consistent). */
export function buildInvoiceRecord(params: {
  id: string;
  invoiceNumber: string;
  hotelId?: string;
  bookingId: string;
  checkInId?: string;
  guestName: string;
  guestMobile?: string;
  guestAddress?: string;
  companyName?: string;
  guestGstNumber?: string;
  roomNumbers: string[];
  checkInDate: string;
  checkOutDate: string;
  nights: number;
  bill: BillResult;
  paymentMethod?: string;
  isSeparateInvoice?: boolean;
  parentInvoiceId?: string;
  invoiceScope?: InvoiceScopeType;
  dateCreated?: string;
  invoiceStatus?: string;
  isSuperseded?: boolean;
  supersededByInvoiceId?: string;
  supersededByInvoiceNumber?: string;
  supersededAt?: string;
  extra?: AnyRec;
}): AnyRec {
  const b = params.bill;
  const today = params.dateCreated || new Date().toISOString().slice(0, 10);
  return {
    id: params.id,
    invoiceNumber: params.invoiceNumber,
    hotelId: params.hotelId,
    bookingId: params.bookingId,
    checkInId: params.checkInId,
    guestName: params.guestName,
    guestMobile: params.guestMobile || '',
    mobile: params.guestMobile || '',
    guestAddress: params.guestAddress || '',
    companyName: params.companyName || '',
    guestGstNumber: b.isGstInvoice ? params.guestGstNumber || '' : '',
    gstNumber: b.isGstInvoice ? params.guestGstNumber || '' : '',
    roomNumber: params.roomNumbers.join(', '),
    roomNumbers: params.roomNumbers,
    checkInDate: params.checkInDate,
    checkOutDate: params.checkOutDate,
    nights: params.nights,
    roomCharges: b.legacy.roomCharges,
    extraBedCharges: b.legacy.extraBedCharges,
    extraPersonCharges: b.legacy.extraPersonCharges,
    earlyCheckInCharges: b.legacy.earlyCheckInCharges,
    lateCheckOutCharges: b.legacy.lateCheckOutCharges,
    foodCharges: b.legacy.foodCharges,
    waterCharges: b.legacy.waterCharges,
    laundryCharges: b.legacy.laundryCharges,
    serviceCharges: b.legacy.serviceCharges,
    otherCharges: b.legacy.otherCharges + b.legacy.fineCharges,
    fineCharges: b.legacy.fineCharges,
    extraChargesTotal: 0,
    subtotal: b.subtotal,
    discount: b.discount,
    taxableAmount: b.taxableAmount,
    gstRate: b.headlineGstRate,
    gst: b.totalTax,
    cgst: b.cgst,
    sgst: b.sgst,
    taxAmount: b.totalTax,
    taxRows: b.taxRows,
    isWithoutGst: !b.isGstInvoice,
    invoiceType: b.isGstInvoice ? 'Tax Invoice' : 'Bill of Supply',
    invoiceSeries: b.isGstInvoice ? 'GST' : 'NON_GST',
    finalAmount: b.grandTotal,
    totalAmount: b.grandTotal,
    advancePaid: b.receipts,
    paidAmount: b.receipts,
    amountPaid: b.receipts,
    pendingAmount: b.balance,
    outstandingAmount: b.balance,
    refundDue: b.refundDue,
    isPaid: b.paymentStatus === 'Paid',
    paymentStatus: b.paymentStatus,
    invoiceStatus: params.invoiceStatus || 'Finalized',
    paymentMethod: params.paymentMethod || 'Cash',
    isSeparateInvoice: Boolean(params.isSeparateInvoice),
    parentInvoiceId: params.parentInvoiceId,
    invoiceScope: params.invoiceScope || 'Booking + Other Services',
    isSuperseded: Boolean(params.isSuperseded),
    supersededByInvoiceId: params.supersededByInvoiceId,
    supersededByInvoiceNumber: params.supersededByInvoiceNumber,
    supersededAt: params.supersededAt,
    ledgerLines: b.lines,
    paymentHistory: Array.isArray(b.paymentItems)
      ? b.paymentItems.map((p, idx) => ({
          id: String(p.id || `pay-${idx}`),
          amount: p.amount,
          paymentMethod: String(p.method || 'Cash'),
          date: String(p.date || today).slice(0, 10),
          referenceNo: p.reference || undefined,
          notes: p.note || undefined,
        }))
      : undefined,
    amountInWords: b.amountInWords,
    billEngine: 'v2',
    dateCreated: today,
    date: today,
    ...(params.extra || {}),
  };
}

export function hotelToPrintHotel(h: AnyRec | null | undefined): PrintHotel {
  const x = h || {};
  return {
    name: String(x.name || x.hotelName || 'Hotel'),
    address: String(x.address || x.hotelAddress || ''),
    phone: String(x.phoneNumber || x.phone || x.hotelPhone || ''),
    email: String(x.emailAddress || x.email || x.hotelEmail || ''),
    website: String(x.website && typeof x.website === 'string' ? x.website : ''),
    gstNumber: String(x.gstNumber || x.gstin || x.hotelGst || ''),
    panNumber: String(x.panNumber || ''),
    logoUrl: String(x.logoUrl || ''),
  };
}

const fmtDateTime = (date?: string, time?: string): string => {
  const d = formatDateLabel(date);
  const t = String(time || '').replace(/^\d{4}-\d{2}-\d{2},?\s*/, '').trim();
  return [d, t].filter(Boolean).join(' ');
};

/**
 * Formats an ISO timestamp (or Date) into IST 12-hour display time (e.g. "10:36 PM").
 */
export function formatIstTime12h(raw?: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    return dt
      .toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      })
      .toUpperCase();
  } catch {
    return dt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
  }
}

function isoDateInIst(raw?: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return s.slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(dt);
  } catch {
    return dt.toISOString().slice(0, 10);
  }
}

function extractTimeComponent(raw?: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/^\d{4}-\d{2}-\d{2}\s+(.+)$/);
  if (m && /\d{1,2}:\d{2}/.test(m[1])) return m[1].trim();
  return '';
}

/**
 * Returns true for persisted, immutable historical invoice records (Finalized, Superseded, Credit Note)
 * whose dates, checkout time, and duration must NEVER be recomputed from a live/reopened booking.
 */
export function isHistoricalInvoiceSnapshot(inv?: AnyRec | null): boolean {
  if (!inv) return false;
  const idStr = String(inv.id || '').trim();
  if (!idStr || idStr.startsWith('FOLIO-')) return false;
  const statusL = String(inv.invoiceStatus || '').toLowerCase().trim();
  const typeL = String(inv.invoiceType || '').toLowerCase().trim();
  const numU = String(inv.invoiceNumber || '').toUpperCase().trim();
  return Boolean(
    inv.isFinalInvoice === true ||
      statusL === 'finalized' ||
      inv.isSuperseded === true ||
      statusL === 'superseded' ||
      inv.isCreditNote === true ||
      typeL === 'credit note' ||
      numU.startsWith('CN/')
  );
}

/**
 * Returns true when an invoice is a standalone/split food-only invoice (roomCharges <= 0).
 * Ensures a finalized food-only invoice (e.g. INV/2/2026-27-F) never hijacks or suppresses
 * the active room folio after Undo Checkout.
 */
export function isSeparateFoodOnlyInvoiceRecord(inv?: AnyRec | null): boolean {
  if (!inv) return false;
  const rawScope = String(inv.rawInvoiceScope || inv.invoiceScope || '').toLowerCase().trim();
  const numU = String(inv.invoiceNumber || '').toUpperCase().trim();
  const isFoodFlag =
    rawScope === 'food_only' ||
    numU.endsWith('-F') ||
    (Boolean(inv.isSeparateInvoice) &&
      (resolveInvoiceScope(inv) === 'Only Other Services' || Number(inv.foodCharges || 0) > 0));
  return isFoodFlag && Number(inv.roomCharges || 0) <= 0;
}

export interface ResolvedInvoiceSnapshotSchedule {
  isHistoricalSnapshot: boolean;
  checkInDate: string;
  checkOutDate: string;
  checkInTime: string;
  checkOutTime: string;
  plannedCheckOutDate?: string;
  durationInfo: StayDurationInfo;
  stayHours?: number | string;
}

/**
 * Resolves check-in/check-out dates, timestamps, and stay duration consistently across Preview, Print & PDF.
 * - For immutable historical invoices (Finalized / Superseded / Credit Note): strictly preserves the
 *   invoice's own snapshotted dates, nights, and checkout time — NEVER mutating them from a currently
 *   reopened booking (e.g. after Undo Checkout) and NEVER fabricating "11:00 AM" from a reopened stay!
 * - For live unfinalized folios (`FOLIO-*`): reflects live booking/check-in dates and schedule.
 */
export function resolveInvoiceSnapshotSchedule(params: {
  invoice?: AnyRec | null;
  checkin?: AnyRec | null;
  booking?: AnyRec | null;
  folio?: Partial<CollectStayResult> | null;
  isFoodOnlyInvoice?: boolean;
}): ResolvedInvoiceSnapshotSchedule {
  const inv = params.invoice || {};
  const c = params.checkin || {};
  const b = params.booking || {};
  const f = params.folio || {};

  const isHistoricalSnapshot = isHistoricalInvoiceSnapshot(inv);
  const invCheckInDate = String(inv.checkInDate || inv.checkInDateTime || '').slice(0, 10);
  const invCheckOutDate = String(inv.checkOutDate || inv.checkOutDateTime || '').slice(0, 10);

  const checkInDate = isHistoricalSnapshot
    ? invCheckInDate || String(f.checkInDate || c.checkInDate || b.checkInDate || '').slice(0, 10)
    : String(f.checkInDate || invCheckInDate || c.checkInDate || b.checkInDate || '').slice(0, 10);
  const checkOutDate = isHistoricalSnapshot
    ? invCheckOutDate || String(f.checkOutDate || c.checkOutDate || b.checkOutDate || '').slice(0, 10)
    : String(f.checkOutDate || invCheckOutDate || c.checkOutDate || b.checkOutDate || '').slice(0, 10);

  const invCheckInTime = String(
    inv.arrivalTime || inv.checkInTime || extractTimeComponent(inv.checkInDateTime) || ''
  ).trim();
  const liveCheckInTime = String(c.arrivalTime || c.checkInTime || b.checkInTime || '').trim();
  const sameCheckInDate =
    !checkInDate || !c.checkInDate || String(c.checkInDate).slice(0, 10) === checkInDate;
  const checkInTime =
    invCheckInTime || (!isHistoricalSnapshot || sameCheckInDate ? liveCheckInTime : '');

  const invCheckOutTime = String(
    inv.departureTime ||
      inv.checkOutTime ||
      extractTimeComponent(inv.checkOutDateTime) ||
      formatIstTime12h(inv.checkedOutDateTime) ||
      ''
  ).trim();

  const liveActualCheckoutIso = String(c.checkedOutDateTime || '').trim();
  const liveActualCheckoutMatchesDate = Boolean(
    liveActualCheckoutIso && (!checkOutDate || isoDateInIst(liveActualCheckoutIso) === checkOutDate)
  );
  const liveScheduledCheckOutTime = String(c.departureTime || c.checkOutTime || b.checkOutTime || '').trim();

  // For immutable historical invoices: NEVER fall back to the live reopened booking's scheduled departureTime (e.g. 11:00 AM)!
  const checkOutTime = isHistoricalSnapshot
    ? invCheckOutTime || (liveActualCheckoutMatchesDate ? formatIstTime12h(liveActualCheckoutIso) : '')
    : invCheckOutTime ||
      (liveActualCheckoutIso ? formatIstTime12h(liveActualCheckoutIso) : liveScheduledCheckOutTime);

  const liveIsStillCheckedOut = Boolean(c.checkedOutDateTime);
  const plannedCheckOutDate = String(
    inv.plannedCheckOutDate ||
      (!isHistoricalSnapshot || liveIsStillCheckedOut
        ? c.plannedCheckOutDate ||
          b.plannedCheckOutDate ||
          c.checkoutUndoSnapshot?.guest?.checkOutDate ||
          c.checkoutUndoSnapshot?.booking?.checkOutDate ||
          ''
        : '')
  ).slice(0, 10);

  const billableNights = isHistoricalSnapshot
    ? Number(inv.nights) > 0
      ? Number(inv.nights)
      : stayNights(checkInDate, checkOutDate)
    : Number(inv.nights) > 0
    ? Number(inv.nights)
    : Number(f.nights) > 0
    ? Number(f.nights)
    : stayNights(checkInDate, checkOutDate);

  const isHourlyStay = isHistoricalSnapshot
    ? Boolean(inv.isHourlyStay)
    : Boolean(inv.isHourlyStay || c.isHourlyStay || b.isHourlyStay);
  const stayHours = isHistoricalSnapshot
    ? inv.stayHours
    : inv.stayHours || c.stayHours || b.stayHours;

  const durationInfo = resolveStayDurationInfo({
    checkInDate,
    checkOutDate,
    plannedCheckOutDate: plannedCheckOutDate || undefined,
    billableNights,
    isHourlyStay,
    stayHours,
    isFoodOnlyInvoice: Boolean(params.isFoodOnlyInvoice || isSeparateFoodOnlyInvoiceRecord(inv)),
  });

  return {
    isHistoricalSnapshot,
    checkInDate,
    checkOutDate,
    checkInTime,
    checkOutTime,
    plannedCheckOutDate: durationInfo.plannedCheckOutDate,
    durationInfo,
    stayHours,
  };
}

export interface StayDurationInfo {
  calendarNights: number;
  billableNights: number;
  plannedNights?: number;
  plannedCheckOutDate?: string;
  isExplicitHourly: boolean;
  isEarlyCheckOut: boolean;
  durationLabel: string;
  policyNote?: string;
}

function diffIsoDays(startIso?: string, endIso?: string): number | null {
  const s = String(startIso || '').slice(0, 10);
  const e = String(endIso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return null;
  const a = new Date(`${s}T00:00:00`).getTime();
  const b = new Date(`${e}T00:00:00`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

/**
 * Authoritative stay-duration & early-checkout resolver shared by Preview, Print, PDF, and Checkout.
 * - Clearly distinguishes ACTUAL stay duration (checkInDate -> actual checkOutDate) from BILLABLE nights.
 * - Never misclassifies an early same-day checkout of a multi-night stay as "1 Day-Use".
 */
export function resolveStayDurationInfo(params: {
  checkInDate?: string;
  checkOutDate?: string;
  plannedCheckOutDate?: string;
  billableNights?: number;
  isHourlyStay?: boolean;
  stayHours?: number | string;
  isFoodOnlyInvoice?: boolean;
}): StayDurationInfo {
  const inIso = String(params.checkInDate || '').slice(0, 10);
  const outIso = String(params.checkOutDate || '').slice(0, 10);
  const plannedIso = String(params.plannedCheckOutDate || '').slice(0, 10);
  const rawDiff = diffIsoDays(inIso, outIso);
  const calendarNights = rawDiff !== null ? Math.max(0, rawDiff) : Math.max(1, Number(params.billableNights) || 1);
  const billableNights = Math.max(
    1,
    Math.floor(Number(params.billableNights) || (calendarNights > 0 ? calendarNights : 1))
  );
  const plannedDiff = plannedIso ? diffIsoDays(inIso, plannedIso) : null;
  const plannedNights = plannedDiff !== null && plannedDiff > 0 ? plannedDiff : undefined;
  const isPlannedEarlier = Boolean(plannedIso && outIso && outIso < plannedIso);
  const isEarlyCheckOut = Boolean(
    isPlannedEarlier || (rawDiff !== null && calendarNights < billableNights)
  );
  const isExplicitHourly = Boolean(
    params.isHourlyStay && !isEarlyCheckOut && billableNights <= 1
  );

  let durationLabel: string;
  let policyNote: string | undefined;

  if (isExplicitHourly) {
    durationLabel = params.stayHours ? `${params.stayHours} Hours (Day-Use)` : '1 Day-Use';
  } else if (isEarlyCheckOut) {
    const actualTxt =
      calendarNights === 0
        ? 'Same-Day Early Check-Out'
        : `${calendarNights} Night${calendarNights > 1 ? 's' : ''} Stayed (Early Check-Out)`;
    if (params.isFoodOnlyInvoice) {
      durationLabel = `${actualTxt} • ${billableNights}-Night Stay`;
    } else if (calendarNights < billableNights) {
      durationLabel = `${actualTxt} • ${billableNights} Billable Night${billableNights > 1 ? 's' : ''}`;
      const plannedPart = plannedIso ? ` (originally booked until ${formatDateLabel(plannedIso)})` : '';
      policyNote = `Early Check-Out on ${formatDateLabel(outIso)}${plannedPart}. ${billableNights} booked night${billableNights > 1 ? 's' : ''} billed per hotel check-out policy.`;
    } else {
      durationLabel = `${billableNights} Night${billableNights > 1 ? 's' : ''} (Early Check-Out${plannedNights ? `; Orig. ${plannedNights}N` : ''})`;
    }
  } else if (rawDiff === 0 && billableNights === 1) {
    durationLabel = params.stayHours ? `${params.stayHours} Hours (Day-Use)` : '1 Night (Same-Day Check-Out)';
  } else {
    durationLabel = `${billableNights} Night${billableNights > 1 ? 's' : ''}`;
  }

  return {
    calendarNights,
    billableNights,
    plannedNights,
    plannedCheckOutDate: isPlannedEarlier ? plannedIso : undefined,
    isExplicitHourly,
    isEarlyCheckOut,
    durationLabel,
    policyNote,
  };
}

export function toInvoicePrintData(params: {
  hotel: AnyRec | null | undefined;
  invoiceNumber: string;
  invoiceDate?: string;
  invoice?: AnyRec | null;
  booking?: AnyRec | null;
  checkin?: AnyRec | null;
  folio: CollectStayResult;
  bill: BillResult;
  roomType?: string;
  isFoodOnlyInvoice?: boolean;
}): InvoicePrintData {
  const inv = params.invoice || {};
  const b = params.booking || {};
  const c = params.checkin || {};
  const addr = [c.address || b.address || inv.guestAddress, [c.city || b.city, c.state || b.state].filter(Boolean).join(', '), c.pincode || b.pincode].filter(Boolean).join('\n');
  const roomType = params.roomType || c.roomType || b.roomType || b.requirements?.[0]?.categoryName || '';
  const pax =
    (Number(c.adults || b.adults || 0) + Number(c.children || b.children || 0)) ||
    Number(b.numGuests || 0) ||
    1;
  const comingFrom = String(inv.comingFrom || c.comingFrom || b.comingFrom || '').trim();
  const goingTo = String(inv.goingTo || c.goingTo || b.goingTo || '').trim();
  const tourNo = String(
    inv.tourNo || c.tourNo || b.tourNo || inv.voucherNumber || c.voucherNumber || b.voucherNumber || ''
  ).trim();
  const rawScope = String(inv.rawInvoiceScope || inv.invoiceScope || '').toLowerCase();
  const isExplicitCombined = Boolean(
    rawScope === 'all' ||
      rawScope === 'booking + other services' ||
      String(params.invoiceNumber || '').includes(' + ') ||
      Number(inv.roomCharges || 0) > 0
  );
  const isFoodOnly = Boolean(
    params.isFoodOnlyInvoice ||
      (!isExplicitCombined &&
        (rawScope === 'food_only' ||
          String(params.invoiceNumber || '').toUpperCase().endsWith('-F')))
  );
  const schedule = resolveInvoiceSnapshotSchedule({
    invoice: inv,
    checkin: c,
    booking: b,
    folio: params.folio,
    isFoodOnlyInvoice: isFoodOnly,
  });
  const durationInfo = schedule.durationInfo;

  const isNonGstPrint = Boolean(
    !params.bill.isGstInvoice ||
      inv.isWithoutGst === true ||
      inv.invoiceSeries === 'NON_GST' ||
      String(inv.invoiceType || '').toLowerCase().trim() === 'bill of supply'
  );
  const rawPrintHotel = hotelToPrintHotel(params.hotel);
  const effectivePrintHotel = isNonGstPrint
    ? { ...rawPrintHotel, gstNumber: undefined }
    : rawPrintHotel;

  return {
    hotel: effectivePrintHotel,
    invoiceNumber: params.invoiceNumber,
    invoiceDate: formatDateLabel(params.invoiceDate || new Date().toISOString().slice(0, 10)),
    reservationNo: String(b.bookingNo || b.id || c.bookingId || c.id || ''),
    guestName: String(c.guestName || b.guestName || b.customerName || inv.guestName || inv.customerName || 'Guest'),
    guestMobile: String(c.mobile || c.phone || b.mobile || inv.guestMobile || inv.mobile || ''),
    guestEmail: String(inv.guestEmail || inv.email || c.emailAddress || c.email || b.emailAddress || b.email || b.guestEmail || ''),
    guestAddress: addr,
    guestCity: String(c.city || b.city || ''),
    guestState: String(c.state || b.state || ''),
    guestNationality: String(inv.nationality || c.nationality || b.nationality || '').trim() || undefined,
    placeOfSupply: String(c.state || b.state || (params.hotel as AnyRec)?.state || ''),
    companyName: String(inv.companyName || c.companyName || b.companyName || ''),
    companyGstin: isNonGstPrint
      ? ''
      : String(inv.guestGstNumber || inv.gstNumber || c.gstNumber || b.companyGst || b.gstNumber || ''),
    comingFrom: comingFrom || undefined,
    goingTo: goingTo || undefined,
    tourNo: tourNo || undefined,
    roomLabel: `${params.folio.roomNumbers.join(', ')}${roomType ? ` (${roomType})` : ''}`,
    roomNumber: params.folio.roomNumbers.join(', '),
    roomType: roomType || undefined,
    pax,
    adults: c.adults ?? b.adults,
    children: c.children ?? b.children,
    bookingSource: String(inv.bookingSource || c.bookingSource || b.bookingSource || b.source || 'Walkin'),
    checkIn: fmtDateTime(schedule.checkInDate, schedule.checkInTime),
    checkOut: fmtDateTime(schedule.checkOutDate, schedule.checkOutTime),
    nights: durationInfo.billableNights,
    durationLabel: durationInfo.durationLabel,
    isHourlyStay: durationInfo.isExplicitHourly,
    stayHours: schedule.stayHours,
    plannedCheckOutDate: durationInfo.plannedCheckOutDate ? formatDateLabel(durationInfo.plannedCheckOutDate) : undefined,
    isEarlyCheckOut: durationInfo.isEarlyCheckOut,
    earlyCheckOutNote: durationInfo.policyNote,
    invoiceScope: isFoodOnly ? 'food_only' : (rawScope || undefined),
    bill: params.bill,
  };
}

const ddmmyyyy = (raw?: string): string => {
  const s = String(raw || '').slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : s;
};

/**
 * Resolves an unambiguous, booking-accurate Tax label for the Guest Registration Card (GRC),
 * derived from the actual stay/booking tax configuration & hotel settings (never hardcoded).
 */
export function resolveGrcTaxLabel(params: {
  booking?: AnyRec | null;
  checkin?: AnyRec | null;
  settings: BillSettings;
}): string {
  const b = params.booking || {};
  const c = params.checkin || {};
  const s = params.settings;

  // Explicit per-stay / per-booking GST exemption takes priority
  const explicitlyExempt =
    c.isWithoutGst === true ||
    b.isWithoutGst === true ||
    b.gstInvoice === false;

  const rawRate =
    c.gstRate !== undefined && c.gstRate !== null && c.gstRate !== ''
      ? Number(c.gstRate)
      : b.gstRate !== undefined && b.gstRate !== null && b.gstRate !== ''
      ? Number(b.gstRate)
      : b.taxRate !== undefined && b.taxRate !== null && b.taxRate !== ''
      ? Number(b.taxRate)
      : Number(s.roomGstRate || 0);

  const effectiveRate = Number.isFinite(rawRate) ? Math.max(0, r2(rawRate)) : 0;

  if (explicitlyExempt || effectiveRate <= 0) {
    return 'GST Exempt (Non-GST)';
  }

  const isInclusive =
    c.roomRateIncludesGst !== undefined
      ? Boolean(c.roomRateIncludesGst)
      : b.roomRateIncludesGst !== undefined
      ? Boolean(b.roomRateIncludesGst)
      : Boolean(s.roomRateIncludesGst);

  return isInclusive
    ? `GST Inclusive (${effectiveRate}% Incl.)`
    : `GST Extra (+${effectiveRate}% Exclusive)`;
}

export interface ConsistentInvoiceTotals {
  isCreditNote: boolean;
  isSuperseded: boolean;
  isNoGst: boolean;
  subtotal: number;
  discount: number;
  netSubtotal: number;
  taxableAmount: number;
  cgst: number;
  sgst: number;
  totalTax: number;
  grandTotal: number;
  receipts: number;
  balance: number;
  refundDue: number;
  headlineGstRate: number;
  paymentStatus: 'Paid' | 'Partially Paid' | 'Unpaid';
}

/**
 * Authoritative read-time financial normalizer for persisted invoices (including legacy/historical
 * finalized invoices that must remain immutable in DB).
 * - Uses `taxRows` as authoritative taxable/CGST/SGST/tax source when present.
 * - Prefers `totalAmount` over stale legacy `finalAmount` on v2/taxRow invoices.
 * - ALWAYS derives `balance = max(0, grandTotal - receipts)` so stale `pendingAmount` never
 *   produces phantom balances (e.g. Room 301 ₹5 discrepancy).
 */
export function resolveConsistentInvoiceTotals(
  inv: AnyRec | null | undefined,
  fallbackDefaultGstRate = 5
): ConsistentInvoiceTotals {
  const rec = inv || {};
  const isCreditNote = Boolean(
    rec.isCreditNote === true ||
      String(rec.invoiceType || '').toLowerCase().trim() === 'credit note' ||
      String(rec.invoiceNumber || '').toUpperCase().startsWith('CN/')
  );
  const isSuperseded = Boolean(
    rec.isSuperseded === true ||
      String(rec.invoiceStatus || '').toLowerCase().trim() === 'superseded'
  );

  const rawTaxRows: AnyRec[] = Array.isArray(rec.taxRows) ? rec.taxRows : [];
  const hasTaxRows = rawTaxRows.length > 0;
  const rowTaxable = hasTaxRows
    ? r2(rawTaxRows.reduce((s, r) => s + Math.abs(Number(r?.taxable || 0)), 0))
    : 0;
  const rowCgst = hasTaxRows
    ? r2(rawTaxRows.reduce((s, r) => s + Math.abs(Number(r?.cgst || 0)), 0))
    : 0;
  const rowSgst = hasTaxRows
    ? r2(rawTaxRows.reduce((s, r) => s + Math.abs(Number(r?.sgst || 0)), 0))
    : 0;
  const rowTax = hasTaxRows
    ? r2(
        rawTaxRows.reduce(
          (s, r) => s + Math.abs(Number(r?.tax ?? (Number(r?.cgst || 0) + Number(r?.sgst || 0)))),
          0
        )
      )
    : 0;

  const isNoGst = Boolean(
    rec.isWithoutGst === true ||
      (!hasTaxRows &&
        rec.gstRate !== undefined &&
        Number(rec.gstRate) <= 0 &&
        Math.abs(Number(rec.taxAmount ?? rec.gst ?? 0)) <= 0) ||
      (!hasTaxRows &&
        rec.gstRate === undefined &&
        Math.abs(Number(rec.taxAmount ?? rec.gst ?? 0)) <= 0)
  );

  const absSub = r2(Math.abs(Number(rec.subtotal || 0)));
  const discount = r2(Math.abs(Number(rec.discount || 0)));
  const absNetSub = r2(Math.max(0, absSub - discount));

  let absTax = 0;
  let absCgst = 0;
  let absSgst = 0;
  let absTaxable = 0;

  if (!isNoGst) {
    if (hasTaxRows) {
      absTaxable = rowTaxable;
      absTax = rowTax;
      absCgst = rowCgst > 0 ? rowCgst : r2(absTax / 2);
      absSgst = rowSgst > 0 ? rowSgst : r2(absTax - absCgst);
    } else {
      absTax = r2(Math.abs(Number(rec.taxAmount ?? rec.gst ?? 0)));
      const rawCg = Math.abs(Number(rec.cgst ?? 0));
      const rawSg = Math.abs(Number(rec.sgst ?? 0));
      if (rawCg + rawSg > 0 && Math.abs(r2(rawCg + rawSg) - absTax) <= 0.02) {
        absCgst = r2(rawCg);
        absSgst = r2(rawSg);
      } else {
        absCgst = r2(absTax / 2);
        absSgst = r2(absTax - absCgst);
      }
      absTaxable =
        rec.taxableAmount !== undefined
          ? r2(Math.abs(Number(rec.taxableAmount)))
          : absNetSub;
    }
  } else {
    absTaxable = absNetSub;
  }

  // Prefer authoritative v2 `totalAmount` over stale legacy `finalAmount` whenever present
  const hasTotalAmount = rec.totalAmount !== undefined && rec.totalAmount !== null && !Number.isNaN(Number(rec.totalAmount));
  const hasFinalAmount = rec.finalAmount !== undefined && rec.finalAmount !== null && !Number.isNaN(Number(rec.finalAmount));
  let absGrand: number;
  if (hasTotalAmount && (rec.billEngine === 'v2' || hasTaxRows || !hasFinalAmount)) {
    absGrand = r2(Math.abs(Number(rec.totalAmount)));
  } else if (hasFinalAmount) {
    absGrand = r2(Math.abs(Number(rec.finalAmount)));
  } else if (hasTotalAmount) {
    absGrand = r2(Math.abs(Number(rec.totalAmount)));
  } else {
    absGrand = r2(absNetSub + absTax);
  }

  const subtotal = isCreditNote ? -absSub : absSub;
  const netSubtotal = isCreditNote ? -absNetSub : absNetSub;
  const taxableAmount = isCreditNote ? -absTaxable : absTaxable;
  const cgst = isCreditNote ? -absCgst : absCgst;
  const sgst = isCreditNote ? -absSgst : absSgst;
  const totalTax = isCreditNote ? -absTax : absTax;
  const grandTotal = isCreditNote ? -absGrand : absGrand;

  const rawPaid =
    rec.paidAmount !== undefined && rec.paidAmount !== null
      ? Number(rec.paidAmount)
      : rec.advancePaid !== undefined && rec.advancePaid !== null
      ? Number(rec.advancePaid)
      : rec.amountPaid !== undefined && rec.amountPaid !== null
      ? Number(rec.amountPaid)
      : rec.isPaid === true
      ? absGrand
      : 0;
  const receipts = isCreditNote ? 0 : r2(Math.max(0, rawPaid));

  // ALWAYS derive balance = max(0, grandTotal - receipts) so stale pendingAmount never creates phantom dues
  const balance = isCreditNote ? 0 : r2(Math.max(0, grandTotal - receipts));
  const refundDue = isCreditNote ? 0 : r2(Math.max(0, receipts - grandTotal));

  const headlineGstRate = isNoGst
    ? 0
    : Number(rec.gstRate) > 0
    ? Number(rec.gstRate)
    : hasTaxRows && Number(rawTaxRows[0]?.rate) > 0
    ? Number(rawTaxRows[0].rate)
    : absTaxable > 0 && absTax > 0
    ? r2((absTax / absTaxable) * 100)
    : fallbackDefaultGstRate;

  const paymentStatus: 'Paid' | 'Partially Paid' | 'Unpaid' = isCreditNote
    ? 'Paid'
    : grandTotal > 0 && balance <= 0
    ? 'Paid'
    : receipts > 0
    ? 'Partially Paid'
    : grandTotal <= 0
    ? 'Paid'
    : 'Unpaid';

  return {
    isCreditNote,
    isSuperseded,
    isNoGst,
    subtotal,
    discount,
    netSubtotal,
    taxableAmount,
    cgst,
    sgst,
    totalTax,
    grandTotal,
    receipts,
    balance,
    refundDue,
    headlineGstRate,
    paymentStatus,
  };
}

export function toGrcPrintData(params: {
  hotel: AnyRec | null | undefined;
  regNo: string;
  booking?: AnyRec | null;
  checkin?: AnyRec | null;
  roomRate?: number;
  roomType?: string;
  settings: BillSettings;
  terms?: string[];
}): GrcPrintData {
  const b = params.booking || {};
  const c = params.checkin || {};
  const h = params.hotel || {};
  const guests: AnyRec[] = Array.isArray(b.guests) ? b.guests : [];
  const primary = guests[0] || {};
  const time = (t?: string) => String(t || '').replace(/^\d{4}-\d{2}-\d{2},?\s*/, '').trim();
  return {
    hotel: hotelToPrintHotel(h),
    regNo: params.regNo,
    date: ddmmyyyy(c.checkInDate || b.checkInDate || new Date().toISOString().slice(0, 10)),
    guestName: String(c.guestName || b.customerName || b.guestName || ''),
    address: String(c.address || b.address || ''),
    city: String(c.city || b.city || ''),
    state: String(c.state || b.state || ''),
    nationality: String(c.nationality || b.nationality || 'India'),
    mobile: String(c.mobile || c.phone || b.mobile || ''),
    adults: c.adults ?? b.adults ?? 1,
    children: c.children ?? b.children ?? '',
    arrival: [ddmmyyyy(c.checkInDate || b.checkInDate), time(c.arrivalTime || c.checkInTime || b.checkInTime)].filter(Boolean).join(', '),
    departure: [ddmmyyyy(c.checkOutDate || b.checkOutDate), time(c.departureTime || c.checkOutTime || b.checkOutTime)].filter(Boolean).join(', '),
    roomNo: String(c.roomNumber || (Array.isArray(b.roomNumbers) ? b.roomNumbers.join(', ') : b.roomNumber) || ''),
    roomType: String(params.roomType || c.roomType || b.roomType || b.requirements?.[0]?.categoryName || ''),
    roomCharge: params.roomRate ?? c.roomRate ?? c.rate ?? c.tariff ?? b.roomRate ?? b.rate ?? b.tariff ?? b.bookingAmount ?? b.requirements?.[0]?.unitPrice ?? '',
    planName: String(c.mealPlan || b.requirements?.[0]?.planName || 'EP'),
    taxMode: resolveGrcTaxLabel({ booking: b, checkin: c, settings: params.settings }),
    bookingNo: String(b.bookingNo || b.id || c.bookingId || c.id || c.bookingNo || '').replace(/^#/, ''),
    company: String(c.companyName || b.companyName || 'Walk-in'),
    comingFrom: String(c.comingFrom || b.comingFrom || '').trim() || undefined,
    goingTo: String(c.goingTo || b.goingTo || '').trim() || undefined,
    tourNo: String(c.tourNo || b.tourNo || '').trim() || undefined,
    voucherNo: String(c.tourNo || b.tourNo || c.voucherNumber || b.voucherNumber || b.sourceBookingId || ''),
    guestIdType: String(c.idType || c.idProofType || primary.documentType || primary.idType || b.idType || b.idProofType || (c.aadhaarNumber || b.aadhaarNumber ? 'Aadhaar Card' : '') || (c.passportNumber || b.passportNumber ? 'Passport' : '') || 'Government ID'),
    guestIdNumber: String(c.idNumber || c.idProofNumber || c.aadhaarNumber || c.passportNumber || primary.documentNumber || primary.idNumber || b.aadhaarNumber || b.idNumber || b.idProofNumber || b.passportNumber || b.documentNumber || ''),
    checkInTime: String(h.checkInTime || '12pm noon'),
    checkOutTime: String(h.checkOutTime || '11am'),
    terms: params.terms,
  };
}

export type InvoiceScopeType = 'Only Booking' | 'Only Other Services' | 'Booking + Other Services';

export const ROOM_ONLY_CHARGE_KINDS: BillChargeKind[] = [
  'room',
  'extra_bed',
  'extra_person',
  'early_checkin',
  'late_checkout',
];

/** Returns true only for active, revenue-bearing invoices (excludes Superseded, Cancelled, and Credit Note records). */
export function isActiveInvoice(inv: AnyRec | null | undefined): boolean {
  if (!inv) return false;
  if (inv.isSuperseded === true) return false;
  if (inv.isCreditNote === true || String(inv.invoiceType || '').toLowerCase().trim() === 'credit note') return false;
  const st = String(inv.invoiceStatus || '').toLowerCase().trim();
  if (st === 'superseded' || st === 'cancelled' || st === 'void') return false;
  const paySt = String(inv.paymentStatus || '').toLowerCase().trim();
  if (paySt === 'cancelled') return false;
  return true;
}

/**
 * Returns true when an invoice record is a provisional in-house folio (NOT a finalized legal tax invoice):
 * either a synthetic `FOLIO-*` row or a non-finalized check-in folio (`invoiceNumber` starting with `FOLIO/`).
 * Finalized invoices (`isFinalInvoice === true` or `invoiceStatus === 'Finalized'`) always return false.
 */
export function isProvisionalFolioInvoice(inv: AnyRec | null | undefined): boolean {
  if (!inv) return false;
  if (String(inv.id || '').startsWith('FOLIO-')) return true;
  if (inv.isFinalInvoice === true || String(inv.invoiceStatus || '').toLowerCase().trim() === 'finalized') {
    return false;
  }
  return String(inv.invoiceNumber || '').trim().toUpperCase().startsWith('FOLIO/');
}

/** Infers the charge scope of an existing saved invoice record (backward-compatible with legacy records). */
export function resolveInvoiceScope(inv: AnyRec | null | undefined): InvoiceScopeType {
  if (!inv) return 'Booking + Other Services';
  if (
    inv.invoiceScope === 'Only Booking' ||
    inv.invoiceScope === 'Only Other Services' ||
    inv.invoiceScope === 'Booking + Other Services'
  ) {
    return inv.invoiceScope;
  }
  const rm =
    r2(inv.roomCharges) +
    r2(inv.extraBedCharges) +
    r2(inv.extraPersonCharges) +
    r2(inv.earlyCheckInCharges) +
    r2(inv.lateCheckOutCharges);
  const srv =
    r2(inv.otherServicesCharges) ||
    r2(inv.foodCharges) +
      r2(inv.waterCharges) +
      r2(inv.laundryCharges) +
      r2(inv.serviceCharges) +
      r2(inv.otherCharges);
  if (rm > 0 && srv <= 0) return 'Only Booking';
  if (srv > 0 && rm <= 0) return 'Only Other Services';
  return 'Booking + Other Services';
}

/** Returns true if two invoice scopes bill overlapping charge buckets on the same stay. */
export function scopesOverlap(a: InvoiceScopeType, b: InvoiceScopeType): boolean {
  if (a === 'Booking + Other Services' || b === 'Booking + Other Services') return true;
  return a === b;
}

function deductAllocatedFromPayments(payments: BillPayment[], alreadyAllocated: number): BillPayment[] {
  let toDeduct = Math.max(0, r2(alreadyAllocated));
  const out: BillPayment[] = [];
  for (const p of payments) {
    const amt = r2(p.amount);
    if (amt <= 0) {
      out.push(p);
      continue;
    }
    if (toDeduct >= amt) {
      toDeduct = r2(toDeduct - amt);
      continue;
    }
    if (toDeduct > 0) {
      out.push({ ...p, amount: r2(amt - toDeduct) });
      toDeduct = 0;
    } else {
      out.push(p);
    }
  }
  return out;
}

function capPositivePaymentsToAmount(payments: BillPayment[], capAmount: number): BillPayment[] {
  let remaining = Math.max(0, r2(capAmount));
  const out: BillPayment[] = [];
  for (const p of payments) {
    const amt = r2(p.amount);
    if (amt < 0) {
      out.push(p);
      continue;
    }
    if (remaining <= 0) break;
    const take = Math.min(amt, remaining);
    if (take > 0) {
      out.push({ ...p, amount: r2(take) });
      remaining = r2(remaining - take);
    }
  }
  return out;
}

/**
 * Option A Reconciliation Engine for Separate / Scoped / Tax-Mode-Switched Stay Invoices:
 * 1. Partitions charges strictly by scope (`Only Booking`, `Only Other Services`, `Booking + Other Services`).
 * 2. Identifies any overlapping active invoices on the same stay so callers mark them `Superseded` (preserving audit history, preventing double billing).
 * 3. Deducts payments already allocated to non-overlapping active invoices so receipts are NEVER copied twice.
 * 4. Caps receipts to the target invoice's Grand Total UNLESS `confirmedRefundAmount > 0` is explicitly confirmed (preventing phantom ₹250 GST refunds).
 */
export function reconcileScopedStayInvoice(params: {
  folio: CollectStayResult;
  scope: InvoiceScopeType;
  withGst: boolean;
  settings: BillSettings;
  existingInvoicesForStay?: AnyRec[];
  confirmedRefundAmount?: number;
  forceNoGstOverride?: boolean;
  retainedInvoicesAlreadyExcludedFromPayments?: boolean;
}): {
  bill: BillResult;
  scopedCharges: BillCharge[];
  allocatedPayments: BillPayment[];
  supersededInvoiceIds: string[];
  retainedActiveInvoices: AnyRec[];
  potentialExcessOverTarget: number;
  roomChargesTotal: number;
  otherServicesTotal: number;
} {
  const { folio, scope, withGst, settings } = params;
  const activeExisting = (params.existingInvoicesForStay || []).filter(
    (inv) => inv && !String(inv.id || '').startsWith('FOLIO-') && isActiveInvoice(inv)
  );

  const supersededInvoices = activeExisting.filter((inv) =>
    scopesOverlap(scope, resolveInvoiceScope(inv))
  );
  const supersededInvoiceIds = supersededInvoices.map((inv) => String(inv.id));
  const retainedActiveInvoices = activeExisting.filter(
    (inv) => !supersededInvoiceIds.includes(String(inv.id))
  );

  const roomChargesList = folio.charges.filter((c) => ROOM_ONLY_CHARGE_KINDS.includes(c.kind));
  const otherChargesList = folio.charges.filter((c) => !ROOM_ONLY_CHARGE_KINDS.includes(c.kind));
  const scopedChargesRaw =
    scope === 'Only Booking'
      ? roomChargesList
      : scope === 'Only Other Services'
      ? otherChargesList
      : folio.charges;
  const scopedCharges =
    scope === 'Only Other Services' && params.forceNoGstOverride
      ? withGst
        ? scopedChargesRaw.map((c) => ({
            ...c,
            gstExempt: false,
            explicitGstRate:
              c.explicitGstRate !== undefined && c.explicitGstRate > 0 ? c.explicitGstRate : undefined,
          }))
        : scopedChargesRaw.map((c) => ({ ...c, gstExempt: true, explicitGstRate: 0 }))
      : !withGst && scope === 'Only Other Services' && params.forceNoGstOverride === true
      ? scopedChargesRaw.map((c) => ({ ...c, gstExempt: true, explicitGstRate: 0 }))
      : scopedChargesRaw;

  const roomGross = r2(roomChargesList.reduce((s, c) => s + r2(c.amount), 0));
  const roomDiscountShare = Math.min(roomGross, r2(folio.discount));
  const scopedDiscount =
    scope === 'Only Booking'
      ? roomDiscountShare
      : scope === 'Only Other Services'
      ? Math.max(0, r2(folio.discount - roomDiscountShare))
      : r2(folio.discount);

  const prelimBill = calculateBill({
    charges: scopedCharges,
    payments: [],
    discount: scopedDiscount,
    gstEnabled: withGst,
    settings,
  });

  const folioPaymentIds = new Set(
    folio.payments.map((p) => String(p?.id || '').trim()).filter(Boolean)
  );
  const alreadyAllocatedReceipts = r2(
    retainedActiveInvoices.reduce((s, inv) => {
      if (params.retainedInvoicesAlreadyExcludedFromPayments && isSeparateFoodOnlyInvoiceRecord(inv)) {
        return s;
      }
      if (Array.isArray(inv.paymentHistory) && inv.paymentHistory.length > 0 && folioPaymentIds.size > 0) {
        const matchedFromFolio = r2(
          inv.paymentHistory
            .filter((ph: AnyRec) => ph?.id && folioPaymentIds.has(String(ph.id).trim()))
            .reduce((ps: number, ph: AnyRec) => ps + Math.max(0, r2(ph.amount)), 0)
        );
        return s + matchedFromFolio;
      }
      return s + Math.max(0, r2(inv.paidAmount ?? inv.amountPaid ?? inv.advancePaid ?? 0));
    }, 0)
  );

  const unallocatedPayments = deductAllocatedFromPayments(folio.payments, alreadyAllocatedReceipts);
  const positiveNetAvailable = r2(
    unallocatedPayments.reduce((s, p) => s + r2(p.amount), 0)
  );
  const potentialExcessOverTarget = Math.max(0, r2(positiveNetAvailable - prelimBill.grandTotal));

  const confirmedRefund = Math.min(
    potentialExcessOverTarget,
    Math.max(0, r2(params.confirmedRefundAmount || 0))
  );
  const receiptCap = r2(prelimBill.grandTotal + confirmedRefund);
  const allocatedPayments = capPositivePaymentsToAmount(unallocatedPayments, receiptCap);

  const bill = calculateBill({
    charges: scopedCharges,
    payments: allocatedPayments,
    discount: scopedDiscount,
    gstEnabled: withGst,
    settings,
  });

  const roomChargesTotal = r2(
    bill.legacy.roomCharges +
      bill.legacy.extraBedCharges +
      bill.legacy.extraPersonCharges +
      bill.legacy.earlyCheckInCharges +
      bill.legacy.lateCheckOutCharges
  );
  const otherServicesTotal = Math.max(0, r2(bill.subtotal - roomChargesTotal));

  return {
    bill,
    scopedCharges,
    allocatedPayments,
    supersededInvoiceIds,
    retainedActiveInvoices,
    potentialExcessOverTarget,
    roomChargesTotal,
    otherServicesTotal,
  };
}

/**
 * Merges a Stay's Room invoice (or Live Room Folio if no Room invoice exists yet)
 * with its Separate Food invoice (`-F`) into a single Combined Bill record.
 *
 * STRICT INVARIANT (client requirement):
 *  - Combined Bill displays ONLY a clean Food summary line (`Food Bill #...` / `Order #...` + Food amount),
 *    NEVER individual item-wise dish rows (itemized dishes belong exclusively on Separate Food Bills).
 *  - Preserves independent tax modes: e.g. `0% Non-GST` Room + `5% GST` Food calculates ₹0 tax on Room
 *    and 5% tax strictly on Food without cross-contaminating tax slabs.
 */
export function buildMergedCombinedInvoice(params: {
  roomInv?: AnyRec | null;
  foodInv?: AnyRec | null;
  folio?: CollectStayResult | null;
  settings: BillSettings;
  booking?: AnyRec | null;
  checkin?: AnyRec | null;
  hotelId?: string;
}): { invoice: AnyRec; bill: BillResult } {
  const { roomInv, foodInv, folio, settings, booking, checkin } = params;

  const isRecNoGst = (inv: AnyRec | null | undefined): boolean => {
    if (!inv) return false;
    const taxRowsSum = Array.isArray(inv.taxRows)
      ? inv.taxRows.reduce(
          (s: number, r: AnyRec) => s + Math.abs(Number(r?.tax ?? (Number(r?.cgst || 0) + Number(r?.sgst || 0)))),
          0
        )
      : 0;
    const rawTax = Math.abs(Number(inv.taxAmount ?? inv.gst ?? 0));
    if (inv.isWithoutGst === true && taxRowsSum <= 0 && rawTax <= 0) return true;
    if (inv.isWithoutGst === true) return true;
    if (inv.gstRate !== undefined && Number(inv.gstRate) <= 0 && rawTax <= 0 && taxRowsSum <= 0) return true;
    if (inv.gstRate === undefined && rawTax <= 0 && taxRowsSum <= 0) return true;
    return false;
  };

  const charges: BillCharge[] = [];
  const payments: BillPayment[] = [];
  const seenPaymentKeys = new Set<string>();
  const pushPay = (p: BillPayment) => {
    const amt = r2(p.amount);
    if (amt === 0) return;
    const k = p.id && !String(p.id).startsWith('ph-') && !String(p.id).startsWith('cp-')
      ? `id:${p.id}`
      : `${p.date || ''}|${p.method}|${amt}|${p.reference || ''}`;
    if (seenPaymentKeys.has(k)) return;
    seenPaymentKeys.add(k);
    payments.push({ ...p, amount: amt });
  };

  // 1. Collect Room & non-food service charges
  let roomNoGst = true;
  let roomRate = 0;
  let discount = 0;

  if (roomInv) {
    roomNoGst = isRecNoGst(roomInv);
    roomRate = roomNoGst
      ? 0
      : Number(roomInv.gstRate) > 0
      ? Number(roomInv.gstRate)
      : (Array.isArray(roomInv.taxRows) && Number(roomInv.taxRows[0]?.rate) > 0
          ? Number(roomInv.taxRows[0].rate)
          : settings.roomGstRate || 5);
    discount = r2(discount + Math.abs(Number(roomInv.discount || 0)));

    const roomLines: AnyRec[] = Array.isArray(roomInv.ledgerLines) ? roomInv.ledgerLines : [];
    const nonFoodLines = roomLines.filter((l) => {
      const k = String(l?.kind || '').toLowerCase();
      return k !== 'food';
    });

    if (nonFoodLines.length > 0) {
      nonFoodLines.forEach((l, idx) => {
        const amt = r2(Number(l.charges ?? l.amount ?? 0));
        if (amt <= 0) return;
        const kind = (l.kind || 'room') as BillChargeKind;
        const lineExempt = l.gstExempt === true || roomNoGst;
        const lineRate = lineExempt
          ? 0
          : l.explicitGstRate !== undefined
          ? Number(l.explicitGstRate)
          : roomRate;
        charges.push({
          id: String(l.id || `comb-rm-${idx}`),
          kind,
          description: String(l.description || 'Room Charges'),
          amount: amt,
          date: l.date ? String(l.date).slice(0, 10) : undefined,
          gstExempt: lineExempt,
          explicitGstRate: lineRate,
        });
      });
    } else {
      const fallbackBuckets: Array<{ val: number; kind: BillChargeKind; label: string }> = [
        { val: r2(roomInv.roomCharges), kind: 'room', label: `Room Tariff (Room ${roomInv.roomNumber || checkin?.roomNumber || booking?.roomNumber || '-'})` },
        { val: r2(roomInv.extraBedCharges), kind: 'extra_bed', label: 'Extra Bed Charges' },
        { val: r2(roomInv.extraPersonCharges), kind: 'extra_person', label: 'Extra Guest Charges' },
        { val: r2(roomInv.earlyCheckInCharges), kind: 'early_checkin', label: 'Early Check-In Charges' },
        { val: r2(roomInv.lateCheckOutCharges), kind: 'late_checkout', label: 'Late Check-Out Charges' },
        { val: r2(roomInv.waterCharges), kind: 'water', label: 'Mineral Water / Packaged Beverages' },
        { val: r2(roomInv.laundryCharges), kind: 'laundry', label: 'Laundry Charges' },
        { val: r2(roomInv.serviceCharges) + r2(roomInv.otherCharges), kind: 'other', label: 'Other Service Charges' },
      ];
      let addedBucket = false;
      fallbackBuckets.forEach((bkt, idx) => {
        if (bkt.val > 0) {
          addedBucket = true;
          charges.push({
            id: `comb-rm-bkt-${idx}`,
            kind: bkt.kind,
            description: bkt.label,
            amount: bkt.val,
            gstExempt: roomNoGst,
            explicitGstRate: roomRate,
          });
        }
      });
      if (!addedBucket && r2(roomInv.subtotal) > 0 && r2(roomInv.foodCharges) <= 0) {
        charges.push({
          id: 'comb-rm-sub',
          kind: 'room',
          description: `Room Stay Charges (Invoice #${roomInv.invoiceNumber || ''})`,
          amount: r2(roomInv.subtotal),
          gstExempt: roomNoGst,
          explicitGstRate: roomRate,
        });
      }
    }

    const rHist: AnyRec[] = Array.isArray(roomInv.paymentHistory) ? roomInv.paymentHistory : [];
    if (rHist.length > 0) {
      rHist.forEach((ph, idx) =>
        pushPay({
          id: String(ph.id || `rm-ph-${idx}`),
          amount: Number(ph.amount || 0),
          method: String(ph.paymentMethod || 'Cash'),
          date: String(ph.date || roomInv.dateCreated || '').slice(0, 10),
          reference: ph.referenceNo,
          note: ph.notes,
        })
      );
    } else if (Number(roomInv.paidAmount || 0) > 0) {
      pushPay({
        id: `rm-paid-${roomInv.id}`,
        amount: r2(roomInv.paidAmount),
        method: String(roomInv.paymentMode || 'Cash'),
        date: String(roomInv.dateCreated || '').slice(0, 10),
        note: roomInv.invoiceNumber ? `Received on ${roomInv.invoiceNumber}` : 'Room Payment',
      });
    }
  } else if (folio) {
    roomNoGst = !folio.gstEnabled;
    roomRate = roomNoGst ? 0 : settings.roomGstRate || 5;
    discount = r2(discount + Math.abs(Number(folio.discount || 0)));
    folio.charges.forEach((c) => {
      if (c.kind === 'food' && foodInv) return;
      const isExempt = c.gstExempt === true || (c.kind !== 'food' && roomNoGst);
      const effRate =
        c.explicitGstRate !== undefined
          ? c.explicitGstRate
          : isExempt
          ? 0
          : c.kind === 'food'
          ? settings.foodGstRate || 5
          : roomRate;
      charges.push({
        ...c,
        gstExempt: isExempt,
        explicitGstRate: effRate,
      });
    });
    folio.payments.forEach((p) => pushPay(p));
  }

  // 2. Summarize Food Invoice as a SINGLE summary row (Food Bill # + Order # + Amount — NEVER dishes)
  let foodNoGst = true;
  let foodRate = 0;
  if (foodInv) {
    foodNoGst = isRecNoGst(foodInv);
    foodRate = foodNoGst
      ? 0
      : Number(foodInv.gstRate) > 0
      ? Number(foodInv.gstRate)
      : (Array.isArray(foodInv.taxRows) && Number(foodInv.taxRows[0]?.rate) > 0
          ? Number(foodInv.taxRows[0].rate)
          : settings.foodGstRate || 5);

    const foodLines: AnyRec[] = Array.isArray(foodInv.ledgerLines) ? foodInv.ledgerLines : [];
    const foodDiscount = Math.abs(Number(foodInv.discount || 0));
    const linesPreTax = foodLines.reduce((s, l) => s + r2(Number(l?.charges ?? l?.amount ?? 0)), 0);
    let rawFoodAmt = linesPreTax > 0 ? r2(linesPreTax) : r2(Number(foodInv.foodCharges || foodInv.subtotal || foodInv.taxableAmount || 0));
    if (foodDiscount > 0 && rawFoodAmt > 0) {
      // Apply food-specific discount directly to food net so mixed-rate global discount does not skew Room/Food GST slabs
      rawFoodAmt = r2(Math.max(0, rawFoodAmt - foodDiscount));
    }

    const orderNos = Array.from(
      new Set(
        foodLines
          .map((l) => {
            if ((l as AnyRec)?.orderNumber) return String((l as AnyRec).orderNumber).trim();
            const sk = String(l?.sourceKey || '');
            const mSk = sk.match(/^pos:([^:]+)/i);
            if (mSk && mSk[1] && /^(POS|ORD|KOT)/i.test(mSk[1].trim())) return mSk[1].trim();
            const desc = String(l?.description || '');
            const mDesc = desc.match(/(?:Order\s*#?\s*|#\s*)(POS-[\w-]+|ORD-[\w-]+|KOT-[\w-]+)/i);
            return mDesc ? mDesc[1].trim() : mSk?.[1]?.trim() || '';
          })
          .filter(Boolean)
      )
    );
    const invNoLabel = String(foodInv.invoiceNumber || '').trim();
    const orderPart = orderNos.length > 0 ? ` — Order #${orderNos.join(', ')}` : '';
    const foodSummaryLabel = invNoLabel
      ? `Food Bill (${invNoLabel})${orderPart}`
      : `Food & Restaurant Charges${orderPart}`;

    if (rawFoodAmt > 0) {
      charges.push({
        id: `comb-food-${foodInv.id || invNoLabel || 'summary'}`,
        kind: 'food',
        description: foodSummaryLabel,
        amount: rawFoodAmt,
        date: String(foodInv.dateCreated || foodInv.date || '').slice(0, 10) || undefined,
        gstExempt: foodNoGst,
        explicitGstRate: foodRate,
      });
    }

    const fHist: AnyRec[] = Array.isArray(foodInv.paymentHistory) ? foodInv.paymentHistory : [];
    if (fHist.length > 0) {
      fHist.forEach((ph, idx) =>
        pushPay({
          id: String(ph.id || `fd-ph-${idx}`),
          amount: Number(ph.amount || 0),
          method: String(ph.paymentMethod || 'Cash'),
          date: String(ph.date || foodInv.dateCreated || '').slice(0, 10),
          reference: ph.referenceNo,
          note: ph.notes,
        })
      );
    } else if (Number(foodInv.paidAmount || 0) > 0) {
      pushPay({
        id: `fd-paid-${foodInv.id}`,
        amount: r2(foodInv.paidAmount),
        method: String(foodInv.paymentMode || 'Cash'),
        date: String(foodInv.dateCreated || '').slice(0, 10),
        note: invNoLabel ? `Received on ${invNoLabel}` : 'Food Payment',
      });
    }
  }

  const gstEnabled = charges.some((c) => !c.gstExempt && Number(c.explicitGstRate ?? 0) > 0);
  const bill = calculateBill({
    charges,
    payments,
    discount,
    gstEnabled,
    settings,
  });

  const baseInv = roomInv || foodInv || {};
  const combinedNo =
    roomInv?.invoiceNumber && foodInv?.invoiceNumber && roomInv.invoiceNumber !== foodInv.invoiceNumber
      ? `${roomInv.invoiceNumber} + ${foodInv.invoiceNumber}`
      : !roomInv?.invoiceNumber && foodInv?.invoiceNumber
      ? `Room Stay + ${foodInv.invoiceNumber}`
      : String(roomInv?.invoiceNumber || foodInv?.invoiceNumber || 'COMBINED');

  const resolvedRooms: string[] =
    Array.isArray(roomInv?.roomNumbers) && roomInv.roomNumbers.length > 0
      ? roomInv.roomNumbers.map(String)
      : roomInv?.roomNumber
      ? [String(roomInv.roomNumber)]
      : folio?.roomNumbers && folio.roomNumbers.length > 0
      ? folio.roomNumbers.map(String)
      : checkin?.roomNumber
      ? [String(checkin.roomNumber)]
      : Array.isArray(booking?.roomNumbers) && booking.roomNumbers.length > 0
      ? booking.roomNumbers.map(String)
      : booking?.roomNumber
      ? [String(booking.roomNumber)]
      : baseInv.roomNumber
      ? [String(baseInv.roomNumber)]
      : [];

  const invoice = buildInvoiceRecord({
    id: `COMB-${roomInv?.id || 'LIVE'}-${foodInv?.id || 'NOFOOD'}`,
    invoiceNumber: combinedNo,
    hotelId: params.hotelId || baseInv.hotelId || booking?.hotelId || checkin?.hotelId || 'hotel-1',
    bookingId: String(baseInv.bookingId || booking?.id || ''),
    checkInId: String(baseInv.checkInId || checkin?.id || booking?.id || ''),
    guestName: String(baseInv.guestName || checkin?.guestName || booking?.customerName || 'Guest'),
    guestMobile: String(baseInv.guestMobile || baseInv.mobile || checkin?.mobile || booking?.mobile || ''),
    companyName: baseInv.companyName || booking?.companyName || checkin?.companyName,
    guestGstNumber: baseInv.guestGstNumber || baseInv.gstNumber || booking?.guestGstNumber,
    roomNumbers: resolvedRooms,
    checkInDate: String(baseInv.checkInDate || checkin?.checkInDate || booking?.checkInDate || new Date().toISOString().slice(0, 10)),
    checkOutDate: String(baseInv.checkOutDate || checkin?.checkOutDate || booking?.checkOutDate || new Date().toISOString().slice(0, 10)),
    nights: Math.max(1, Number(roomInv?.nights || folio?.nights || booking?.nights || 1)),
    bill,
    paymentMethod: (roomInv?.paymentMethod || foodInv?.paymentMethod || 'UPI') as any,
    dateCreated: String(roomInv?.dateCreated || foodInv?.dateCreated || new Date().toISOString().slice(0, 10)),
    invoiceStatus: 'Finalized',
    extra: {
      bookingNo: baseInv.bookingNo || booking?.bookingNo,
      grcNumber: baseInv.grcNumber || roomInv?.grcNumber || foodInv?.grcNumber,
      invoiceScope: 'Booking + Other Services',
      rawInvoiceScope: 'all',
      isWithoutGst: !bill.isGstInvoice,
      gstRate: bill.isGstInvoice ? bill.headlineGstRate : 0,
      paymentHistory: payments.map((p) => ({
        id: p.id,
        amount: p.amount,
        paymentMethod: p.method,
        date: p.date,
        referenceNo: p.reference,
        notes: p.note,
      })),
    },
  });

  return { invoice, bill };
}

export type { BillCharge, BillPayment, BillResult, BillSettings };
