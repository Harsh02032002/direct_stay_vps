/**
 * Authoritative Finance Hub, Daily Collection, opening/closing cash, and Night Audit.
 */
import { Db } from 'mongodb';
import { r2, normalizeBillSettings } from '../utils/billCalculator';
import { buildStayBill } from '../utils/stayBilling';
import { getSettledFoodInvoiceSummaryForStay } from '../utils/undoCheckoutLifecycle';
import { getTodayIst } from '../utils/reportingDates';
import { computeHotelFinancialSummary } from '../utils/financeEngine';
import { computeFinanceHubBillingSummary } from '../utils/financeHubBilling';
import {
  computeAuthoritativeOpeningCash,
  computeDailyCollectionSheet,
} from '../utils/dailyCollectionEngine';
import { normalizePaymentDateYmd } from '../utils/canonicalPayments';
import { resolveHotelRecord } from './billingEngine';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  commitAuthoritativeStateMutation,
  releaseIdempotencyKey,
  stampEntityVersion,
} from './persistence';
import type { OpHttpResult, ServerCallerCtx, StayOperationDeps } from './stayOperations';
import type { BookingRecord, InvoiceRecord } from '../pms-integrated/types';

type AnyRec = Record<string, any>;

const normYmd = (raw: unknown): string => normalizePaymentDateYmd(raw);

function filterByHotel<T extends AnyRec>(arr: unknown, hotelId: string): T[] {
  if (!Array.isArray(arr)) return [];
  return arr.filter((x) => x && (x.hotelId || 'hotel-1') === hotelId && !x.isDemoData) as T[];
}

function mergeDailyClosings(stateClosings: AnyRec[], colClosings: AnyRec[], hotelId: string): AnyRec[] {
  const map = new Map<string, AnyRec>();
  const putAll = (list: AnyRec[]) => {
    for (const item of list) {
      if (!item || (item.hotelId || 'hotel-1') !== hotelId) continue;
      const key = String(item.id || `${normYmd(item.date)}:${item.closedBy || ''}`);
      const prev = map.get(key);
      if (!prev || Number(item._version || 0) >= Number(prev._version || 0)) map.set(key, item);
    }
  };
  putAll(colClosings);
  putAll(stateClosings);
  return Array.from(map.values()).sort((a, b) =>
    String(normYmd(b.date) || '').localeCompare(String(normYmd(a.date) || ''))
  );
}

function projectHubInvoices(invoices: AnyRec[]): InvoiceRecord[] {
  return invoices.map((inv) => {
    const rawTotal = r2(inv.finalAmount ?? inv.totalAmount ?? inv.grandTotal ?? 0);
    const rawTax = inv.isWithoutGst ? 0 : r2(inv.gst ?? inv.taxAmount ?? inv.totalTax ?? 0);
    const rawCgst = inv.isWithoutGst ? 0 : r2(inv.cgst ?? rawTax / 2);
    const rawSgst = inv.isWithoutGst ? 0 : r2(inv.sgst ?? Math.max(0, rawTax - rawCgst));
    const paid = r2(
      inv.amountPaid ?? inv.paidAmount ?? (inv.isPaid || inv.paymentStatus === 'Paid' ? rawTotal : inv.advancePaid ?? 0)
    );
    const balance =
      inv.pendingAmount !== undefined && inv.pendingAmount !== null
        ? Math.max(0, r2(inv.pendingAmount))
        : inv.balanceDue !== undefined && inv.balanceDue !== null
        ? Math.max(0, r2(inv.balanceDue))
        : Math.max(0, r2(rawTotal - paid));
    return {
      ...inv,
      id: String(inv.id || inv.invoiceNumber),
      invoiceNumber: String(inv.invoiceNumber || inv.id || ''),
      bookingId: String(inv.bookingId || inv.checkInId || ''),
      bookingNo: String(inv.bookingNo || inv.bookingId || ''),
      customerName: String(inv.guestName || inv.customerName || 'Guest'),
      grandTotal: rawTotal,
      cgst: rawCgst,
      sgst: rawSgst,
      totalTax: rawTax,
      amountPaid: paid,
      balanceDue: balance,
      createdAt: String(inv.dateCreated || inv.createdAt || inv.date || ''),
      roomCharges: r2(inv.roomCharges || 0),
      foodCharges: r2(inv.foodCharges || 0),
      discount: r2(inv.discount || 0),
    } as unknown as InvoiceRecord;
  });
}

