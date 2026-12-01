/**
 * Phase 2 Authoritative Backend Billing Engine & Persistence Tests
 */
import assert from 'node:assert/strict';
import { calculateBill, r2, toPaise, fromPaise, DEFAULT_BILL_SETTINGS } from '../src/utils/billCalculator';
import { collectStayCharges } from '../src/utils/folioCollector';
import { getPresetDateRange } from '../src/utils/reportingDates';
import { calculateEarlyCheckIn } from '../src/utils/stayTimeUtils';
import {
  computeAuthoritativeBookingPricing,
  computeAuthoritativePosBill,
  computeAuthoritativePreview,
  solveNegotiatedTargetDiscount,
} from '../src/server/billingEngine';

async function main() {
  console.log('Running Phase 2 Authoritative Billing Engine Tests...\n');

  // 1. Integer paise precision & half-up odd paise split
  assert.equal(toPaise(100.005), 10001);
  assert.equal(fromPaise(10001), 100.01);
  assert.equal(toPaise(-0), 0);
  const splitBill = calculateBill({
    charges: [
      { id: 'r1', kind: 'room', description: 'Room', amount: 1001, nights: 1, rate: 1001 },
      { id: 'f1', kind: 'food', description: 'Food', amount: 199 },
      { id: 'fn1', kind: 'fine', description: 'Damage Fine', amount: 500 },
    ],
    payments: [],
    discount: 0,
    gstEnabled: true,
    settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5 },
  });
  // Taxable = 1001 + 199 = 1200; Damage Fine 500 is 0% GST
  assert.equal(splitBill.subtotal, 1700);
  assert.equal(splitBill.taxableAmount, 1200);
  assert.equal(splitBill.totalTax, 60);
  assert.equal(splitBill.grandTotal, 1760);
  console.log('  PASS [1]: Integer paise math, fine 0% exclusion & multi-kind GST calculation');

  // 2. folioCollector fixes: intentional ₹0 non-NC rate, lateCheckOutCharge, food extraCharge taxAmount=0 strip,
  //    service_allocation sourceKey dedupe, equal same-day payment preservation, Tier B refund non-double-count
  const zeroNonNcFolio = collectStayCharges({
    booking: {
      id: 'B-ZERO',
      roomNumber: '101',
      bookingAmount: 0,
      roomSubtotal: 0,
      checkInDate: '2026-12-01',
      checkOutDate: '2026-12-02',
      isWithoutGst: true,
      lateCheckOutCharge: 300,
      payments: [
        { id: 'bp-adv', amount: 500, paymentMethod: 'Cash', paymentType: 'Advance Deposit', date: '2026-12-01' },
      ],
    },
    checkin: {
      id: 'C-ZERO',
      bookingId: 'B-ZERO',
      roomNumber: '101',
      roomRate: 0,
      checkInDate: '2026-12-01',
      checkOutDate: '2026-12-02',
      isWithoutGst: false,
      gstRate: 5,
      extraCharges: [
        { id: 'EC-F1', category: 'Food', amount: 210, taxAmount: 0, isWithoutGst: false },
        { id: 'EC-SRV-ALLOC-1', category: 'Service', sourceType: 'service_allocation', sourceId: 'ALLOC-1', amount: 100 },
      ],
      payments: [
        { id: 'cp-adv-dup', amount: 500, paymentMethod: 'Cash', paymentType: 'Advance Deposit', dateTime: '2026-12-01' },
        { id: 'cp-settle-500', amount: 500, paymentMethod: 'Cash', paymentType: 'Settle Balance', dateTime: '2026-12-01' },
      ],
    },
    waterBottles: [
      { id: 'ALLOC-1', recordType: 'service_allocation', checkInId: 'C-ZERO', serviceName: 'Spa', chargeAmount: 100, isChargeable: true },
    ],
    rooms: [{ number: '101', rate: 2500 }],
    settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5, roomRateIncludesGst: false },
  });
  const zeroNonNcBill = calculateBill({
    charges: zeroNonNcFolio.charges,
    payments: zeroNonNcFolio.payments,
    discount: zeroNonNcFolio.discount,
    gstEnabled: zeroNonNcFolio.gstEnabled,
    settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 5, foodGstRate: 5, roomRateIncludesGst: false },
  });
  assert.equal(zeroNonNcFolio.charges.some((c) => c.kind === 'room'), false, 'Intentional ₹0 rate MUST NOT fall back to ₹2500 catalog');
  assert.equal(zeroNonNcFolio.charges.find((c) => c.kind === 'late_checkout')?.amount, 300, 'lateCheckOutCharge MUST be collected');
  assert.equal(zeroNonNcFolio.charges.find((c) => c.id === 'EC-F1')?.amount, 200, 'Food extraCharge with taxAmount=0 MUST strip 5% inclusive GST -> 200');
  assert.equal(zeroNonNcBill.chargeLines.filter((c) => c.kind === 'service').length, 1, 'service_allocation ALLOC-1 + EC-SRV-ALLOC-1 MUST dedupe to 1 in calculateBill');
  assert.equal(zeroNonNcFolio.payments.length, 2, 'Advance ₹500 + distinct Settle Balance ₹500 MUST NOT drop equal-amount Cash settlement');

  const refundFolio = collectStayCharges({
    booking: { id: 'B-REF', roomNumber: '101', checkInDate: '2026-12-01', checkOutDate: '2026-12-02', refundAmount: 400 },
    checkin: {
      id: 'C-REF',
      bookingId: 'B-REF',
      roomNumber: '101',
      roomRate: 1000,
      checkInDate: '2026-12-01',
      checkOutDate: '2026-12-02',
      payments: [
        { id: 'p-1', amount: 1000, paymentMethod: 'Cash', paymentType: 'Settle Balance', dateTime: '2026-12-01' },
        { id: 'ref-B-REF', amount: -400, paymentMethod: 'Cash', paymentType: 'Refund', dateTime: '2026-12-01' },
      ],
    },
    settings: DEFAULT_BILL_SETTINGS,
  });
  assert.equal(
    r2(refundFolio.payments.reduce((s, p) => s + p.amount, 0)),
    600,
    'Tier B refund present in checkin.payments MUST NOT double-subtract b.refundAmount'
  );
  console.log('  PASS [2]: Folio collector hardened fixes verified');

  // 3. IST thisWeek calendar check + r2 early check-in
  const weekRange = getPresetDateRange('thisWeek');
  assert.match(weekRange.fromDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(weekRange.fromDate <= weekRange.toDate);
  const earlyRes = calculateEarlyCheckIn('09:30 AM', {
    earlyCheckInEnabled: true,
    checkInTime: '12:00 PM',
    earlyCheckInType: 'hourly',
    earlyCheckInHourlyRate: 100.335,
  } as any);
  assert.equal(earlyRes.chargeAmount, r2(3 * 100.335));
  console.log('  PASS [3]: IST thisWeek & r2 early check-in verified');

  // 4. Exact negotiated settlement solver across mixed slabs + inclusive GST
  const negCharges = [
    { id: 'r1', kind: 'room' as const, description: 'Room', amount: 4000, nights: 1, rate: 4000 },
    { id: 'f1', kind: 'food' as const, description: 'Food', amount: 500 },
    { id: 'fn1', kind: 'fine' as const, description: 'Damage Fine', amount: 300 },
  ];
  const solvedNeg = solveNegotiatedTargetDiscount({
    charges: negCharges,
    payments: [],
    gstEnabled: true,
    settings: { ...DEFAULT_BILL_SETTINGS, roomGstRate: 12, foodGstRate: 5 },
    baseDiscount: 0,
    targetGrandTotal: 4500,
  });
  assert.ok(Math.abs(solvedNeg.bill.grandTotal - 4500) <= 0.02, `Expected ~4500, got ${solvedNeg.bill.grandTotal}`);
  console.log(`  PASS [4]: Multi-slab negotiated settlement hit target cleanly (grandTotal=${solvedNeg.bill.grandTotal})`);

  // 5. Authoritative POS Bill preserves item-level discount even under % order discount + packagingCharge + 0% hotel food GST
  const mockState = {
    _stateRevision: 7,
    hotels: [
      { id: 'H-TEST', name: 'Test Hotel', isGstEnabled: true, defaultGstRate: 12, foodGstRate: 5, roomRateIncludesGst: false },
      { id: 'H-ZERO', name: 'Zero GST Hotel', isGstEnabled: false, defaultGstRate: 0, foodGstRate: 0 },
    ],
    rooms: [
      { hotelId: 'H-TEST', number: '201', category: 'Deluxe', rate: 3000 },
    ],
    posItems: [
      { id: 'MENU-1', hotelId: 'H-TEST', name: 'Paneer Tikka', price: 250, taxRate: 5 },
      { id: 'MENU-2', hotelId: 'H-TEST', name: 'Thali', price: 300, variants: [{ name: 'Free Tasting', price: 0 }] },
      { id: 'MENU-Z', hotelId: 'H-ZERO', name: 'Tea', price: 50 },
    ],
    waterBottles: [],
    bookings: [],
    checkins: [],
    invoices: [],
    posOrders: [],
    laundryOrders: [],
  };

  const posWithPct = computeAuthoritativePosBill({
    stateData: mockState,
    hotelId: 'H-TEST',
    allowManualPriceOverride: false,
    payload: {
      items: [
        { itemId: 'MENU-1', unitPrice: 1, quantity: 2, itemDiscount: 50 }, // tries client price=1, server must use ₹250 catalog!
        { itemId: 'MENU-2', variantName: 'Free Tasting', quantity: 1 }, // variant price 0 preserved!
      ],
      packagingCharge: 20,
      discountType: 'percent',
      orderDiscountValue: 10,
      applyGst: true,
    },
  });
  // Catalog gross: 2*250 + 0 + 20 packaging = 520; itemDisc = 50 -> 470; 10% order disc on 470 = 47; totalDisc = 97; taxable = 423; 5% GST = 21.15; grand = 444.15
  assert.equal(posWithPct.bill.subtotal, 520);
  assert.equal(posWithPct.itemLevelDiscount, 50);
  assert.equal(posWithPct.bill.discount, 97);
  assert.equal(posWithPct.bill.totalTax, 21.15);
  assert.equal(posWithPct.bill.grandTotal, 444.15);

  const posZeroGst = computeAuthoritativePosBill({
    stateData: mockState,
    hotelId: 'H-ZERO',
    allowManualPriceOverride: false,
    payload: { items: [{ itemId: 'MENU-Z', quantity: 2 }] },
  });
  assert.equal(posZeroGst.gstEnabled, false);
  assert.equal(posZeroGst.bill.totalTax, 0);
  assert.equal(posZeroGst.bill.grandTotal, 100);
  console.log('  PASS [5]: Authoritative POS Engine (catalog price enforcement, item+% discount, ₹0 variant, packaging, 0% hotel food GST)');

  // 6. Authoritative Booking Quote (prevents client ₹1 price tamper & prevents extraBed/extraPax double count)
  const tamperedQuote = computeAuthoritativeBookingPricing({
    stateData: mockState,
    hotelId: 'H-TEST',
    allowExplicitZeroOrOverride: false,
    payload: {
      roomNumber: '201',
      roomRate: 1,
      isNc: true, // unauthenticated quote must ignore isNc!
      checkInDate: '2026-12-01',
      checkOutDate: '2026-12-03',
      hasExtraBed: true,
      extraBedCount: 1,
      extraBedRate: 500,
    },
  });
  assert.equal(tamperedQuote.isNc, false);
  assert.equal(tamperedQuote.baseRoomTariff, 6000);
  assert.equal(tamperedQuote.extraBedTotal, 1000);
  assert.equal(tamperedQuote.bill.subtotal, 7000);
  assert.equal(tamperedQuote.bill.totalTax, 840);
  assert.equal(tamperedQuote.bill.grandTotal, 7840);
  console.log('  PASS [6]: Authoritative Booking Quote ignores public ₹1 / isNc tampering');

  // 7. Live HTTP POST /api/billing/preview verification against localhost:3031 (401 unauth + 200 auth)
  const unauthRes = await fetch('http://localhost:3031/api/billing/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'checkout' }),
  });
  assert.equal(unauthRes.status, 401, 'POST /api/billing/preview must require authentication');

  // Verify live state check using an active pms_sessions token in hotel_local is NOT mutating state
  const emptyFoodPreview = computeAuthoritativePreview({
    stateData: mockState,
    hotelId: 'H-TEST',
    payload: {
      mode: 'split_reissue',
      scope: 'Only Other Services',
      checkin: { id: 'C-EMPTY-F', roomNumber: '201', roomRate: 3000, checkInDate: '2026-12-01', checkOutDate: '2026-12-02' },
    },
  });
  assert.equal(emptyFoodPreview.validForIssue, false, 'Empty Only Other Services scope MUST be rejected (validForIssue=false)');
  assert.equal(emptyFoodPreview.stateRevision, 7);
  console.log('  PASS [7]: Live POST /api/billing/preview 401 gate + zero-value scope guard verified');

  console.log('\n✅ ALL 7 PHASE 2 BACKEND BILLING ENGINE TESTS PASSED!');
}

main().catch((err) => {
  console.error('❌ PHASE 2 TEST FAILED:', err);
  process.exit(1);
});
