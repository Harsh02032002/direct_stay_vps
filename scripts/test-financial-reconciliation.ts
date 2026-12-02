import assert from 'node:assert/strict';
import { calculateBill, DEFAULT_BILL_SETTINGS, r2 } from '../src/utils/billCalculator';
import { invoiceRecordToPrintHtml } from '../src/utils/pdfDownload';
import {
  computeDailyCollectionSheet,
  computeAuthoritativeOpeningCash,
} from '../src/components/DailyCollectionSheet';
import { computeHotelFinancialSummary } from '../src/utils/financeEngine';
import { collectCanonicalStayPayments } from '../src/utils/canonicalPayments';
import {
  buildMergedCombinedInvoice,
  buildStayBill,
  formatIstTime12h,
  isHistoricalInvoiceSnapshot,
  isSeparateFoodOnlyInvoiceRecord,
  reconcileScopedStayInvoice,
  resolveInvoiceSnapshotSchedule,
  toInvoicePrintData,
  hotelToPrintHotel,
} from '../src/utils/stayBilling';
import { renderInvoiceHtml } from '../src/utils/printTemplates';
import { computeFinanceHubBillingSummary } from '../src/utils/financeHubBilling';
import {
  getSettledFoodInvoiceSummaryForStay,
  mergeRetainedPaymentsOnUndoCheckout,
} from '../src/utils/undoCheckoutLifecycle';

// ---------------------------------------------------------------------------
// Realistic fixture mirroring Booking GP-BKG-491033 (Room 101, Rahul Verma)
// All totals derived dynamically — never hardcoded in app logic!
// ---------------------------------------------------------------------------
const sampleHotel = {
  id: 'hotel-test-1',
  name: 'Harsh',
  address: 'V5 Road, Sector 37A, Chandigarh',
  phoneNumber: '+919464165010',
  emailAddress: 'harshdeepbca503@gmail.com',
  checkInTime: '12:00',
  checkOutTime: '11:00',
  roomGstRate: 5,
  foodGstRate: 5,
};

const samplePosOrder: any = {
  id: 'pos-1796053345619',
  orderNumber: 'POS-63394',
  orderType: 'Room Service',
  roomNumber: '101',
  bookingId: 'GP-BKG-491033',
  guestName: 'Rahul Verma',
  items: [
    { itemId: 'i1', itemName: 'Panner', quantity: 1, price: 180, total: 180 },
    { itemId: 'i2', itemName: 'Butter Naan', quantity: 1, price: 180, total: 180 },
  ],
  subtotal: 360,
  discount: 0,
  taxAmount: 18,
  gstRate: 5,
  grandTotal: 378,
  paymentMethod: 'Room Charge',
  paymentStatus: 'Unpaid',
  postToRoomBill: true,
  date: '2026-11-30',
};