function projectHubBookings(params: {
  hotel: AnyRec | null;
  bookings: AnyRec[];
  checkins: AnyRec[];
  invoices: AnyRec[];
  posOrders: AnyRec[];
  laundryOrders: AnyRec[];
  waterBottles: AnyRec[];
  rooms: AnyRec[];
}): BookingRecord[] {
  const { hotel, bookings, checkins, invoices, posOrders, laundryOrders, waterBottles, rooms } = params;
  const settings = normalizeBillSettings(hotel);
  const out: BookingRecord[] = [];
  const checkinById = new Map<string, AnyRec>();
  const checkinByBooking = new Map<string, AnyRec>();
  for (const c of checkins) {
    if (!c) continue;
    if (c.id) checkinById.set(String(c.id), c);
    if (c.bookingId) checkinByBooking.set(String(c.bookingId), c);
  }

  for (const rawB of bookings) {
    if (!rawB || !rawB.id) continue;
    const linkedCi = checkinById.get(String(rawB.id)) || checkinByBooking.get(String(rawB.id)) || null;
    const settledFood = getSettledFoodInvoiceSummaryForStay(invoices as any, [
      rawB.id,
      rawB.bookingNo,
      linkedCi?.id,
    ]);
    const { bill } = buildStayBill({
      booking: rawB as any,
      checkin: linkedCi as any,
      posOrders: posOrders as any,
      laundryOrders: laundryOrders as any,
      waterBottles: waterBottles as any,
      rooms: rooms as any,
      settings,
      ...(settledFood.hasSettledFoodInvoice
        ? {
            excludeFoodOrderNumbers: settledFood.billedPosOrderNumbers,
            excludeAllPriorFood: settledFood.billedPosOrderNumbers.length === 0,
            excludeFoodSettlementPayments: true,
            excludePaymentIds: settledFood.settledFoodPaymentIds,
          }
        : {}),
    });
    const roomSubtotal = r2(
      bill.legacy.roomCharges +
        bill.legacy.extraBedCharges +
        bill.legacy.extraPersonCharges +
        bill.legacy.earlyCheckInCharges +
        bill.legacy.lateCheckOutCharges
    );
    const otherServicesTotal = Math.max(0, r2(bill.subtotal - roomSubtotal));
    const payments = Array.isArray(rawB.payments)
      ? rawB.payments
      : Array.isArray(linkedCi?.payments)
      ? linkedCi.payments
      : [];
    out.push({
      ...(rawB as any),
      id: String(rawB.id),
      bookingNo: String(rawB.bookingNo || rawB.id),
      customerName: String(rawB.guestName || rawB.customerName || linkedCi?.guestName || 'Guest'),
      checkInDate: String(rawB.checkInDate || linkedCi?.checkInDate || ''),
      bookedOn: String(rawB.bookingDate || rawB.createdAt || rawB.checkInDate || ''),
      roomSubtotal,
      otherServicesTotal,
      discountAmount: r2(bill.discount || rawB.discount || rawB.discountAmount || 0),
      taxAmount: r2(bill.totalTax || 0),
      gstInvoice: !(rawB.isWithoutGst === true || linkedCi?.isWithoutGst === true || rawB.gstInvoice === false),
      totalPayable: r2(bill.grandTotal || 0),
      amountPaid: r2(bill.receipts || 0),
      dueAmount: r2(bill.balance || 0),
      refundAmount: r2(rawB.refundAmount || bill.refundDue || 0),
      payments,
    } as unknown as BookingRecord);
  }
  return out;
}

