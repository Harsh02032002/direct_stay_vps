/**
 * Phase 6 gate: finance APIs, daily closing / night audit, and the repeated
 * Non-GST tariff edit 8000 -> 8500 -> 8000 -> 8500 with ₹8,000 received and ₹500 due.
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

const BASE_URL = process.env.PHASE6_BASE_URL || 'http://127.0.0.1:3000';
const NOW_TAG = Date.now();
const TEST_HOTEL_ID = `hotel-p6-qa-${NOW_TAG}`;
const TEST_USER = `qa_p6_admin_${NOW_TAG.toString().slice(-5)}`;
const TEST_PASS = 'QaPhase6Pass!2026';
const STAY_ID = `CI-P6-${NOW_TAG}`;

function extractDbName(uri: string): string {
  const noParams = uri.split('?')[0];
  const parts = noParams.split('/');
  return parts[parts.length - 1] || '';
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

async function waitForServerHealth(timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await httpJson('/api/health');
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Server on ${BASE_URL} did not respond.`);
}

function activeInvoices(list: any[], hotelId: string) {
  return (list || []).filter(
    (i) =>
      i &&
      i.hotelId === hotelId &&
      i.isSuperseded !== true &&
      i.invoiceStatus !== 'Superseded' &&
      i.invoiceStatus !== 'Cancelled' &&
      i.isCreditNote !== true
  );
}

async function main() {
  console.log('Phase 6 finance API + tariff persistence verification\n');
  const uri = process.env.MONGODB_URI || '';
  const dbName = extractDbName(uri);
  assert.equal(dbName, 'hotel_local', `Safety abort: database must be hotel_local, got ${dbName || '(empty)'}`);
  await waitForServerHealth();

  for (const ep of ['/api/finance/summary', '/api/finance/hub-summary', '/api/reports/daily-collection']) {
    const r = await httpJson(ep);
    assert.equal(r.status, 401, `Unauthenticated GET ${ep} must be 401, got ${r.status}`);
  }
  for (const ep of ['/api/reports/daily-closing', '/api/reports/night-audit']) {
    const r = await httpJson(ep, { method: 'POST', body: {} });
    assert.equal(r.status, 401, `Unauthenticated POST ${ep} must be 401, got ${r.status}`);
  }
  console.log('  PASS: unauthenticated finance routes return 401');

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);
  const stateDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  const baseData: any = stateDoc?.data || {};
  const saPass = String(baseData.superAdminPass || 'admin123');
  const passHash = crypto.createHash('sha256').update(TEST_PASS).digest('hex');

  const saLogin = await httpJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'superadmin', password: saPass, role: 'SuperAdmin', recordAuditLog: false },
  });
  assert.equal(saLogin.status, 200, `SuperAdmin login failed: ${JSON.stringify(saLogin.data)}`);
  const saToken = saLogin.data.sessionToken || saLogin.data.token;
  const saHeaders = { 'x-session-token': saToken, Authorization: `Bearer ${saToken}` };

  const seedRes = await httpJson('/api/db/sync', {
    method: 'POST',
    headers: saHeaders,
    body: {
      data: {
        hotels: [
          ...(Array.isArray(baseData.hotels) ? baseData.hotels : []).filter((h: any) => h?.id !== TEST_HOTEL_ID),
          {
            id: TEST_HOTEL_ID,
            name: 'QA Phase6 Finance',
            city: 'Jaipur',
            username: TEST_USER,
            password: passHash,
            status: 'Approved',
            subscriptionPlan: 'Yearly',
            subscriptionStatus: 'Active',
            subscriptionStartDate: '2026-01-01',
            subscriptionEndDate: '2027-12-31',
            isGstEnabled: true,
            defaultGstRate: 12,
            invoiceNumberingSettings: {
              gstPrefix: 'QP6',
              nonGstPrefix: 'QP6B',
              numberPadding: 4,
              gstStartingNumber: 1,
              nonGstStartingNumber: 1,
              includeFinancialYearInNumber: false,
              autoResetOnFinancialYear: true,
            },
          },
        ],
        rooms: [
          ...(Array.isArray(baseData.rooms) ? baseData.rooms : []).filter((r: any) => r?.hotelId !== TEST_HOTEL_ID),
          {
            id: `${TEST_HOTEL_ID}-RM`,
            hotelId: TEST_HOTEL_ID,
            number: '501',
            category: 'Deluxe',
            rate: 8000,
            status: 'Available',
            cleaningStatus: 'Clean',
          },
        ],
      },
    },
  });
  assert.equal(seedRes.status, 200, `Seed failed: ${JSON.stringify(seedRes.data)}`);

  const adminLogin = await httpJson('/api/auth/login', {
    method: 'POST',
    body: { username: TEST_USER, password: TEST_PASS, role: 'Admin', hotelId: TEST_HOTEL_ID, recordAuditLog: false },
  });
  assert.equal(adminLogin.status, 200, `Admin login failed: ${JSON.stringify(adminLogin.data)}`);
  const adminToken = adminLogin.data.sessionToken || adminLogin.data.token;
  const adminHeaders = { 'x-session-token': adminToken, Authorization: `Bearer ${adminToken}`, 'x-hotel-id': TEST_HOTEL_ID };

  const checkin = await httpJson('/api/billing/stays/checkin', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      hotelId: TEST_HOTEL_ID,
      idempotencyKey: `ci-${STAY_ID}`,
      gstMode: 'non_gst',
      checkin: {
        id: STAY_ID,
        guestName: 'Tariff Repeat Guest',
        mobile: '9000000006',
        roomNumber: '501',
        roomRate: 8000,
        checkInDate: '2026-12-02',
        checkOutDate: '2026-12-03',
        advanceAmount: 0,
      },
      booking: {
        id: STAY_ID,
        guestName: 'Tariff Repeat Guest',
        mobile: '9000000006',
        roomNumber: '501',
        roomType: 'Deluxe',
        checkInDate: '2026-12-02',
        checkOutDate: '2026-12-03',
        nights: 1,
        advanceAmount: 0,
      },
    },
  });
  assert.equal(checkin.status, 200, `Check-in failed: ${JSON.stringify(checkin.data)}`);

  const checkout = await httpJson('/api/billing/checkout/finalize', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      hotelId: TEST_HOTEL_ID,
      idempotencyKey: `co-${STAY_ID}`,
      bookingId: STAY_ID,
      checkinId: STAY_ID,
      checkOutDate: '2026-12-03',
      gstMode: 'non_gst',
      exemptionReason: 'Non-GST stay',
      additionalPayments: [{ id: `pay-${STAY_ID}`, amount: 8000, method: 'Cash', date: '2026-12-03' }],
    },
  });
  assert.equal(checkout.status, 200, `Checkout failed: ${JSON.stringify(checkout.data)}`);
  assert.equal(Number(checkout.data.invoice.totalAmount), 8000);

  const tariffSteps = [8500, 8000, 8500];
  let lastInvoice: any = checkout.data.invoice;
  for (let i = 0; i < tariffSteps.length; i++) {
    const rate = tariffSteps[i];
    const revised = await httpJson(`/api/billing/checkout/${encodeURIComponent(STAY_ID)}/revise`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `rev-${STAY_ID}-${i}-${rate}`,
        checkInDate: '2026-12-02',
        checkOutDate: '2026-12-03',
        roomRate: rate,
        gstMode: 'non_gst',
        exemptionReason: 'Non-GST stay',
        discount: 0,
        extraCharges: [],
        payments: [{ id: `pay-${STAY_ID}`, amount: 8000, method: 'Cash', paymentType: 'Settle Balance', dateTime: '2026-12-03' }],
      },
    });
    assert.equal(revised.status, 200, `Revise to ${rate} failed: ${JSON.stringify(revised.data)}`);
    lastInvoice = revised.data.invoice;
    assert.equal(Number(lastInvoice.totalAmount), rate, `Invoice total after revise must be ${rate}`);
  }

  const paid = Number(lastInvoice.amountPaid ?? lastInvoice.paidAmount ?? 0);
  const pending = Number(lastInvoice.pendingAmount ?? lastInvoice.balanceDue ?? lastInvoice.balance ?? NaN);
  assert.equal(Number(lastInvoice.totalAmount), 8500, 'Final billing must be 8500');
  assert.equal(paid, 8000, `Payment received must stay 8000, got ${paid}`);
  assert.equal(pending, 500, `Pending balance must be 500, got ${pending}`);

  const fresh: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  const dbActive = activeInvoices(fresh?.data?.invoices || [], TEST_HOTEL_ID);
  assert.equal(dbActive.length, 1, `Expected 1 active invoice, got ${dbActive.length}`);
  assert.equal(Number(dbActive[0].totalAmount), 8500);
  assert.equal(Number(dbActive[0].amountPaid ?? dbActive[0].paidAmount), 8000);
  const dbPending = Number(dbActive[0].pendingAmount ?? dbActive[0].balanceDue);
  assert.equal(dbPending, 500, `Mongo pending must be 500, got ${dbPending}`);
  console.log('  PASS: tariff 8000 -> 8500 -> 8000 -> 8500 persisted as billing 8500 / paid 8000 / due 500');

  const hub = await httpJson(
    `/api/finance/hub-summary?hotelId=${encodeURIComponent(TEST_HOTEL_ID)}&fromDate=2026-12-02&toDate=2026-12-03&date=2026-12-03`,
    { headers: adminHeaders }
  );
  assert.equal(hub.status, 200, `hub-summary failed: ${JSON.stringify(hub.data)}`);
  assert.equal(hub.data.billingSummary.totalBillingGross, 8500);
  assert.equal(hub.data.billingSummary.totalPendingBalanceDue, 500);
  assert.ok(hub.data.financialSummary?.revenue);
  assert.ok(hub.data.dayFinancials);
  assert.ok(hub.data.cashDrawer);
  console.log('  PASS: GET /api/finance/hub-summary matches the stay');

  const summary = await httpJson(
    `/api/finance/summary?hotelId=${encodeURIComponent(TEST_HOTEL_ID)}&fromDate=2026-12-02&toDate=2026-12-03`,
    { headers: adminHeaders }
  );
  assert.equal(summary.status, 200, `summary failed: ${JSON.stringify(summary.data)}`);
  assert.equal(summary.data.summary.receivables.totalOutstanding, 500);
  assert.equal(summary.data.billingSummary.totalBillingGross, 8500);
  console.log('  PASS: GET /api/finance/summary matches receivables');

  const sheet = await httpJson(
    `/api/reports/daily-collection?hotelId=${encodeURIComponent(TEST_HOTEL_ID)}&date=2026-12-03`,
    { headers: adminHeaders }
  );
  assert.equal(sheet.status, 200, `daily-collection failed: ${JSON.stringify(sheet.data)}`);
  assert.equal(sheet.data.totals.grandTotal, 8500);
  assert.equal(sheet.data.totals.totalPayment, 8000);
  assert.equal(sheet.data.totals.balanceDue, 500);
  assert.equal(sheet.data.totals.cash, 8000);
  console.log('  PASS: GET /api/reports/daily-collection reconciles 8500 / 8000 / 500 cash');

  const closingKey = `close-${STAY_ID}`;
  const closing = await httpJson('/api/reports/daily-closing', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      hotelId: TEST_HOTEL_ID,
      date: '2099-01-15',
      actualCash: sheet.data.expectedClosingCash,
      idempotencyKey: closingKey,
      notes: 'Phase 6 isolated closing',
    },
  });
  assert.equal(closing.status, 201, `daily-closing failed: ${JSON.stringify(closing.data)}`);
  const closingReplay = await httpJson('/api/reports/daily-closing', {
    method: 'POST',
    headers: adminHeaders,
    body: { hotelId: TEST_HOTEL_ID, date: '2099-01-15', idempotencyKey: closingKey },
  });
  assert.equal(closingReplay.status, 201);
  assert.equal(closingReplay.data.closing.id, closing.data.closing.id, 'Idempotent replay must not create a second closing');
  console.log('  PASS: POST /api/reports/daily-closing is idempotent');

  const audit = await httpJson('/api/reports/night-audit', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      hotelId: TEST_HOTEL_ID,
      date: '2099-01-16',
      actualCash: 0,
      idempotencyKey: `na-${STAY_ID}`,
      notes: 'Phase 6 isolated night audit',
    },
  });
  assert.equal(audit.status, 201, `night-audit failed: ${JSON.stringify(audit.data)}`);
  assert.equal(audit.data.closing.closingType, 'night_audit');
  console.log('  PASS: POST /api/reports/night-audit persisted');

  const afterRestartRead: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
  const still = activeInvoices(afterRestartRead?.data?.invoices || [], TEST_HOTEL_ID);
  assert.equal(Number(still[0].totalAmount), 8500);
  assert.equal(Number(still[0].pendingAmount ?? still[0].balanceDue), 500);
  console.log('  PASS: MongoDB still shows 8500 / 500 after closing writes');

  await client.close();
  console.log('\nPHASE 6 RESULT: PASS');
}

main().catch((err) => {
  console.error('\nPHASE 6 RESULT: FAIL');
  console.error(err);
  process.exit(1);
});
