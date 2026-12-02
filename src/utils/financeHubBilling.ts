import { r2 } from './billCalculator';
import { collectCanonicalStayPayments, normalizePaymentDateYmd } from './canonicalPayments';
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
  roomNumbers?: string[];
  checkInDate?: string;
  checkOutDate?: string;
  stayStatus?: 'In-House' | 'Checked Out' | 'Confirmed';
  billTotal?: number;
  paidAmount?: number;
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
  receivedInRangeForRangeBills: number;
  priorPeriodPaymentsApplied: number;
  otherPeriodBillsSettledInRange: number;
  excessPaymentsOnRangeBills: number;
  allDatesPendingBalanceDue: number;
  allDatesPendingCount: number;
  allDatesPendingDueItems: FinanceHubPendingItem[];
  activeInHousePendingDue: number;
  activeInHousePendingCount: number;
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

  let roomPreTax = 0;
  let roomAddOnsPreTax = 0;
  let refunds = 0;

  let outputTaxable = 0;
  let outputCgst = 0;
  let outputSgst = 0;

  const pendingDueItems: FinanceHubPendingItem[] = [];
  const allDatesPendingDueItems: FinanceHubPendingItem[] = [];

  let receivedInRangeForRangeBills = 0;
  let priorPeriodPaymentsApplied = 0;
  let otherPeriodBillsSettledInRange = 0;
  let excessPaymentsOnRangeBills = 0;
  let allDatesPendingBalanceDue = 0;
  let allDatesPendingCount = 0;
  let activeInHousePendingDue = 0;
  let activeInHousePendingCount = 0;

  const recordGroup = (
    bills: Array<{ gross: number; date: unknown }>,
    payments: Array<{ amount: number; date?: unknown }>,
    guest: Omit<FinanceHubPendingItem, 'dueAmount'>,
    activeInHouse = false,
  ) => {
    const gross = r2(bills.reduce((sum, bill) => sum + bill.gross, 0));
    const rangeGross = r2(bills.filter((bill) => inSelectedRange(bill.date)).reduce((sum, bill) => sum + bill.gross, 0));
    const paid = r2(payments.reduce((sum, payment) => sum + payment.amount, 0));
    const rangePaid = r2(payments.filter((payment) => inSelectedRange(payment.date)).reduce((sum, payment) => sum + payment.amount, 0));
    const totalDue = Math.max(0, r2(gross - paid));
    if (totalDue > 0) {
      allDatesPendingBalanceDue = r2(allDatesPendingBalanceDue + totalDue);
      allDatesPendingCount++;
      allDatesPendingDueItems.push({
        ...guest,
        dueAmount: totalDue,
        billTotal: gross,
        paidAmount: paid,
        stayStatus: activeInHouse ? 'In-House' : guest.stayStatus || 'Checked Out',
      });
      if (activeInHouse) {
        activeInHousePendingDue = r2(activeInHousePendingDue + totalDue);
        activeInHousePendingCount++;
      }
    }

    // Apply unallocated stay-level receipts in bill-date order. A split with the
    // same bill date is one receivable. Its excess is assigned to the last bill.
    let remainingPaid = paid;
    let remainingRangePaid = rangePaid;
    let rangeDue = 0;
    const ordered = [...bills].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    ordered.forEach((bill, index) => {
      const applied = index === ordered.length - 1 ? remainingPaid : Math.min(bill.gross, Math.max(0, remainingPaid));
      const appliedInRange = index === ordered.length - 1 ? remainingRangePaid : Math.min(Math.max(0, applied), Math.max(0, remainingRangePaid));
      remainingPaid = r2(remainingPaid - applied);
      remainingRangePaid = r2(remainingRangePaid - appliedInRange);
      if (inSelectedRange(bill.date)) {
        receivedInRangeForRangeBills += appliedInRange;
        priorPeriodPaymentsApplied += applied - appliedInRange;
        excessPaymentsOnRangeBills += Math.max(0, r2(applied - bill.gross));
        rangeDue += Math.max(0, r2(bill.gross - applied));
      } else {
        otherPeriodBillsSettledInRange += appliedInRange;
      }
    });
    if (rangeGross > 0 && rangeDue > 0) pendingDueItems.push({ ...guest, dueAmount: r2(rangeDue) });
  };

  const effectiveInvoiceDate = (inv: InvoiceRecord, booking?: BookingRecord) => {
    if (inv.revisedAt) return inv.revisedAt;
    const issued = normalizePaymentDateYmd(inv.createdAt);
    const checkout = normalizePaymentDateYmd(inv.checkOutDateTime || booking?.checkOutDate);
    const checkin = normalizePaymentDateYmd(inv.checkInDateTime || booking?.checkInDate);
    const stayDate = checkout || (booking?.isBackDated ? checkin : '');
    return stayDate && issued && stayDate < issued ? stayDate : inv.createdAt || stayDate || checkin;
  };

  const addInvoice = (inv: InvoiceRecord, foodOnly = false) => {
    const parts = resolveInvoiceBillingParts(inv);
    roomPreTax = r2(roomPreTax + (foodOnly ? 0 : parts.roomNet));
    roomAddOnsPreTax = r2(roomAddOnsPreTax + (foodOnly ? parts.preTaxTotal : parts.addOnsNet));
    outputTaxable = r2(outputTaxable + parts.taxableBase);
    outputCgst = r2(outputCgst + parts.cgst);
    outputSgst = r2(outputSgst + parts.sgst);
  };

  const recordInvoices = (group: InvoiceRecord[], booking?: BookingRecord) => {
    const first = group[0];
    const bills = group.map((inv) => {
      handledInvoiceIds.add(inv.id);
      const date = effectiveInvoiceDate(inv, booking);
      if (inSelectedRange(date)) addInvoice(inv);
      return { gross: resolveInvoiceBillingParts(inv).grandTotal, date };
    });
    const canonical = collectCanonicalStayPayments({
      // Projected booking payments are the canonical stay ledger when present.
      checkin: booking,
      primaryInvoice: first,
      separateInvoices: group.slice(1),
      fallbackDate: booking?.checkInDate || first.createdAt,
    });
    const payments = canonical.length > 0
      ? canonical
      : group.map((inv, i) => ({ amount: resolveInvoiceBillingParts(inv).amountPaid, date: bills[i].date }));
    const isInHouse = Boolean(booking?.isCheckedIn && !booking.isCheckedOut);
    const isCheckedOut = Boolean(booking?.isCheckedOut || /^checked ?out$/i.test(String(booking?.status || '')));
    const rawInvRoom = (first as any).roomNumber;
    const invRooms = Array.isArray(first.roomNumbers) && first.roomNumbers.length > 0
      ? first.roomNumbers.map((s) => String(s || '').trim()).filter(Boolean)
      : rawInvRoom
      ? String(rawInvRoom).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    recordGroup(bills, payments, {
      id: booking?.id || first.bookingId || first.id,
      bookingNo: booking?.bookingNo || first.bookingNo || first.invoiceNumber,
      customerName: booking?.customerName || first.customerName || 'Guest',
      roomNumbers: booking?.roomNumbers?.length ? booking.roomNumbers : invRooms,
      checkInDate: normalizePaymentDateYmd(booking?.checkInDate || first.checkInDateTime) || undefined,
      checkOutDate: normalizePaymentDateYmd(booking?.checkOutDate || first.checkOutDateTime) || undefined,
      stayStatus: isInHouse ? 'In-House' : isCheckedOut ? 'Checked Out' : 'Checked Out',
    }, isInHouse);
  };

  bookings.forEach((b) => {
    const billDate = b.checkInDate || b.bookedOn;
    const inRange = inSelectedRange(billDate);
    if (inRange) refunds = r2(refunds + (Number(b.refundAmount) || 0));

    const stL = String(b.status || '').toLowerCase().trim();
    if (stL === 'cancelled' || stL === 'no-show' || stL === 'waiting' || stL === 'waitlist' || stL === 'draft') {
      return;
    }

    const stayActiveInvoices = getStayActiveInvoices(b);
    const hasActiveStayInvoice = stayActiveInvoices.some((inv) => !isFoodOnlyFinanceHubInvoice(inv));

    if (hasActiveStayInvoice) {
      recordInvoices(stayActiveInvoices, b);
      return;
    }

    const bookingHasFoodInServices = b.otherServices?.some((service) =>
      /food|room service/i.test(service?.serviceType || '')
    );
    const separateFood = stayActiveInvoices.filter((inv) => !handledInvoiceIds.has(inv.id));
    if (!bookingHasFoodInServices && separateFood.length > 0) recordInvoices(separateFood);
    else separateFood.forEach((inv) => handledInvoiceIds.add(inv.id));

    const room = Math.max(0, Number(b.roomSubtotal) || 0);
    const services = Math.max(0, Number(b.otherServicesTotal) || 0);
    const discount = Math.max(0, Number(b.discountAmount) || 0);
    const preTax = Math.max(0, r2(room + services - discount));
    const tax = b.gstInvoice ? r2(Number(b.taxAmount) || 0) : 0;
    if (inRange) {
      const roomNet = Math.min(preTax, Math.max(0, room - discount));
      roomPreTax = r2(roomPreTax + roomNet);
      roomAddOnsPreTax = r2(roomAddOnsPreTax + preTax - roomNet);
      outputTaxable = r2(outputTaxable + preTax);
      const cgst = r2(tax / 2);
      outputCgst = r2(outputCgst + cgst);
      outputSgst = r2(outputSgst + tax - cgst);
    }

    const excludedFoodIds = new Set(separateFood.flatMap((inv) =>
      collectCanonicalStayPayments({ primaryInvoice: inv }).map((payment) => payment.id)
    ));
    const canonical = collectCanonicalStayPayments({ booking: b }).filter((payment) =>
      bookingHasFoodInServices || !excludedFoodIds.has(payment.id)
    );
    const gross = r2(preTax + tax);
    const isInHouse = Boolean(b.isCheckedIn && !b.isCheckedOut);
    const isCheckedOut = Boolean(b.isCheckedOut || /^checked ?out$/i.test(String(b.status || '')));
    recordGroup([{ gross, date: billDate }], canonical.length ? canonical : [
      { amount: Number(b.amountPaid) || 0, date: billDate },
    ], {
      id: b.id,
      bookingNo: b.bookingNo || b.id,
      customerName: b.customerName || 'Guest',
      roomNumbers: Array.isArray(b.roomNumbers) ? b.roomNumbers : [],
      checkInDate: normalizePaymentDateYmd(b.checkInDate) || undefined,
      checkOutDate: normalizePaymentDateYmd(b.checkOutDate) || undefined,
      stayStatus: isInHouse ? 'In-House' : isCheckedOut ? 'Checked Out' : 'Confirmed',
    }, isInHouse);
  });

  const orphanStayGroups = new Map<string, InvoiceRecord[]>();
  for (const inv of activeInvoices) {
    if (handledInvoiceIds.has(inv.id)) continue;
    const key = String(inv.bookingId || inv.bookingNo || inv.id);
    const group = orphanStayGroups.get(key) || [];
    group.push(inv);
    orphanStayGroups.set(key, group);
  }
  orphanStayGroups.forEach((invoices) => recordInvoices(invoices));

  const stayBillingGross = r2((roomPreTax + roomAddOnsPreTax) + outputCgst + outputSgst);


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

  const totalBillingGross = r2(roomPreTax + roomAddOnsPreTax + counterPosPreTax + counterLaundryPreTax + miscPreTax + totalOutputGst);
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
    receivedInRangeForRangeBills: r2(receivedInRangeForRangeBills + totalBillingGross - stayBillingGross),
    priorPeriodPaymentsApplied: r2(priorPeriodPaymentsApplied),
    otherPeriodBillsSettledInRange: r2(otherPeriodBillsSettledInRange),
    excessPaymentsOnRangeBills: r2(excessPaymentsOnRangeBills),
    allDatesPendingBalanceDue,
    allDatesPendingCount,
    allDatesPendingDueItems: allDatesPendingDueItems.sort((a, b) => b.dueAmount - a.dueAmount),
    activeInHousePendingDue,
    activeInHousePendingCount,
  };
}