function loadHotelSlice(stateData: AnyRec, hotelId: string) {
  return {
    rooms: filterByHotel(stateData.rooms, hotelId),
    bookings: filterByHotel(stateData.bookings, hotelId),
    checkins: filterByHotel(stateData.checkins, hotelId),
    invoices: filterByHotel(stateData.invoices, hotelId),
    expenses: filterByHotel(stateData.expenses, hotelId),
    inventoryPurchases: filterByHotel(stateData.inventoryPurchases, hotelId),
    inventorySuppliers: filterByHotel(stateData.inventorySuppliers, hotelId),
    pettyCash: filterByHotel(stateData.pettyCash, hotelId),
    cashBankAccounts: filterByHotel(stateData.cashBankAccounts, hotelId),
    vouchers: filterByHotel(stateData.vouchers, hotelId),
    vendors: filterByHotel(stateData.vendors, hotelId),
    ownerPayments: filterByHotel(stateData.ownerPayments, hotelId),
    reimbursements: filterByHotel(stateData.reimbursements, hotelId),
    handovers: filterByHotel(stateData.handovers, hotelId),
    auditLogs: filterByHotel(stateData.auditLogs, hotelId),
    miscIncome: filterByHotel(stateData.miscIncome, hotelId),
    vendorBills: filterByHotel(stateData.vendorBills, hotelId),
    posOrders: filterByHotel(stateData.posOrders, hotelId),
    posAdvanceBookings: filterByHotel(stateData.posAdvanceBookings, hotelId),
    laundryOrders: filterByHotel(stateData.laundryOrders, hotelId),
    waterBottles: filterByHotel(stateData.waterBottles, hotelId),
  };
}

const hubSummaryCache = new Map<string, { revision: number; payload: any }>();

function dayFinancialsFor(
  slice: ReturnType<typeof loadHotelSlice>,
  hotel: AnyRec | null,
  dailyClosings: AnyRec[],
  date: string
) {
  const dailySheet = computeDailyCollectionSheet({
    selectedDate: date,
    rooms: slice.rooms as any,
    bookings: slice.bookings as any,
    checkins: slice.checkins as any,
    invoices: slice.invoices as any,
    expenses: slice.expenses as any,
    posOrders: slice.posOrders as any,
    posAdvanceBookings: slice.posAdvanceBookings as any,
    handovers: slice.handovers as any,
    ownerPayments: slice.ownerPayments as any,
    waterBottles: slice.waterBottles as any,
    laundryOrders: slice.laundryOrders as any,
    hotelSettings: hotel as any,
  });
  const opening = computeAuthoritativeOpeningCash({
    selectedDate: date,
    dailyClosings: dailyClosings as any,
    bookings: slice.bookings as any,
    checkins: slice.checkins as any,
    invoices: slice.invoices as any,
    posOrders: slice.posOrders as any,
    expenses: slice.expenses as any,
    handovers: slice.handovers as any,
    ownerPayments: slice.ownerPayments as any,
  });
  const expectedClosingCash = r2(
    opening.openingCash + dailySheet.totals.cash - dailySheet.totalExpenseAmt - dailySheet.autoOwnerHandover
  );
  return {
    dayFinancials: {
      date,
      totalBilling: r2(dailySheet.totals.grandTotal),
      roomRevenue: r2(dailySheet.totals.totalRoom),
      posRevenue: r2(dailySheet.totals.totalFoodAmt || dailySheet.totals.food),
      otherRevenue: r2(
        (dailySheet.totals.waterBottle || 0) + (dailySheet.totals.laundry || 0) + (dailySheet.totals.anyOthers || 0)
      ),
      paymentReceived: r2(dailySheet.totals.totalPayment),
      pendingDue: r2(dailySheet.totals.balanceDue),
      cash: r2(dailySheet.totals.cash),
      upi: r2(dailySheet.totals.upi),
      card: r2(dailySheet.totals.icici),
      expenses: r2(dailySheet.totalExpenseAmt),
      openingCash: opening.openingCash,
      expectedClosingCash,
    },
    cashDrawer: {
      date,
      openingCash: opening.openingCash,
      anchorDate: opening.anchorDate,
      anchorClosingCash: opening.anchorClosingCash,
      cashInToday: dailySheet.totals.cash,
      upiInToday: dailySheet.totals.upi,
      iciciInToday: dailySheet.totals.icici,
      cashExpensesOutToday: dailySheet.totalExpenseAmt,
      cashHandoversToday: dailySheet.autoOwnerHandover,
      expectedClosingCash,
    },
  };
}

