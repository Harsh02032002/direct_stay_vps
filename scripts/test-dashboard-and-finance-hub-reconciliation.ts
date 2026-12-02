/**
 * Regression suite for Dashboard Nightly Revenue & Finance Hub Date/Daybook Reconciliation:
 *  1. Long-stay multi-month room tariff prorates to 1 night on Dashboard (never dumps 140-night bill into Today's Revenue).
 *  2. Overdue unclosed historical stays do NOT leak into Today's Revenue / ADR / RevPAR.
 *  3. Dashboard server dayFinancials exposes nightlyRevenue, adr, revpar consistent across Today vs Yesterday.
 *  4. Finance Hub Card 2 (computeHotelFinancialSummary with fromDate/toDate) strictly filters payment inflows by actual payment date,
 *     prioritizing canonical checkin/booking payments[] over stale invoice.paymentHistory[] snapshots.
 *  5. Finance Hub Card 3 (computeFinanceHubBillingSummary orphanStayGroups) reconciles stale invoice paidAmount=0 against booking.payments[].
 *  6. Counter-paid POS orders with only `date` / `createdAt` (no `dateTime`) are included in both Card 1 Total Billing and Card 2 Received.
 *  7. Cross-stay duplicate payment IDs (e.g. cloned stay reusing `PAY-...-checkin`) do NOT suppress legitimate distinct-stay cash inflows.
 *  8. Malformed 3-digit day typos like '2026-11-017' normalize cleanly to '2026-11-17'.
 */
import assert from 'node:assert/strict';
import { normalizePaymentDateYmd } from '../src/utils/canonicalPayments';
import { computeFinanceHubBillingSummary } from '../src/utils/financeHubBilling';
import { computeHotelFinancialSummary } from '../src/utils/financeEngine';
import { buildAuthoritativeHubSummary } from '../src/server/financeReports';
import { mapRecordToAppBooking } from '../src/pms-integrated/IntegratedAdminPmsHub';

