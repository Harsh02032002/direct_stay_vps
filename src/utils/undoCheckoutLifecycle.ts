import { r2 } from './billCalculator';
import { isActiveInvoice, isSeparateFoodOnlyInvoiceRecord } from './stayBilling';

type AnyRec = Record<string, any>;

/**
 * Returns true if a payment record represents a dedicated settlement for a split/separate
 * Restaurant & Food invoice (e.g. `PAY-CO-...-food-1`, `Food Bill Hybrid Settlement`).
 */
export function isFoodSettlementPayment(p?: AnyRec | null): boolean {
  if (!p) return false;
  const pid = String(p.id || '').toLowerCase();
  const notes = String(p.notes || p.note || '').toLowerCase();
  const ptype = String(p.paymentType || '').toLowerCase();
  return (
    pid.includes('-food-') ||
    pid.startsWith('pay-food-') ||
    notes.includes('food bill') ||
    notes.includes('pos food') ||
    ptype === 'room service'
  );
}

/**
 * Returns true if a payment record is an explicit negative refund transaction.
 */
export function isExplicitRefundPayment(p?: AnyRec | null): boolean {
  if (!p) return false;
  const amt = Number(p.amount || 0);
  if (amt < 0) return true;
  const pid = String(p.id || '').toLowerCase();
  const ptype = String(p.paymentType || '').toLowerCase();
  return (pid.startsWith('ref-') || ptype === 'refund') && amt !== 0;
}

/**
 * Preserves ALL actual collected payment transactions across Undo Check-Out.
 *
 * Accounting rule:
 * - Undo Check-Out reverses the finalized Tax Invoice via a Credit Note (`CN/...`),
 *   which reverses invoice revenue & GST accrual — it does NOT refund cash/UPI to the guest.
 * - Therefore every real collected payment transaction (`PAY-*-checkin`, `PAY-CO-*-room-*`,
 *   `PAY-CO-*-food-*`, partial settlements, and any prior explicit refunds) MUST be carried
 *   forward intact unless an explicit refund is recorded.
 * - Never fabricates replacement payments; deduplicates strictly by stable transaction ID
 *   while preserving legitimate equal-value transactions with distinct IDs.
 */
export function mergeRetainedPaymentsOnUndoCheckout(params: {
  guestPayments?: AnyRec[] | null;
  snapPayments?: AnyRec[] | null;
  bookingPayments?: AnyRec[] | null;
}): AnyRec[] {
  const out: AnyRec[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (list?: AnyRec[] | null) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!raw) continue;
      const amt = r2(Number(raw.amount) || 0);
      if (amt === 0) continue;
      const notes = String(raw.notes || raw.note || '');
      if (notes.toLowerCase().includes('marked as due')) continue;
      const idStr = String(raw.id || '').trim();
      if (idStr && seenIds.has(idStr)) continue;
      if (idStr) seenIds.add(idStr);
      out.push({ ...raw, amount: amt });
    }
  };

  // Prioritize the current guest's full checkout ledger first (contains check-in + checkout payments),
  // then supplement with any pre-checkout snapshot or booking payments not already present by ID.
  pushUnique(params.guestPayments);
  pushUnique(params.snapPayments);
  pushUnique(params.bookingPayments);

  return out;
}

export interface SettledFoodInvoiceSummary {
  hasSettledFoodInvoice: boolean;
  foodInvoices: AnyRec[];
  billedPosOrderNumbers: string[];
  billedFoodPreTax: number;
  billedFoodGross: number;
  settledFoodPaid: number;
  settledFoodPaymentIds: string[];
  invoiceNumbers: string[];
}

/**
 * Inspects active (non-superseded, non-cancelled, non-credit-note) standalone/split
 * food-only invoices (e.g. `INV/2/2026-27-F`) belonging to a stay.
 *
 * Used during Undo Check-Out, live Room Folio rendering, and Re-Checkout so that
 * already-invoiced & paid food orders (e.g. `POS-63394`, ₹378) are NEVER charged or
 * invoiced a second time on the reopened Room Folio — while brand-new POS orders placed
 * after Undo Check-Out are still billed normally.
 */