export async function buildAuthoritativeHubSummary(
  db: Db,
  params: {
    hotelId: string;
    fromDate?: string;
    toDate?: string;
    date?: string;
    lite?: boolean;
    includePreviousDay?: boolean;
  }
) {
  const { hotelId } = params;
  const doc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  const stateData: AnyRec = doc?.data || {};
  const stateRevision = Number(stateData._stateRevision || 0);
  const cacheKey = [
    hotelId,
    params.lite ? 'day' : 'full',
    params.date || '',
    params.fromDate || '',
    params.toDate || '',
    params.includePreviousDay ? 'prev' : '',
  ].join('|');
  const cached = hubSummaryCache.get(cacheKey);
  if (cached && cached.revision === stateRevision) return cached.payload;

  const hotel = resolveHotelRecord(stateData, hotelId);
  const [colClosings] = await Promise.all([
    db.collection('daily_closings').find({ hotelId }).toArray().catch(() => []),
  ]);
  const slice = loadHotelSlice(stateData, hotelId);
  const dailyClosings = mergeDailyClosings(stateData.dailyClosings || [], colClosings as AnyRec[], hotelId);

  const todayIst = params.date ? normYmd(params.date) || getTodayIst() : getTodayIst();
  const fromDate = params.fromDate ? normYmd(params.fromDate) : undefined;
  const toDate = params.toDate ? normYmd(params.toDate) : undefined;
  const inSelectedRange = (raw?: unknown): boolean => {
    if (!fromDate && !toDate) return true;
    const ymd = normYmd(raw);
    if (!ymd) return false;
    if (fromDate && ymd < fromDate) return false;
    if (toDate && ymd > toDate) return false;
    return true;
  };
  const filterArrRange = (arr: AnyRec[], getDates: (x: AnyRec) => unknown[]) =>
    !fromDate && !toDate ? arr : arr.filter((x) => getDates(x).some((d) => inSelectedRange(d)));

  const todayPack = dayFinancialsFor(slice, hotel, dailyClosings, todayIst);
  let billingSummary: any = null;
  let financialSummary: any = null;
  if (!params.lite) {
    const hubInvoices = projectHubInvoices(slice.invoices);
    const hubBookings = projectHubBookings({
      hotel,
      bookings: slice.bookings,
      checkins: slice.checkins,
      invoices: slice.invoices,
      posOrders: slice.posOrders,
      laundryOrders: slice.laundryOrders,
      waterBottles: slice.waterBottles,
      rooms: slice.rooms,
    });
    billingSummary = computeFinanceHubBillingSummary({
      bookings: hubBookings,
      invoices: hubInvoices,
      posOrders: slice.posOrders as any,
      laundryOrders: slice.laundryOrders as any,
      miscIncome: slice.miscIncome as any,
      expenses: slice.expenses as any,
      vendorBills: slice.vendorBills as any,
      inSelectedRange,
    });
    financialSummary = computeHotelFinancialSummary({
      hotelId,
      invoices: filterArrRange(slice.invoices, (i) => [
        i.checkInDate,
        i.checkOutDate,
        i.dateCreated,
        i.invoiceDate,
        i.date,
        i.revisedAt,
      ]) as any,
      checkins: filterArrRange(slice.checkins, (c) => [c.checkInDate, c.checkOutDate, c.checkedOutDateTime]) as any,
      bookings: filterArrRange(slice.bookings, (b) => [b.checkInDate, b.checkOutDate, b.bookingDate]) as any,
      posOrders: filterArrRange(slice.posOrders, (o) => [o.date, o.createdAt]) as any,
      expenses: filterArrRange(slice.expenses, (e) => [e.date]) as any,
      inventoryPurchases: filterArrRange(slice.inventoryPurchases, (p) => [p.date]) as any,
      inventorySuppliers: slice.inventorySuppliers as any,
      pettyCash: filterArrRange(slice.pettyCash, (p) => [p.date]) as any,
      cashBankAccounts: slice.cashBankAccounts as any,
      vouchers: filterArrRange(slice.vouchers, (v) => [v.date]) as any,
      vendors: slice.vendors as any,
      ownerPayments: filterArrRange(slice.ownerPayments, (o) => [o.date]) as any,
      reimbursements: filterArrRange(slice.reimbursements, (r) => [r.date]) as any,
      dailyClosings: dailyClosings as any,
      auditLogs: slice.auditLogs as any,
    });
  }

  const previousDate = params.includePreviousDay ? shiftYmd(todayIst, -1) : null;
  const previousPack = previousDate ? dayFinancialsFor(slice, hotel, dailyClosings, previousDate) : null;

  const payload = {
    hotelId,
    stateRevision,
    date: todayIst,
    fromDate: fromDate || null,
    toDate: toDate || null,
    billingSummary,
    financialSummary,
    dayFinancials: todayPack.dayFinancials,
    previousDayFinancials: previousPack?.dayFinancials || null,
    cashDrawer: todayPack.cashDrawer,
  };
  hubSummaryCache.set(cacheKey, { revision: stateRevision, payload });
  if (hubSummaryCache.size > 40) {
    const oldest = hubSummaryCache.keys().next().value;
    if (oldest) hubSummaryCache.delete(oldest);
  }
  return payload;
}

function shiftYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map((n) => Number(n));
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export async function buildAuthoritativeDailyCollectionReport(
  db: Db,
  params: { hotelId: string; selectedDate?: string; searchTerm?: string }
) {
  const { hotelId } = params;
  const selectedDate = params.selectedDate ? normYmd(params.selectedDate) || getTodayIst() : getTodayIst();
  const doc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  const stateData: AnyRec = doc?.data || {};
  const hotel = resolveHotelRecord(stateData, hotelId);
  const colClosings = await db.collection('daily_closings').find({ hotelId }).toArray().catch(() => []);
  const slice = loadHotelSlice(stateData, hotelId);
  const dailyClosings = mergeDailyClosings(stateData.dailyClosings || [], colClosings as AnyRec[], hotelId);
  const sheet = computeDailyCollectionSheet({
    selectedDate,
    searchTerm: params.searchTerm || '',
    rooms: slice.rooms as any,
    bookings: slice.bookings as any,
    checkins: slice.checkins as any,
    invoices: slice.invoices as any,
    expenses: slice.expenses as any,
    posOrders: slice.posOrders as any,
    posAdvanceBookings: slice.posAdvanceBookings as any,
    handovers: slice.handovers as any,
    ownerPayments: slice.ownerPayments as any,
    waterBottles: slice.waterBottles as any,
    laundryOrders: slice.laundryOrders as any,
    hotelSettings: hotel as any,
  });
  const opening = computeAuthoritativeOpeningCash({
    selectedDate,
    dailyClosings: dailyClosings as any,
    bookings: slice.bookings as any,
    checkins: slice.checkins as any,
    invoices: slice.invoices as any,
    posOrders: slice.posOrders as any,
    expenses: slice.expenses as any,
    handovers: slice.handovers as any,
    ownerPayments: slice.ownerPayments as any,
  });
  const expectedClosingCash = r2(
    opening.openingCash + sheet.totals.cash - sheet.totalExpenseAmt - sheet.autoOwnerHandover
  );
  const savedClosing = dailyClosings.find((dc) => normYmd(dc?.date) === selectedDate) || null;
  return {
    hotelId,
    stateRevision: Number(stateData._stateRevision || 0),
    selectedDate,
    opening,
    openingBalance: opening.openingCash,
    expectedClosingCash,
    savedClosing,
    ...sheet,
  };
}