async function run() {
  // 1. Typo date normalization
  assert.equal(normalizePaymentDateYmd('2026-11-017'), '2026-11-17');
  assert.equal(normalizePaymentDateYmd('2026-12-01'), '2026-12-01');
  assert.equal(normalizePaymentDateYmd('2026-12-01T04:58:57.713Z'), '2026-12-01');
  assert.equal(normalizePaymentDateYmd('2026-12-01T21:01:26.304Z'), '2026-12-02');

  const hotelId = 'hotel-reg-1';
  const hotel = { id: hotelId, name: 'Regression Residency', isGstEnabled: true, roomGstRate: 5, foodGstRate: 5 };
  const rooms = Array.from({ length: 19 }, (_, idx) => ({
    id: `rm-${idx + 1}`,
    hotelId,
    number: String(101 + idx),
    category: 'Standard',
    status: idx < 2 ? 'Occupied' : 'Available',
    price: 1000,
  }));

  // Guest A: 140-night long stay @ ₹645/night (no GST) -> Today (2026-12-02) MUST count ₹645, NOT ₹90,300
  const longStayBkg: any = {
    id: 'BKG-LONG',
    hotelId,
    guestName: 'LONG STAY GUEST',
    roomNumber: '101',
    roomNumbers: ['101'],
    checkInDate: '2026-10-11',
    checkOutDate: '2027-02-28',
    bookingDate: '2026-11-28',
    nights: 140,
    roomSubtotal: 90300,
    bookingAmount: 90300,
    totalPayable: 90300,
    isWithoutGst: true,
    gstInvoice: false,
    status: 'Checked In',
    isCheckedIn: true,
    payments: [
      { id: 'PAY-L-1', amount: 3000, paymentMethod: 'UPI', date: '2026-11-017' }, // typo date -> 2026-11-17
    ],
  };
  const longStayCi: any = {
    ...longStayBkg,
    bookingId: 'BKG-LONG',
    roomRate: 645,
    totalAmount: 90300,
  };

  // Guest B: Overdue November stay (Nov 17 -> Nov 29, 12 nights, ₹27,012) still unclosed -> MUST NOT leak into Dec 2 revenue
  const overdueBkg: any = {
    id: 'BKG-OVERDUE',
    hotelId,
    guestName: 'OVERDUE GUEST',
    roomNumber: '102',
    roomNumbers: ['102'],
    checkInDate: '2026-11-17',
    checkOutDate: '2026-11-29',
    bookingDate: '2026-12-01',
    nights: 12,
    roomSubtotal: 25200,
    bookingAmount: 25200,
    gstRate: 5,
    gstAmount: 1260,
    isWithoutGst: false,
    gstInvoice: true,
    status: 'Checked In',
    isCheckedIn: true,
    payments: [],
  };
  const overdueCi: any = {
    ...overdueBkg,
    bookingId: 'BKG-OVERDUE',
    roomRate: 2100,
    totalAmount: 26460,
  };

  // Guest C: Back-dated Nov stay invoiced on Dec 1, paid on Nov 3 (stale inv.paidAmount=0 & stale paymentHistory dated Dec 1)
  const backPaidBkg: any = {
    id: 'BKG-BACK-PAID',
    hotelId,
    guestName: 'PAID NOV GUEST',
    roomNumber: '103',
    roomNumbers: ['103'],
    checkInDate: '2026-11-02',
    checkOutDate: '2026-11-03',
    bookingDate: '2026-12-01',
    nights: 1,
    roomSubtotal: 2000,
    bookingAmount: 2000,
    isWithoutGst: true,
    gstInvoice: false,
    status: 'Confirmed',
    payments: [{ id: 'PAY-BP-1', amount: 2000, paymentMethod: 'Bank Transfer', date: '2026-11-03' }],
  };
  const backPaidCi: any = {
    ...backPaidBkg,
    bookingId: 'BKG-BACK-PAID',
    roomRate: 2000,
    checkedOutDateTime: '2026-12-01T08:00:00Z',
  };
  const backPaidInv: any = {
    id: 'INV-BP-1',
    invoiceNumber: 'INV/10/2026-27',
    hotelId,
    bookingId: 'BKG-BACK-PAID',
    checkInId: 'BKG-BACK-PAID',
    guestName: 'PAID NOV GUEST',
    roomNumber: '103',
    checkInDate: '2026-11-02',
    checkOutDate: '2026-11-03',
    dateCreated: '2026-12-01',
    roomCharges: 2000,
    finalAmount: 2000,
    totalAmount: 2000,
    paidAmount: 0, // stale 0!
    amountPaid: 0,
    pendingAmount: 2000,
    isWithoutGst: true,
    isFinalInvoice: true,
    invoiceStatus: 'Finalized',
    paymentHistory: [
      // stale mirrored check-in snapshot dated Dec 1 even though booking.payments was edited to Nov 3
      { id: 'PAY-BP-1', amount: 2000, paymentMethod: 'Bank Transfer', date: '2026-12-01', notes: 'Check-in payment received at desk' },
    ],
  };

  // Guests D1 & D2: Two separate stays with identical cloned payment ID on 2026-12-01 -> BOTH ₹1,000 must count!
  const dup1Bkg: any = {
    id: 'BKG-DUP-1',
    hotelId,
    guestName: 'CLONED STAY 1',
    roomNumber: '104',
    roomNumbers: ['104'],
    checkInDate: '2026-11-16',
    checkOutDate: '2026-11-17',
    bookingDate: '2026-12-01',
    nights: 1,
    roomSubtotal: 1000,
    isWithoutGst: true,
    gstInvoice: false,
    status: 'Confirmed',
    payments: [{ id: 'PAY-CLONED-checkin', amount: 1000, paymentMethod: 'Cash', date: '2026-12-01' }],
  };
  const dup2Bkg: any = {
    id: 'BKG-DUP-2',
    hotelId,
    guestName: 'CLONED STAY 2',
    roomNumber: '105',
    roomNumbers: ['105'],
    checkInDate: '2026-11-17',
    checkOutDate: '2026-11-18',
    bookingDate: '2026-12-01',
    nights: 1,
    roomSubtotal: 1000,
    isWithoutGst: true,
    gstInvoice: false,
    status: 'Confirmed',
    payments: [{ id: 'PAY-CLONED-checkin', amount: 1000, paymentMethod: 'Cash', date: '2026-12-01' }],
  };
  const dup1Inv: any = {
    id: 'INV-DUP-1',
    invoiceNumber: 'INV/11/2026-27',
    hotelId,
    bookingId: 'BKG-DUP-1',
    checkInId: 'BKG-DUP-1',
    guestName: 'CLONED STAY 1',
    roomNumber: '104',
    checkInDate: '2026-11-16',
    checkOutDate: '2026-11-17',
    dateCreated: '2026-12-01',
    roomCharges: 1000,
    finalAmount: 1000,
    totalAmount: 1000,
    paidAmount: 1000,
    amountPaid: 1000,
    isWithoutGst: true,
    isFinalInvoice: true,
    invoiceStatus: 'Finalized',
  };
  const dup2Inv: any = {
    id: 'INV-DUP-2',
    invoiceNumber: 'INV/12/2026-27',
    hotelId,
    bookingId: 'BKG-DUP-2',
    checkInId: 'BKG-DUP-2',
    guestName: 'CLONED STAY 2',
    roomNumber: '105',
    checkInDate: '2026-11-17',
    checkOutDate: '2026-11-18',
    dateCreated: '2026-12-01',
    roomCharges: 1000,
    finalAmount: 1000,
    totalAmount: 1000,
    paidAmount: 1000,
    amountPaid: 1000,
    isWithoutGst: true,
    isFinalInvoice: true,
    invoiceStatus: 'Finalized',
  };

  // Counter-paid POS order on 2026-12-01 with ONLY `date` & `createdAt` (no `dateTime`)
  const posDec1: any = {
    id: 'POS-DEC1-1',
    hotelId,
    orderNumber: 'POS-52471',
    orderType: 'Dine In',
    guestName: 'Walk-In Diner',
    subtotal: 80,
    taxAmount: 0,
    grandTotal: 80,
    paymentMethod: 'Cash',
    paymentStatus: 'Paid',
    status: 'KOT Sent',
    date: '2026-12-01',
    createdAt: '2026-12-01 10:47',
    payments: [{ id: 'PAY-POS-1', method: 'Cash', amount: 80, time: '2026-12-01T05:17:23Z' }],
  };

  const stateDoc = {
    _id: 'FULL_PMS_BACKUP',
    data: {
      _stateRevision: 101,
      hotels: [hotel],
      rooms,
      bookings: [longStayBkg, overdueBkg, backPaidBkg, dup1Bkg, dup2Bkg],
      checkins: [longStayCi, overdueCi, backPaidCi, { ...dup1Bkg, bookingId: 'BKG-DUP-1', checkedOutDateTime: '2026-12-01T09:00:00Z' }, { ...dup2Bkg, bookingId: 'BKG-DUP-2', checkedOutDateTime: '2026-12-01T10:00:00Z' }],
      invoices: [backPaidInv, dup1Inv, dup2Inv],
      posOrders: [posDec1],
      expenses: [],
      laundryOrders: [],
      waterBottles: [],
      miscIncome: [],
      vendorBills: [],
      handovers: [],
      ownerPayments: [],
      dailyClosings: [],
      vouchers: [],
      pettyCash: [],
      cashBankAccounts: [],
      inventoryPurchases: [],
      inventorySuppliers: [],
      vendors: [],
      reimbursements: [],
      auditLogs: [],
    },
  };
  const memDb: any = {
    collection: (name: string) => ({
      findOne: async () => (name === 'pms_app_state' ? stateDoc : null),
      find: () => ({ toArray: async () => [] }),
    }),
  };

  // Test Dashboard Dec 2 vs Dec 1
  const dash = await buildAuthoritativeHubSummary(memDb, {
    hotelId,
    date: '2026-12-02',
    lite: true,
    includePreviousDay: true,
  });
  assert.equal(dash.dayFinancials.nightlyRevenue, 645, 'Dec 2 nightly revenue must be ₹645 (1 night), NOT cumulative ₹1,16,760');
  assert.equal(dash.dayFinancials.adr, 645, 'Dec 2 ADR must be ₹645');
  assert.equal(dash.dayFinancials.revpar, 34, 'Dec 2 RevPAR must be ₹34 (645/19)');
  assert.equal(dash.previousDayFinancials.nightlyRevenue, 725, 'Dec 1 nightly revenue must be ₹725 (₹645 room + ₹80 POS)');
  assert.equal(dash.previousDayFinancials.adr, 645, 'Dec 1 ADR must be ₹645');

  // Test Finance Hub Dec 1
  const finDec1 = await buildAuthoritativeHubSummary(memDb, {
    hotelId,
    fromDate: '2026-12-01',
    toDate: '2026-12-01',
    date: '2026-12-02',
    lite: false,
  });
  // The three backlog invoices belong to November. The December POS sale remains.
  assert.equal(finDec1.billingSummary.totalBillingGross, 80);
  assert.equal(finDec1.billingSummary.otherPeriodBillsSettledInRange, 2000);
  assert.equal(finDec1.billingSummary.operatingRevenueBreakdown.counterPosPreTax, 80, 'Counter POS pre-tax must be ₹80');
  // Card 2: ONLY Dec 1 dated receipts (DUP1 ₹1000 + DUP2 ₹1000 + POS ₹80 = ₹2,080); Nov 3 Bank ₹2,000 MUST NOT leak into Dec 1!
  assert.equal(finDec1.financialSummary.profitability.totalOperatingCashInflow, 2080, 'Dec 1 received must be ₹2,080 (both cloned stays + POS, zero Nov 3 leak)');
  assert.equal(finDec1.financialSummary.cashAndBank.byMethod.Cash.inflow, 2080, 'Dec 1 Cash inflow must be ₹2,080');
  assert.equal(finDec1.financialSummary.cashAndBank.byMethod['Bank Transfer'].inflow, 0, 'Nov 3 Bank Transfer MUST NOT leak into Dec 1');
  // Card 3: backPaidInv has inv.paidAmount=0, but booking.payments has ₹2,000 -> Pending Due MUST be ₹0!
  assert.equal(finDec1.billingSummary.totalPendingBalanceDue, 0, 'Orphan invoice with stale paidAmount=0 MUST reconcile against booking.payments[] -> ₹0 due');

  // Test Finance Hub Nov 3: Nov 3 Bank Transfer ₹2,000 MUST appear on Nov 3!
  const finNov3 = await buildAuthoritativeHubSummary(memDb, {
    hotelId,
    fromDate: '2026-11-03',
    toDate: '2026-11-03',
    date: '2026-12-02',
    lite: false,
  });
  assert.equal(finNov3.financialSummary.profitability.totalOperatingCashInflow, 2000, 'Nov 3 must capture the ₹2,000 Bank Transfer');
  assert.equal(finNov3.financialSummary.cashAndBank.byMethod['Bank Transfer'].inflow, 2000);

  // Test Finance Hub Nov 17: typo date '2026-11-017' ₹3,000 UPI MUST appear on Nov 17!
  const finNov17 = await buildAuthoritativeHubSummary(memDb, {
    hotelId,
    fromDate: '2026-11-17',
    toDate: '2026-11-17',
    date: '2026-12-02',
    lite: false,
  });
  assert.equal(finNov17.financialSummary.cashAndBank.byMethod.UPI.inflow, 3000, 'Typo payment date 2026-11-017 must normalize to 2026-11-17');

  // Direct computeFinanceHubBillingSummary check with orphan invoice & raw POS without dateTime
  const directBilling = computeFinanceHubBillingSummary({
    bookings: [
      {
        id: 'BKG-BACK-PAID',
        bookingNo: 'BKG-BACK-PAID',
        customerName: 'PAID NOV GUEST',
        checkInDate: '2026-11-02',
        bookedOn: '2026-11-02',
        status: 'Checked Out',
        payments: [{ id: 'P1', amount: 2000, paymentMethod: 'Bank Transfer', date: '2026-11-03' }],
      } as any,
    ],
    invoices: [
      {
        id: 'INV-BP-1',
        invoiceNumber: 'INV/10/2026-27',
        bookingId: 'BKG-BACK-PAID',
        bookingNo: 'BKG-BACK-PAID',
        customerName: 'PAID NOV GUEST',
        grandTotal: 2000,
        roomCharges: 2000,
        amountPaid: 0,
        balanceDue: 2000,
        createdAt: '2026-12-01',
      } as any,
    ],
    posOrders: [posDec1],
    inSelectedRange: (d) => normalizePaymentDateYmd(d) === '2026-12-01',
  });
  assert.equal(directBilling.totalBillingGross, 2080);
  assert.equal(directBilling.totalPendingBalanceDue, 0);

  // Direct computeHotelFinancialSummary date-scope check
  const directFin = computeHotelFinancialSummary({
    hotelId,
    fromDate: '2026-12-01',
    toDate: '2026-12-01',
    invoices: [backPaidInv],
    checkins: [backPaidCi],
    bookings: [backPaidBkg],
  });
  assert.equal(directFin.profitability.totalOperatingCashInflow, 0, 'Date-scoped computeHotelFinancialSummary must exclude Nov 3 payment on Dec 1');
  assert.equal(directFin.receivables.totalOutstanding, 0, 'Receivable must reconcile paidAmount=0 against checkin.payments[]');

  const mappedRecord = {
    id: 'OUT', customerName: 'Guest', roomNumbers: [], requirements: [], payments: [],
    status: 'Checked Out', isCheckedOut: false,
  } as any;
  assert.equal(mapRecordToAppBooking(mappedRecord, hotelId, { status: 'Confirmed' } as any).status, 'CheckedOut');
  assert.equal(mapRecordToAppBooking({ ...mappedRecord, status: 'Confirmed', isCheckedOut: true }, hotelId).status, 'CheckedOut');

  const pay = (id: string, amount: number, date: string) => ({ id, amount, date, paymentMethod: 'Cash' });
  const stay = (id: string, payments: any[], fields = {}) => ({
    id, bookingNo: id, customerName: id, checkInDate: '2026-11-30', checkOutDate: '2026-12-01',
    roomSubtotal: 100, status: 'Checked Out', isCheckedOut: true, payments, ...fields,
  } as any);
  const invoice = (bookingId: string, createdAt: string, fields = {}) => ({
    id: bookingId, bookingId, createdAt, grandTotal: 100, roomCharges: 100, ...fields,
  } as any);
  const bookings = [
    stay('range', [pay('p1', 20, '2026-11-30'), pay('p2', 30, '2026-12-01')]),
    stay('excess', [pay('p3', 110, '2026-12-01')]),
    stay('stale', [pay('p4', 100, '2026-12-01')]),
    stay('other', [pay('p5', 40, '2026-12-01')], { checkOutDate: '2026-11-30' }),
    stay('open', [], { status: 'Checked In', isCheckedOut: false, isCheckedIn: true }),
  ];
  const invoices = [
    invoice('range', '2026-12-01'),
    invoice('excess', '2026-12-01'),
    invoice('stale', '2026-12-01', { amountPaid: 300 }),
    invoice('other', '2026-11-30'),
  ];
  const onDay = (day: string) => (value: unknown) => normalizePaymentDateYmd(value) === day;
  const yesterday = computeFinanceHubBillingSummary({ bookings, invoices, inSelectedRange: onDay('2026-12-01') });
  assert.equal(yesterday.receivedInRangeForRangeBills, 240);
  assert.equal(yesterday.priorPeriodPaymentsApplied, 20);
  assert.equal(yesterday.otherPeriodBillsSettledInRange, 40);
  assert.equal(yesterday.excessPaymentsOnRangeBills, 10, 'Stale scalar paid amount cannot add credit');
  assert.equal(
    Number((yesterday.totalBillingGross - yesterday.receivedInRangeForRangeBills -
      yesterday.priorPeriodPaymentsApplied - yesterday.totalPendingBalanceDue +
      yesterday.excessPaymentsOnRangeBills).toFixed(2)),
    0,
  );
  const today = computeFinanceHubBillingSummary({ bookings, invoices, inSelectedRange: onDay('2026-12-02') });
  assert.equal(today.totalBillingGross, 0);
  assert.equal(today.totalPendingBalanceDue, 0);
  assert.equal(today.allDatesPendingBalanceDue, 210);
  assert.equal(today.allDatesPendingCount, 3);
  assert.equal(today.allDatesPendingDueItems.length, 3);
  assert.equal(today.allDatesPendingDueItems[0].dueAmount, 100);
  assert.equal(today.allDatesPendingDueItems[0].stayStatus, 'In-House');
  assert.equal(today.activeInHousePendingDue, 100);
  assert.equal(today.activeInHousePendingCount, 1);

  // Back-dated checked-out Nov stay with extraCharge/POS stamped on Dec 1 must NOT inflate Dec 1 Dashboard F&B revenue
  const backFoodState = {
    ...stateDoc,
    data: {
      ...stateDoc.data,
      _stateRevision: 102,
      posOrders: [
        ...stateDoc.data.posOrders,
        {
          id: 'POS-NOV-LATE-ENTRY',
          hotelId,
          orderNumber: 'POS-99999',
          bookingId: 'BKG-BACK-PAID',
          roomNumber: '103',
          guestName: 'PAID NOV GUEST',
          subtotal: 500,
          taxAmount: 0,
          grandTotal: 500,
          paymentMethod: 'Room Charge',
          paymentStatus: 'Unpaid',
          status: 'KOT Sent',
          date: '2026-12-01',
          createdAt: '2026-12-01 10:28',
        },
      ],
    },
  };
  const memDbBackFood: any = {
    collection: (name: string) => ({
      findOne: async () => (name === 'pms_app_state' ? backFoodState : null),
      find: () => ({ toArray: async () => [] }),
    }),
  };
  const dashCleanYday = await buildAuthoritativeHubSummary(memDbBackFood, {
    hotelId,
    date: '2026-12-02',
    lite: true,
    includePreviousDay: true,
  });
  assert.equal(dashCleanYday.previousDayFinancials.nightlyFnbRevenue, 80, 'Nov checked-out room POS entered on Dec 1 must NOT inflate Dec 1 Dashboard F&B');
  assert.equal(dashCleanYday.previousDayFinancials.nightlyRevenue, 725, 'Dec 1 Dashboard revenue must remain ₹725 (₹645 Room + ₹80 Walk-in POS)');

  console.log('ALL_DASHBOARD_AND_FINANCE_HUB_RECONCILIATION_TESTS_PASSED=OK');
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
