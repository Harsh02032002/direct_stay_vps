/**
 * Phase 5 Verification Suite — Authoritative Payment Ledger, Equal-Value Preservation,
 * Duplicate Settlement Prevention, Explicit Refunds vs Undo Check-Out Credit Notes,
 * Retained Payments Across Undo+Re-Checkout, -F Food Isolation, RBAC, Optimistic
 * Concurrency (409), & Finalized Invoice Immutability.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import path from 'node:path';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const BASE_URL = 'http://127.0.0.1:3031';
const NOW_TAG = Date.now();
const TEST_HOTEL_ID = `hotel-p5-qa-${NOW_TAG}`;
const OTHER_HOTEL_ID = `hotel-p5-oth-${NOW_TAG}`;
const TEST_USER = `qa_p5_admin_${NOW_TAG.toString().slice(-5)}`;
const RECEPT_USER = `qa_p5_rec_${NOW_TAG.toString().slice(-5)}`;
const TEST_PASS = 'QaPhase5Pass!2026';

function extractDbName(uri: string): string {
  const noParams = uri.split('?')[0];
  const parts = noParams.split('/');
  return parts[parts.length - 1] || 'hotel_local';
}

async function httpJson(endpoint: string, options: { method?: string; headers?: Record<string, string>; body?: any } = {}) {
  const resp = await fetch(`${BASE_URL}${endpoint}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await resp.json().catch(() => ({}));
  return { status: resp.status, data };
}

async function waitForServerHealth(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await httpJson('/api/health');
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('Server on 127.0.0.1:3031 did not respond within timeout.');
}

async function main() {
  console.log('Running Phase 5 Payment Ledger, Undo Checkout & Sync Concurrency Verification...\n');
  await waitForServerHealth();

  // 1. UNAUTHENTICATED 401 CHECKS
  for (const ep of [
    '/api/payments/record',
    '/api/payments/refund',
    '/api/billing/checkout/STAY-X/undo',
    '/api/pms/modules/invoices',
  ]) {
    const r = await httpJson(ep, { method: 'POST', body: {} });
    assert.equal(r.status, 401, `Unauthenticated POST ${ep} must return 401, got ${r.status}`);
  }
  const putCondUnauth = await httpJson('/api/invoices/conditions', { method: 'PUT', body: {} });
  assert.equal(putCondUnauth.status, 401, 'Unauthenticated PUT /api/invoices/conditions must return 401');
  console.log('  PASS [1]: Unauthenticated (401) checks verified across Phase 5 endpoints');

  const uri = process.env.MONGODB_URI || '';
  assert.ok(uri && extractDbName(uri) !== 'hotel', `Safety abort: DB must NOT be production "hotel", got ${extractDbName(uri)}`);
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(extractDbName(uri));

  const stateDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  const baseData: any = stateDoc?.data || {};
  const saPass = String(baseData.superAdminPass || 'admin123');
  const passHash = crypto.createHash('sha256').update(TEST_PASS).digest('hex');

  const saLogin = await httpJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'superadmin', password: saPass, role: 'SuperAdmin', recordAuditLog: false },
  });
  assert.equal(saLogin.status, 200, 'SuperAdmin login must succeed against local DB');
  const saToken = saLogin.data.sessionToken || saLogin.data.token;
  const saHeaders = { 'x-session-token': saToken, Authorization: `Bearer ${saToken}` };
  const createdTestHotels = [TEST_HOTEL_ID, OTHER_HOTEL_ID];

  try {
    const seedRes = await httpJson('/api/db/sync', {
      method: 'POST',
      headers: saHeaders,
      body: {
        data: {
          hotels: [
            ...(Array.isArray(baseData.hotels) ? baseData.hotels : []).filter((h: any) => !createdTestHotels.includes(h?.id)),
            {
              id: TEST_HOTEL_ID,
              name: 'QA Phase5 Grand',
              city: 'Jaipur',
              gstNumber: '08AABCU9603R1ZM',
              username: TEST_USER,
              password: passHash,
              status: 'Approved',
              subscriptionPlan: 'Yearly',
              subscriptionStatus: 'Active',
              subscriptionStartDate: '2026-01-01',
              subscriptionEndDate: '2027-12-31',
              isGstEnabled: true,
              defaultGstRate: 12,
              foodGstRate: 5,
              autoMarkDirtyOnCheckout: true,
              invoiceNumberingSettings: {
                gstPrefix: 'QP5',
                nonGstPrefix: 'QP5B',
                numberPadding: 4,
                gstStartingNumber: 1,
                nonGstStartingNumber: 1,
                includeFinancialYearInNumber: false,
                autoResetOnFinancialYear: true,
              },
              grcPrefix: 'QP5-GRC',
            },
            {
              id: OTHER_HOTEL_ID,
              name: 'QA Other Hotel P5',
              city: 'Kota',
              username: `${TEST_USER}_o`,
              password: passHash,
              status: 'Approved',
              subscriptionPlan: 'Yearly',
              subscriptionStatus: 'Active',
              subscriptionStartDate: '2026-01-01',
              subscriptionEndDate: '2027-12-31',
            },
          ],
          rooms: [
            ...(Array.isArray(baseData.rooms) ? baseData.rooms : []).filter((r: any) => !createdTestHotels.includes(r?.hotelId)),
            { id: `${TEST_HOTEL_ID}-RM-201`, hotelId: TEST_HOTEL_ID, number: '201', category: 'Deluxe', rate: 3000, status: 'Available', cleaningStatus: 'Clean' },
            { id: `${TEST_HOTEL_ID}-RM-202`, hotelId: TEST_HOTEL_ID, number: '202', category: 'Suite', rate: 5000, status: 'Available', cleaningStatus: 'Clean' },
          ],
          posItems: [
            ...(Array.isArray(baseData.posItems) ? baseData.posItems : []).filter((p: any) => !createdTestHotels.includes(p?.hotelId)),
            { id: `${TEST_HOTEL_ID}-FOOD-1`, hotelId: TEST_HOTEL_ID, name: 'Thali Special', category: 'Main', price: 500, taxRate: 5, available: true },
          ],
          staff: [
            ...(Array.isArray(baseData.staff) ? baseData.staff : []).filter((s: any) => !createdTestHotels.includes(s?.hotelId)),
            {
              id: `STF-REC-${NOW_TAG}`,
              hotelId: TEST_HOTEL_ID,
              name: 'QA Receptionist',
              role: 'Reception',
              department: 'Front Office',
              username: RECEPT_USER,
              password: passHash,
              status: 'Active',
            },
          ],
        },
      },
    });
    assert.equal(seedRes.status, 200, `Seed hotels failed: ${JSON.stringify(seedRes)}`);

    const adminLogin = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: TEST_USER, password: TEST_PASS, role: 'Admin', hotelId: TEST_HOTEL_ID, recordAuditLog: false },
    });
    assert.equal(adminLogin.status, 200, `Admin login failed: ${JSON.stringify(adminLogin)}`);
    const adminToken = adminLogin.data.sessionToken || adminLogin.data.token;
    const adminHeaders = { 'x-session-token': adminToken, Authorization: `Bearer ${adminToken}` };

    const recLogin = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: RECEPT_USER, password: TEST_PASS, hotelId: TEST_HOTEL_ID, recordAuditLog: false },
    });
    assert.equal(recLogin.status, 200, `Reception login failed: ${JSON.stringify(recLogin)}`);
    const recToken = recLogin.data.sessionToken || recLogin.data.token;
    const recHeaders = { 'x-session-token': recToken, Authorization: `Bearer ${recToken}` };

    // =========================================================================
    // 2. CROSS-HOTEL (403) & RBAC (403) ON CONDITIONS + REFUND
    // =========================================================================
    const crossCondGet = await httpJson(`/api/invoices/conditions?hotelId=${encodeURIComponent(OTHER_HOTEL_ID)}`, { headers: adminHeaders });
    assert.equal(crossCondGet.status, 403, `Cross-hotel GET /api/invoices/conditions must fail 403, got ${crossCondGet.status}`);
    const recCondPut = await httpJson('/api/invoices/conditions', {
      method: 'PUT',
      headers: recHeaders,
      body: { hotelId: TEST_HOTEL_ID, conditions: { gstMandatoryThreshold: 7500 } },
    });
    assert.equal(recCondPut.status, 403, `Reception PUT /api/invoices/conditions must fail 403, got ${recCondPut.status}`);
    const adminCondPut = await httpJson('/api/invoices/conditions', {
      method: 'PUT',
      headers: adminHeaders,
      body: { hotelId: TEST_HOTEL_ID, conditions: { autoGenerateOnCheckout: true } },
    });
    assert.equal(adminCondPut.status, 200, `Admin PUT /api/invoices/conditions must succeed: ${JSON.stringify(adminCondPut)}`);

    const crossPay = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: adminHeaders,
      body: { hotelId: OTHER_HOTEL_ID, bookingId: 'X', amount: 100, method: 'Cash' },
    });
    assert.equal(crossPay.status, 403, 'Cross-hotel POST /api/payments/record must return 403');
    console.log('  PASS [2]: Cross-hotel (403) & RBAC guards verified');

    // =========================================================================
    // 3. PAYMENT LEDGER: HYBRID + EQUAL-VALUE PAYMENTS + IDEMPOTENCY + OVERPAY 409
    // =========================================================================
    const stayPayId = `CI-P5-PAY-${NOW_TAG}`;
    const ciPay = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `ci-p5-pay-${NOW_TAG}`,
        checkin: {
          id: stayPayId,
          guestName: 'Ledger Test Guest',
          mobile: '9876541122',
          roomNumber: '202',
          roomRate: 5000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-03', // 10000 + 12% = 11200
          advanceAmount: 0,
        },
        booking: {
          id: stayPayId,
          guestName: 'Ledger Test Guest',
          mobile: '9876541122',
          roomNumber: '202',
          roomType: 'Suite',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-03',
          nights: 2,
          advanceAmount: 0,
        },
        gstMode: 'gst_extra',
      },
    });
    assert.equal(ciPay.status, 200, `Stay check-in failed: ${JSON.stringify(ciPay)}`);

    // Record TWO equal-value ₹2,000 UPI payments + Hybrid ₹1,000 Cash split -> total ₹5,000
    const payRes1 = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        bookingId: stayPayId,
        checkinId: stayPayId,
        idempotencyKey: `idem-eq-${NOW_TAG}`,
        entries: [
          { id: `PAY-EQ-1-${NOW_TAG}`, amount: 2000, method: 'UPI', date: '2026-12-01', reference: 'UTR-EQ-1' },
          { id: `PAY-EQ-2-${NOW_TAG}`, amount: 2000, method: 'UPI', date: '2026-12-01', reference: 'UTR-EQ-2' },
          { id: `PAY-HYB-3-${NOW_TAG}`, amount: 1000, method: 'Cash', date: '2026-12-01', reference: 'CASH-3' },
        ],
      },
    });
    assert.equal(payRes1.status, 200, `Equal-value hybrid payment record failed: ${JSON.stringify(payRes1)}`);
    assert.equal(payRes1.data.recordedTotal, 5000);
    assert.equal(payRes1.data.booking.amountPaid, 5000);

    // Verify Idempotency replay with same key does NOT duplicate!
    const payReplay = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        bookingId: stayPayId,
        checkinId: stayPayId,
        idempotencyKey: `idem-eq-${NOW_TAG}`,
        entries: [
          { id: `PAY-EQ-1-${NOW_TAG}`, amount: 2000, method: 'UPI', date: '2026-12-01', reference: 'UTR-EQ-1' },
        ],
      },
    });
    assert.equal(payReplay.status, 200);
    assert.equal(payReplay.data.booking.amountPaid, 5000, 'Idempotency replay must not double count amountPaid');

    // Verify both equal-value ₹2,000 UPI entries exist independently in payment_ledger!
    const ledgerDocs1 = await db.collection('payment_ledger').find({ hotelId: TEST_HOTEL_ID, stayKey: stayPayId }).toArray();
    const eqUpiDocs = ledgerDocs1.filter((d: any) => d.modeBucket === 'upi' && d.amount === 2000 && d.direction === 'in');
    assert.equal(eqUpiDocs.length, 2, `Both ₹2,000 equal-value UPI entries must remain distinct in payment_ledger, found ${eqUpiDocs.length}`);
    assert.equal(ledgerDocs1.length, 3, 'Total 3 ledger rows expected after idempotent replay');

    // =========================================================================
    // 4. EXPLICIT REFUND RBAC (403 RECEPTION) + OVER-REFUND (400) + VALID REFUND
    // =========================================================================
    const recRefund = await httpJson('/api/payments/refund', {
      method: 'POST',
      headers: recHeaders,
      body: { hotelId: TEST_HOTEL_ID, bookingId: stayPayId, amount: 500, method: 'UPI' },
    });
    assert.equal(recRefund.status, 403, `Reception must be blocked from refunding (403), got ${recRefund.status}`);

    const overRefund = await httpJson('/api/payments/refund', {
      method: 'POST',
      headers: adminHeaders,
      body: { hotelId: TEST_HOTEL_ID, bookingId: stayPayId, amount: 6000, method: 'UPI' },
    });
    assert.equal(overRefund.status, 400, `Refund > receipts (5000) must fail 400, got ${overRefund.status}`);

    const validRefund = await httpJson('/api/payments/refund', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        bookingId: stayPayId,
        idempotencyKey: `ref-500-${NOW_TAG}`,
        refundId: `REF-500-${NOW_TAG}`,
        amount: 500,
        method: 'UPI',
        reason: 'Partial advance refund',
      },
    });
    assert.equal(validRefund.status, 200, `Admin valid refund failed: ${JSON.stringify(validRefund)}`);
    assert.equal(validRefund.data.booking.amountPaid, 4500, 'Booking amountPaid must become 5000 - 500 = 4500');
    const refundLedgerRow = await db.collection('payment_ledger').findOne({ hotelId: TEST_HOTEL_ID, paymentId: `REF-500-${NOW_TAG}` });
    assert.ok(refundLedgerRow && refundLedgerRow.direction === 'out' && refundLedgerRow.signedAmount === -500, 'Refund must record direction=out, signedAmount=-500 in payment_ledger');

    // Checkout CI-P5-PAY as Unpaid Receivable? Settle remaining ₹6,700 at finalize, then check duplicate settle on settled invoice -> 409!
    const coPay = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `co-p5-pay-${NOW_TAG}`,
        bookingId: stayPayId,
        checkinId: stayPayId,
        checkOutDate: '2026-12-03',
        gstMode: 'gst_extra',
        additionalPayments: [{ id: `PAY-FIN-${NOW_TAG}`, amount: 6700, method: 'Card', date: '2026-12-03' }],
      },
    });
    assert.equal(coPay.status, 200, `Checkout finalize failed: ${JSON.stringify(coPay)}`);
    const settledInvId = coPay.data.invoice.id;

    // Duplicate payment attempt on already paid invoice must return 409!
    const dupFinPay = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        invoiceId: settledInvId,
        amount: 500,
        method: 'Cash',
      },
    });
    assert.equal(dupFinPay.status, 409, `Settled invoice duplicate pay via /api/payments/record must return 409, got ${dupFinPay.status}`);

    const finPayRoute = await httpJson(`/api/finance/invoices/${encodeURIComponent(settledInvId)}/pay`, {
      method: 'POST',
      headers: adminHeaders,
      body: { hotelId: TEST_HOTEL_ID, amount: 500, paymentMethod: 'Cash', requestId: `finpay-${NOW_TAG}` },
    });
    assert.equal(finPayRoute.status, 409, `Settled invoice via /api/finance/invoices/:id/pay must return 409, got ${finPayRoute.status}`);
    console.log('  PASS [3 & 4]: Equal-value UPI ledger, idempotency replay, refund RBAC/ledger, & over-settlement 409 verified');

    // =========================================================================
    // 5. UNDO CHECKOUT: CREDIT NOTE vs RETAINED PAYMENTS + -F ISOLATION + RE-CHECKOUT
    // =========================================================================
    const undoStayId = `CI-P5-UNDO-${NOW_TAG}`;
    const undoCi = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `ci-undo-${NOW_TAG}`,
        checkin: {
          id: undoStayId,
          guestName: 'Undo Stay Guest',
          mobile: '9876542233',
          roomNumber: '201',
          roomRate: 3000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02', // 3000 + 12% GST = 3360
          advanceAmount: 1000,
          paymentMethod: 'Cash',
        },
        booking: {
          id: undoStayId,
          guestName: 'Undo Stay Guest',
          mobile: '9876542233',
          roomNumber: '201',
          roomType: 'Deluxe',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          nights: 1,
          advanceAmount: 1000,
          paymentMethod: 'Cash',
        },
        gstMode: 'gst_extra',
      },
    });
    assert.equal(undoCi.status, 200);

    // Add POS Food order & settle as separate -F Food Invoice (₹500 + 5% = ₹525)
    const foodOrdRes = await httpJson('/api/pos/orders', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `pos-undo-${NOW_TAG}`,
        applyGst: true,
        postToBookingId: undoStayId,
        order: {
          id: `POS-UNDO-${NOW_TAG}`,
          orderNumber: 'ORD-UNDO-1',
          orderType: 'Room Service',
          roomNumber: '201',
          bookingId: undoStayId,
          paymentMethod: 'UPI',
          paymentStatus: 'Paid',
          items: [{ itemId: `${TEST_HOTEL_ID}-FOOD-1`, itemName: 'Thali Special', quantity: 1, unitPrice: 500 }],
        },
      },
    });
    assert.equal(foodOrdRes.status, 200, `Food order failed: ${JSON.stringify(foodOrdRes)}`);
    const settleFoodInvRes = await httpJson('/api/billing/invoices/reissue', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        action: 'scoped_reissue',
        hotelId: TEST_HOTEL_ID,
        bookingId: undoStayId,
        scope: 'Only Other Services',
        targetWithGst: true,
        payments: [{ id: `PAY-FOOD-SEP-${NOW_TAG}`, amount: 525, method: 'UPI', date: '2026-12-01' }],
      },
    });
    assert.equal(settleFoodInvRes.status, 200, `Separate -F invoice creation failed: ${JSON.stringify(settleFoodInvRes)}`);
    const foodInvBeforeUndo = settleFoodInvRes.data.invoice;
    assert.ok(String(foodInvBeforeUndo.invoiceNumber).endsWith('-F'), `Expected -F food invoice, got ${foodInvBeforeUndo.invoiceNumber}`);

    // Now Check-Out Room Stay (3360 room total - 1000 advance = 2360 checkout UPI payment)
    const undoCo = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `co-undo-1-${NOW_TAG}`,
        bookingId: undoStayId,
        checkinId: undoStayId,
        checkOutDate: '2026-12-02',
        gstMode: 'gst_extra',
        scope: 'Only Booking',
        additionalPayments: [{ id: `PAY-CO-UNDO-${NOW_TAG}`, amount: 2360, method: 'UPI', date: '2026-12-02' }],
      },
    });
    assert.equal(undoCo.status, 200, `Room checkout before undo failed: ${JSON.stringify(undoCo)}`);
    const origRoomInvNo = undoCo.data.invoice.invoiceNumber;

    // Perform Undo Check-Out!
    const undoRes = await httpJson(`/api/billing/checkout/${encodeURIComponent(undoStayId)}/undo`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `undo-exec-${NOW_TAG}`,
      },
    });
    assert.equal(undoRes.status, 200, `Undo checkout failed: ${JSON.stringify(undoRes)}`);
    assert.ok(undoRes.data.creditNote, 'Credit Note must be generated when reverting finalized room invoice');
    assert.equal(undoRes.data.creditNote.invoiceNumber, `CN/${origRoomInvNo}`, 'Credit Note number must match CN/<orig>');
    assert.equal(undoRes.data.creditNote.totalAmount, -3360, 'Credit Note amount must negate finalized room invoice');
    assert.equal(undoRes.data.checkin.checkedOutDateTime, undefined, 'Restored checkin must clear checkedOutDateTime (In-House again)');
    assert.equal(undoRes.data.retainedTotal, 3360, 'Retained room payments (1000 Cash adv + 2360 UPI CO) must stay intact!');

    // Verify original invoice Superseded in state & registry, while -F Food invoice stayed Active!
    const undoInvs: any[] = undoRes.data.invoices || [];
    const origAfterUndo = undoInvs.find((i) => i.id === undoCo.data.invoice.id);
    const foodAfterUndo = undoInvs.find((i) => i.id === foodInvBeforeUndo.id);
    assert.equal(origAfterUndo?.isSuperseded, true, 'Original room invoice must become Superseded');
    assert.equal(origAfterUndo?.invoiceStatus, 'Superseded');
    assert.ok(!foodAfterUndo?.isSuperseded && foodAfterUndo?.invoiceStatus !== 'Superseded', 'Separate -F Food invoice must remain Active after Undo Checkout');
    assert.equal(foodAfterUndo?.invoiceNumber, foodInvBeforeUndo.invoiceNumber);

    const regOrig = await db.collection('invoice_registry').findOne({
      hotelId: TEST_HOTEL_ID,
      invoiceNumberUpper: String(origRoomInvNo).toUpperCase(),
    });
    assert.equal(regOrig?.status, 'Superseded', 'Registry entry must lock superseded original invoice number');

    // Verify NO fake refund row was created in payment_ledger by Undo Checkout!
    const undoStayLedger = await db.collection('payment_ledger').find({ hotelId: TEST_HOTEL_ID, stayKey: undoStayId }).toArray();
    const undoFakeRefunds = undoStayLedger.filter((d: any) => d.direction === 'out' || d.entryType === 'refund');
    assert.equal(undoFakeRefunds.length, 0, 'Undo Check-Out MUST NOT insert a fake refund into payment_ledger');

    // Re-Checkout the undone stay — verify NEW invoice number allocated & ZERO double collection!
    const reCo = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `re-co-undo-${NOW_TAG}`,
        bookingId: undoStayId,
        checkinId: undoStayId,
        checkOutDate: '2026-12-02',
        gstMode: 'gst_extra',
        scope: 'Only Booking',
      },
    });
    assert.equal(reCo.status, 200, `Re-checkout failed: ${JSON.stringify(reCo)}`);
    assert.notEqual(reCo.data.invoice.invoiceNumber, origRoomInvNo, 'Re-checkout must NOT reuse superseded invoice number');
    assert.equal(reCo.data.invoice.paidAmount, 3360, 'Re-checkout must recognize retained ₹3,360 payments');
    assert.equal(reCo.data.invoice.pendingAmount, 0, 'Re-checkout balance must be ₹0 — preventing duplicate collection');
    console.log('  PASS [5]: Undo Check-Out Credit Note CN/..., payment_ledger retention, -F isolation & Re-Checkout verified');

    // =========================================================================
    // 6. CONCURRENCY (409 STALE REVISION) & FINALIZED INVOICE IMMUTABILITY
    // =========================================================================
    const currentRev = Number(reCo.data.stateRevision || 1);
    assert.ok(currentRev > 1, `stateRevision should advance monotonically, got ${currentRev}`);

    const staleSync = await httpJson('/api/db/sync', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        expectedRevision: Math.max(0, currentRev - 1),
        data: { settingsUpdatedAt: new Date().toISOString() },
      },
    });
    assert.equal(staleSync.status, 409, `Stale revision /api/db/sync must return 409, got ${staleSync.status}`);
    assert.equal(staleSync.data.conflict, true);

    const staleMod = await httpJson('/api/pms/modules/invoices', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        expectedRevision: Math.max(0, currentRev - 1),
        items: [],
      },
    });
    assert.equal(staleMod.status, 409, `Stale revision /api/pms/modules/invoices must return 409, got ${staleMod.status}`);

    // Finalized invoice direct overwrite tamper attempt via /api/pms/modules/invoices must be rejected (409)!
    const tamperInv = await httpJson('/api/pms/modules/invoices', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        item: { ...reCo.data.invoice, totalAmount: 1, finalAmount: 1 },
      },
    });
    assert.equal(tamperInv.status, 409, `Finalized invoice tamper on /api/pms/modules/invoices must return 409, got ${tamperInv.status}`);
    console.log('  PASS [6]: Optimistic concurrency (409 on stale revision) & finalized invoice immutability verified');
  } finally {
    const freshDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const d: any = freshDoc?.data || {};
    const keepOther = (arr: any[]) =>
      Array.isArray(arr) ? arr.filter((x) => !createdTestHotels.includes(String(x?.hotelId || x?.id || ''))) : arr;
    const testInvIds = (Array.isArray(d.invoices) ? d.invoices : [])
      .filter((x: any) => createdTestHotels.includes(String(x?.hotelId || '')))
      .map((x: any) => String(x.id))
      .filter(Boolean);
    const testBkgIds = (Array.isArray(d.bookings) ? d.bookings : [])
      .filter((x: any) => createdTestHotels.includes(String(x?.hotelId || '')))
      .map((x: any) => String(x.id))
      .filter(Boolean);
    await httpJson('/api/db/sync', {
      method: 'POST',
      headers: saHeaders,
      body: {
        data: {
          ...d,
          hotels: keepOther(d.hotels),
          rooms: keepOther(d.rooms),
          bookings: keepOther(d.bookings),
          checkins: keepOther(d.checkins),
          invoices: keepOther(d.invoices),
          posItems: keepOther(d.posItems),
          posOrders: keepOther(d.posOrders),
          staff: keepOther(d.staff),
          vouchers: keepOther(d.vouchers),
          auditLogs: keepOther(d.auditLogs),
          explicitDeletedInvoiceIds: testInvIds,
          explicitDeletedBookingIds: testBkgIds,
        },
      },
    }).catch(() => {});

    for (const colName of [
      'bookings',
      'checkins',
      'invoices',
      'rooms',
      'pos_items',
      'pos_orders',
      'payment_ledger',
      'finance_vouchers',
      'finance_expenses',
      'audit_logs',
      'invoice_registry',
      'invoice_counters',
      'grc_registry',
      'grc_counters',
      'idempotency_keys',
    ]) {
      await db.collection(colName).deleteMany({ hotelId: { $in: createdTestHotels } }).catch(() => {});
    }
    await client.close();
  }

  console.log('\nALL PHASE 5 PAYMENT LEDGER, UNDO CHECK-OUT & SYNC CONCURRENCY TESTS PASSED!');
}

main().catch((err) => {
  console.error('\nPHASE 5 TEST FAILED:', err);
  process.exit(1);
});