export async function executeAuthoritativeDailyClosing(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    mode: 'daily_closing' | 'night_audit';
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload, mode } = params;
  const dateStr = normYmd(payload.date || getTodayIst()) || getTodayIst();
  const idemKey = params.idempotencyKey || `${mode}:${hotelId}:${dateStr}:${payload.requestId || Date.now()}`;
  const claim = await claimIdempotencyKey({
    db: deps.db,
    rawDb: deps.rawDb,
    hotelId,
    scope: mode,
    key: idemKey,
    isSandbox: deps.isSandbox,
  });
  if (claim?.action === 'replay' && claim.cachedResponse) {
    return claim.cachedResponse as OpHttpResult;
  }
  try {
    const colClosings = await deps.db.collection('daily_closings').find({ hotelId }).toArray().catch(() => []);
    const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
      db: deps.db,
      rawDb: deps.rawDb,
      mongoClient: deps.mongoClient,
      isSandbox: deps.isSandbox,
      withLock: deps.withLock,
      expectedRevision: params.expectedRevision,
      changedKeys: new Set(['dailyClosings', 'auditLogs']),
      syncMemState: deps.syncMemState,
      syncDomains: deps.syncDomains,
      mutate: async (stateData, ctx) => {
        const hotel = resolveHotelRecord(stateData, hotelId);
        const slice = loadHotelSlice(stateData, hotelId);
        const existingAllClosings: AnyRec[] = Array.isArray(stateData.dailyClosings) ? stateData.dailyClosings : [];
        const mergedClosings = mergeDailyClosings(existingAllClosings, colClosings as AnyRec[], hotelId);
        const sheet = computeDailyCollectionSheet({
          selectedDate: dateStr,
          rooms: slice.rooms as any,
          bookings: slice.bookings as any,
          checkins: slice.checkins as any,
          invoices: slice.invoices as any,
          expenses: slice.expenses as any,
          posOrders: slice.posOrders as any,
          posAdvanceBookings: slice.posAdvanceBookings as any,
          handovers: slice.handovers as any,
          ownerPayments: slice.ownerPayments as any,
          waterBottles: slice.waterBottles as any,
          laundryOrders: slice.laundryOrders as any,
          hotelSettings: hotel as any,
        });
        const opening = computeAuthoritativeOpeningCash({
          selectedDate: dateStr,
          dailyClosings: mergedClosings as any,
          bookings: slice.bookings as any,
          checkins: slice.checkins as any,
          invoices: slice.invoices as any,
          posOrders: slice.posOrders as any,
          expenses: slice.expenses as any,
          handovers: slice.handovers as any,
          ownerPayments: slice.ownerPayments as any,
        });
        const resolvedOpeningCash =
          payload.openingCash !== undefined &&
          payload.openingCash !== null &&
          Number.isFinite(Number(payload.openingCash)) &&
          !opening.anchorDate
            ? r2(Number(payload.openingCash))
            : opening.openingCash;
        const systemCash = r2(
          resolvedOpeningCash + sheet.totals.cash - sheet.totalExpenseAmt - sheet.autoOwnerHandover
        );
        const rawActual = payload.actualCash ?? payload.closingCashActual ?? payload.physicalCounted;
        const actualCash =
          rawActual !== undefined && rawActual !== null && rawActual !== '' && Number.isFinite(Number(rawActual))
            ? r2(Number(rawActual))
            : systemCash;
        const discrepancy = r2(actualCash - systemCash);
        const status = Math.abs(discrepancy) < 0.01 ? 'Balanced' : 'Discrepancy Logged';
        const actor = String(payload.closedBy || caller.username || caller.role || 'Cashier').trim();
        const closingRecord = stampEntityVersion(
          {
            id: String(payload.id || `DC-${mode === 'night_audit' ? 'NA-' : ''}${dateStr}-${Date.now()}`),
            hotelId,
            date: dateStr,
            closingType: mode,
            closedBy: `${actor} (${caller.role || 'Staff'})`,
            closedAt: ctx.nowIso,
            openingCash: resolvedOpeningCash,
            roomCashCollected: r2(Math.max(0, sheet.totals.cash - sheet.totals.kitchenCash)),
            posCashCollected: r2(sheet.totals.kitchenCash),
            pettyCashOutflow: sheet.totalExpenseAmt,
            ownerHandoverCash: sheet.autoOwnerHandover,
            closingCashSystem: systemCash,
            closingCashActual: actualCash,
            expectedClosing: systemCash,
            physicalCounted: actualCash,
            discrepancy,
            upiCollected: sheet.totals.upi,
            cardCollected: sheet.totals.icici,
            status,
            notes: String(
              payload.notes ||
                payload.remarks ||
                (mode === 'night_audit' ? 'Night Audit Business Day Closed' : 'Daily Shift Reconciliation Completed')
            ).trim(),
          },
          null,
          ctx.nowIso,
          actor
        );
        const nextAllClosings = [closingRecord, ...existingAllClosings.filter((c) => c && c.id !== closingRecord.id)];
        stateData.dailyClosings = nextAllClosings;
        await deps.db.collection('daily_closings').updateOne(
          { id: closingRecord.id, hotelId },
          { $set: closingRecord },
          { upsert: true }
        );
        const auditEntry = {
          id: deps.generateAuditId(mode === 'night_audit' ? 'AUD-NA' : 'AUD-DC'),
          hotelId,
          timestamp: ctx.nowIso,
          dateTime: ctx.nowIso,
          action: mode === 'night_audit' ? 'Night Audit Closed (Authoritative)' : 'Daily Cash Closing Recorded',
          performedBy: `${caller.username || actor} (${caller.role || 'Staff'})`,
          details: `${mode} ${dateStr}: Opening ₹${resolvedOpeningCash}, Cash In ₹${sheet.totals.cash}, Expected ₹${systemCash}, Counted ₹${actualCash}, Variance ₹${discrepancy}.`,
        };
        stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];
        return {
          result: {
            status: 201,
            body: {
              success: true,
              stateRevision: ctx.revision,
              hotelId,
              closing: closingRecord,
              nextOpeningCash: actualCash,
              dailyClosings: nextAllClosings.filter((c) => c && (c.hotelId || 'hotel-1') === hotelId),
              auditLogs: (stateData.auditLogs as AnyRec[]).filter((a) => a && (a.hotelId || 'hotel-1') === hotelId),
            },
          },
        };
      },
    });
    if (claim?.recordId) {
      if (committed.result.status >= 200 && committed.result.status < 300) {
        await completeIdempotencyKey({
          db: deps.db,
          rawDb: deps.rawDb,
          recordId: claim.recordId,
          response: committed.result,
          isSandbox: deps.isSandbox,
        });
      } else {
        await releaseIdempotencyKey({ db: deps.db, rawDb: deps.rawDb, recordId: claim.recordId, isSandbox: deps.isSandbox });
      }
    }
    return committed.result;
  } catch (err) {
    if (claim?.recordId) {
      await releaseIdempotencyKey({ db: deps.db, rawDb: deps.rawDb, recordId: claim.recordId, isSandbox: deps.isSandbox });
    }
    throw err;
  }
}