const sampleCheckin: any = {
  id: 'GP-BKG-491033',
  bookingId: 'GP-BKG-491033',
  guestName: 'Rahul Verma',
  mobile: '9811223344',
  roomNumber: '101',
  roomType: 'Deluxe',
  checkInDate: '2026-11-30',
  checkOutDate: '2026-11-30',
  arrivalTime: '08:41 PM',
  checkedOutDateTime: '2026-11-30T17:06:03.257Z',
  isHourlyStay: false,
  adults: 2,
  children: 3,
  roomRate: 8000,
  extraPersonCount: 3,
  extraPersonRate: 500,
  extraPersonNights: 2,
  extraPersonChargeApplied: 3000,
  discount: 500,
  gstRate: 5,
  checkoutUndoSnapshot: {
    guest: { checkOutDate: '2026-12-02' },
    booking: { checkOutDate: '2026-12-02' },
  },
  payments: [
    { id: 'PAY-GP-BKG-491033-checkin', amount: 2000, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Check-in payment received at desk' },
    { id: 'PAY-CO-1-room-1', amount: 8962.5, paymentMethod: 'Cash', dateTime: '2026-11-30T17:06:03.257Z', notes: 'Room Bill Hybrid Settlement (Cash)' },
    { id: 'PAY-CO-1-room-2', amount: 8962.5, paymentMethod: 'UPI', dateTime: '2026-11-30T17:06:03.257Z', notes: 'Room Bill Hybrid Settlement (UPI)' },
    { id: 'PAY-CO-1-food-1', amount: 189, paymentMethod: 'Cash', dateTime: '2026-11-30T17:06:03.257Z', notes: 'Food Bill Hybrid Settlement (Cash)' },
    { id: 'PAY-CO-1-food-2', amount: 189, paymentMethod: 'UPI', dateTime: '2026-11-30T17:06:03.257Z', notes: 'Food Bill Hybrid Settlement (UPI)' },
  ],
};

const roomSplitInvoice: any = {
  id: 'INV-STAY-GP-BKG-491033',
  invoiceNumber: 'INV/1/2026-27',
  bookingId: 'GP-BKG-491033',
  checkInId: 'GP-BKG-491033',
  guestName: 'Rahul Verma',
  guestMobile: '9811223344',
  roomNumber: '101',
  roomNumbers: ['101'],
  checkInDate: '2026-11-30',
  checkOutDate: '2026-11-30',
  nights: 2,
  roomCharges: 16000,
  extraPersonCharges: 3000,
  fineCharges: 500,
  otherCharges: 500,
  foodCharges: 0,
  subtotal: 19500,
  discount: 500,
  taxableAmount: 18500,
  gstRate: 5,
  gst: 925,
  cgst: 462.5,
  sgst: 462.5,
  taxAmount: 925,
  taxRows: [{ rate: 5, taxable: 18500, cgst: 462.5, sgst: 462.5, tax: 925 }],
  isWithoutGst: false,
  invoiceType: 'Tax Invoice',
  finalAmount: 19925,
  totalAmount: 19925,
  paidAmount: 19925,
  amountPaid: 19925,
  pendingAmount: 0,
  isPaid: true,
  paymentStatus: 'Paid',
  invoiceStatus: 'Finalized',
  invoiceScope: 'room_only',
  isFoodRoomSplitSettled: true,
  billEngine: 'v2',
  dateCreated: '2026-11-30',
  ledgerLines: [
    { type: 'charge', dateLabel: '2 Nights', roomNumber: '101', description: 'Room Charges @ 8,000.00', sac: '996311', charges: 16000, receipts: 0, kind: 'room', sourceId: 'room-101' },
    { type: 'charge', dateLabel: '', roomNumber: '101', description: 'Extra Person (3 × ₹500 × 2N)', sac: '996311', charges: 3000, receipts: 0, kind: 'extra_person', sourceId: 'xpax-1' },
    { type: 'charge', dateLabel: '2026-11-30', roomNumber: '101', description: 'Damage Fine: Glass Broken', sac: '', charges: 500, receipts: 0, kind: 'fine', sourceId: 'EC-FINE-1' },
    { type: 'discount', dateLabel: '', roomNumber: '101', description: 'Less: Discount', sac: '', charges: -500, receipts: 0 },
    { type: 'tax', dateLabel: '', roomNumber: '101', description: 'CGST @ 2.5%', sac: '', charges: 462.5, receipts: 0 },
    { type: 'tax', dateLabel: '', roomNumber: '101', description: 'SGST @ 2.5%', sac: '', charges: 462.5, receipts: 0 },
    { type: 'receipt', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Receipt — UPI\nPrior Advance Applied to Room Bill', sac: '', charges: 0, receipts: 2000, sourceId: 'pay-room-adv-1' },
    { type: 'receipt', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Receipt — Cash\nRoom Bill Hybrid Settlement (Cash)', sac: '', charges: 0, receipts: 8962.5, sourceId: 'pay-room-1' },
    { type: 'receipt', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Receipt — UPI\nRoom Bill Hybrid Settlement (UPI)', sac: '', charges: 0, receipts: 8962.5, sourceId: 'pay-room-2' },
  ],
  paymentHistory: [
    { id: 'pay-room-adv-1', amount: 2000, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Prior Advance Applied to Room Bill' },
    { id: 'pay-room-1', amount: 8962.5, paymentMethod: 'Cash', date: '2026-11-30', notes: 'Room Bill Hybrid Settlement (Cash)' },
    { id: 'pay-room-2', amount: 8962.5, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Room Bill Hybrid Settlement (UPI)' },
  ],
};

// TEST 1: Room Bill Print (room_only) MUST preserve Damage Fine ₹500 => Grand Total ₹19,925 and Total Paid ₹19,925
const roomOnlyHtml = invoiceRecordToPrintHtml(
  roomSplitInvoice,
  sampleHotel as any,
  sampleCheckin,
  null,
  'room_only',
  [samplePosOrder]
);
assert.ok(roomOnlyHtml.includes('19,925.00'), 'Room Bill Print must show Grand Total 19,925.00 (NOT 19,425.00)');
assert.ok(!roomOnlyHtml.includes('19,425.00'), 'Room Bill Print must NEVER show truncated 19,425.00');
assert.ok(roomOnlyHtml.includes('18,500.00'), 'Room Bill Print must show Taxable Subtotal 18,500.00');
assert.ok(roomOnlyHtml.includes('925.00'), 'Room Bill Print must show GST 925.00');
assert.ok(roomOnlyHtml.includes('500.00'), 'Room Bill Print must show Non-Taxable Damage Fine 500.00');
assert.ok(roomOnlyHtml.includes('8,962.50'), 'Room Bill Print must show Cash & UPI 8,962.50 payments');
assert.ok(roomOnlyHtml.includes('2,000.00'), 'Room Bill Print must show 2,000.00 advance payment');
assert.ok(roomOnlyHtml.includes('Room Charges @ 8,000.00'), 'Room Bill Print must preserve nightly tariff 8,000.00');

// Also check combined-source room_only extraction (when room_only is extracted from a combined invoice that has fine + food!)
const combinedBill = calculateBill({
  charges: [
    { id: 'r1', kind: 'room', description: 'Room Charges', amount: 16000, rate: 8000, nights: 2, roomNumber: '101' },
    { id: 'ep1', kind: 'extra_person', description: 'Extra Person (3 × ₹500 × 2N)', amount: 3000, roomNumber: '101' },
    { id: 'f1', kind: 'fine', description: 'Damage Fine: Glass Broken', amount: 500, roomNumber: '101' },
    { id: 'fd1', kind: 'food', description: 'Panner (1 × ₹180.00) [Order #POS-63394]', amount: 180, quantity: 1, rate: 180, itemName: 'Panner', orderNo: 'POS-63394', roomNumber: '101' },
    { id: 'fd2', kind: 'food', description: 'Butter Naan (1 × ₹180.00) [Order #POS-63394]', amount: 180, quantity: 1, rate: 180, itemName: 'Butter Naan', orderNo: 'POS-63394', roomNumber: '101' },
  ],
  payments: [
    { id: 'p1', amount: 2000, method: 'UPI', date: '2026-11-30', note: 'Advance' },
    { id: 'p2', amount: 8962.5, method: 'Cash', date: '2026-11-30', note: 'Room Bill Settlement' },
    { id: 'p3', amount: 8962.5, method: 'UPI', date: '2026-11-30', note: 'Room Bill Settlement' },
    { id: 'p4', amount: 189, method: 'Cash', date: '2026-11-30', note: 'Food Bill Settlement' },
    { id: 'p5', amount: 189, method: 'UPI', date: '2026-11-30', note: 'Food Bill Settlement' },
  ],
  discount: 500,
  gstEnabled: true,
  settings: DEFAULT_BILL_SETTINGS,
});
assert.equal(r2(combinedBill.grandTotal), 20303, 'Combined bill grandTotal must be 20,303');
assert.equal(r2(combinedBill.receipts), 20303, 'Combined bill receipts must be 20,303');
assert.equal(r2(combinedBill.balance), 0, 'Combined bill balance must be 0');

const combinedAsRoomOnlyHtml = invoiceRecordToPrintHtml(
  {
    ...roomSplitInvoice,
    foodCharges: 360,
    subtotal: combinedBill.subtotal,
    taxableAmount: combinedBill.taxableAmount,
    gst: combinedBill.totalTax,
    cgst: combinedBill.cgst,
    sgst: combinedBill.sgst,
    taxAmount: combinedBill.totalTax,
    taxRows: combinedBill.taxRows,
    finalAmount: combinedBill.grandTotal,
    totalAmount: combinedBill.grandTotal,
    paidAmount: combinedBill.receipts,
    ledgerLines: combinedBill.lines,
    paymentHistory: combinedBill.paymentItems?.map((p) => ({
      id: p.id,
      amount: p.amount,
      paymentMethod: p.method,
      date: p.date,
      notes: p.note,
    })),
  },
  sampleHotel as any,
  sampleCheckin,
  null,
  'room_only',
  [samplePosOrder]
);
assert.ok(combinedAsRoomOnlyHtml.includes('19,925.00'), 'Room-only extraction from combined invoice must also equal 19,925.00');
assert.ok(!combinedAsRoomOnlyHtml.includes('19,425.00'), 'Room-only extraction must NEVER equal 19,425.00');

// TEST 2A: Damage Fine row MUST NOT inherit stay's 2 Nights (shows date + 500.00) on Room Bill Print (HOTEL M M PRESTIGE ledger)
const fineRowMatch = roomOnlyHtml.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*Damage Fine: Glass Broken[\s\S]*?<\/tr>/);
assert.ok(fineRowMatch, 'Room Bill Print must include Damage Fine row');
assert.ok(
  fineRowMatch[0].includes('500.00') && !fineRowMatch[0].includes('2 Nights') && !fineRowMatch[0].includes('>2</td>'),
  `Damage Fine row must show 500.00 without inheriting 2 Nights: got ${fineRowMatch[0]}`
);
// Room Charges row MUST show 2 Nights & @ 8,000.00 & 996311 & 16,000.00
const roomRowMatch = roomOnlyHtml.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*Room Charges @ 8,000\.00[\s\S]*?<\/tr>/);
assert.ok(
  roomRowMatch && roomRowMatch[0].includes('2 Nights') && roomRowMatch[0].includes('996311') && roomRowMatch[0].includes('16,000.00'),
  'Room Charges row must show 2 Nights, HSN/SAC 996311, nightly tariff 8,000.00, and 16,000.00'
);

// TEST 2B: Early Checkout duration MUST distinguish Same-Day Early Check-Out from 2 Billable Nights (NEVER "1 Day-Use"!)
assert.ok(
  roomOnlyHtml.includes('Same-Day Early Check-Out') && roomOnlyHtml.includes('2 Billable Nights'),
  'Room Bill must clearly distinguish Same-Day Early Check-Out vs 2 Billable Nights'
);
assert.ok(roomOnlyHtml.includes('02-Dec-2026'), 'Room Bill must show Planned Out 02-Dec-2026');
assert.ok(!roomOnlyHtml.includes('1 Day-Use'), 'Early checkout of 2-night booking must NEVER show "1 Day-Use"');

// TEST 2C: Split Food Invoice INV/2/2026-27-F rendered via default filterKind='all' (Sidebar Preview / Download PDF / Print)
const foodSplitInvoice: any = {
  id: 'INV-FOOD-GP-BKG-491033-3269',
  invoiceNumber: 'INV/2/2026-27-F',
  bookingId: 'GP-BKG-491033',
  checkInId: 'GP-BKG-491033',
  guestName: 'Rahul Verma',
  guestMobile: '9811223344',
  roomNumber: '101',
  roomNumbers: ['101'],
  checkInDate: '2026-11-30',
  checkOutDate: '2026-11-30',
  nights: 2,
  roomCharges: 0,
  foodCharges: 360,
  subtotal: 360,
  discount: 0,
  taxableAmount: 360,
  gstRate: 5,
  gst: 18,
  cgst: 9,
  sgst: 9,
  taxAmount: 18,
  taxRows: [{ rate: 5, taxable: 360, cgst: 9, sgst: 9, tax: 18 }],
  isWithoutGst: false,
  invoiceType: 'Tax Invoice',
  finalAmount: 378,
  totalAmount: 378,
  paidAmount: 378,
  amountPaid: 378,
  pendingAmount: 0,
  isPaid: true,
  paymentStatus: 'Paid',
  invoiceStatus: 'Finalized',
  invoiceScope: 'food_only',
  isSeparateInvoice: true,
  isFoodRoomSplitSettled: true,
  billEngine: 'v2',
  dateCreated: '2026-11-30',
  ledgerLines: [
    { type: 'charge', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Panner (1 × ₹180.00) [Order #POS-63394]', sac: '996331', charges: 180, receipts: 0, kind: 'food', sourceId: 'food-split-0' },
    { type: 'charge', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Butter Naan (1 × ₹180.00) [Order #POS-63394]', sac: '996331', charges: 180, receipts: 0, kind: 'food', sourceId: 'food-split-1' },
    { type: 'tax', dateLabel: '', roomNumber: '101', description: 'CGST @ 2.5%', sac: '', charges: 9, receipts: 0 },
    { type: 'tax', dateLabel: '', roomNumber: '101', description: 'SGST @ 2.5%', sac: '', charges: 9, receipts: 0 },
    { type: 'receipt', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Receipt — Cash\nFood Bill Hybrid Settlement (Cash)', sac: '', charges: 0, receipts: 189, sourceId: 'pay-f1' },
    { type: 'receipt', dateLabel: '30-Nov-2026', roomNumber: '101', description: 'Receipt — UPI\nFood Bill Hybrid Settlement (UPI)', sac: '', charges: 0, receipts: 189, sourceId: 'pay-f2' },
  ],
  paymentHistory: [
    { id: 'pay-f1', amount: 189, paymentMethod: 'Cash', date: '2026-11-30', notes: 'Food Bill Hybrid Settlement (Cash)' },
    { id: 'pay-f2', amount: 189, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Food Bill Hybrid Settlement (UPI)' },
  ],
};

for (const fk of ['all', 'food_only'] as const) {
  const foodHtml = invoiceRecordToPrintHtml(
    foodSplitInvoice,
    sampleHotel as any,
    sampleCheckin,
    null,
    fk,
    [samplePosOrder]
  );
  assert.ok(foodHtml.includes('RESTAURANT &amp; FOOD TAX INVOICE'), `[${fk}] Must render Separate Restaurant & Food Tax Invoice title`);
  assert.ok(foodHtml.includes('INV/2/2026-27-F'), `[${fk}] Must show INV/2/2026-27-F`);
  assert.ok(foodHtml.includes('Panner'), `[${fk}] Must preserve dish name Panner`);
  assert.ok(foodHtml.includes('Butter Naan'), `[${fk}] Must preserve dish name Butter Naan`);
  assert.ok(foodHtml.includes('POS-63394'), `[${fk}] Must preserve POS order ref POS-63394`);
  assert.ok(foodHtml.includes('Unit Rate'), `[${fk}] Must include Unit Rate column`);
  assert.ok(foodHtml.includes('Rs. 180.00'), `[${fk}] Must show unit rate & amount Rs. 180.00`);
  assert.ok(foodHtml.includes('360.00') && foodHtml.includes('18.00') && foodHtml.includes('378.00'), `[${fk}] Must preserve exact ₹360 + ₹18 GST = ₹378`);
  assert.ok(foodHtml.includes('189.00'), `[${fk}] Must show Cash ₹189 + UPI ₹189 payments`);
  assert.ok(!foodHtml.includes('1 Day-Use'), `[${fk}] Must NEVER mislabel early checkout as 1 Day-Use`);

  const pannerRow = foodHtml.match(/Panner[\s\S]*?<\/tr>/);
  const naanRow = foodHtml.match(/Butter Naan[\s\S]*?<\/tr>/);
  assert.ok(pannerRow && pannerRow[0].includes('>1</td>') && !pannerRow[0].includes('>2</td>'), `[${fk}] Panner qty must be 1 (NOT 2)`);
  assert.ok(naanRow && naanRow[0].includes('>1</td>') && !naanRow[0].includes('>2</td>'), `[${fk}] Butter Naan qty must be 1 (NOT 2)`);
}

// TEST 2D: Combined invoice preserves actual POS dish names (not collapsed to generic "Food Bill"), dish qty=1, fine qty=1, nightly rate ₹8,000, total ₹20,303
const combinedHtml = invoiceRecordToPrintHtml(
  {
    ...roomSplitInvoice,
    foodCharges: 360,
    subtotal: combinedBill.subtotal,
    taxableAmount: combinedBill.taxableAmount,
    gst: combinedBill.totalTax,
    cgst: combinedBill.cgst,
    sgst: combinedBill.sgst,
    taxAmount: combinedBill.totalTax,
    taxRows: combinedBill.taxRows,
    finalAmount: combinedBill.grandTotal,
    totalAmount: combinedBill.grandTotal,
    paidAmount: combinedBill.receipts,
    ledgerLines: combinedBill.lines,
    paymentHistory: combinedBill.paymentItems?.map((p) => ({
      id: p.id,
      amount: p.amount,
      paymentMethod: p.method,
      date: p.date,
      notes: p.note,
    })),
  },
  sampleHotel as any,
  sampleCheckin,
  null,
  'all',
  [samplePosOrder]
);
assert.ok(combinedHtml.includes('20,303.00'), 'Combined invoice must show ₹20,303.00');
assert.ok(combinedHtml.includes('Room Charges @ 8,000.00'), 'Combined invoice must preserve nightly tariff ₹8,000.00');
assert.ok(
  combinedHtml.includes('Order #POS-63394') && !combinedHtml.includes('Panner') && !combinedHtml.includes('Butter Naan'),
  'Combined invoice must show summary Order #POS-63394 + ₹360.00 WITHOUT item-wise dish rows'
);
const cmbFoodSummaryRow = combinedHtml.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*Order #POS-63394[\s\S]*?<\/tr>/);
const cmbFineRow = combinedHtml.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*Damage Fine: Glass Broken[\s\S]*?<\/tr>/);
assert.ok(cmbFoodSummaryRow && cmbFoodSummaryRow[0].includes('360.00'), 'Combined invoice Food summary must show ₹360.00');
assert.ok(cmbFineRow && cmbFineRow[0].includes('500.00') && !cmbFineRow[0].includes('2 Nights'), 'Combined invoice Damage Fine row must show 500.00 without inheriting 2 Nights');

// ===========================================================================
// TEST 3: COLLECTION REPORT vs FINANCE HUB CROSS-MODULE RECONCILIATION
// (GP-BKG-491033: Split Room ₹19,925 + Food ₹378 = ₹20,303, 5 transactions)
// ===========================================================================
const sampleBooking: any = {
  id: 'GP-BKG-491033',
  hotelId: 'hotel-test-1',
  guestName: 'Rahul Verma ',
  roomNumber: '101',
  checkInDate: '2026-11-30',
  checkOutDate: '2026-11-30',
  nights: 2,
  bookingDate: '2026-11-30',
  bookingAmount: 16000,
  advanceAmount: 2000,
  paymentMethod: 'UPI',
  status: 'CheckedOut',
  isCheckedOut: true,
  amountPaid: 20303,
  dueAmount: 0,
  payments: [
    { id: 'PAY-GP-BKG-491033-checkin', bookingId: 'GP-BKG-491033', amount: 2000, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Check-in payment received at desk' },
  ],
};
const roomSplitWithHotel = { ...roomSplitInvoice, hotelId: 'hotel-test-1', guestName: 'Rahul Verma ' };
const foodSplitWithHotel = { ...foodSplitInvoice, hotelId: 'hotel-test-1', guestName: 'Rahul Verma ' };
const checkinWithHotel = { ...sampleCheckin, hotelId: 'hotel-test-1', guestName: 'Rahul Verma ' };
const posWithHotel = { ...samplePosOrder, hotelId: 'hotel-test-1' };

// 3A. Daily Collection Sheet on 2026-11-30 MUST reconcile to EXACT ₹20,303 (NOT ₹40,228!)
const dcsDay1 = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [roomSplitWithHotel, foodSplitWithHotel],
  posOrders: [posWithHotel],
  expenses: [],
  handovers: [],
  ownerPayments: [],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
assert.equal(dcsDay1.reportRows.length, 1, 'GP-BKG-491033 must produce exactly 1 stay row');
assert.equal(dcsDay1.totals.food, 360, 'Daily Collection Sheet must include split Food Bill ₹360');
assert.equal(dcsDay1.totals.gst, 943, 'Daily Collection Sheet must include Room GST ₹925 + Food GST ₹18 = ₹943');
assert.equal(dcsDay1.totals.anyOthers, 500, 'Daily Collection Sheet must include Damage Fine ₹500');
assert.equal(dcsDay1.totals.grandTotal, 20303, 'Daily Collection Sheet Grand Total must be ₹20,303');
assert.equal(dcsDay1.totals.cash, 9151.5, 'Cash collection MUST be ₹9,151.50 (NOT ₹18,114)');
assert.equal(dcsDay1.totals.upi, 11151.5, 'UPI collection MUST be ₹11,151.50 (NOT ₹22,114)');
assert.equal(dcsDay1.totals.totalPayment, 20303, 'Total collection MUST be ₹20,303 (NOT ₹40,228)');
assert.equal(dcsDay1.totals.balanceDue, 0, 'Balance due MUST be ₹0');

// 3B. Next-Day Isolation (2026-12-01): Opening Cash = ₹9,151.50, New Daily Collection = ₹0!
const openingDay2 = computeAuthoritativeOpeningCash({
  selectedDate: '2026-12-01',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [roomSplitWithHotel, foodSplitWithHotel],
  posOrders: [posWithHotel],
  expenses: [],
  handovers: [],
  ownerPayments: [],
});
assert.equal(openingDay2.openingCash, 9151.5, 'Next-day Opening Cash carry-forward MUST equal exact ₹9,151.50 physical cash');
const dcsDay2 = computeDailyCollectionSheet({
  selectedDate: '2026-12-01',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [roomSplitWithHotel, foodSplitWithHotel],
  posOrders: [posWithHotel],
  expenses: [],
  handovers: [],
  ownerPayments: [],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-12-01',
});
assert.equal(dcsDay2.totals.cash, 0, 'Next-day new Cash collection MUST be ₹0');
assert.equal(dcsDay2.totals.upi, 0, 'Next-day new UPI collection MUST be ₹0');
assert.equal(dcsDay2.totals.totalPayment, 0, 'Next-day new Total collection MUST be ₹0');

// 3C. Finance Hub (`computeHotelFinancialSummary`) MUST ALSO equal exact ₹20,303 (Cash ₹9,151.50 + UPI ₹11,151.50)
const finHub = computeHotelFinancialSummary({
  hotelId: 'hotel-test-1',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [roomSplitWithHotel, foodSplitWithHotel],
  posOrders: [posWithHotel],
});
assert.equal(r2(finHub.cashAndBank.byMethod.Cash.inflow), 9151.5, 'Finance Hub Cash inflow MUST be ₹9,151.50');
assert.equal(r2(finHub.cashAndBank.byMethod.UPI.inflow), 11151.5, 'Finance Hub UPI inflow MUST be ₹11,151.50');
assert.equal(r2(finHub.profitability.totalOperatingCashInflow), 20303, 'Finance Hub Total Cash+Bank Inflow MUST be ₹20,303');

// 3D. Equal-value legitimate payments MUST NEVER be dropped (dedup is by stable ID, NOT amount!)
const equalValPayments = collectCanonicalStayPayments({
  checkin: {
    id: 'CK-EQ-1',
    checkInDate: '2026-11-30',
    payments: [
      { id: 'PAY-EQ-1', amount: 1000, paymentMethod: 'Cash', date: '2026-11-30', notes: 'Part 1 Cash' },
      { id: 'PAY-EQ-2', amount: 1000, paymentMethod: 'Cash', date: '2026-11-30', notes: 'Part 2 Cash' },
    ],
  },
});
assert.equal(equalValPayments.length, 2, 'Two legitimate ₹1,000 Cash payments with distinct IDs MUST both be preserved');
assert.equal(r2(equalValPayments.reduce((s, p) => s + p.amount, 0)), 2000, 'Equal-value sum MUST be ₹2,000');

const openingEqualVal = computeAuthoritativeOpeningCash({
  selectedDate: '2026-12-01',
  checkins: [
    {
      id: 'CK-EQ-1',
      roomNumber: '102',
      guestName: 'Test Equal',
      checkInDate: '2026-11-30',
      payments: [
        { id: 'PAY-EQ-1', amount: 1000, paymentMethod: 'Cash', date: '2026-11-30' },
        { id: 'PAY-EQ-2', amount: 1000, paymentMethod: 'Cash', date: '2026-11-30' },
      ],
    } as any,
  ],
});
assert.equal(openingEqualVal.openingCash, 2000, 'Opening cash roll-forward MUST preserve both legitimate equal-value ₹1,000 Cash payments');

// 3E. Undo Checkout + Re-Checkout: Superseded invoice + Credit Note MUST NOT duplicate payments in DCS or Finance Hub!
const supersededOldInv: any = {
  ...roomSplitWithHotel,
  id: 'INV-OLD-SUP-1',
  invoiceNumber: 'INV/0/2026-27',
  isSuperseded: true,
  invoiceStatus: 'Superseded',
};
const creditNoteInv: any = {
  ...roomSplitWithHotel,
  id: 'CN-1',
  invoiceNumber: 'CN/INV/0/2026-27',
  isCreditNote: true,
  invoiceType: 'Credit Note',
};
const dcsUndoRe = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [supersededOldInv, creditNoteInv, roomSplitWithHotel, foodSplitWithHotel],
  posOrders: [posWithHotel],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
assert.equal(dcsUndoRe.totals.totalPayment, 20303, 'Undo + Re-Checkout DCS total MUST remain ₹20,303');
const finUndoRe = computeHotelFinancialSummary({
  hotelId: 'hotel-test-1',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [supersededOldInv, creditNoteInv, roomSplitWithHotel, foodSplitWithHotel],
  posOrders: [posWithHotel],
});
assert.equal(r2(finUndoRe.profitability.totalOperatingCashInflow), 20303, 'Undo + Re-Checkout Finance Hub total MUST remain ₹20,303');

// 3F. Partial Payment + Walk-In Counter POS Order (Cash + UPI) must reconcile cleanly
const dcsPartialAndPos = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  checkins: [
    {
      id: 'CK-PARTIAL',
      roomNumber: '105',
      guestName: 'Partial Guest',
      checkInDate: '2026-11-30',
      checkOutDate: '2026-12-01',
      roomRate: 3000,
      gstRate: 5,
      payments: [
        { id: 'PAY-PART-1', amount: 1500, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Advance' },
      ],
    } as any,
  ],
  posOrders: [
    {
      id: 'POS-WALK-1',
      orderNumber: 'POS-999',
      orderType: 'Dine In',
      guestName: 'Walk-In Diner',
      subtotal: 500,
      taxAmount: 25,
      grandTotal: 525,
      paymentMethod: 'Cash',
      paymentStatus: 'Paid',
      isPaid: true,
      date: '2026-11-30',
    } as any,
  ],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
assert.equal(dcsPartialAndPos.totals.upi, 1500, 'Partial stay UPI advance = ₹1,500');
assert.equal(dcsPartialAndPos.totals.cash, 525, 'Counter-paid Walk-In POS Cash = ₹525');
assert.equal(dcsPartialAndPos.totals.totalPayment, 2025, 'Partial stay + Walk-In POS total = ₹2,025');

// ===========================================================================
// TEST 4: VIEW STAY DETAILS (EXTRA PERSON ₹3,000) + ITEMIZED POS FOLIO
//         + PREVIEW / PRINT / PDF PARITY + POST-UNDO CREDIT NOTE SAFETY
// ===========================================================================

// 4A. buildStayBill preserves Extra Person ₹3,000 + Damage Fine ₹500 + itemized POS dishes (NO double count with EC-POS-!)
const fullStayCheckin: any = {
  ...sampleCheckin,
  checkInDate: '2026-11-30',
  checkOutDate: '2026-12-02',
  nights: 2,
  hasExtraPerson: true,
  extraCharges: [
    { id: 'EC-FINE-1', category: 'Damage', description: 'Damage Fine: Glass Broken', amount: 500, dateTime: '2026-11-30T17:00:00Z' },
    { id: 'EC-POS-pos-1796053345619', category: 'Food', sourceType: 'pos_order', sourceId: 'pos-1796053345619', description: 'POS Room Service #POS-63394', amount: 378, dateTime: '2026-11-30T15:41:00Z' },
  ],
};
const fullStay = buildStayBill({
  booking: { ...sampleBooking, checkOutDate: '2026-12-02', nights: 2 },
  checkin: fullStayCheckin,
  posOrders: [samplePosOrder],
  rooms: [{ number: '101', category: 'Deluxe', rate: 8000, baseOccupancy: 2, extraPersonCharge: 500 }],
  settings: DEFAULT_BILL_SETTINGS,
});
assert.equal(fullStay.bill.legacy.roomCharges, 16000, 'Stay bill base room charges must be ₹16,000');
assert.equal(fullStay.bill.legacy.extraPersonCharges, 3000, 'Stay bill MUST preserve Extra Person charges ₹3,000');
assert.equal(fullStay.bill.legacy.fineCharges, 500, 'Stay bill must preserve Damage Fine ₹500');
assert.equal(fullStay.bill.legacy.foodCharges, 360, 'Stay bill food pre-tax MUST be ₹360 (zero EC-POS double-counting)');
assert.equal(fullStay.bill.discount, 500, 'Stay bill discount must be ₹500');
assert.equal(fullStay.bill.totalTax, 943, 'Stay bill total GST must be ₹925 + ₹18 = ₹943');
assert.equal(fullStay.bill.grandTotal, 20303, 'Stay bill grandTotal must be ₹20,303');
assert.equal(fullStay.bill.receipts, 20303, 'Stay bill total receipts must be ₹20,303');
assert.equal(fullStay.bill.balance, 0, 'Stay bill balance must be ₹0');
const stayFoodCharges = fullStay.folio.charges.filter((c) => c.kind === 'food');
assert.equal(stayFoodCharges.length, 1, 'POS-63394 combined stay folio must emit 1 summary Food Bill line');
assert.ok(/Order #POS-63394/i.test(stayFoodCharges[0].description || ''), 'Combined folio summary must include Order #POS-63394');
assert.equal(stayFoodCharges[0].amount, 360, 'Combined folio POS-63394 pre-tax amount must be 360');

// Plural-field & flag-based Extra Person fallback (when legacy record stores extraPersonChargesApplied or hasExtraPerson + count/rate/nights)
const pluralEpStay = buildStayBill({
  checkin: {
    id: 'CK-EP-PLURAL',
    roomNumber: '101',
    roomRate: 8000,
    checkInDate: '2026-11-30',
    checkOutDate: '2026-12-02',
    hasExtraPerson: true,
    extraPersonCount: 3,
    extraPersonRate: 500,
    extraPersonNights: 2,
    extraPersonChargesApplied: 3000,
  },
  settings: DEFAULT_BILL_SETTINGS,
});
assert.equal(pluralEpStay.bill.legacy.extraPersonCharges, 3000, 'Plural extraPersonChargesApplied fallback must compute ₹3,000');

const derivedEpStay = buildStayBill({
  checkin: {
    id: 'CK-EP-DERIVED',
    roomNumber: '101',
    roomRate: 8000,
    checkInDate: '2026-11-30',
    checkOutDate: '2026-12-02',
    hasExtraPerson: true,
    extraPersonCount: 3,
    extraPersonRate: 500,
    extraPersonNights: 2,
  },
  settings: DEFAULT_BILL_SETTINGS,
});
assert.equal(derivedEpStay.bill.legacy.extraPersonCharges, 3000, 'Flag-derived extra person (3 × 500 × 2N) must compute ₹3,000');

// 4B. Preview Modal (`toInvoicePrintData` + `renderInvoiceHtml`) parity with Print/PDF (`invoiceRecordToPrintHtml`)
const printHotel = hotelToPrintHotel(sampleHotel);
const previewCombinedData = toInvoicePrintData({
  hotel: printHotel,
  invoiceNumber: 'INV/1/2026-27',
  booking: sampleBooking,
  checkin: sampleCheckin,
  folio: {
    ...fullStay.folio,
    checkInDate: '2026-11-30',
    checkOutDate: '2026-11-30',
    nights: 2,
  },
  bill: fullStay.bill,
});
const previewCombinedHtml = renderInvoiceHtml(previewCombinedData);
assert.ok(previewCombinedHtml.includes('20,303.00'), 'Preview modal Combined HTML must show 20,303.00');
assert.ok(previewCombinedHtml.includes('Room Charges @ 8,000.00'), 'Preview modal must preserve nightly tariff 8,000.00');
assert.ok(
  previewCombinedHtml.includes('Order #POS-63394') &&
    !previewCombinedHtml.includes('Panner') &&
    !previewCombinedHtml.includes('Butter Naan'),
  'Preview modal Combined view must show Order #POS-63394 summary without dish breakdown'
);
assert.ok(previewCombinedHtml.includes('Same-Day Early Check-Out') && !previewCombinedHtml.includes('1 Day-Use'), 'Preview modal must distinguish Early Check-Out from Day-Use');

const foodOnlyBill = calculateBill({
  charges: [
    { id: 'fd1', kind: 'food', description: 'Panner (1 × ₹180.00) [Order #POS-63394]', amount: 180, quantity: 1, rate: 180, itemName: 'Panner', orderNo: 'POS-63394', roomNumber: '101' },
    { id: 'fd2', kind: 'food', description: 'Butter Naan (1 × ₹180.00) [Order #POS-63394]', amount: 180, quantity: 1, rate: 180, itemName: 'Butter Naan', orderNo: 'POS-63394', roomNumber: '101' },
  ],
  payments: [
    { id: 'p4', amount: 189, method: 'Cash', date: '2026-11-30', note: 'Food Bill Settlement' },
    { id: 'p5', amount: 189, method: 'UPI', date: '2026-11-30', note: 'Food Bill Settlement' },
  ],
  discount: 0,
  gstEnabled: true,
  settings: DEFAULT_BILL_SETTINGS,
});
const previewFoodData = toInvoicePrintData({
  hotel: printHotel,
  invoiceNumber: 'INV/2/2026-27-F',
  invoice: foodSplitInvoice,
  booking: sampleBooking,
  checkin: sampleCheckin,
  folio: {
    ...fullStay.folio,
    checkInDate: '2026-11-30',
    checkOutDate: '2026-11-30',
    nights: 2,
  },
  bill: foodOnlyBill,
  isFoodOnlyInvoice: true,
});
const previewFoodHtml = renderInvoiceHtml(previewFoodData);
assert.ok(previewFoodHtml.includes('RESTAURANT &amp; FOOD TAX INVOICE'), 'Preview modal Food Bill must use Restaurant & Food Tax Invoice header');
assert.ok(previewFoodHtml.includes('Panner') && previewFoodHtml.includes('Butter Naan'), 'Preview modal Food Bill must show dish names');
assert.ok(previewFoodHtml.includes('378.00') && previewFoodHtml.includes('Rs. 180.00'), 'Preview modal Food Bill must show exact ₹378 and unit rate Rs. 180.00');
const prevPannerRow = previewFoodHtml.match(/Panner[\s\S]*?<\/tr>/);
assert.ok(prevPannerRow && prevPannerRow[0].includes('>1</td>') && !prevPannerRow[0].includes('>2</td>'), 'Preview modal Food Bill Panner qty must be 1');

// 4C. Post-Undo Room Checkout with Separate Paid Food Invoice: Active stay advance (₹2,000 UPI) + Finalized Food Invoice (₹189 Cash + ₹189 UPI) = ₹2,378 in BOTH DCS and Finance Hub!
const activePostUndoCheckin: any = {
  ...checkinWithHotel,
  status: 'Active',
  checkedOutDateTime: undefined,
  checkOutDate: '2026-12-02',
  advanceAmount: 0,
  payments: [
    { id: 'PAY-GP-BKG-491033-checkin', amount: 2000, paymentMethod: 'UPI', date: '2026-11-30', notes: 'Check-in payment received at desk' },
  ],
};
const activePostUndoBooking: any = {
  ...sampleBooking,
  status: 'Confirmed',
  isCheckedIn: true,
  isCheckedOut: false,
  checkOutDate: '2026-12-02',
};
const supersededRoomInv1: any = { ...roomSplitWithHotel, isSuperseded: true, invoiceStatus: 'Superseded' };
const creditNotePostUndo: any = {
  ...roomSplitWithHotel,
  id: 'CN-UNDO-1',
  invoiceNumber: 'CN/INV/2/2026-27',
  isCreditNote: true,
  invoiceType: 'Credit Note',
  finalAmount: -19925,
  paidAmount: 0,
};
const dcsPostUndo = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  bookings: [activePostUndoBooking],
  checkins: [activePostUndoCheckin],
  invoices: [supersededRoomInv1, creditNotePostUndo, foodSplitWithHotel],
  posOrders: [posWithHotel],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
const finPostUndo = computeHotelFinancialSummary({
  hotelId: 'hotel-test-1',
  bookings: [activePostUndoBooking],
  checkins: [activePostUndoCheckin],
  invoices: [supersededRoomInv1, creditNotePostUndo, foodSplitWithHotel],
  posOrders: [posWithHotel],
});
assert.equal(dcsPostUndo.totals.cash, 189, 'Post-undo DCS Cash MUST be ₹189');
assert.equal(dcsPostUndo.totals.upi, 2189, 'Post-undo DCS UPI MUST be ₹2,189 (₹2,000 adv + ₹189 food)');
assert.equal(dcsPostUndo.totals.totalPayment, 2378, 'Post-undo DCS Total MUST be ₹2,378');
assert.equal(r2(finPostUndo.cashAndBank.byMethod.Cash.inflow), 189, 'Post-undo Finance Hub Cash MUST be ₹189');
assert.equal(r2(finPostUndo.cashAndBank.byMethod.UPI.inflow), 2189, 'Post-undo Finance Hub UPI MUST be ₹2,189');
assert.equal(r2(finPostUndo.profitability.totalOperatingCashInflow), 2378, 'Post-undo Finance Hub Total MUST be ₹2,378');

// ===========================================================================
// TEST 5: FINANCE HUB SYNC AFTER INVOICE REISSUE (GP-BKG-491033)
//   Original room invoice: INV/1/2026-27 (Superseded, ₹19,925, GST ₹925)
//   Revised room invoice:  INV/2/2026-27 (Active, ₹21,065.53, Pre-Tax ₹20,100.50, GST ₹965.03, Paid ₹19,925, Due ₹1,140.53)
//   Active food invoice:   INV/2/2026-27-F (Active, ₹378, Pre-Tax ₹360, GST ₹18, Paid ₹378, Due ₹0)
//   Expected: Total Billing ₹21,443.53 | Pre-Tax ₹20,460.50 | GST ₹983.03 | Received ₹20,303 (5 txs) | Outstanding ₹1,140.53
// ===========================================================================
const staleHubBookingRecord: any = {
  id: 'GP-BKG-491033',
  bookingNo: 'GP-BKG-491033',
  customerName: 'Rahul Verma',
  checkInDate: '2026-11-30',
  checkOutDate: '2026-11-30',
  bookedOn: '2026-11-30',
  status: 'Checked Out',
  isCheckedOut: true,
  gstInvoice: true,
  roomNumbers: ['101'],
  roomSubtotal: 19000,
  otherServicesTotal: 860, // stale fine 500 + food 360
  discountAmount: 500,
  taxRate: 5,
  taxAmount: 943,
  totalPayable: 20303,
  amountPaid: 20303,
  dueAmount: 0,
  payments: [
    { id: 'PAY-GP-BKG-491033-checkin', bookingId: 'GP-BKG-491033', amount: 2000, paymentMethod: 'UPI', date: '2026-11-30', transactionId: 'T1', time: '', recordedBy: 'Desk' },
    { id: 'PAY-CO-1-room-1', bookingId: 'GP-BKG-491033', amount: 8962.5, paymentMethod: 'Cash', date: '2026-11-30', transactionId: 'T2', time: '', recordedBy: 'Desk' },
    { id: 'PAY-CO-1-room-2', bookingId: 'GP-BKG-491033', amount: 8962.5, paymentMethod: 'UPI', date: '2026-11-30', transactionId: 'T3', time: '', recordedBy: 'Desk' },
    { id: 'PAY-CO-1-food-1', bookingId: 'GP-BKG-491033', amount: 189, paymentMethod: 'Cash', date: '2026-11-30', transactionId: 'T4', time: '', recordedBy: 'Desk' },
    { id: 'PAY-CO-1-food-2', bookingId: 'GP-BKG-491033', amount: 189, paymentMethod: 'UPI', date: '2026-11-30', transactionId: 'T5', time: '', recordedBy: 'Desk' },
  ],
};

const hubSupersededRoomInv: any = {
  id: 'INV-STAY-GP-BKG-491033',
  invoiceNumber: 'INV/1/2026-27',
  bookingId: 'GP-BKG-491033',
  bookingNo: 'GP-BKG-491033',
  invoiceScope: 'Booking + Other Services',
  rawInvoiceScope: 'room_only',
  customerName: 'Rahul Verma',
  roomNumbers: ['101'],
  roomCharges: 16000,
  extraPersonCharges: 3000,
  fineCharges: 500,
  otherCharges: 500,
  foodCharges: 0,
  discount: 500,
  subtotal: 19500,
  taxableAmount: 18500,
  cgst: 462.5,
  sgst: 462.5,
  totalTax: 925,
  gstRate: 5,
  isWithoutGst: false,
  isSuperseded: true,
  invoiceStatus: 'Superseded',
  invoiceType: 'Tax Invoice',
  grandTotal: 19925,
  amountPaid: 19925,
  balanceDue: 0,
  paymentStatus: 'Paid',
  createdAt: '2026-11-30',
};

const hubReissuedRoomInv: any = {
  id: 'INV-1796060349421-794',
  invoiceNumber: 'INV/2/2026-27',
  bookingId: 'GP-BKG-491033',
  bookingNo: 'GP-BKG-491033',
  invoiceScope: 'Booking + Other Services',
  rawInvoiceScope: 'room_only',
  customerName: 'Rahul Verma',
  roomNumbers: ['101'],
  roomCharges: 17000.5,
  extraPersonCharges: 3000,
  fineCharges: 800,
  otherCharges: 800,
  foodCharges: 0,
  discount: 700,
  subtotal: 20800.5,
  taxableAmount: 19300.5,
  cgst: 482.52,
  sgst: 482.51,
  totalTax: 965.03,
  gstRate: 5,
  isWithoutGst: false,
  isSuperseded: false,
  invoiceStatus: 'Finalized',
  invoiceType: 'Tax Invoice',
  grandTotal: 21065.53,
  amountPaid: 19925,
  balanceDue: 1140.53,
  paymentStatus: 'Partially Paid',
  createdAt: '2026-11-30',
  revisedAt: '2026-11-30T17:39:09.421Z',
};

const hubActiveFoodInv: any = {
  id: 'INV-FOOD-GP-BKG-491033-3269',
  invoiceNumber: 'INV/2/2026-27-F',
  bookingId: 'GP-BKG-491033',
  bookingNo: 'GP-BKG-491033',
  invoiceScope: 'Only Other Services',
  rawInvoiceScope: 'food_only',
  isSeparateInvoice: true,
  customerName: 'Rahul Verma',
  roomNumbers: ['101'],
  roomCharges: 0,
  foodCharges: 360,
  discount: 0,
  subtotal: 360,
  taxableAmount: 360,
  cgst: 9,
  sgst: 9,
  totalTax: 18,
  gstRate: 5,
  isWithoutGst: false,
  isSuperseded: false,
  invoiceStatus: 'Finalized',
  invoiceType: 'Tax Invoice',
  grandTotal: 378,
  amountPaid: 378,
  balanceDue: 0,
  paymentStatus: 'Paid',
  createdAt: '2026-11-30',
};

// 5A. Finance Hub Billing Summary (FinanceModule.tsx authoritative engine)
const reissuedHubSummary = computeFinanceHubBillingSummary({
  bookings: [staleHubBookingRecord],
  invoices: [hubReissuedRoomInv, hubActiveFoodInv, hubSupersededRoomInv],
  inSelectedRange: (d) => String(d || '').slice(0, 10) === '2026-11-30',
});
assert.equal(reissuedHubSummary.totalBillingGross, 21443.53, 'Finance Hub Total Billing after reissue MUST be ₹21,443.53');
assert.equal(reissuedHubSummary.totalOperatingRevenue, 20460.5, 'Finance Hub Pre-Tax Billing after reissue MUST be ₹20,460.50');
assert.equal(reissuedHubSummary.gstBreakdown.totalOutputGst, 983.03, 'Finance Hub GST after reissue MUST be ₹983.03');
assert.equal(reissuedHubSummary.gstBreakdown.outputCgst, 491.52, 'Finance Hub CGST after reissue MUST be ₹491.52');
assert.equal(reissuedHubSummary.gstBreakdown.outputSgst, 491.51, 'Finance Hub SGST after reissue MUST be ₹491.51');
assert.equal(reissuedHubSummary.gstBreakdown.outputTaxable, 19660.5, 'Finance Hub Taxable Base MUST be ₹19,660.50 (excluding ₹800 fine)');
assert.equal(reissuedHubSummary.totalPendingBalanceDue, 1140.53, 'Finance Hub Outstanding after reissue MUST be ₹1,140.53');
assert.equal(reissuedHubSummary.pendingDueItems.length, 1, 'Finance Hub must show 1 guest bill with pending balance');
assert.equal(staleHubBookingRecord.payments.length, 5, 'All 5 existing payment transactions MUST remain preserved');
assert.equal(r2(staleHubBookingRecord.payments.reduce((s: number, p: any) => s + p.amount, 0)), 20303, 'Total Received across 5 transactions MUST remain ₹20,303');

// 5B. Cross-module parity: financeEngine.ts (Owner Hub / Financial Summary) on exact reissued invoices
const rawReissuedRoomInv: any = {
  ...roomSplitWithHotel,
  id: 'INV-1796060349421-794',
  invoiceNumber: 'INV/2/2026-27',
  roomCharges: 17000.5,
  extraPersonCharges: 3000,
  fineCharges: 800,
  otherCharges: 800,
  foodCharges: 0,
  discount: 700,
  subtotal: 20800.5,
  taxableAmount: 19300.5,
  gst: 965.03,
  cgst: 482.52,
  sgst: 482.51,
  taxAmount: 965.03,
  finalAmount: 21065.53,
  totalAmount: 21065.53,
  paidAmount: 19925,
  amountPaid: 19925,
  pendingAmount: 1140.53,
  outstandingAmount: 1140.53,
  isPaid: false,
  paymentStatus: 'Partially Paid',
  invoiceStatus: 'Finalized',
  isSuperseded: false,
};
const finReissued = computeHotelFinancialSummary({
  hotelId: 'hotel-test-1',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [rawReissuedRoomInv, foodSplitWithHotel, { ...roomSplitWithHotel, isSuperseded: true, invoiceStatus: 'Superseded' }],
  posOrders: [posWithHotel],
});
assert.equal(finReissued.revenue.totalRecognizedRevenue, 20460.5, 'financeEngine Pre-Tax Revenue after reissue MUST be ₹20,460.50');
assert.equal(finReissued.taxes.totalOutputGst, 983.03, 'financeEngine Output GST after reissue MUST be ₹983.03');
assert.equal(finReissued.receivables.totalOriginal, 21443.53, 'financeEngine Total Billing after reissue MUST be ₹21,443.53');
assert.equal(finReissued.receivables.totalCollected, 20303, 'financeEngine Total Received after reissue MUST remain ₹20,303');
assert.equal(finReissued.receivables.totalOutstanding, 1140.53, 'financeEngine Outstanding after reissue MUST be ₹1,140.53');
assert.equal(r2(finReissued.profitability.totalOperatingCashInflow), 20303, 'financeEngine Cash+Bank inflow MUST remain ₹20,303');

// 5C. Cross-module parity: Daily Collection Sheet on exact reissued invoices
const dcsReissued = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  bookings: [sampleBooking],
  checkins: [checkinWithHotel],
  invoices: [rawReissuedRoomInv, foodSplitWithHotel, { ...roomSplitWithHotel, isSuperseded: true, invoiceStatus: 'Superseded' }],
  posOrders: [posWithHotel],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
assert.equal(dcsReissued.totals.grandTotal, 21443.53, 'DCS Grand Total after reissue MUST be ₹21,443.53');
assert.equal(dcsReissued.totals.gst, 983.03, 'DCS GST after reissue MUST be ₹983.03');
assert.equal(dcsReissued.totals.totalPayment, 20303, 'DCS Total Payment after reissue MUST remain ₹20,303');
assert.equal(dcsReissued.totals.balanceDue, 1140.53, 'DCS Balance Due after reissue MUST be ₹1,140.53');

// 5D. Baseline pre-reissue (INV/1 active + INV/2-F active) remains exact ₹20,303 / GST ₹943 / Due ₹0
const baselineHubSummary = computeFinanceHubBillingSummary({
  bookings: [staleHubBookingRecord],
  invoices: [{ ...hubSupersededRoomInv, isSuperseded: false, invoiceStatus: 'Finalized' }, hubActiveFoodInv],
  inSelectedRange: (d) => String(d || '').slice(0, 10) === '2026-11-30',
});
assert.equal(baselineHubSummary.totalBillingGross, 20303, 'Baseline Finance Hub Total Billing = ₹20,303');
assert.equal(baselineHubSummary.totalOperatingRevenue, 19360, 'Baseline Finance Hub Pre-Tax = ₹19,360');
assert.equal(baselineHubSummary.gstBreakdown.totalOutputGst, 943, 'Baseline Finance Hub GST = ₹943');
assert.equal(baselineHubSummary.totalPendingBalanceDue, 0, 'Baseline Finance Hub Outstanding = ₹0');

// 5E. Reissued invoice on a later date (check-in 2026-11-28, reissued 2026-11-30, viewing Today 2026-11-30)
const crossDateHubSummary = computeFinanceHubBillingSummary({
  bookings: [{ ...staleHubBookingRecord, checkInDate: '2026-11-28', bookedOn: '2026-11-28' }],
  invoices: [hubReissuedRoomInv, hubActiveFoodInv, hubSupersededRoomInv],
  inSelectedRange: (d) => String(d || '').slice(0, 10) === '2026-11-30',
});
assert.equal(crossDateHubSummary.totalBillingGross, 21443.53, 'Reissued invoice on later date MUST sync into Finance Hub date filter');
assert.equal(crossDateHubSummary.totalPendingBalanceDue, 1140.53, 'Reissued invoice on later date MUST reflect ₹1,140.53 outstanding');

// ===========================================================================
// TEST 6: HISTORICAL INVOICE SNAPSHOT IMMUTABILITY & POST-UNDO ACTIVE FOLIO (TASK A)
//   Finalized food invoice INV/2/2026-27-F originally showed checkout at 10:36 PM (30-Nov-2026).
//   After Undo Checkout, reopened booking has checkOutDate=2026-12-02, departureTime=11:00 AM, checkedOutDateTime=undefined.
//   Verify INV/2/2026-27-F NEVER leaks "11:00 AM" or "02-Dec-2026", preserves "10:36 PM" when snapshotted,
//   keeps Panner + Butter Naan itemization, and NEVER hijacks or suppresses the reopened Room Folio.
// ===========================================================================
const reopenedCheckinAfterUndo: any = {
  ...activePostUndoCheckin,
  checkInDate: '2026-11-30',
  checkOutDate: '2026-12-02',
  arrivalTime: '08:41 PM',
  departureTime: '11:00 AM',
  checkedOutDateTime: undefined,
};
const reopenedBookingAfterUndo: any = {
  ...activePostUndoBooking,
  checkInDate: '2026-11-30',
  checkOutDate: '2026-12-02',
  checkInTime: '08:41 PM',
  checkOutTime: '11:00 AM',
};

// 6A. Pre-patch finalized food invoice (lacks saved departureTime) after Undo Checkout MUST NOT show "11:00 AM" or "02-Dec-2026"
const legacyFoodInvNoTime: any = {
  ...foodSplitWithHotel,
  checkInDate: '2026-11-30',
  checkOutDate: '2026-11-30',
  nights: 2,
  departureTime: undefined,
  checkOutTime: undefined,
  checkedOutDateTime: undefined,
};
assert.equal(isHistoricalInvoiceSnapshot(legacyFoodInvNoTime), true, 'Finalized food invoice MUST be recognized as historical snapshot');
const legacySched = resolveInvoiceSnapshotSchedule({
  invoice: legacyFoodInvNoTime,
  checkin: reopenedCheckinAfterUndo,
  booking: reopenedBookingAfterUndo,
  isFoodOnlyInvoice: true,
});
assert.equal(legacySched.checkInDate, '2026-11-30', 'Historical food invoice check-in date MUST stay 2026-11-30');
assert.equal(legacySched.checkOutDate, '2026-11-30', 'Historical food invoice check-out date MUST stay 2026-11-30 (NOT reopened 2026-12-02)');
assert.equal(legacySched.checkInTime, '08:41 PM', 'Historical food invoice keeps same-day check-in time 08:41 PM');
assert.equal(legacySched.checkOutTime, '', 'Historical food invoice MUST NOT fabricate 11:00 AM from reopened booking');
const legacyFoodHtml = invoiceRecordToPrintHtml(
  legacyFoodInvNoTime,
  sampleHotel as any,
  reopenedCheckinAfterUndo,
  reopenedBookingAfterUndo,
  'all',
  [posWithHotel]
);
assert.ok(!legacyFoodHtml.includes('11:00 AM'), 'Printed/PDF INV/2/2026-27-F MUST NEVER show 11:00 AM from reopened booking');
assert.ok(!legacyFoodHtml.includes('02-Dec-2026'), 'Printed/PDF INV/2/2026-27-F MUST NEVER show 02-Dec-2026 from reopened booking');
assert.ok(legacyFoodHtml.includes('Panner') && legacyFoodHtml.includes('Butter Naan'), 'Historical food invoice MUST retain food itemization');
assert.ok(legacyFoodHtml.includes('378.00'), 'Historical food invoice MUST retain exact ₹378.00 total');

// 6B. Snapshotted finalized food invoice (checkedOutDateTime = 2026-11-30T17:06:03.000Z => 10:36 PM IST) preserves 10:36 PM after Undo Checkout
assert.equal(formatIstTime12h('2026-11-30T17:06:03.000Z'), '10:36 PM', 'IST formatter MUST convert 17:06 UTC to 10:36 PM');
const snapFoodInv: any = {
  ...legacyFoodInvNoTime,
  arrivalTime: '08:41 PM',
  departureTime: '10:36 PM',
  checkOutTime: '10:36 PM',
  checkedOutDateTime: '2026-11-30T17:06:03.000Z',
  plannedCheckOutDate: '2026-12-02',
  isEarlyCheckOut: true,
};
const snapFoodHtml = invoiceRecordToPrintHtml(
  snapFoodInv,
  sampleHotel as any,
  reopenedCheckinAfterUndo,
  reopenedBookingAfterUndo,
  'all',
  [posWithHotel]
);
assert.ok(snapFoodHtml.includes('10:36 PM'), 'Snapshotted historical food invoice MUST preserve 10:36 PM checkout time after Undo Checkout');
assert.ok(!snapFoodHtml.includes('11:00 AM'), 'Snapshotted historical food invoice MUST NOT leak 11:00 AM');
const snapPreviewData = toInvoicePrintData({
  hotel: hotelToPrintHotel(sampleHotel as any),
  invoiceNumber: snapFoodInv.invoiceNumber,
  invoiceDate: '2026-11-30',
  invoice: snapFoodInv,
  checkin: reopenedCheckinAfterUndo,
  booking: reopenedBookingAfterUndo,
  folio: { ...fullStay.folio, checkOutDate: '2026-11-30' },
  bill: calculateBill({
    charges: [{ id: 'f1', kind: 'food', description: 'Panner (1 × ₹180)', amount: 180 }, { id: 'f2', kind: 'food', description: 'Butter Naan (1 × ₹180)', amount: 180 }],
    payments: [{ id: 'p1', amount: 189, method: 'Cash' }, { id: 'p2', amount: 189, method: 'UPI' }],
    discount: 0,
    gstEnabled: true,
    settings: DEFAULT_BILL_SETTINGS,
  }),
  isFoodOnlyInvoice: true,
});
assert.ok(snapPreviewData.checkOut.includes('10:36 PM'), 'Preview toInvoicePrintData MUST preserve 10:36 PM after Undo Checkout');
assert.ok(!snapPreviewData.checkOut.includes('11:00 AM'), 'Preview toInvoicePrintData MUST NOT show 11:00 AM');

// 6C. Live Active Room Folio (`FOLIO-*`) still reflects live reopened booking schedule (2026-12-02, 11:00 AM)
const liveFolioSched = resolveInvoiceSnapshotSchedule({
  invoice: { id: 'FOLIO-GP-BKG-491033', invoiceNumber: 'FOLIO/GP-BKG-491033', invoiceStatus: 'Active Folio' },
  checkin: reopenedCheckinAfterUndo,
  booking: reopenedBookingAfterUndo,
});
assert.equal(liveFolioSched.isHistoricalSnapshot, false, 'Live FOLIO-* MUST NOT be treated as frozen historical snapshot');
assert.equal(liveFolioSched.checkOutDate, '2026-12-02', 'Live Room Folio MUST reflect reopened booking check-out 2026-12-02');
assert.equal(liveFolioSched.checkOutTime, '11:00 AM', 'Live Room Folio MUST reflect reopened booking scheduled departure 11:00 AM');

// 6D. Active room folio selection: food-only invoice is detected & never hijacks/suppresses primary stay folio
assert.equal(isSeparateFoodOnlyInvoiceRecord(foodSplitWithHotel), true, 'INV/2/2026-27-F MUST be identified as separate food-only invoice');
assert.equal(isSeparateFoodOnlyInvoiceRecord(hubActiveFoodInv), true, 'Mapped InvoiceRecord INV/2/2026-27-F MUST be identified as separate food-only invoice');
assert.equal(isSeparateFoodOnlyInvoiceRecord(roomSplitWithHotel), false, 'Room invoice INV/1/2026-27 MUST NOT be classified as food-only');
assert.equal(isSeparateFoodOnlyInvoiceRecord(rawReissuedRoomInv), false, 'Reissued room invoice INV/2/2026-27 MUST NOT be classified as food-only');

// ===========================================================================
// TEST 7: P0 UNDO CHECKOUT & RE-CHECKOUT PAYMENT LIFECYCLE (TASK B)
//   Before Undo: 5 payments totaling ₹20,303 (Cash ₹9,151.50, UPI ₹11,151.50)
//   After Undo (NO explicit refund):
//     - ALL 5 payments preserved on reopened checkin & booking (NOT reverted to ₹2,000!)
//     - Collection Report, Finance Hub, Daybook, Cash/UPI Counters & Next-Day Opening Cash
//       ALL show Cash ₹9,151.50, UPI ₹11,151.50, Total ₹20,303, Closing Cash ₹9,151.50!
//     - Already-paid Food Invoice INV/2/2026-27-F (₹378) excluded from Re-Checkout Room Folio
//     - Re-Checkout recognizes ₹19,925 retained room payments (₹0 due, ₹500 excess if no fine;
//       ₹0 due / ₹0 excess if ₹500 fine re-applied) — Folio Balanced validation passes!
//     - Brand-new POS order after Undo IS billed normally while POS-63394 stays excluded
//     - Explicit Cash refund (-₹500) reduces net cash to ₹8,651.50 across DCS & financeEngine
// ===========================================================================

// 7A. mergeRetainedPaymentsOnUndoCheckout preserves all 5 real transactions (never drops PAY-CO-*)
const retainedAfterUndo = mergeRetainedPaymentsOnUndoCheckout({
  guestPayments: checkinWithHotel.payments,
  snapPayments: [{ id: 'PAY-GP-BKG-491033-checkin', amount: 2000, paymentMethod: 'UPI', paymentType: 'Advance Deposit', dateTime: '2026-11-30T15:11:00Z' }],
  bookingPayments: [{ id: 'PAY-GP-BKG-491033-checkin', amount: 2000, paymentMethod: 'UPI', date: '2026-11-30' }],
});
assert.equal(retainedAfterUndo.length, 5, 'Undo Checkout MUST preserve all 5 collected payment transactions');
const retainedSum = r2(retainedAfterUndo.reduce((s, p) => s + Number(p.amount || 0), 0));
const retainedCash = r2(retainedAfterUndo.filter((p) => String(p.paymentMethod).toLowerCase().includes('cash')).reduce((s, p) => s + Number(p.amount || 0), 0));
const retainedUpi = r2(retainedAfterUndo.filter((p) => !String(p.paymentMethod).toLowerCase().includes('cash')).reduce((s, p) => s + Number(p.amount || 0), 0));
assert.equal(retainedSum, 20303, 'Retained payment total after Undo MUST be ₹20,303');
assert.equal(retainedCash, 9151.5, 'Retained Cash after Undo MUST be ₹9,151.50');
assert.equal(retainedUpi, 11151.5, 'Retained UPI after Undo MUST be ₹11,151.50');

// 7B. Cross-module Post-Undo Reconciliation (DCS + Opening Cash + financeEngine + Finance Hub)
const postUndoRetainedCheckin: any = {
  ...reopenedCheckinAfterUndo,
  payments: retainedAfterUndo,
  cashAmountPaid: retainedCash,
  onlineAmountPaid: retainedUpi,
  advanceAmount: 2000,
  extraCharges: [
    { id: 'EC-POS-pos-1796053345619', category: 'Food', sourceType: 'pos_order', sourceId: 'pos-1796053345619', description: 'POS Room Service #POS-63394', amount: 378, dateTime: '2026-11-30T15:41:00Z' },
  ],
};
const postUndoRetainedBooking: any = {
  ...reopenedBookingAfterUndo,
  payments: retainedAfterUndo.map((p) => ({
    id: p.id,
    bookingId: 'GP-BKG-491033',
    amount: p.amount,
    paymentMethod: p.paymentMethod,
    date: String(p.date || p.dateTime || '2026-11-30').slice(0, 10),
    notes: p.notes,
  })),
  amountPaid: retainedSum,
  advanceAmount: retainedSum,
};
const postUndoInvoices = [supersededRoomInv1, { ...rawReissuedRoomInv, isSuperseded: true, invoiceStatus: 'Superseded' }, creditNotePostUndo, foodSplitWithHotel];

const dcsRetainedUndo = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  bookings: [postUndoRetainedBooking],
  checkins: [postUndoRetainedCheckin],
  invoices: postUndoInvoices,
  posOrders: [posWithHotel],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
assert.equal(dcsRetainedUndo.totals.cash, 9151.5, 'Post-Undo Collection Report Cash MUST be ₹9,151.50');
assert.equal(dcsRetainedUndo.totals.upi, 11151.5, 'Post-Undo Collection Report UPI MUST be ₹11,151.50');
assert.equal(dcsRetainedUndo.totals.totalPayment, 20303, 'Post-Undo Collection Report Total MUST be ₹20,303');

const nextDayOpeningPostUndo = computeAuthoritativeOpeningCash({
  selectedDate: '2026-12-01',
  bookings: [postUndoRetainedBooking],
  checkins: [postUndoRetainedCheckin],
  invoices: postUndoInvoices,
  posOrders: [posWithHotel],
  expenses: [],
  dailyClosings: [],
});
assert.equal(nextDayOpeningPostUndo.openingCash, 9151.5, 'Next-day Opening Cash after Undo MUST preserve ₹9,151.50');

const finRetainedUndo = computeHotelFinancialSummary({
  hotelId: 'hotel-test-1',
  bookings: [postUndoRetainedBooking],
  checkins: [postUndoRetainedCheckin],
  invoices: postUndoInvoices,
  posOrders: [posWithHotel],
});
assert.equal(r2(finRetainedUndo.cashAndBank.byMethod.Cash.inflow), 9151.5, 'Post-Undo financeEngine Cash MUST be ₹9,151.50 (zero food double-count)');
assert.equal(r2(finRetainedUndo.cashAndBank.byMethod.UPI.inflow), 11151.5, 'Post-Undo financeEngine UPI MUST be ₹11,151.50 (zero food double-count)');
assert.equal(r2(finRetainedUndo.profitability.totalOperatingCashInflow), 20303, 'Post-Undo financeEngine Total MUST be ₹20,303');

// 7C. Settled food invoice exclusion on Re-Checkout Room Folio (INV/2/2026-27-F excluded, ₹19,925 room retained)
const settledFoodSummary = getSettledFoodInvoiceSummaryForStay(postUndoInvoices, ['GP-BKG-491033']);
assert.equal(settledFoodSummary.hasSettledFoodInvoice, true, 'Must detect active finalized INV/2/2026-27-F');
assert.ok(settledFoodSummary.billedPosOrderNumbers.includes('POS-63394'), 'Must extract already-billed POS-63394 from INV/2/2026-27-F');
assert.equal(settledFoodSummary.settledFoodPaid, 378, 'Settled food paid must be ₹378');

const reCheckoutNoFine = buildStayBill({
  booking: postUndoRetainedBooking,
  checkin: postUndoRetainedCheckin,
  posOrders: [posWithHotel],
  rooms: [{ number: '101', category: 'Deluxe', rate: 8000, baseOccupancy: 2, extraPersonCharge: 500 }],
  settings: DEFAULT_BILL_SETTINGS,
  excludeFoodOrderNumbers: settledFoodSummary.billedPosOrderNumbers,
  excludeFoodSettlementPayments: true,
  excludePaymentIds: settledFoodSummary.settledFoodPaymentIds,
});
assert.equal(reCheckoutNoFine.bill.legacy.foodCharges, 0, 'Re-Checkout Room Folio MUST NOT re-bill already-paid POS-63394');
assert.equal(reCheckoutNoFine.bill.grandTotal, 19425, 'Re-Checkout Room Folio (without ₹500 fine) MUST be ₹19,425');
assert.equal(reCheckoutNoFine.bill.receipts, 19925, 'Re-Checkout Room Folio MUST carry forward ₹19,925 retained room payments');
assert.equal(reCheckoutNoFine.bill.balance, 0, 'Re-Checkout Balance Due MUST be ₹0 (Folio Balanced passes!)');
assert.equal(reCheckoutNoFine.bill.refundDue, 500, 'Re-Checkout Excess Retained Payment MUST be ₹500');

const reCheckoutWithFine = buildStayBill({
  booking: postUndoRetainedBooking,
  checkin: postUndoRetainedCheckin,
  posOrders: [posWithHotel],
  rooms: [{ number: '101', category: 'Deluxe', rate: 8000, baseOccupancy: 2, extraPersonCharge: 500 }],
  settings: DEFAULT_BILL_SETTINGS,
  additionalCharges: [{ id: 'fine-re', kind: 'fine', description: 'Damage Fine', amount: 500, roomNumber: '101' }],
  excludeFoodOrderNumbers: settledFoodSummary.billedPosOrderNumbers,
  excludeFoodSettlementPayments: true,
  excludePaymentIds: settledFoodSummary.settledFoodPaymentIds,
});
assert.equal(reCheckoutWithFine.bill.grandTotal, 19925, 'Re-Checkout Room Folio (with ₹500 fine) MUST be ₹19,925');
assert.equal(reCheckoutWithFine.bill.receipts, 19925, 'Re-Checkout Room Folio receipts MUST be ₹19,925');
assert.equal(reCheckoutWithFine.bill.balance, 0, 'Re-Checkout Balance Due with ₹500 fine MUST be ₹0');
assert.equal(reCheckoutWithFine.bill.refundDue, 0, 'Re-Checkout Excess with ₹500 fine MUST be ₹0');

// Finance Hub Billing Summary after Undo Checkout (reopened room folio ₹19,425 + active paid food invoice ₹378 = ₹19,803, zero CN double-reversal)
const reopenedHubBooking: any = {
  ...staleHubBookingRecord,
  status: 'Checked In',
  isCheckedOut: false,
  roomSubtotal: 19000,
  otherServices: [],
  otherServicesTotal: 0,
  discountAmount: 500,
  taxAmount: 925,
  totalPayable: 19425,
  amountPaid: 19925,
  dueAmount: 0,
};
const postUndoHubSummary = computeFinanceHubBillingSummary({
  bookings: [reopenedHubBooking],
  invoices: [
    hubSupersededRoomInv,
    { ...hubReissuedRoomInv, isSuperseded: true, invoiceStatus: 'Superseded' },
    { ...hubReissuedRoomInv, id: 'CN-UNDO-1', invoiceNumber: 'CN/INV/2/2026-27', isCreditNote: true, invoiceType: 'Credit Note', grandTotal: -21065.53 },
    hubActiveFoodInv,
  ],
  inSelectedRange: (d) => String(d || '').slice(0, 10) === '2026-11-30',
});
assert.equal(postUndoHubSummary.totalBillingGross, 19803, 'Post-Undo Finance Hub Total Billing MUST be ₹19,425 Room + ₹378 Food = ₹19,803 (zero CN double-reversal)');
assert.equal(postUndoHubSummary.gstBreakdown.totalOutputGst, 943, 'Post-Undo Finance Hub GST MUST be ₹925 + ₹18 = ₹943');
assert.equal(postUndoHubSummary.totalPendingBalanceDue, 0, 'Post-Undo Finance Hub Outstanding MUST be ₹0');

// 7D. Brand-new POS order placed AFTER Undo Checkout IS billed normally while POS-63394 stays excluded
const newPostUndoPosOrder: any = {
  id: 'pos-new-after-undo',
  hotelId: 'hotel-test-1',
  orderNumber: 'POS-99999',
  orderType: 'Room Service',
  roomNumber: '101',
  bookingId: 'GP-BKG-491033',
  customerName: 'Rahul Verma',
  items: [{ name: 'Tea', quantity: 2, price: 50, total: 100 }],
  subtotal: 100,
  taxAmount: 5,
  grandTotal: 105,
  paymentMethod: 'Room Charge',
  paymentStatus: 'Pending',
  postToRoomBill: true,
  dateTime: '2026-11-30T19:00:00Z',
};
const reCheckoutWithNewPos = buildStayBill({
  booking: postUndoRetainedBooking,
  checkin: postUndoRetainedCheckin,
  posOrders: [posWithHotel, newPostUndoPosOrder],
  rooms: [{ number: '101', category: 'Deluxe', rate: 8000, baseOccupancy: 2, extraPersonCharge: 500 }],
  settings: DEFAULT_BILL_SETTINGS,
  excludeFoodOrderNumbers: settledFoodSummary.billedPosOrderNumbers,
  excludeFoodSettlementPayments: true,
  excludePaymentIds: settledFoodSummary.settledFoodPaymentIds,
});
assert.equal(reCheckoutWithNewPos.bill.legacy.foodCharges, 100, 'Brand-new POS-99999 after Undo MUST be billed (₹100 pre-tax) while POS-63394 stays excluded');
assert.equal(reCheckoutWithNewPos.bill.grandTotal, 19530, 'Room ₹19,425 + new POS ₹105 MUST equal ₹19,530');

// 7E. Explicit Cash refund (-₹500) reduces net Cash & Closing Cash consistently across DCS & financeEngine
const explicitRefundTx = {
  id: 'REF-CO-GP-BKG-491033',
  amount: -500,
  paymentMethod: 'Cash',
  paymentType: 'Refund',
  dateTime: '2026-11-30T18:00:00Z',
  notes: 'Explicit Excess Refund (Cash)',
};
const checkinWithExplicitRefund: any = {
  ...postUndoRetainedCheckin,
  payments: [...retainedAfterUndo, explicitRefundTx],
};
const dcsWithRefund = computeDailyCollectionSheet({
  selectedDate: '2026-11-30',
  bookings: [postUndoRetainedBooking],
  checkins: [checkinWithExplicitRefund],
  invoices: postUndoInvoices,
  posOrders: [posWithHotel],
  hotelSettings: sampleHotel as any,
  todayYmdOverride: '2026-11-30',
});
assert.equal(dcsWithRefund.totals.cash, 8651.5, 'Explicit ₹500 Cash refund MUST reduce DCS Cash from ₹9,151.50 to ₹8,651.50');
assert.equal(dcsWithRefund.totals.totalPayment, 19803, 'Explicit ₹500 Cash refund MUST reduce DCS Total from ₹20,303 to ₹19,803');
const nextDayOpeningWithRefund = computeAuthoritativeOpeningCash({
  selectedDate: '2026-12-01',
  bookings: [postUndoRetainedBooking],
  checkins: [checkinWithExplicitRefund],
  invoices: postUndoInvoices,
  posOrders: [posWithHotel],
  expenses: [],
  dailyClosings: [],
});
assert.equal(nextDayOpeningWithRefund.openingCash, 8651.5, 'Explicit ₹500 Cash refund MUST reduce Closing/Next-Day Opening Cash to ₹8,651.50');

const finWithRefund = computeHotelFinancialSummary({
  hotelId: 'hotel-test-1',
  bookings: [postUndoRetainedBooking],
  checkins: [checkinWithExplicitRefund],
  invoices: postUndoInvoices,
  posOrders: [posWithHotel],
});
assert.equal(r2(finWithRefund.cashAndBank.byMethod.Cash.outflow), 500, 'Explicit ₹500 Cash refund MUST appear as Cash Outflow ₹500 in financeEngine');
assert.equal(r2(finWithRefund.cashAndBank.byMethod.Cash.net), 8651.5, 'Explicit ₹500 Cash refund MUST bring net Cash to ₹8,651.50 in financeEngine');

// ===========================================================================
// TEST 8: NON-GST ROOM (0%) + GST-INCLUDED POS FOOD (5%) + COMBINED BILL SUMMARY
// (Reproduces GP-BKG-12685 / BOS-0001 ₹9,000 0% Room + POS-26472 ₹360 + ₹18 GST)
// ===========================================================================
const noGstRoomBooking: any = {
  id: 'GP-BKG-12685',
  bookingNo: '#GP-BKG-12685',
  hotelId: 'hotel-test-1',
  guestName: 'Rahul Sharma',
  mobile: '9876543210',
  roomNumber: '101',
  roomNumbers: ['101'],
  checkInDate: '2026-12-01',
  checkOutDate: '2026-12-02',
  nights: 1,
  bookingAmount: 9000,
  isWithoutGst: true,
  gstRate: 0,
  gstInvoice: false,
  status: 'Confirmed',
  isCheckedIn: true,
  payments: [],
};
const noGstRoomCheckin: any = {
  id: 'CK-12685',
  bookingId: 'GP-BKG-12685',
  bookingNo: '#GP-BKG-12685',
  hotelId: 'hotel-test-1',
  guestName: 'Rahul Sharma',
  mobile: '9876543210',
  roomNumber: '101',
  checkInDate: '2026-12-01',
  checkOutDate: '2026-12-02',
  roomRate: 9000,
  totalAmount: 9000,
  isWithoutGst: true,
  gstRate: 0,
  gstInvoice: false,
  status: 'Active',
  payments: [],
};
const bosRoomAdvanceInv: any = {
  id: 'INV-BOS-0001',
  invoiceNumber: 'BOS-0001',
  hotelId: 'hotel-test-1',
  bookingId: 'GP-BKG-12685',
  checkInId: 'CK-12685',
  guestName: 'Rahul Sharma',
  roomNumber: '101',
  roomNumbers: ['101'],
  checkInDate: '2026-12-01',
  checkOutDate: '2026-12-02',
  nights: 1,
  roomCharges: 9000,
  subtotal: 9000,
  taxableAmount: 9000,
  gstRate: 0,
  gst: 0,
  taxAmount: 0,
  isWithoutGst: true,
  totalAmount: 9000,
  finalAmount: 9000,
  paidAmount: 0,
  invoiceScope: 'Booking + Other Services',
};
const taxedPosOrder: any = {
  id: 'pos-26472',
  hotelId: 'hotel-test-1',
  orderNumber: 'POS-26472',
  orderType: 'Room Service',
  roomNumber: '101',
  bookingId: 'GP-BKG-12685',
  checkInId: 'CK-12685',
  customerName: 'Rahul Sharma',
  items: [
    { name: 'Paneer Tikka', quantity: 1, price: 220, total: 220 },
    { name: 'Butter Roti', quantity: 2, price: 70, total: 140 },
  ],
  subtotal: 360,
  taxAmount: 18,
  gstRate: 5,
  isWithoutGst: false,
  grandTotal: 378,
  paymentMethod: 'Room Charge',
  paymentStatus: 'Posted to Room',
  postToRoomBill: true,
  dateTime: '2026-12-01T12:00:00Z',
};

// 8A. Live Folio (0% Room + 5% POS Food) MUST charge ₹0 GST on Room and ₹18 (5%) GST ONLY on Food!
const mixedStayBill = buildStayBill({
  booking: noGstRoomBooking,
  checkin: noGstRoomCheckin,
  posOrders: [taxedPosOrder],
  rooms: [{ number: '101', category: 'Deluxe', rate: 9000, baseOccupancy: 2, extraPersonCharge: 500 }],
  settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5 },
  gstEnabledOverride: false,
});
assert.equal(mixedStayBill.bill.subtotal, 9360, '8A: Combined subtotal must be ₹9,000 + ₹360 = ₹9,360');
assert.equal(mixedStayBill.bill.taxableAmount, 360, '8A: Taxable base must be ONLY Food ₹360 (Room ₹9,000 is 0% Exempt)');
assert.equal(mixedStayBill.bill.totalTax, 18, '8A: Food GST must remain ₹18 (NOT wiped to ₹0)');
assert.equal(mixedStayBill.bill.grandTotal, 9378, '8A: Grand total must be ₹9,378');
assert.equal(mixedStayBill.bill.isGstInvoice, true, '8A: Taxed food gives isGstInvoice=true');
assert.ok(
  mixedStayBill.bill.chargeLines.some((l) => /Order #POS-26472/i.test(l.description || '') && l.charges === 360) &&
    !mixedStayBill.bill.chargeLines.some((l) => /Paneer Tikka|Butter Roti/i.test(l.description || '')),
  '8A: Stay Combined Folio MUST summarize POS-26472 cleanly without item-wise dishes'
);

// 8B. Preview Modal switching to Only Other Services (forceNoGstOverride=false) vs explicit No GST creation (forceNoGstOverride=true)
const servicesPreviewRec = reconcileScopedStayInvoice({
  folio: mixedStayBill.folio,
  scope: 'Only Other Services',
  withGst: false,
  settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5 },
  existingInvoicesForStay: [bosRoomAdvanceInv],
  forceNoGstOverride: false,
});
assert.equal(servicesPreviewRec.bill.totalTax, 18, '8B: Previewing Services Only on 0% Room stay must preserve POS-26472 ₹18 GST');
assert.equal(servicesPreviewRec.bill.grandTotal, 378, '8B: Previewing Services Only grand total must be ₹378');

const servicesForcedNoGstRec = reconcileScopedStayInvoice({
  folio: mixedStayBill.folio,
  scope: 'Only Other Services',
  withGst: false,
  settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5 },
  existingInvoicesForStay: [bosRoomAdvanceInv],
  forceNoGstOverride: true,
});
assert.equal(servicesForcedNoGstRec.bill.totalTax, 0, '8B: Explicitly generating Non-GST Services invoice must set tax to ₹0');
assert.equal(servicesForcedNoGstRec.bill.grandTotal, 360, '8B: Explicitly generating Non-GST Services invoice must set total to ₹360');

// 8C. Separate Food Bill HTML from BOS-0001 (0% Room) MUST show item-wise dishes AND ₹18 (5%) Food GST = ₹378!
const separateFoodFromBosHtml = invoiceRecordToPrintHtml(
  bosRoomAdvanceInv,
  sampleHotel as any,
  noGstRoomCheckin,
  noGstRoomBooking,
  'food_only',
  [taxedPosOrder]
);
assert.ok(
  separateFoodFromBosHtml.includes('Paneer Tikka') && separateFoodFromBosHtml.includes('Butter Roti'),
  '8C: Separate Food Bill MUST show full item-wise dish rows'
);
assert.ok(
  separateFoodFromBosHtml.includes('18.00') && separateFoodFromBosHtml.includes('378.00'),
  '8C: Separate Food Bill MUST include ₹18 GST and ₹378 grand total even when Room is 0% Non-GST'
);

// 8D. Merged Combined Bill (BOS-0001 0% Room + GST-0001-F 5% Food, AND Live Room + -F fallback)
const separateFoodInvF: any = {
  id: 'INV-GST-0001-F',
  invoiceNumber: 'GST-0001-F',
  hotelId: 'hotel-test-1',
  bookingId: 'GP-BKG-12685',
  checkInId: 'CK-12685',
  guestName: 'Rahul Sharma',
  roomNumber: '101',
  roomNumbers: ['101'],
  checkInDate: '2026-12-01',
  checkOutDate: '2026-12-02',
  nights: 1,
  roomCharges: 0,
  foodCharges: 360,
  subtotal: 360,
  taxableAmount: 360,
  gstRate: 5,
  gst: 18,
  cgst: 9,
  sgst: 9,
  taxAmount: 18,
  isWithoutGst: false,
  totalAmount: 378,
  finalAmount: 378,
  paidAmount: 378,
  invoiceScope: 'food_only',
  rawInvoiceScope: 'food_only',
  ledgerLines: [
    { type: 'charge', kind: 'food', description: 'Paneer Tikka (1 × ₹220.00) [Order #POS-26472]', charges: 220, receipts: 0, itemName: 'Paneer Tikka', qty: 1, unitRate: 220, orderNo: 'POS-26472' },
    { type: 'charge', kind: 'food', description: 'Butter Roti (2 × ₹70.00) [Order #POS-26472]', charges: 140, receipts: 0, itemName: 'Butter Roti', qty: 2, unitRate: 70, orderNo: 'POS-26472' },
  ],
  paymentHistory: [{ id: 'p-f1', amount: 378, paymentMethod: 'UPI', date: '2026-12-01', notes: 'Food Bill Settlement' }],
};
const mergedSplitRes = buildMergedCombinedInvoice({
  roomInv: bosRoomAdvanceInv,
  foodInv: separateFoodInvF,
  settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5, roomRateIncludesGst: false },
  booking: noGstRoomBooking,
  checkin: noGstRoomCheckin,
  hotelId: 'hotel-test-1',
});
assert.equal(mergedSplitRes.invoice.invoiceNumber, 'BOS-0001 + GST-0001-F', '8D: Merged invoice number combines Room + Food');
assert.equal(mergedSplitRes.bill.subtotal, 9360, '8D: Combined subtotal must be ₹9,360');
assert.equal(mergedSplitRes.bill.totalTax, 18, '8D: Combined tax must be ₹18 (0% on Room + 5% on Food)');
assert.equal(mergedSplitRes.bill.grandTotal, 9378, '8D: Combined grand total must be ₹9,378');
assert.equal(mergedSplitRes.bill.receipts, 378, '8D: Combined paid must preserve ₹378 Food payment');
assert.equal(mergedSplitRes.bill.balance, 9000, '8D: Combined due must be ₹9,000');
const mergedCombinedHtml = invoiceRecordToPrintHtml(
  mergedSplitRes.invoice as any,
  sampleHotel as any,
  noGstRoomCheckin,
  noGstRoomBooking,
  'all',
  [taxedPosOrder]
);
assert.ok(
  mergedCombinedHtml.includes('GST-0001-F') &&
    mergedCombinedHtml.includes('Order #POS-26472') &&
    mergedCombinedHtml.includes('360.00') &&
    mergedCombinedHtml.includes('9,000.00') &&
    mergedCombinedHtml.includes('9,378.00') &&
    !mergedCombinedHtml.includes('Paneer Tikka') &&
    !mergedCombinedHtml.includes('Butter Roti'),
  '8D: Combined Bill MUST include Room ₹9,000 + Food Bill #GST-0001-F / Order #POS-26472 ₹360 WITHOUT item-wise dish rows'
);

// Live Room Folio fallback (when -F exists without a saved Room invoice yet)
const liveRoomFallbackRes = buildMergedCombinedInvoice({
  roomInv: null,
  foodInv: separateFoodInvF,
  folio: mixedStayBill.folio,
  settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5, roomRateIncludesGst: false },
  booking: noGstRoomBooking,
  checkin: noGstRoomCheckin,
  hotelId: 'hotel-test-1',
});
assert.equal(liveRoomFallbackRes.bill.subtotal, 9360, '8D fallback: Live Room + -F Combined subtotal must equal ₹9,360');
assert.equal(liveRoomFallbackRes.bill.totalTax, 18, '8D fallback: Live Room + -F Combined tax must equal ₹18');
assert.equal(liveRoomFallbackRes.bill.grandTotal, 9378, '8D fallback: Live Room + -F Combined grand total must equal ₹9,378');

// 8E. NC (No Charge / Complimentary Stay): roomRate=0 & isNc=true MUST stay ₹0 without falling back to catalog room tariff!
const ncStayRes = buildStayBill({
  booking: { ...noGstRoomBooking, id: 'GP-BKG-NC-1', bookingAmount: 0, roomSubtotal: 0, isNc: true, isWithoutGst: true, gstRate: 0 },
  checkin: { ...noGstRoomCheckin, id: 'CK-NC-1', bookingId: 'GP-BKG-NC-1', roomRate: 0, totalAmount: 0, isNc: true, isWithoutGst: true, gstRate: 0 },
  posOrders: [],
  rooms: [{ number: '101', category: 'Deluxe', rate: 9000, baseOccupancy: 2, extraPersonCharge: 500 }],
  settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5 },
  gstEnabledOverride: false,
});
assert.equal(ncStayRes.bill.subtotal, 0, '8E: NC Complimentary stay subtotal MUST stay ₹0 (no catalog fallback)');
assert.equal(ncStayRes.bill.totalTax, 0, '8E: NC Complimentary stay GST MUST stay ₹0');
assert.equal(ncStayRes.bill.grandTotal, 0, '8E: NC Complimentary stay grandTotal MUST stay ₹0');

console.log('✅ ALL REGRESSION TESTS PASSED (FIX #1–#8): Baseline ₹20,303, Reissued Sync ₹21,443.53, Historical Snapshot Immutability (10:36 PM, zero 11:00 AM leak), Undo Checkout P0 Payment Retention (all 5 txs ₹20,303 across DCS/Finance Hub/financeEngine/Opening Cash), Re-Checkout Food Isolation (₹19,925 retained, zero double-billing), Explicit Refund Accounting, & 0% Room + 5% Food GST + Clean Summary Combined Bill + NC Stay ₹0!');
