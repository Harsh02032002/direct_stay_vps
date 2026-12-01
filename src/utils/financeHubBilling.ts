import { r2 } from './billCalculator';
import type {
  BookingRecord,
  FinanceExpenseRecord,
  InvoiceRecord,
  LaundryOrderRecord,
  MiscellaneousIncomeRecord,
  PosOrderRecord,
  VendorBillRecord,
} from '../pms-integrated/types';

export interface FinanceHubPendingItem {
  id: string;
  bookingNo: string;
  customerName: string;
  dueAmount: number;
}

export interface FinanceHubBillingSummary {
  operatingRevenueBreakdown: {
    roomPreTax: number;
    roomAddOnsPreTax: number;
    counterPosPreTax: number;
    counterLaundryPreTax: number;
    miscPreTax: number;
    refunds: number;
    totalPreTax: number;
  };
  totalOperatingRevenue: number;
  gstBreakdown: {
    outputTaxable: number;
    outputCgst: number;
    outputSgst: number;
    totalOutputGst: number;
    inputTaxable: number;
    inputCgst: number;
    inputSgst: number;
    totalInputItc: number;
    netGstPayable: number;
    itcCarriedForward: number;
  };
  totalBillingGross: number;
  pendingDueItems: FinanceHubPendingItem[];
  totalPendingBalanceDue: number;
}

/**
 * Returns true only for active, revenue-bearing invoices in Finance Hub.
 * Excludes Superseded, Cancelled, Void, Credit Note (`CN/`), and synthetic FOLIO placeholders.
 */
export function isActiveFinanceHubInvoice(inv: Partial<InvoiceRecord> | null | undefined): boolean {
  if (!inv) return false;
  if (inv.isSuperseded === true) return false;
  if (inv.isCreditNote === true) return false;
  const st = String(inv.invoiceStatus || '').toLowerCase().trim();
  if (st === 'superseded' || st === 'cancelled' || st === 'void') return false;
  const tp = String(inv.invoiceType || '').toLowerCase().trim();
  if (tp === 'credit note') return false;
  if (String(inv.invoiceNumber || '').toUpperCase().startsWith('CN/')) return false;
  if (String(inv.id || '').startsWith('FOLIO-')) return false;
  return true;
}

/**
 * Returns true when an invoice is a standalone/split food-only invoice (roomCharges <= 0).
 */
export function isFoodOnlyFinanceHubInvoice(inv: Partial<InvoiceRecord>): boolean {
  const rawScope = String(inv.rawInvoiceScope || '').toLowerCase().trim();
  const isFoodFlag =
    rawScope === 'food_only' ||
    String(inv.invoiceNumber || '').toUpperCase().endsWith('-F') ||
    (Boolean(inv.isSeparateInvoice) && inv.invoiceScope === 'Only Other Services');
  return isFoodFlag && Number(inv.roomCharges || 0) <= 0;
}

function resolveInvoiceBillingParts(inv: InvoiceRecord) {
  const grandTotal = Math.max(0, r2(Number(inv.grandTotal) || 0));
  const isNoGst = Boolean(inv.isWithoutGst);
  const rawTax = isNoGst
    ? 0
    : r2(
        inv.totalTax !== undefined && inv.totalTax !== null
          ? Number(inv.totalTax) || 0
          : (Number(inv.cgst) || 0) + (Number(inv.sgst) || 0)
      );
  const cgst = isNoGst
    ? 0
    : r2(
        inv.cgst !== undefined && inv.cgst !== null
          ? Number(inv.cgst) || 0
          : rawTax / 2
      );
  const sgst = isNoGst
    ? 0
    : r2(
        inv.sgst !== undefined && inv.sgst !== null
          ? Number(inv.sgst) || 0
          : Math.max(0, rawTax - cgst)
      );
  const totalTax = isNoGst ? 0 : r2(cgst + sgst);
  const preTaxTotal = Math.max(0, r2(grandTotal - totalTax));

  // Break pre-tax total into Room & Stay vs Add-Ons/Food/Fines so roomPreTax + addOnsPreTax === preTaxTotal
  const rawRoom = r2(
    (Number(inv.roomCharges) || 0) +
      (Number(inv.extraBedCharges) || 0) +
      (Number(inv.extraPersonCharges) || 0) +
      (Number(inv.earlyCheckInCharges) || 0) +
      (Number(inv.lateCheckOutCharges) || 0)
  );
  const discount = Math.max(0, r2(Number(inv.discount) || 0));
  const roomNet = Math.min(preTaxTotal, Math.max(0, r2(rawRoom - Math.min(rawRoom, discount))));
  const addOnsNet = Math.max(0, r2(preTaxTotal - roomNet));

  const taxableBase = isNoGst
    ? 0
    : inv.taxableAmount !== undefined && inv.taxableAmount !== null && Number(inv.taxableAmount) >= 0
    ? r2(Number(inv.taxableAmount))
    : preTaxTotal;

  const amountPaid = Math.max(0, r2(Number(inv.amountPaid) || 0));
  const balanceDue =
    inv.balanceDue !== undefined && inv.balanceDue !== null
      ? Math.max(0, r2(Number(inv.balanceDue)))
      : Math.max(0, r2(grandTotal - amountPaid));

  return {
    grandTotal,
    preTaxTotal,
    roomNet,
    addOnsNet,
    taxableBase,
    cgst,
    sgst,
    totalTax,
    amountPaid,
    balanceDue,
  };
}