export function getSettledFoodInvoiceSummaryForStay(
  invoices: AnyRec[] | null | undefined,
  stayIds: Array<string | undefined | null>
): SettledFoodInvoiceSummary {
  const normIds = new Set(
    (stayIds || [])
      .map((x) => String(x || '').replace(/^#/, '').trim())
      .filter(Boolean)
  );
  if (normIds.size === 0 || !Array.isArray(invoices) || invoices.length === 0) {
    return {
      hasSettledFoodInvoice: false,
      foodInvoices: [],
      billedPosOrderNumbers: [],
      billedFoodPreTax: 0,
      billedFoodGross: 0,
      settledFoodPaid: 0,
      settledFoodPaymentIds: [],
      invoiceNumbers: [],
    };
  }

  const foodInvoices = invoices.filter((inv) => {
    if (!inv || String(inv.id || '').startsWith('FOLIO-')) return false;
    if (!isActiveInvoice(inv)) return false;
    if (!isSeparateFoodOnlyInvoiceRecord(inv)) return false;
    const invKeys = [inv.bookingId, inv.checkInId, inv.checkinId, inv.bookingNo]
      .map((x) => String(x || '').replace(/^#/, '').trim())
      .filter(Boolean);
    return invKeys.some((k) => normIds.has(k));
  });

  if (foodInvoices.length === 0) {
    return {
      hasSettledFoodInvoice: false,
      foodInvoices: [],
      billedPosOrderNumbers: [],
      billedFoodPreTax: 0,
      billedFoodGross: 0,
      settledFoodPaid: 0,
      settledFoodPaymentIds: [],
      invoiceNumbers: [],
    };
  }

  const orderNos = new Set<string>();
  const payIds = new Set<string>();
  const invNos: string[] = [];
  let billedFoodPreTax = 0;
  let billedFoodGross = 0;
  let settledFoodPaid = 0;

  for (const inv of foodInvoices) {
    if (inv.invoiceNumber) invNos.push(String(inv.invoiceNumber));
    billedFoodPreTax = r2(billedFoodPreTax + Math.max(0, Number(inv.foodCharges ?? inv.subtotal ?? 0)));
    const gross = Math.max(0, r2(Number(inv.finalAmount ?? inv.grandTotal ?? inv.totalAmount ?? 0)));
    billedFoodGross = r2(billedFoodGross + gross);
    const paid = Math.max(
      0,
      r2(
        Number(
          inv.paidAmount ??
            inv.amountPaid ??
            (inv.isPaid || String(inv.paymentStatus || '').toLowerCase() === 'paid' ? gross : 0)
        )
      )
    );
    settledFoodPaid = r2(settledFoodPaid + paid);

    if (Array.isArray(inv.ledgerLines)) {
      for (const line of inv.ledgerLines) {
        if (!line || line.type !== 'charge') continue;
        if (line.orderNo) orderNos.add(String(line.orderNo).trim());
        const desc = String(line.description || '');
        const matches = desc.matchAll(/(?:Order\s*#|#)(POS-[A-Za-z0-9-]+|ORD-[A-Za-z0-9-]+|KOT-[A-Za-z0-9-]+)/gi);
        for (const m of matches) {
          if (m[1]) orderNos.add(String(m[1]).trim());
        }
      }
    }

    if (Array.isArray(inv.paymentHistory)) {
      for (const ph of inv.paymentHistory) {
        if (ph?.id) payIds.add(String(ph.id).trim());
      }
    }
  }

  return {
    hasSettledFoodInvoice: true,
    foodInvoices,
    billedPosOrderNumbers: Array.from(orderNos),
    billedFoodPreTax,
    billedFoodGross,
    settledFoodPaid,
    settledFoodPaymentIds: Array.from(payIds),
    invoiceNumbers: invNos,
  };
}
