import { r2 } from './billCalculator';
import { getIstDateParts } from './reportingDates';

export type CanonicalPayBucket = 'cash' | 'upi' | 'icici';

export interface CanonicalStayPayment {
  id: string;
  mode: string;
  modeBucket: CanonicalPayBucket;
  amount: number;
  date: string; // YYYY-MM-DD (IST)
  source: 'checkin' | 'invoice' | 'booking';
  notes?: string;
}

export function normalizePaymentDateYmd(raw?: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // Convert explicit UTC ISO timestamps (ending in Z or offset) to IST YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      return getIstDateParts(dt).ymd;
    }
  }
  // Recover common 3-digit day/month typos such as '2026-11-017' -> '2026-11-17'
  const typoYmd = s.match(/^(\d{4})-(\d{1,3})-(\d{1,3})(?:$|[T ])/);
  if (typoYmd) {
    const y = Number(typoYmd[1]);
    const m = Number(typoYmd[2]);
    const d = Number(typoYmd[3]);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) return s.substring(0, 10);
  const mDmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (mDmy) {
    const [, d, mth, y] = mDmy;
    return `${y}-${mth.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) {
    return getIstDateParts(dt).ymd;
  }
  return s.substring(0, 10);
}

export function normalizeCanonicalPayBucket(modeRaw?: unknown): CanonicalPayBucket {
  const m = String(modeRaw || 'Cash').trim().toLowerCase();
  if (m.includes('cash') || m.includes('petty')) return 'cash';
  if (
    m.includes('upi') ||
    m.includes('gpay') ||
    m.includes('phonepe') ||
    m.includes('paytm') ||
    m.includes('qr')
  ) {
    return 'upi';
  }
  if (
    m.includes('card') ||
    m.includes('bank') ||
    m.includes('icici') ||
    m.includes('online') ||
    m.includes('neft') ||
    m.includes('rtgs') ||
    m.includes('imps') ||
    m.includes('cheque')
  ) {
    return 'icici';
  }
  return 'cash';
}

export function isActiveFinancialInvoice(inv: Record<string, any> | null | undefined): boolean {
  if (!inv) return false;
  if (
    inv.isSuperseded === true ||
    inv.isCreditNote === true ||
    String(inv.invoiceType || '').toLowerCase().trim() === 'credit note' ||
    String(inv.invoiceNumber || '').toUpperCase().startsWith('CN/') ||
    String(inv.invoiceStatus || '').toLowerCase().trim() === 'superseded' ||
    String(inv.invoiceStatus || '').toLowerCase().trim() === 'cancelled' ||
    String(inv.paymentStatus || '').toLowerCase().trim() === 'cancelled'
  ) {
    return false;
  }
  return true;
}

/**
 * Identifies invoice paymentHistory entries that are synthetic/mirrored projections of
 * checkin.payments[] created during check-in or split/standard checkout settlement
 * (e.g. legacy `pay-room-adv-...`, `pay-room-...-1`, `pay-food-...-1`, `PAY-CO-...`).
 * Genuine post-checkout invoice receipts (e.g. `PAY-INV-*`, `PAY-MAN-*`) return false.
 */
export function isMirroredCheckoutOrAdvanceProjection(idStr: string, notesStr: string): boolean {
  const idLower = idStr.toLowerCase();
  const notesLower = notesStr.toLowerCase();
  if (/^pay-(?:room|food)(?:-adv)?-/i.test(idStr)) return true;
  if (/^pay-co-/i.test(idStr)) return true;
  if (/^pay-.*-(?:checkin|adv)/i.test(idStr)) return true;
  if (idLower === 'ovr-paid' || idLower.startsWith('inv-pay-') || idLower.startsWith('rcpt-')) return true;
  if (
    /prior advance applied|excess advance applied|room bill (?:hybrid )?settlement|food bill (?:hybrid )?settlement|final checkout(?: hybrid)? settlement|check-in payment|settle balance|advance \/ paid/i.test(
      notesLower
    )
  ) {
    return true;
  }
  return false;
}

/**
 * SINGLE CANONICAL STAY PAYMENT LEDGER RESOLVER
 *
 * Prevents cross-source double-counting across `checkin.payments[]`, `invoice.paymentHistory[]`,
 * `separateInvoices[].paymentHistory[]`, and `booking.payments[]` WITHOUT ever deduplicating
 * legitimate equal-value transactions by amount:
 *
 * 1. When `checkin.payments[]` is present, it is the authoritative ledger for the stay (it records
 *    check-in advances, partial payments, hybrid checkout settlements, and split room+food settlements
 *    with stable unique IDs). Every entry with a unique ID is kept — including equal-value payments.
 *    Only genuinely unsynced post-checkout manual invoice receipts (e.g. `PAY-INV-*` whose ID is not
 *    already in `checkin.payments[]` and not a mirrored checkout projection) are appended.
 * 2. When `checkin.payments[]` is absent/empty, active invoice `paymentHistory[]` (primary + active
 *    separate split invoices) is the authoritative ledger, deduplicated strictly by transaction ID.
 * 3. When neither `checkin.payments[]` nor invoice history exists, `booking.payments[]` is used,
 *    deduplicated strictly by transaction ID.
 */
export function collectCanonicalStayPayments(params: {
  checkin?: Record<string, any> | null;
  booking?: Record<string, any> | null;
  primaryInvoice?: Record<string, any> | null;
  separateInvoices?: Array<Record<string, any> | null | undefined>;
  fallbackDate?: string;
}): CanonicalStayPayment[] {
  const { checkin, booking, primaryInvoice, separateInvoices = [] } = params;
  const fallbackDate =
    normalizePaymentDateYmd(params.fallbackDate) ||
    normalizePaymentDateYmd(
      checkin?.checkInDate ||
        booking?.bookingDate ||
        booking?.checkInDate ||
        primaryInvoice?.dateCreated ||
        ''
    );

  const out: CanonicalStayPayment[] = [];
  const seenIds = new Set<string>();

  const pushTx = (
    source: 'checkin' | 'invoice' | 'booking',
    idRaw: unknown,
    modeRaw: unknown,
    amtRaw: unknown,
    dateRaw: unknown,
    notesRaw?: unknown
  ) => {
    const amt = r2(Number(amtRaw) || 0);
    if (amt === 0) return;
    const notesStr = String(notesRaw || '').trim();
    if (notesStr.toLowerCase().includes('marked as due')) return;
    const idStr = String(idRaw || '').trim();
    if (idStr && seenIds.has(idStr)) return;
    if (idStr) seenIds.add(idStr);
    const mode = String(modeRaw || 'Cash').trim() || 'Cash';
    out.push({
      id: idStr || `${source}-tx-${out.length + 1}`,
      mode,
      modeBucket: normalizeCanonicalPayBucket(mode),
      amount: amt,
      date: normalizePaymentDateYmd(dateRaw) || fallbackDate,
      source,
      notes: notesStr || undefined,
    });
  };

  const activeInvoices: Array<Record<string, any>> = [];
  const seenInvIds = new Set<string>();
  const addActiveInv = (inv?: Record<string, any> | null) => {
    if (!inv || !isActiveFinancialInvoice(inv)) return;
    const iid = String(inv.id || inv.invoiceNumber || '');
    if (iid && seenInvIds.has(iid)) return;
    if (iid) seenInvIds.add(iid);
    activeInvoices.push(inv);
  };
  addActiveInv(primaryInvoice);
  separateInvoices.forEach((si) => addActiveInv(si));

  const checkinPayments: any[] = Array.isArray(checkin?.payments)
    ? checkin!.payments.filter(
        (p: any) =>
          p &&
          r2(Number(p.amount) || 0) !== 0 &&
          !String(p.notes || '').toLowerCase().includes('marked as due')
      )
    : [];

  if (checkinPayments.length > 0) {
    // 1. Authoritative check-in/checkout ledger (preserves every distinct transaction ID, even equal amounts!)
    checkinPayments.forEach((p: any, i: number) => {
      pushTx(
        'checkin',
        p.id || `ci-${checkin?.id || 'stay'}-${i}`,
        p.paymentMethod || p.method,
        p.amount,
        p.date || p.dateTime || checkin?.checkInDate,
        p.notes
      );
    });

    // 2. Append genuine unsynced invoice receipts:
    //    (a) If an active separate food-only invoice (e.g. INV/2/2026-27-F) is finalized while checkin.payments[]
    //        does NOT contain any food-bill settlement (e.g. mid-stay paid food bill or after Undo Room Check-Out),
    //        include its paymentHistory[] entries deduplicated by ID.
    //    (b) Otherwise append ONLY genuine post-checkout manual receipts (e.g. PAY-INV-*), NEVER re-counting
    //        mirrored room/food split checkout or advance projections!
    const checkinHasFoodSettlement = checkinPayments.some((p: any) => {
      const pid = String(p.id || '').toLowerCase();
      const notes = String(p.notes || '').toLowerCase();
      const ptype = String(p.paymentType || '').toLowerCase();
      return (
        pid.includes('-food-') ||
        notes.includes('food bill') ||
        notes.includes('pos food') ||
        ptype === 'room service'
      );
    });

    activeInvoices.forEach((inv) => {
      const isSeparateFoodOnlyInv =
        Boolean(
          inv.isSeparateInvoice ||
            String(inv.invoiceScope || '').toLowerCase().trim() === 'food_only' ||
            String(inv.invoiceNumber || '').toUpperCase().endsWith('-F')
        ) && Number(inv.roomCharges || 0) <= 0;

      const hist = Array.isArray(inv.paymentHistory) ? inv.paymentHistory : [];
      hist.forEach((p: any, i: number) => {
        if (!p || r2(Number(p.amount) || 0) <= 0) return;
        const pid = String(p.id || '').trim();
        const notes = String(p.notes || '').trim();
        if (pid && seenIds.has(pid)) return;

        if (isSeparateFoodOnlyInv && !checkinHasFoodSettlement) {
          pushTx(
            'invoice',
            pid || `inv-food-${inv.id}-${i}`,
            p.paymentMethod || p.mode || p.method,
            p.amount,
            p.date || p.dateTime || inv.dateCreated,
            notes
          );
          return;
        }

        if (isMirroredCheckoutOrAdvanceProjection(pid, notes)) return;
        // Only allow explicit post-checkout manual receipts not mirrored from checkin.payments[]
        const isExplicitManualInvReceipt =
          /^PAY-(?:INV|MAN|REC)-/i.test(pid) || /bill receipt/i.test(notes);
        if (!isExplicitManualInvReceipt) return;
        pushTx(
          'invoice',
          pid || `inv-${inv.id}-${i}`,
          p.paymentMethod || p.mode || p.method,
          p.amount,
          p.date || p.dateTime || inv.dateCreated,
          notes
        );
      });
    });

    return out;
  }

  // Fallback Tier 2: No checkin.payments[] -> use active invoice paymentHistory[] / paymentDetails[]
  let hasInvoiceStructured = false;
  activeInvoices.forEach((inv) => {
    const hist =
      Array.isArray(inv.paymentHistory) && inv.paymentHistory.length > 0
        ? inv.paymentHistory
        : Array.isArray(inv.paymentDetails) && inv.paymentDetails.length > 0
        ? inv.paymentDetails
        : [];
    if (hist.length > 0) {
      hasInvoiceStructured = true;
      hist.forEach((p: any, i: number) => {
        pushTx(
          'invoice',
          p.id || `inv-${inv.id || 'x'}-${i}`,
          p.paymentMethod || p.mode || p.method,
          p.amount,
          p.date || p.dateTime || inv.dateCreated,
          p.notes
        );
      });
    }
  });
  if (hasInvoiceStructured) {
    return out;
  }

  // Fallback Tier 3: Pre-arrival booking payments (not yet checked in or invoiced)
  if (Array.isArray(booking?.payments) && booking!.payments.length > 0) {
    booking!.payments.forEach((p: any, i: number) => {
      pushTx(
        'booking',
        p.id || `bkg-${booking?.id || 'x'}-${i}`,
        p.paymentMethod || p.method,
        p.amount,
        p.date || p.dateTime || booking?.bookingDate || booking?.checkInDate,
        p.notes
      );
    });
  }

  return out;
}