/**
 * Authoritative Finance Hub billing, Pre-Tax operating revenue, GST, and Pending Due calculator.
 *
 * Source-of-truth hierarchy:
 * 1. For any stay with an active (non-superseded, non-cancelled, non-credit-note) primary/stay invoice,
 *    ALL active invoices for that stay (e.g., reissued room invoice INV/2/2026-27 + active food invoice
 *    INV/2/2026-27-F) are authoritative for Total Billing, Pre-Tax Revenue, GST, and Outstanding Due.
 * 2. Stays without an active stay invoice (Advance/Confirmed/In-House before checkout or after Undo Check-Out)
 *    continue using their live BookingRecord folio calculation.
 * 3. Active invoices issued/reissued in the selected date window whose booking check-in date fell outside
 *    the window are also included once without duplication.
 * 4. Counter-paid POS, counter-paid Laundry, and Miscellaneous Income remain additive without double-counting
 *    Room Charge orders.
 */
export function computeFinanceHubBillingSummary(params: {
  bookings: BookingRecord[];
  invoices?: InvoiceRecord[];
  posOrders?: PosOrderRecord[];
  laundryOrders?: LaundryOrderRecord[];
  miscIncome?: MiscellaneousIncomeRecord[];
  expenses?: FinanceExpenseRecord[];
  vendorBills?: VendorBillRecord[];
  inSelectedRange?: (rawDate?: unknown) => boolean;
}): FinanceHubBillingSummary {
  const {
    bookings = [],
    invoices = [],
    posOrders = [],
    laundryOrders = [],
    miscIncome = [],
    expenses = [],
    vendorBills = [],
    inSelectedRange = () => true,
  } = params;

  const activeInvoices = invoices.filter(isActiveFinanceHubInvoice);

  // Index active invoices by bookingId and bookingNo for O(1) lookup
  const invByStayKey = new Map<string, InvoiceRecord[]>();
  const addKey = (key: string | undefined, inv: InvoiceRecord) => {
    const k = String(key || '').trim();
    if (!k) return;
    const arr = invByStayKey.get(k);
    if (!arr) invByStayKey.set(k, [inv]);
    else if (!arr.some((x) => x.id === inv.id)) arr.push(inv);
  };
  activeInvoices.forEach((inv) => {
    addKey(inv.bookingId, inv);
    addKey(inv.bookingNo, inv);
  });

  const getStayActiveInvoices = (b: BookingRecord): InvoiceRecord[] => {
    const merged: InvoiceRecord[] = [];
    const seen = new Set<string>();
    const collect = (k?: string) => {
      const list = k ? invByStayKey.get(String(k).trim()) : undefined;
      if (!list) return;
      list.forEach((inv) => {
        if (!seen.has(inv.id)) {
          seen.add(inv.id);
          merged.push(inv);
        }
      });
    };
    collect(b.id);
    collect(b.bookingNo);
    return merged;
  };

  const handledInvoiceIds = new Set<string>();
  const handledBookingIds = new Set<string>();

  let roomPreTax = 0;
  let roomAddOnsPreTax = 0;
  let refunds = 0;

  let outputTaxable = 0;
  let outputCgst = 0;
  let outputSgst = 0;

  const pendingDueItems: FinanceHubPendingItem[] = [];

  const bookingsInRange = bookings.filter((b) => inSelectedRange(b.checkInDate || b.bookedOn));

  bookingsInRange.forEach((b) => {
    handledBookingIds.add(b.id);
    refunds = r2(refunds + (Number(b.refundAmount) || 0));

    const stL = String(b.status || '').toLowerCase().trim();
    if (stL === 'cancelled' || stL === 'no-show' || stL === 'waiting' || stL === 'waitlist' || stL === 'draft') {
      return;
    }

    const stayActiveInvoices = getStayActiveInvoices(b);
    const hasActiveStayInvoice = stayActiveInvoices.some((inv) => !isFoodOnlyFinanceHubInvoice(inv));

    if (hasActiveStayInvoice) {
      let stayGrandSum = 0;
      let stayInvPaidSum = 0;

      stayActiveInvoices.forEach((inv) => {
        handledInvoiceIds.add(inv.id);
        const parts = resolveInvoiceBillingParts(inv);
        roomPreTax = r2(roomPreTax + parts.roomNet);
        roomAddOnsPreTax = r2(roomAddOnsPreTax + parts.addOnsNet);
        outputTaxable = r2(outputTaxable + parts.taxableBase);
        outputCgst = r2(outputCgst + parts.cgst);
        outputSgst = r2(outputSgst + parts.sgst);
        stayGrandSum = r2(stayGrandSum + parts.grandTotal);
        stayInvPaidSum = r2(stayInvPaidSum + parts.amountPaid);
      });

      const bookingPaidSum =
        Array.isArray(b.payments) && b.payments.length > 0
          ? r2(b.payments.reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0))
          : Math.max(0, r2(Number(b.amountPaid) || 0));

      // Reconcile paid amount against active invoices & booking payments so post-reissue balance due
      // reflects the revised grandTotal minus actual payments received without dropping any receipt.
      const effectiveStayPaid = Math.max(stayInvPaidSum, bookingPaidSum);
      const stayDue = Math.max(0, r2(stayGrandSum - effectiveStayPaid));
      if (stayDue > 0.01) {
        pendingDueItems.push({
          id: b.id,
          bookingNo: b.bookingNo || b.id,
          customerName: b.customerName || 'Guest',
          dueAmount: stayDue,
        });
      }
      return;
    }

    // No active primary/stay invoice yet -> BookingRecord live folio covers room + uninvoiced services.
    // If an active separate food-only invoice (e.g. INV/2/2026-27-F) already billed & settled food
    // that was excluded from the reopened Room Folio, include that food invoice once here.
    const bookingHasFoodInServices =
      Array.isArray(b.otherServices) &&
      b.otherServices.some(
        (sv) =>
          sv &&
          (sv.serviceType === 'POS_FOOD' ||
            String(sv.serviceType || '').toLowerCase().includes('food') ||
            String(sv.serviceType || '').toLowerCase().includes('room service'))
      );

    stayActiveInvoices.forEach((inv) => {
      handledInvoiceIds.add(inv.id);
      if (isFoodOnlyFinanceHubInvoice(inv) && !bookingHasFoodInServices) {
        const parts = resolveInvoiceBillingParts(inv);
        roomAddOnsPreTax = r2(roomAddOnsPreTax + parts.preTaxTotal);
        outputTaxable = r2(outputTaxable + parts.taxableBase);
        outputCgst = r2(outputCgst + parts.cgst);
        outputSgst = r2(outputSgst + parts.sgst);
      }
    });

    const rm = Number(b.roomSubtotal) || 0;
    const srv = Number(b.otherServicesTotal) || 0;
    const disc = Number(b.discountAmount) || 0;
    const roomCut = Math.min(rm, disc);
    const srvCut = Math.min(srv, Math.max(0, disc - roomCut));
    roomPreTax = r2(roomPreTax + Math.max(0, rm - roomCut));
    roomAddOnsPreTax = r2(roomAddOnsPreTax + Math.max(0, srv - srvCut));

    const bkgTaxable = Math.max(0, r2(rm + srv - disc));
    const tax = b.gstInvoice ? r2(Number(b.taxAmount) || 0) : 0;
    const halfCgst = r2(tax / 2);
    const halfSgst = r2(tax - halfCgst);
    outputTaxable = r2(outputTaxable + bkgTaxable);
    outputCgst = r2(outputCgst + halfCgst);
    outputSgst = r2(outputSgst + halfSgst);

    const bDue = r2(Number(b.dueAmount) || 0);
    if (bDue > 0.01) {
      pendingDueItems.push({
        id: b.id,
        bookingNo: b.bookingNo || b.id,
        customerName: b.customerName || 'Guest',
        dueAmount: bDue,
      });
    }
  });

  // Build O(1) booking lookup so orphan/cross-date invoices can also reconcile against actual stay payments
  const bookingByKey = new Map<string, BookingRecord>();
  bookings.forEach((b) => {
    if (!b) return;
    if (b.id) bookingByKey.set(String(b.id).trim(), b);
    if (b.bookingNo) bookingByKey.set(String(b.bookingNo).trim(), b);
  });

  // Include active invoices created/reissued within the selected range whose booking check-in date fell outside it
  const orphanStayGroups = new Map<string, InvoiceRecord[]>();
  activeInvoices.forEach((inv) => {
    if (handledInvoiceIds.has(inv.id)) return;
    if (inv.bookingId && handledBookingIds.has(inv.bookingId)) return;
    const invEffectiveDate = inv.revisedAt || inv.createdAt || inv.checkOutDateTime || inv.checkInDateTime;
    if (!inSelectedRange(invEffectiveDate)) return;
    const groupKey = String(inv.bookingId || inv.bookingNo || inv.id);
    const arr = orphanStayGroups.get(groupKey);
    if (arr) arr.push(inv);
    else orphanStayGroups.set(groupKey, [inv]);
  });

  orphanStayGroups.forEach((groupInvs, groupKey) => {
    let groupGrand = 0;
    let groupPaid = 0;
    groupInvs.forEach((inv) => {
      handledInvoiceIds.add(inv.id);
      const parts = resolveInvoiceBillingParts(inv);
      roomPreTax = r2(roomPreTax + parts.roomNet);
      roomAddOnsPreTax = r2(roomAddOnsPreTax + parts.addOnsNet);
      outputTaxable = r2(outputTaxable + parts.taxableBase);
      outputCgst = r2(outputCgst + parts.cgst);
      outputSgst = r2(outputSgst + parts.sgst);
      groupGrand = r2(groupGrand + parts.grandTotal);
      groupPaid = r2(groupPaid + parts.amountPaid);
    });
    const first = groupInvs[0];
    const linkedBooking =
      bookingByKey.get(String(first?.bookingId || '').trim()) ||
      bookingByKey.get(String(first?.bookingNo || '').trim()) ||
      bookingByKey.get(String(groupKey).trim());
    const hasStayLevelInv = groupInvs.some((inv) => !isFoodOnlyFinanceHubInvoice(inv));
    let linkedBookingPaid = 0;
    if (linkedBooking && hasStayLevelInv) {
      linkedBookingPaid =
        Array.isArray(linkedBooking.payments) && linkedBooking.payments.length > 0
          ? r2(linkedBooking.payments.reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0))
          : Math.max(0, r2(Number(linkedBooking.amountPaid) || 0));
    }
    const effectiveGroupPaid = Math.max(groupPaid, linkedBookingPaid);
    const due = Math.max(0, r2(groupGrand - effectiveGroupPaid));
    if (due > 0.01) {
      pendingDueItems.push({
        id: first.bookingId || groupKey,
        bookingNo: first.bookingNo || first.invoiceNumber || groupKey,
        customerName: first.customerName || 'Guest',
        dueAmount: due,
      });
    }
  });

  // Counter-paid POS ONLY (exclude Room Charge so room-billed POS is never double-counted)
  let counterPosPreTax = 0;
  posOrders.forEach((po) => {
    if (!inSelectedRange(po.dateTime || (po as any).date || (po as any).createdAt)) return;
    if (po.paymentStatus === 'Paid' && po.paymentMethod !== 'Room Charge') {
      const sub = Number(po.subtotal) || 0;
      const disc = Number(po.discount) || 0;
      const tax = r2(Number(po.taxAmount) || 0);
      const preTax =
        sub > 0 ? Math.max(0, r2(sub - disc)) : Math.max(0, r2((Number(po.grandTotal) || 0) - tax));
      counterPosPreTax = r2(counterPosPreTax + preTax);
      const halfCgst = r2(tax / 2);
      const halfSgst = r2(tax - halfCgst);
      outputTaxable = r2(outputTaxable + preTax);
      outputCgst = r2(outputCgst + halfCgst);
      outputSgst = r2(outputSgst + halfSgst);
    }
  });

  // Counter-paid Laundry ONLY
  const counterLaundryPreTax = r2(
    laundryOrders
      .filter((lo) => inSelectedRange(lo.date) && lo.paymentStatus === 'Paid')
      .reduce((s, lo) => s + (Number(lo.totalAmount) || 0), 0)
  );

  // Miscellaneous Hotel Income
  let miscPreTax = 0;
  miscIncome.forEach((mi) => {
    if (!inSelectedRange(mi.transactionDate)) return;
    const amt = r2(Number(mi.amount) || 0);
    const rate = Number(mi.gstRate || 0);
    if (rate > 0) {
      const tax = Number(mi.gstAmount) > 0 ? r2(mi.gstAmount) : r2((amt * rate) / (100 + rate));
      const taxable = Math.max(0, r2(amt - tax));
      miscPreTax = r2(miscPreTax + taxable);
      const halfCgst = r2(tax / 2);
      const halfSgst = r2(tax - halfCgst);
      outputTaxable = r2(outputTaxable + taxable);
      outputCgst = r2(outputCgst + halfCgst);
      outputSgst = r2(outputSgst + halfSgst);
    } else {
      miscPreTax = r2(miscPreTax + amt);
      outputTaxable = r2(outputTaxable + amt);
    }
  });

  const totalPreTax = Math.max(
    0,
    r2(roomPreTax + roomAddOnsPreTax + counterPosPreTax + counterLaundryPreTax + miscPreTax - refunds)
  );
  const totalOutputGst = r2(outputCgst + outputSgst);

  // Input GST (ITC) from eligible expenses & vendor bills
  let inputTaxable = 0;
  let inputCgst = 0;
  let inputSgst = 0;

  expenses.forEach((e) => {
    if (!inSelectedRange(e.date)) return;
    const gross = r2(Number(e.amount) || 0);
    const itc = r2(Number(e.gstAmount) || 0);
    if (itc > 0) {
      inputTaxable = r2(inputTaxable + Math.max(0, gross - itc));
      const half = r2(itc / 2);
      inputCgst = r2(inputCgst + half);
      inputSgst = r2(inputSgst + r2(itc - half));
    }
  });

  vendorBills.forEach((vb) => {
    if (!inSelectedRange(vb.invoiceDate || vb.dueDate)) return;
    const itc = r2(Number(vb.gstAmount) || 0);
    if (itc > 0) {
      const half = r2(itc / 2);
      inputCgst = r2(inputCgst + half);
      inputSgst = r2(inputSgst + r2(itc - half));
    }
  });

  const totalInputItc = r2(inputCgst + inputSgst);
  const netGstPayable = Math.max(0, r2(totalOutputGst - totalInputItc));
  const itcCarriedForward = Math.max(0, r2(totalInputItc - totalOutputGst));

  const totalBillingGross = r2(totalPreTax + totalOutputGst);
  const totalPendingBalanceDue = r2(pendingDueItems.reduce((s, item) => s + item.dueAmount, 0));

  return {
    operatingRevenueBreakdown: {
      roomPreTax: r2(roomPreTax),
      roomAddOnsPreTax: r2(roomAddOnsPreTax),
      counterPosPreTax: r2(counterPosPreTax),
      counterLaundryPreTax: r2(counterLaundryPreTax),
      miscPreTax: r2(miscPreTax),
      refunds: r2(refunds),
      totalPreTax,
    },
    totalOperatingRevenue: totalPreTax,
    gstBreakdown: {
      outputTaxable: r2(outputTaxable),
      outputCgst,
      outputSgst,
      totalOutputGst,
      inputTaxable: r2(inputTaxable),
      inputCgst,
      inputSgst,
      totalInputItc,
      netGstPayable,
      itcCarriedForward,
    },
    totalBillingGross,
    pendingDueItems,
    totalPendingBalanceDue,
  };
}
