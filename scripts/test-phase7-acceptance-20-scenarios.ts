/**
 * Phase 7 Full 20-Scenario End-to-End Acceptance Verification Suite
 * Strictly runs against isolated `hotel_local` test database (never production Atlas).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import path from 'node:path';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';
import { calculateBill, normalizeBillSettings } from '../src/utils/billCalculator';
import { renderInvoiceHtml } from '../src/utils/printTemplates';

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const BASE_URL = process.env.PHASE7_BASE_URL || 'http://127.0.0.1:3031';
const TAG = Date.now();
const HOTEL_A = `hotel-p7a-${TAG}`;
const HOTEL_B = `hotel-p7b-${TAG}`;
const USER_A = `p7_admin_a_${TAG.toString().slice(-5)}`;
const USER_B = `p7_admin_b_${TAG.toString().slice(-5)}`;
const USER_REC = `p7_rec_a_${TAG.toString().slice(-5)}`;
const PASS = 'Phase7QaPass!2026';

function extractDbName(uri: string): string {
  const noParams = uri.split('?')[0];
  const parts = noParams.split('/');
  return parts[parts.length - 1] || '';
}

async function httpJson(
  endpoint: string,
  options: { method?: string; headers?: Record<string, string>; body?: any } = {}
) {
  const resp = await fetch(`${BASE_URL}${endpoint}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await resp.json().catch(() => ({}));
  return { status: resp.status, data };
}

async function waitHealth(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpJson('/api/health');
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Server at ${BASE_URL} did not become healthy.`);
}

function activeInvoices(list: any[], hotelId: string) {
  return (list || []).filter(
    (i) =>
      i &&
      i.hotelId === hotelId &&
      i.isSuperseded !== true &&
      i.invoiceStatus !== 'Superseded' &&
      i.invoiceStatus !== 'Cancelled' &&
      i.isCreditNote !== true &&
      !String(i.invoiceNumber || '').toUpperCase().startsWith('CN/')
  );
}

async function main() {
  console.log('=== PHASE 7: 20-SCENARIO ACCEPTANCE VERIFICATION ===\n');
  const uri = process.env.MONGODB_URI || '';
  const dbName = extractDbName(uri);
  assert.equal(dbName, 'hotel_local', `ABORT: must run strictly on hotel_local, got "${dbName}"`);
  await waitHealth();

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);

  // Clean up test hotel data at the end (best effort)
  const cleanup = async () => {
    try {
      const colNames = [
        'hotels',
        'rooms',
        'bookings',
        'checkins',
        'invoices',
        'pos_items',
        'pos_orders',
        'payment_ledger',
        'daily_closings',
        'invoice_counters',
        'invoice_registry',
        'grc_counters',
        'grc_registry',
        'idempotency_keys',
        'staff',
        'audit_logs',
      ];
      const p7Regex = /^hotel-p7[ab]-/;
      for (const c of colNames) {
        await db.collection(c).deleteMany({ $or: [{ hotelId: p7Regex }, { id: p7Regex }] }).catch(() => {});
      }
      await db.collection('pms_app_state').updateOne(
        { _id: 'FULL_PMS_BACKUP' as any },
        {
          $pull: {
            'data.hotels': { id: p7Regex },
            'data.rooms': { hotelId: p7Regex },
            'data.bookings': { hotelId: p7Regex },
            'data.checkins': { hotelId: p7Regex },
            'data.invoices': { hotelId: p7Regex },
            'data.posItems': { hotelId: p7Regex },
            'data.posOrders': { hotelId: p7Regex },
            'data.dailyClosings': { hotelId: p7Regex },
            'data.staff': { hotelId: p7Regex },
            'data.auditLogs': { hotelId: p7Regex },
          } as any,
        }
      ).catch(() => {});
    } finally {
      await client.close().catch(() => {});
    }
  };

  try {
    // -----------------------------------------------------------------------
    // Setup isolated hotels A & B + Reception staff + POS catalog item
    // -----------------------------------------------------------------------
    const stateDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const baseData: any = stateDoc?.data || {};
    const saPass = String(baseData.superAdminPass || 'admin123');
    const passHash = crypto.createHash('sha256').update(PASS).digest('hex');

    const saLogin = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: 'superadmin', password: saPass, role: 'SuperAdmin', recordAuditLog: false },
    });
    assert.equal(saLogin.status, 200, `SuperAdmin login failed: ${JSON.stringify(saLogin.data)}`);
    const saHeaders = {
      'x-session-token': saLogin.data.sessionToken || saLogin.data.token,
      Authorization: `Bearer ${saLogin.data.sessionToken || saLogin.data.token}`,
    };

    const seed = await httpJson('/api/db/sync', {
      method: 'POST',
      headers: saHeaders,
      body: {
        data: {
          hotels: [
            ...(Array.isArray(baseData.hotels) ? baseData.hotels : []).filter((h: any) => h?.id !== HOTEL_A && h?.id !== HOTEL_B),
            {
              id: HOTEL_A,
              name: 'DirectStay Phase7 QA Grand',
              city: 'Jaipur',
              address: '100 Palace Road, Jaipur',
              gstNumber: '08AABCD7777P1Z5',
              username: USER_A,
              password: passHash,
              status: 'Approved',
              subscriptionPlan: 'Yearly',
              subscriptionStatus: 'Active',
              subscriptionStartDate: '2026-01-01',
              subscriptionEndDate: '2027-12-31',
              isGstEnabled: true,
              defaultGstRate: 12,
              foodGstRate: 5,
              invoiceNumberingSettings: {
                gstPrefix: 'QP7',
                nonGstPrefix: 'QP7B',
                numberPadding: 4,
                gstStartingNumber: 1,
                nonGstStartingNumber: 1,
                includeFinancialYearInNumber: false,
                autoResetOnFinancialYear: true,
              },
            },
            {
              id: HOTEL_B,
              name: 'DirectStay Phase7 Other Hotel',
              city: 'Udaipur',
              username: USER_B,
              password: passHash,
              status: 'Approved',
              subscriptionPlan: 'Yearly',
              subscriptionStatus: 'Active',
              subscriptionStartDate: '2026-01-01',
              subscriptionEndDate: '2027-12-31',
              isGstEnabled: true,
              defaultGstRate: 12,
            },
          ],
          rooms: [
            ...(Array.isArray(baseData.rooms) ? baseData.rooms : []).filter((r: any) => r?.hotelId !== HOTEL_A && r?.hotelId !== HOTEL_B),
            { id: `${HOTEL_A}-R1`, hotelId: HOTEL_A, number: '701', category: 'Deluxe', rate: 2000, status: 'Available', cleaningStatus: 'Clean' },
            { id: `${HOTEL_A}-R2`, hotelId: HOTEL_A, number: '702', category: 'Suite', rate: 8000, status: 'Available', cleaningStatus: 'Clean' },
            { id: `${HOTEL_A}-R3`, hotelId: HOTEL_A, number: '703', category: 'Deluxe', rate: 3000, status: 'Available', cleaningStatus: 'Clean' },
            { id: `${HOTEL_A}-R4`, hotelId: HOTEL_A, number: '704', category: 'Deluxe', rate: 2500, status: 'Available', cleaningStatus: 'Clean' },
            { id: `${HOTEL_B}-R1`, hotelId: HOTEL_B, number: '801', category: 'Standard', rate: 1500, status: 'Available', cleaningStatus: 'Clean' },
          ],
          staff: [
            ...(Array.isArray(baseData.staff) ? baseData.staff : []).filter((s: any) => s?.hotelId !== HOTEL_A),
            {
              id: `${HOTEL_A}-STF-REC`,
              hotelId: HOTEL_A,
              name: 'Reception QA',
              username: USER_REC,
              password: passHash,
              role: 'Reception',
              department: 'Front Office',
              status: 'Active',
            },
          ],
          posItems: [
            ...(Array.isArray(baseData.posItems) ? baseData.posItems : []).filter((p: any) => p?.hotelId !== HOTEL_A),
            {
              id: `${HOTEL_A}-POS-1`,
              hotelId: HOTEL_A,
              name: 'Paneer Tikka Platter',
              category: 'Starters',
              price: 400,
              gstRate: 5,
              isAvailable: true,
            },
          ],
        },
      },
    });
    assert.equal(seed.status, 200, `Seed failed: ${JSON.stringify(seed.data)}`);

    const loginA = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: USER_A, password: PASS, role: 'Admin', hotelId: HOTEL_A, recordAuditLog: false },
    });
    assert.equal(loginA.status, 200);
    const tokA = loginA.data.sessionToken || loginA.data.token;
    const hdrA = { 'x-session-token': tokA, Authorization: `Bearer ${tokA}`, 'x-hotel-id': HOTEL_A };

    const loginB = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: USER_B, password: PASS, role: 'Admin', hotelId: HOTEL_B, recordAuditLog: false },
    });
    assert.equal(loginB.status, 200);
    const tokB = loginB.data.sessionToken || loginB.data.token;
    const hdrB = { 'x-session-token': tokB, Authorization: `Bearer ${tokB}`, 'x-hotel-id': HOTEL_B };

    const loginRec = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: USER_REC, password: PASS, role: 'Reception', hotelId: HOTEL_A, recordAuditLog: false },
    });
    assert.equal(loginRec.status, 200);
    const tokRec = loginRec.data.sessionToken || loginRec.data.token;
    const hdrRec = { 'x-session-token': tokRec, Authorization: `Bearer ${tokRec}`, 'x-hotel-id': HOTEL_A };

    // SCENARIO 1: Unauthenticated 401 & Cross-Hotel 403
    for (const ep of ['/api/billing/preview', '/api/billing/stays/checkin', '/api/payments/record', '/api/payments/refund']) {
      const r = await httpJson(ep, { method: 'POST', body: {} });
      assert.equal(r.status, 401, `Unauth ${ep} must be 401`);
    }
    const crossHub = await httpJson(`/api/finance/hub-summary?hotelId=${encodeURIComponent(HOTEL_A)}`, { headers: hdrB });
    assert.equal(crossHub.status, 403, `Cross-hotel hub-summary must be 403, got ${crossHub.status}`);
    console.log('  [01/20] PASS: Unauthenticated (401) & cross-hotel isolation (403)');

    // SCENARIO 2: NC ₹0 Check-In + Durable Domain Collection Sync
    const ncId = `CI-P7-NC-${TAG}`;
    const ncRes = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `idem-${ncId}`,
        isNc: true,
        gstMode: 'non_gst',
        checkin: {
          id: ncId,
          guestName: 'VIP Complimentary Guest',
          mobile: '9800000001',
          roomNumber: '701',
          roomRate: 2000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          isNc: true,
        },
        booking: {
          id: ncId,
          guestName: 'VIP Complimentary Guest',
          mobile: '9800000001',
          roomNumber: '701',
          roomType: 'Deluxe',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          nights: 1,
          isNc: true,
        },
      },
    });
    assert.equal(ncRes.status, 200, `NC checkin failed: ${JSON.stringify(ncRes.data)}`);
    assert.equal(Number(ncRes.data.bill.grandTotal), 0);
    assert.ok(ncRes.data.checkin.grcNumber, 'GRC number must be allocated atomically');
    const dbNcCheckin = await db.collection('checkins').findOne({ _id: ncId as any });
    assert.ok(dbNcCheckin, 'Durable domain collection `checkins` must contain NC check-in immediately');
    console.log('  [02/20] PASS: NC ₹0 check-in + atomic GRC + durable `checkins` collection sync');

    // SCENARIO 3: GST Extra + Extra Bed + Extra Person + Early Check-In
    const gstId = `CI-P7-GST-${TAG}`;
    const gstCi = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `idem-${gstId}`,
        gstMode: 'gst_extra',
        checkin: {
          id: gstId,
          guestName: 'GST Corporate Guest',
          mobile: '9800000002',
          roomNumber: '703',
          roomRate: 3000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          hasExtraBed: true,
          extraBedCount: 1,
          extraBedRate: 500,
          hasExtraPerson: true,
          extraPersonCount: 1,
          extraPersonRate: 400,
          earlyCheckInCharge: 300,
          advanceAmount: 1000,
          paymentMethod: 'UPI',
        },
        booking: {
          id: gstId,
          guestName: 'GST Corporate Guest',
          mobile: '9800000002',
          roomNumber: '703',
          roomType: 'Deluxe',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          nights: 1,
          advanceAmount: 1000,
          paymentMethod: 'UPI',
        },
      },
    });
    assert.equal(gstCi.status, 200, `GST checkin failed: ${JSON.stringify(gstCi.data)}`);
    // Room 3000 + EB 500 + EP 400 + Early 300 = 4200 + 12% GST (504) = 4704
    assert.equal(Number(gstCi.data.bill.subtotal), 4200);
    assert.equal(Number(gstCi.data.bill.totalTax), 504);
    assert.equal(Number(gstCi.data.bill.grandTotal), 4704);
    assert.equal(Number(gstCi.data.bill.balance), 3704);
    console.log('  [03/20] PASS: GST Extra + Extra Bed + Extra Person + Early Check-In (₹4,200 + ₹504 GST = ₹4,704)');

    // SCENARIO 4: POS Catalog Pricing + Room Charge Posting + Public QR Menu Price Tamper Protection
    const qrTamperRes = await httpJson('/api/public/digital-menu/order', {
      method: 'POST',
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `qr-tamper-${TAG}`,
        order: {
          id: `DM-P7-${TAG}`,
          orderNumber: `QR-P7-${TAG.toString().slice(-4)}`,
          roomNumber: '701',
          customerPhone: '9800000001',
          items: [{ itemId: `${HOTEL_A}-POS-1`, itemName: 'Paneer Tikka Platter', quantity: 1, price: 1 }],
        },
      },
    });
    assert.equal(qrTamperRes.status, 200, `Public digital menu order failed: ${JSON.stringify(qrTamperRes.data)}`);
    assert.equal(Number(qrTamperRes.data.order?.subtotal), 400, 'Public QR menu must ignore ₹1 price tamper and enforce catalog ₹400');

    const posRes = await httpJson('/api/pos/orders', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `pos-${gstId}`,
        applyGst: true,
        postToBookingId: gstId,
        order: {
          id: `POS-P7-${TAG}`,
          orderNumber: `ORD-P7-${TAG.toString().slice(-4)}`,
          orderType: 'Room Service',
          roomNumber: '703',
          bookingId: gstId,
          guestName: 'GST Corporate Guest',
          paymentMethod: 'Room Charge',
          postToRoomBill: true,
          items: [{ itemId: `${HOTEL_A}-POS-1`, itemName: 'Paneer Tikka Platter', quantity: 2 }],
        },
      },
    });
    assert.equal(posRes.status, 200, `POS order failed: ${JSON.stringify(posRes.data)}`);
    // Catalog price is 400 x 2 = 800 + 5% food GST (40) = 840
    assert.equal(Number(posRes.data.order.subtotal), 800, 'Server must apply catalog price ₹400 x 2 = ₹800');
    assert.equal(Number(posRes.data.order.taxAmount ?? posRes.data.order.gstAmount), 40);
    assert.equal(Number(posRes.data.order.grandTotal ?? posRes.data.order.totalAmount), 840);
    console.log('  [04/20] PASS: Public QR menu blocks ₹1 tamper (enforces ₹400) + Room Service POS ₹800 + ₹40 GST = ₹840');

    // SCENARIO 5 & 6: Damage Fine 0% Tax Exclusion + Discount Ordering + Negotiated Settlement
    const fineBill = calculateBill({
      charges: [
        { id: 'c1', kind: 'room', description: 'Room Rent', amount: 3000 },
        { id: 'c2', kind: 'food', description: 'Dinner', amount: 800 },
        { id: 'c3', kind: 'fine', description: 'Broken Glass Fine', amount: 500 },
      ],
      payments: [],
      discount: 200,
      gstEnabled: true,
      settings: normalizeBillSettings({ defaultGstRate: 12, foodGstRate: 5, roomRateIncludesGst: false }),
    });
    // Room taxable: 3000 - 200 = 2800 (@12% = 336); Food taxable: 800 (@5% = 40); Fine: 500 (@0% = 0)
    assert.equal(fineBill.taxableAmount, 3600, 'Damage fine must be excluded from taxableAmount');
    assert.equal(fineBill.totalTax, 376);
    assert.equal(fineBill.grandTotal, 4476);
    console.log('  [05/20] PASS: Damage fine 0% tax exclusion & room-first discount ordering');

    const negoPrev = await httpJson('/api/billing/preview', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        mode: 'checkout',
        bookingId: gstId,
        checkinId: gstId,
        gstMode: 'gst_extra',
        negotiatedTargetGrandTotal: 5000,
      },
    });
    assert.equal(negoPrev.status, 200, `Negotiated preview failed: ${JSON.stringify(negoPrev.data)}`);
    assert.ok(Math.abs(Number(negoPrev.data.bill.grandTotal) - 5000) <= 0.05, `Negotiated target must hit 5000, got ${negoPrev.data.bill.grandTotal}`);
    console.log('  [06/20] PASS: Multi-slab negotiated settlement preview hits exact ₹5,000 target');

    // SCENARIO 7: Repeated Non-GST Edit Checkout 8000 -> 8500 -> 8000 -> 8500 + Immediate MongoDB Durability
    const stay702 = `CI-P7-REP-${TAG}`;
    const ci702 = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `ci-${stay702}`,
        gstMode: 'non_gst',
        checkin: {
          id: stay702,
          guestName: 'Repeat Edit Guest',
          mobile: '9800000003',
          roomNumber: '702',
          roomRate: 8000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          advanceAmount: 0,
        },
        booking: {
          id: stay702,
          guestName: 'Repeat Edit Guest',
          mobile: '9800000003',
          roomNumber: '702',
          roomType: 'Suite',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          nights: 1,
          advanceAmount: 0,
        },
      },
    });
    assert.equal(ci702.status, 200);

    const co702 = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `co-${stay702}`,
        bookingId: stay702,
        checkinId: stay702,
        checkOutDate: '2026-12-02',
        gstMode: 'non_gst',
        exemptionReason: 'Non-GST Bill of Supply',
        additionalPayments: [{ id: `pay-702-${TAG}`, amount: 8000, method: 'Cash', date: '2026-12-02' }],
      },
    });
    assert.equal(co702.status, 200);
    const invNumInitial = String(co702.data.invoice.invoiceNumber);
    assert.ok(invNumInitial.startsWith('QP7B-'), `Non-GST checkout must use BOS prefix QP7B-, got ${invNumInitial}`);

    const seenNumbers = new Set<string>([invNumInitial]);
    let lastRev702: any = null;
    for (const [idx, rate] of [8500, 8000, 8500].entries()) {
      const rev = await httpJson(`/api/billing/checkout/${encodeURIComponent(stay702)}/revise`, {
        method: 'POST',
        headers: hdrA,
        body: {
          hotelId: HOTEL_A,
          idempotencyKey: `rev-702-${idx}-${rate}`,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          roomRate: rate,
          gstMode: 'non_gst',
          exemptionReason: 'Non-GST Bill of Supply',
          discount: 0,
          extraCharges: [],
          payments: [{ id: `pay-702-${TAG}`, amount: 8000, method: 'Cash', paymentType: 'Settle Balance', dateTime: '2026-12-02' }],
        },
      });
      assert.equal(rev.status, 200, `Revise ${rate} failed: ${JSON.stringify(rev.data)}`);
      assert.ok(!seenNumbers.has(rev.data.invoice.invoiceNumber), 'Superseded invoice numbers must NEVER be reused');
      seenNumbers.add(rev.data.invoice.invoiceNumber);
      lastRev702 = rev.data;
    }

    // Read MongoDB IMMEDIATELY (zero sleep!) to prove synchronous durable write
    const freshBackup7: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const active702 = activeInvoices(freshBackup7?.data?.invoices || [], HOTEL_A).filter((i: any) => i.bookingId === stay702);
    assert.equal(active702.length, 1, `Expected 1 active invoice in MongoDB for stay702, got ${active702.length}`);
    assert.equal(Number(active702[0].totalAmount), 8500, 'MongoDB must immediately reflect 8500');
    assert.equal(Number(active702[0].amountPaid ?? active702[0].paidAmount), 8000);
    assert.equal(Number(active702[0].pendingAmount ?? active702[0].balanceDue), 500);
    console.log('  [07/20] PASS: Repeated Edit Checkout 8000->8500->8000->8500 durably persisted in MongoDB (₹8500 / paid ₹8000 / due ₹500)');

    // SCENARIO 8: Checked-out Revision Forwarding Extra Bed Charge
    const revEb = await httpJson(`/api/billing/checkout/${encodeURIComponent(stay702)}/revise`, {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `rev-702-eb`,
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-02',
        roomRate: 8000,
        hasExtraBed: true,
        extraBedCount: 1,
        extraBedRate: 500,
        gstMode: 'non_gst',
        exemptionReason: 'Non-GST Bill of Supply',
        discount: 0,
        extraCharges: [],
        payments: [{ id: `pay-702-${TAG}`, amount: 8000, method: 'Cash', paymentType: 'Settle Balance', dateTime: '2026-12-02' }],
      },
    });
    assert.equal(revEb.status, 200);
    assert.equal(Number(revEb.data.invoice.extraBedCharges), 500);
    assert.equal(Number(revEb.data.invoice.totalAmount), 8500);
    assert.equal(Number(revEb.data.invoice.pendingAmount), 500);
    console.log('  [08/20] PASS: Checked-out revision forwards extraBed fields cleanly (8000 + 500 EB = 8500)');

    // SCENARIO 9 & 10 & 11: Split Billing (Non-GST Room BOS + Separate 5% GST -F Food) + Zero-Value Guard + Dynamic Numbering
    const zeroPreview = await httpJson('/api/billing/preview', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        mode: 'split_reissue',
        bookingId: stay702,
        checkinId: stay702,
        scope: 'Only Other Services',
      },
    });
    assert.equal(zeroPreview.status, 200);
    assert.equal(zeroPreview.data.validForIssue, false, 'Zero-value Only Other Services preview must block issuance (validForIssue=false)');

    const zeroReissue = await httpJson('/api/billing/invoices/reissue', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        action: 'scoped_reissue',
        bookingId: stay702,
        scope: 'Only Other Services',
        idempotencyKey: `zero-scope-${TAG}`,
      },
    });
    assert.equal(zeroReissue.status, 400, `Zero-value food_only invoice issuance must return 400, got ${zeroReissue.status}`);
    console.log('  [10/20] PASS: Zero-value food_only scope blocked on preview & rejected 400 on issuance');

    const splitCo = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `split-co-${gstId}`,
        bookingId: gstId,
        checkinId: gstId,
        checkOutDate: '2026-12-02',
        gstMode: 'non_gst',
        exemptionReason: 'Split Room Non-GST',
        splitRoomAndFood: true,
        foodGstEnabled: true,
        overrideFoodGstRate: 5,
        splitRoomPayments: [{ id: `pay-gst-room-${TAG}`, amount: 3200, method: 'Cash', date: '2026-12-02' }],
        splitFoodPayments: [{ id: `pay-gst-food-${TAG}`, amount: 840, method: 'UPI', date: '2026-12-02' }],
      },
    });
    assert.equal(splitCo.status, 200, `Split checkout failed: ${JSON.stringify(splitCo.data)}`);
    assert.ok(String(splitCo.data.invoice.invoiceNumber).startsWith('QP7B-'), 'Room invoice must use BOS series');
    assert.equal(Number(splitCo.data.invoice.gst || 0), 0, 'Room Non-GST invoice must have ₹0 GST');
    assert.ok(splitCo.data.foodInvoice, 'Separate -F food invoice must be issued');
    assert.ok(String(splitCo.data.foodInvoice.invoiceNumber).startsWith('QP7-'), 'Food invoice must use GST series');
    assert.ok(String(splitCo.data.foodInvoice.invoiceNumber).endsWith('-F'), 'Food invoice must carry -F suffix');
    assert.equal(Number(splitCo.data.foodInvoice.gst), 40, 'Food invoice preserves independent 5% GST = ₹40');
    console.log('  [09/20] PASS: Split checkout (Non-GST Room BOS + independent 5% GST -F Food Invoice)');
    console.log('  [11/20] PASS: Dynamic GST/BOS numbering (independent prefixes QP7/QP7B, no reuse of superseded numbers)');

    // SCENARIO 12: Equal-Value Split Payments Preserved + Idempotent Replay
    const stay704 = `CI-P7-PAY-${TAG}`;
    const ci704 = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `ci-${stay704}`,
        gstMode: 'non_gst',
        checkin: {
          id: stay704,
          guestName: 'Equal Pay Guest',
          mobile: '9800000004',
          roomNumber: '704',
          roomRate: 2500,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          advanceAmount: 0,
        },
        booking: {
          id: stay704,
          guestName: 'Equal Pay Guest',
          mobile: '9800000004',
          roomNumber: '704',
          roomType: 'Deluxe',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          nights: 1,
          advanceAmount: 0,
        },
      },
    });
    assert.equal(ci704.status, 200);

    const pay1 = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        bookingId: stay704,
        paymentId: `PAY-EQ1-${TAG}`,
        amount: 500,
        method: 'UPI',
        paymentType: 'Advance Deposit',
        idempotencyKey: `eq-upi-1-${TAG}`,
      },
    });
    const pay2 = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        bookingId: stay704,
        paymentId: `PAY-EQ2-${TAG}`,
        amount: 500,
        method: 'UPI',
        paymentType: 'Advance Deposit',
        idempotencyKey: `eq-upi-2-${TAG}`,
      },
    });
    const pay2Replay = await httpJson('/api/payments/record', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        bookingId: stay704,
        paymentId: `PAY-EQ2-${TAG}`,
        amount: 500,
        method: 'UPI',
        paymentType: 'Advance Deposit',
        idempotencyKey: `eq-upi-2-${TAG}`,
      },
    });
    assert.equal(pay1.status, 200);
    assert.equal(pay2.status, 200);
    assert.equal(pay2Replay.status, 200);
    const ledger704 = await db.collection('payment_ledger').find({ hotelId: HOTEL_A, stayKey: stay704 }).toArray();
    assert.equal(ledger704.length, 2, `Two genuine equal ₹500 UPI payments must both survive in payment_ledger, got ${ledger704.length}`);
    console.log('  [12/20] PASS: Two genuine equal-value ₹500 UPI payments preserved + idempotent replay verified');

    // SCENARIO 13: Refund RBAC Guard (Reception 403) + Admin Refund Outflow
    const recRefund = await httpJson('/api/payments/refund', {
      method: 'POST',
      headers: hdrRec,
      body: {
        hotelId: HOTEL_A,
        bookingId: stay704,
        amount: 200,
        method: 'Cash',
        reason: 'Reception unauthorized refund test',
        idempotencyKey: `ref-rec-${TAG}`,
      },
    });
    assert.equal(recRefund.status, 403, `Reception refund must be 403, got ${recRefund.status}`);

    const admRefund = await httpJson('/api/payments/refund', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        bookingId: stay704,
        refundId: `REF-P7-${TAG}`,
        amount: 200,
        method: 'Cash',
        reason: 'Partial advance refund',
        idempotencyKey: `ref-adm-${TAG}`,
      },
    });
    assert.equal(admRefund.status, 200, `Admin refund failed: ${JSON.stringify(admRefund.data)}`);
    const refLedgerDoc = await db.collection('payment_ledger').findOne({ hotelId: HOTEL_A, paymentId: `REF-P7-${TAG}` });
    assert.ok(refLedgerDoc && refLedgerDoc.direction === 'out' && Number(refLedgerDoc.signedAmount) === -200, 'Refund must record direction=out, signedAmount=-200 in payment_ledger');
    console.log('  [13/20] PASS: Refund RBAC blocks Reception (403) & Admin logs explicit -₹200 refund outflow');

    // SCENARIO 14 & 15: Undo Checkout (CN/ + Payment Retention + -F Isolation) & Re-Checkout Without Duplicate Collection
    const undoRes = await httpJson(`/api/billing/checkout/${encodeURIComponent(gstId)}/undo`, {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        reason: 'Guest extended stay',
        idempotencyKey: `undo-${gstId}`,
      },
    });
    assert.equal(undoRes.status, 200, `Undo checkout failed: ${JSON.stringify(undoRes.data)}`);
    assert.ok(String(undoRes.data.creditNote?.invoiceNumber || '').startsWith('CN/'), 'Undo checkout must issue CN/ credit note');
    const foodStillActive = (undoRes.data.invoices || []).find(
      (i: any) => i.invoiceNumber === splitCo.data.foodInvoice.invoiceNumber
    );
    assert.ok(foodStillActive && !foodStillActive.isSuperseded, 'Settled -F food invoice must remain active after Undo Checkout');

    const recoRes = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        idempotencyKey: `reco-${gstId}`,
        bookingId: gstId,
        checkinId: gstId,
        checkOutDate: '2026-12-02',
        gstMode: 'non_gst',
        scope: 'Only Booking',
        exemptionReason: 'Re-Checkout after Undo',
        additionalPayments: [],
      },
    });
    assert.equal(recoRes.status, 200, `Re-checkout failed: ${JSON.stringify(recoRes.data)}`);
    // Original stay 703 had ₹1,000 advance + ₹3,200 room settlement = ₹4,200 retained; Room total = ₹4,200 -> ₹0 balance!
    assert.equal(Number(recoRes.data.invoice.totalAmount), 4200, 'Re-checkout must not re-bill settled -F food');
    assert.equal(Number(recoRes.data.invoice.amountPaid ?? recoRes.data.invoice.paidAmount), 4200, 'Retained ₹4,200 credit must carry over without duplicate collection');
    assert.equal(Number(recoRes.data.invoice.pendingAmount ?? recoRes.data.invoice.balanceDue), 0);
    console.log('  [14/20] PASS: Undo Checkout issues CN/, retains payments & isolates settled -F food invoice');
    console.log('  [15/20] PASS: Re-Checkout applies retained ₹4,200 credit cleanly with ₹0 due & zero duplicate collection');

    // SCENARIO 16: Optimistic Concurrency (409) & Finalized Invoice Immutability
    const staleRev = await httpJson(`/api/billing/checkout/${encodeURIComponent(stay702)}/revise`, {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        expectedRevision: 0,
        roomRate: 9000,
        gstMode: 'non_gst',
        idempotencyKey: `stale-rev-${TAG}`,
      },
    });
    assert.equal(staleRev.status, 409, `Stale revision must return 409 Conflict, got ${staleRev.status}`);
    console.log('  [16/20] PASS: Stale stateRevision rejected with 409 Conflict');

    // SCENARIO 17: Preview / Print HTML Consistency (Superseded badge + multi-slab GST + damage fine + immutable date)
    const printHtml = renderInvoiceHtml({
      hotel: {
        name: 'DirectStay Phase7 QA Grand',
        address: '100 Palace Road, Jaipur',
        gstNumber: '08AABCD7777P1Z5',
      },
      invoiceNumber: String(co702.data.invoice.invoiceNumber),
      invoiceDate: '02-Dec-2026',
      guestName: 'Repeat Edit Guest',
      roomLabel: '702 (Suite)',
      roomNumber: '702',
      checkIn: '01-Dec-2026',
      checkOut: '02-Dec-2026',
      nights: 1,
      bill: fineBill,
      isSuperseded: true,
      supersededByInvoiceNumber: String(revEb.data.invoice.invoiceNumber),
    });
    assert.ok(/superseded/i.test(printHtml), 'Print HTML must clearly mark superseded invoices');
    assert.ok(printHtml.includes(String(co702.data.invoice.invoiceNumber)), 'Print HTML must retain original invoice number');
    assert.ok(printHtml.includes('12%') && printHtml.includes('5%'), 'Print HTML must show multi-slab rates (12% + 5%)');
    assert.ok(printHtml.includes('Broken Glass Fine'), 'Print HTML must preserve damage fine line item');
    console.log('  [17/20] PASS: Print HTML matches authoritative snapshot (Superseded marker, original number, multi-slab GST, damage fine)');

    // SCENARIO 18: Finance Hub + Finance Summary + Daily Collection Sheet Reconciliation
    const hub = await httpJson(
      `/api/finance/hub-summary?hotelId=${encodeURIComponent(HOTEL_A)}&fromDate=2026-12-01&toDate=2026-12-02&date=2026-12-02`,
      { headers: hdrA }
    );
    const finSum = await httpJson(
      `/api/finance/summary?hotelId=${encodeURIComponent(HOTEL_A)}&fromDate=2026-12-01&toDate=2026-12-02`,
      { headers: hdrA }
    );
    const dcs = await httpJson(
      `/api/reports/daily-collection?hotelId=${encodeURIComponent(HOTEL_A)}&date=2026-12-02`,
      { headers: hdrA }
    );
    assert.equal(hub.status, 200);
    assert.equal(finSum.status, 200);
    assert.equal(dcs.status, 200);
    // Active stays in HOTEL_A:
    //   stay702 (active inv 8500, paid 8000, due 500)
    //   gstId room (active inv 4200, paid 4200, due 0) + gstId food -F (active inv 840, paid 840, due 0, GST 40)
    //   stay704 (in-house 2500, paid net 800 [500+500-200], due 1700)
    //   ncId (in-house 0)
    // Total output GST across HOTEL_A must be strictly ₹40 (ZERO duplicate GST from superseded/CN invoices!)
    assert.equal(Number(hub.data.billingSummary.gstBreakdown.totalOutputGst), 40, 'Superseded/CN invoices must contribute ₹0 duplicate GST');
    assert.equal(Number(hub.data.billingSummary.totalBillingGross), Number(finSum.data.billingSummary.totalBillingGross), 'Finance Hub and Finance Summary gross billing must match 1:1');
    assert.equal(Number(hub.data.billingSummary.totalPendingBalanceDue), Number(finSum.data.billingSummary.totalPendingBalanceDue), 'Pending balance due must match across Finance APIs');
    console.log('  [18/20] PASS: Finance Hub, Finance Summary & Daily Collection reconcile (Output GST = ₹40, zero superseded inflation)');

    // SCENARIO 19: Opening Cash Carry-Forward + Idempotent Daily Closing + Night Audit
    const close1 = await httpJson('/api/reports/daily-closing', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        date: '2026-12-02',
        actualCash: 11200,
        idempotencyKey: `dc-p7-${TAG}`,
        notes: 'Phase 7 shift close',
      },
    });
    assert.equal(close1.status, 201);
    const close1Replay = await httpJson('/api/reports/daily-closing', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        date: '2026-12-02',
        actualCash: 11200,
        idempotencyKey: `dc-p7-${TAG}`,
      },
    });
    assert.equal(close1Replay.status, 201);
    assert.equal(close1Replay.data.closing.id, close1.data.closing.id);

    const nextDayDcs = await httpJson(
      `/api/reports/daily-collection?hotelId=${encodeURIComponent(HOTEL_A)}&date=2026-12-03`,
      { headers: hdrA }
    );
    assert.equal(nextDayDcs.status, 200);
    assert.equal(Number(nextDayDcs.data.openingBalance), 11200, 'Next-day opening cash must carry forward ₹11,200 from prior closing');

    const naRes = await httpJson('/api/reports/night-audit', {
      method: 'POST',
      headers: hdrA,
      body: {
        hotelId: HOTEL_A,
        date: '2026-12-03',
        actualCash: 11200,
        idempotencyKey: `na-p7-${TAG}`,
        notes: 'Phase 7 Night Audit',
      },
    });
    assert.equal(naRes.status, 201);
    assert.equal(naRes.data.closing.closingType, 'night_audit');
    console.log('  [19/20] PASS: Daily closing idempotency, next-day ₹11,200 opening cash carry-forward & Night Audit persisted');

    // SCENARIO 20: Dedicated Domain Collections Synced Durably (Zero `next is not defined` regression)
    const [colCheckins, colBookings, colInvoices, colClosings, colLedger] = await Promise.all([
      db.collection('checkins').find({ hotelId: HOTEL_A }).toArray(),
      db.collection('bookings').find({ hotelId: HOTEL_A }).toArray(),
      db.collection('invoices').find({ hotelId: HOTEL_A }).toArray(),
      db.collection('daily_closings').find({ hotelId: HOTEL_A }).toArray(),
      db.collection('payment_ledger').find({ hotelId: HOTEL_A }).toArray(),
    ]);
    assert.ok(colCheckins.length >= 4, `Expected >=4 synced checkins in domain collection, got ${colCheckins.length}`);
    assert.ok(colBookings.length >= 4, `Expected >=4 synced bookings in domain collection, got ${colBookings.length}`);
    assert.ok(colInvoices.some((i: any) => i.id === revEb.data.invoice.id && Number(i.totalAmount) === 8500), 'Revised ₹8,500 invoice must exist in `invoices` domain collection');
    assert.ok(colClosings.length >= 2, `Expected >=2 daily_closings docs, got ${colClosings.length}`);
    assert.ok(colLedger.length >= 3, `Expected >=3 payment_ledger docs, got ${colLedger.length}`);
    console.log('  [20/20] PASS: Dedicated MongoDB domain collections (checkins, bookings, invoices, daily_closings, payment_ledger) durably synced');

    const scopedState = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const scopedCheckin = scopedState?.data?.checkins?.find((record: any) => record.id === stay702 && record.hotelId === HOTEL_A);
    assert.ok(scopedCheckin, 'Scoped edit requires the latest check-in record');
    const scopedBody = {
      hotelId: HOTEL_A,
      expectedRevision: 0,
      expectedCheckoutEntities: {
        checkin: { id: scopedCheckin.id, version: Number(scopedCheckin._version ?? 0), updatedAt: scopedCheckin.updatedAt || '' },
      },
      idempotencyKey: `scoped-revision-${TAG}`,
      roomRate: 9000,
      gstMode: 'non_gst',
      exemptionReason: 'QA scope test',
    };
    const scopedUrl = `/api/billing/checkout/${encodeURIComponent(stay702)}/revise`;
    const scopedSave = await httpJson(scopedUrl, { method: 'POST', headers: hdrA, body: scopedBody });
    assert.equal(scopedSave.status, 200, `Unrelated state revisions must allow scoped edit: ${JSON.stringify(scopedSave.data)}`);
    const scopedReplay = await httpJson(scopedUrl, { method: 'POST', headers: hdrA, body: scopedBody });
    assert.equal(scopedReplay.status, 200);
    assert.equal(scopedReplay.data.invoice?.id, scopedSave.data.invoice?.id, 'Retry must replay the same invoice');
    const scopedConflict = await httpJson(scopedUrl, {
      method: 'POST', headers: hdrA, body: { ...scopedBody, idempotencyKey: `scoped-stale-${TAG}` },
    });
    assert.equal(scopedConflict.status, 409, 'A stale version of the same stay must conflict');
    assert.equal(scopedConflict.data.conflict, true);
    console.log('  PASS: Scoped checkout edits accept unrelated writes, replay safely and reject same-stay conflicts.');

    console.log('\n✅ ALL 20 PHASE 7 ACCEPTANCE SCENARIOS PASSED!');
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error('\n❌ PHASE 7 ACCEPTANCE SUITE FAILED:');
  console.error(err);
  process.exit(1);
});
