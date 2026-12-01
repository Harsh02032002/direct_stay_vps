/**
 * Phase 4 Verification Suite — Authoritative Post-Checkout Revision, Invoice Reissue,
 * Split/Combine Lifecycle, Dynamic GST/BOS Numbering, Historical Immutability,
 * Zero-Value Scope Rejection, Print/PDF Multi-Slab GST, Unpaid POS A4, & TaxSetup 0%.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';
import { renderInvoiceHtml } from '../src/utils/printTemplates';
import { buildInvoiceRecord } from '../src/utils/stayBilling';
import { calculateBill, normalizeBillSettings } from '../src/utils/billCalculator';
import { getMaxSequenceForSeries, normalizeInvoiceNumberingSettings, resolveDynamicFinancialYear } from '../src/utils/invoiceNumbering';
import { buildPosA4InvoiceHtml } from '../src/utils/posA4Invoice';

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const BASE_URL = 'http://127.0.0.1:3031';
const TEST_HOTEL_ID = `hotel-p4-qa-${Date.now()}`;
const OTHER_HOTEL_ID = `hotel-p4-oth-${Date.now()}`;
const TEST_USER = `qa_p4_admin_${Date.now().toString().slice(-5)}`;
const TEST_PASS = 'QaPhase4Pass!2026';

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
  console.log('Running Phase 4 Invoice Lifecycle & Print/Numbering Verification...\n');
  await waitForServerHealth();

  // =========================================================================
  // 1. PURE UNIT CHECKS: Multi-Slab Print, Unpaid POS A4, FY IST TZ, TaxSetup
  // =========================================================================
  // 1a. Multi-slab GST print breakdown must NOT sum 12% + 5% = 17% (CGST 8.5%)
  const multiBill = calculateBill({
    charges: [
      { id: 'c1', kind: 'room', description: 'Deluxe Room (1N)', amount: 3000 },
      { id: 'c2', kind: 'food', description: 'Dinner', amount: 1000 },
    ],
    discount: 0,
    gstEnabled: true,
    settings: normalizeBillSettings({ defaultGstRate: 12, foodGstRate: 5 }),
  });
  const multiInv = buildInvoiceRecord({
    id: 'INV-MULTI-1',
    invoiceNumber: 'QP4-0001',
    hotelId: TEST_HOTEL_ID,
    bookingId: 'BKG-M1',
    guestName: 'Test Multi',
    guestMobile: '9876543210',
    roomNumbers: ['101'],
    checkInDate: '2026-12-01',
    checkOutDate: '2026-12-02',
    nights: 1,
    bill: multiBill,
    paymentMethod: 'Cash',
    dateCreated: '2026-12-02',
    invoiceStatus: 'Finalized',
  });
  const multiHtml = renderInvoiceHtml({
    hotel: { name: 'QA Stay', address: 'MI Road, Jaipur', gstin: '08AABCU9603R1ZM' },
    invoiceNumber: multiInv.invoiceNumber,
    invoiceDate: '2026-12-02',
    guestName: 'Test Multi',
    guestMobile: '9876543210',
    roomLabel: '101 (Deluxe)',
    roomNumber: '101',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    bill: multiBill,
  });
  assert.ok(!multiHtml.includes('CGST 8.50%'), `Multi-slab GST print must NEVER average 12+5=17% as CGST 8.50%`);
  assert.ok(multiHtml.includes('12%') && multiHtml.includes('5%'), `Multi-slab GST print must show both 12% and 5% slabs`);

  // 1b. Unpaid POS A4 HTML must show Rs. 0.00 / Due instead of printing grandTotal as paid
  const unpaidPosHtml = buildPosA4InvoiceHtml(
    {
      id: 'POS-UNPAID-1',
      orderNumber: 'ORD-U1',
      customerName: 'Walkin Guest',
      items: [{ name: 'Tea', qty: 2, unitPrice: 50, total: 100 }],
      subtotal: 100,
      discount: 0,
      taxTotal: 5,
      grandTotal: 105,
      amountPaid: 0,
      balanceDue: 105,
      paymentStatus: 'Unpaid',
      paymentMethod: 'Cash',
      dateTime: '2026-12-01 10:00',
    } as any,
    { name: 'QA Stay', gstin: '08AABCU9603R1ZM', address: 'Jaipur' }
  );
  assert.ok(unpaidPosHtml.includes('Due:'), 'Unpaid POS A4 bill MUST show unpaid due status');
  assert.ok(!unpaidPosHtml.includes('<span>Cash</span>\n           <span class="mono bold">₹105'), 'Unpaid POS A4 must NOT claim Rs 105 was paid via Cash');

  // 1c. IST FY boundary on YYYY-MM-DD lookup
  const fyBoundarySettings = normalizeInvoiceNumberingSettings({
    gstPrefix: 'GST',
    gstStartingNumber: 1,
    includeFinancialYearInNumber: false,
    autoResetOnFinancialYear: true,
    financialYearStartMonth: 4,
  });
  const march31Date = new Date('2027-03-31T01:00:00Z'); // Still 2026-27 in IST (06:30 IST)
  const april1Date = new Date('2027-04-01T00:10:00Z');  // 2027-28 in IST (05:40 IST)
  assert.equal(resolveDynamicFinancialYear(march31Date, 4).fyLabel, '2026-27');
  assert.equal(resolveDynamicFinancialYear(april1Date, 4).fyLabel, '2027-28');
  const maxMar = getMaxSequenceForSeries({
    existingInvoices: [
      { hotelId: 'H1', invoiceNumber: 'GST-0014', invoiceSeries: 'GST', dateCreated: '2027-03-31' },
      { hotelId: 'H1', invoiceNumber: 'GST-0002', invoiceSeries: 'GST', dateCreated: '2027-04-01' },
    ],
    series: 'GST',
    settings: fyBoundarySettings,
    hotelId: 'H1',
    date: april1Date,
  });
  assert.equal(maxMar.maxSequence, 2, 'FY 2027-28 counter lookup must count only 2027-04-01 seq 2, not 2027-03-31 seq 14');

  // 1d. TaxSetupView 0% preservation + hotel-scoped storage check
  const taxSetupSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/profile/TaxSetupView.tsx'), 'utf8');
  assert.ok(!taxSetupSrc.includes('setHotelDefaultGstRate(Number(rTotal) || 5)'), 'TaxSetupView must not coerce 0% defaultGstRate to 5%');
  assert.ok(!taxSetupSrc.includes('setHotelFoodGstRate(Number(fTotal) || 5)'), 'TaxSetupView must not coerce 0% foodGstRate to 5%');
  const taxSettingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pms-integrated/utils/taxSettings.ts'), 'utf8');
  assert.ok(taxSettingsSrc.includes('${STORAGE_KEY_PREFIX}:${cleanId}'), 'taxSettings.ts must scope localStorage key per hotelId');

  console.log('  PASS [1]: Multi-slab print label, unpaid POS A4, IST FY lookup, TaxSetup 0% & hotel isolation verified');

  // =========================================================================
  // 2. UNAUTHENTICATED (401) & CROSS-HOTEL (403) SECURITY CHECKS
  // =========================================================================
  for (const ep of ['/api/billing/checkout/STAY-1/revise', '/api/billing/invoices/INV-1/reissue']) {
    const r = await httpJson(ep, { method: 'POST', body: {} });
    assert.equal(r.status, 401, `Unauthenticated POST ${ep} must return 401, got ${r.status}`);
  }
  console.log('  PASS [2]: Unauthenticated (401) rejection verified on revise & reissue routes');

  // =========================================================================
  // 3. SETUP ISOLATED TEST HOTEL IN hotel_local
  // =========================================================================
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
              name: 'QA Phase4 Heritage',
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
                gstPrefix: 'QP4',
                nonGstPrefix: 'QP4B',
                numberPadding: 4,
                gstStartingNumber: 10,
                nonGstStartingNumber: 20,
                includeFinancialYearInNumber: false,
                autoResetOnFinancialYear: true,
              },
              grcPrefix: 'QP4-GRC',
            },
            {
              id: OTHER_HOTEL_ID,
              name: 'QA Other Hotel',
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
            { id: `${TEST_HOTEL_ID}-RM-101`, hotelId: TEST_HOTEL_ID, number: '101', category: 'Deluxe', rate: 4000, status: 'Available', cleaningStatus: 'Clean' },
            { id: `${TEST_HOTEL_ID}-RM-102`, hotelId: TEST_HOTEL_ID, number: '102', category: 'Suite', rate: 4000, status: 'Available', cleaningStatus: 'Clean' },
          ],
          posItems: [
            ...(Array.isArray(baseData.posItems) ? baseData.posItems : []).filter((p: any) => !createdTestHotels.includes(p?.hotelId)),
            { id: `${TEST_HOTEL_ID}-M1`, hotelId: TEST_HOTEL_ID, name: 'Dal Makhani', category: 'Main', price: 300, taxRate: 5, available: true },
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

    const crossRes = await httpJson('/api/billing/checkout/STAY-X/revise', {
      method: 'POST',
      headers: adminHeaders,
      body: { hotelId: OTHER_HOTEL_ID },
    });
    assert.equal(crossRes.status, 403, `Cross-hotel revise must return 403, got ${crossRes.status}`);

    // =========================================================================
    // 4. REPRODUCE & VERIFY EDIT CHECKOUT 8000 -> 8500 -> 8500 (PERSISTENCE + NO DOUBLE REVENUE)
    // =========================================================================
    const ci1 = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `ci-p4-1-${TEST_HOTEL_ID}`,
        checkin: {
          id: `CI-P4-1-${TEST_HOTEL_ID}`,
          guestName: 'Rahul Test P4',
          mobile: '9988776655',
          roomNumber: '101',
          roomRate: 4000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-03', // 2 nights = 8000
          advanceAmount: 0,
        },
        booking: {
          id: `CI-P4-1-${TEST_HOTEL_ID}`,
          guestName: 'Rahul Test P4',
          mobile: '9988776655',
          roomNumber: '101',
          roomType: 'Deluxe',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-03',
          nights: 2,
          advanceAmount: 0,
        },
        gstMode: 'non_gst',
      },
    });
    assert.equal(ci1.status, 200, `Check-in 1 failed: ${JSON.stringify(ci1)}`);

    const co1 = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `co-p4-1-${TEST_HOTEL_ID}`,
        bookingId: `CI-P4-1-${TEST_HOTEL_ID}`,
        checkinId: `CI-P4-1-${TEST_HOTEL_ID}`,
        checkOutDate: '2026-12-03',
        gstMode: 'non_gst',
        exemptionReason: 'QA Exemption',
        additionalPayments: [{ id: `pay-8k-${TEST_HOTEL_ID}`, amount: 8000, method: 'UPI', date: '2026-12-03' }],
      },
    });
    assert.equal(co1.status, 200, `Checkout 1 failed: ${JSON.stringify(co1)}`);
    assert.equal(co1.data.invoice.totalAmount, 8000);
    assert.equal(co1.data.invoice.invoiceNumber, 'QP4B-0020', `Expected NON_GST starting #20 -> QP4B-0020, got ${co1.data.invoice.invoiceNumber}`);

    // Now simulate Edit Checkout (8000 -> 8500 via Extra Bed ₹500 + updated payment ₹8500)
    const rev1 = await httpJson(`/api/billing/checkout/${encodeURIComponent(`CI-P4-1-${TEST_HOTEL_ID}`)}/revise`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `rev1-p4-${TEST_HOTEL_ID}`,
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-03',
        roomRate: 4000,
        gstMode: 'non_gst',
        exemptionReason: 'QA Exemption',
        discount: 0,
        extraCharges: [
          { id: `ec-xbed-${TEST_HOTEL_ID}`, category: 'Extra Bed', description: 'Extra Bed Mattress', amount: 500, dateTime: '2026-12-03' },
        ],
        payments: [{ id: `pay-8500-${TEST_HOTEL_ID}`, amount: 8500, method: 'Card', paymentType: 'Settle Balance', dateTime: '2026-12-03' }],
      },
    });
    assert.equal(rev1.status, 200, `Edit Checkout revise failed: ${JSON.stringify(rev1)}`);
    assert.equal(rev1.data.invoice.totalAmount, 8500, 'Revised invoice must be 8500');
    assert.equal(rev1.data.invoice.extraBedCharges, 500, 'Extra Bed category must stay categorized as extraBedCharges, not lumped into Other');
    assert.equal(rev1.data.invoice.invoiceNumber, 'QP4B-0021', 'Revised Non-GST invoice must advance atomically to QP4B-0021');
    assert.equal(rev1.data.invoice.revisedFromInvoiceNumber, 'QP4B-0020');

    // Simulate hard refresh: read MongoDB directly (pms_app_state + domain invoices + invoice_registry)
    const postRevDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const hInvs: any[] = (postRevDoc?.data?.invoices || []).filter((i: any) => i?.hotelId === TEST_HOTEL_ID);
    const activeHInvs = hInvs.filter((i: any) => !i.isSuperseded && i.invoiceStatus !== 'Superseded' && i.invoiceStatus !== 'Cancelled');
    assert.equal(activeHInvs.length, 1, `Must have ONLY 1 active invoice after revision, got ${activeHInvs.length}`);
    assert.equal(activeHInvs[0].totalAmount, 8500, 'Fresh DB read after refresh MUST show 8500, NEVER revert to 8000!');
    const supersededOld = hInvs.find((i: any) => i.invoiceNumber === 'QP4B-0020');
    assert.equal(supersededOld?.isSuperseded, true, 'Original QP4B-0020 must be Superseded');
    assert.equal(supersededOld?.supersededByInvoiceNumber, 'QP4B-0021');
    const regOld = await db.collection('invoice_registry').findOne({ hotelId: TEST_HOTEL_ID, invoiceNumberUpper: 'QP4B-0020' });
    assert.equal(regOld?.status, 'Superseded', 'invoice_registry must mark QP4B-0020 Superseded');
    const hCheckin = (postRevDoc?.data?.checkins || []).find((c: any) => c?.id === `CI-P4-1-${TEST_HOTEL_ID}`);
    assert.equal(hCheckin?.totalAmount, 8500, 'Checkin persisted totalAmount must match 8500');
    const hBkg = (postRevDoc?.data?.bookings || []).find((b: any) => b?.id === `CI-P4-1-${TEST_HOTEL_ID}`);
    assert.equal(hBkg?.totalPayable, 8500, 'Booking persisted totalPayable must match 8500');

    // Repeated Edit Checkout (2nd edit: switch to GST 12% + ₹500 discount -> QP4-0010 GST series)
    const rev2 = await httpJson(`/api/billing/checkout/${encodeURIComponent(`CI-P4-1-${TEST_HOTEL_ID}`)}/revise`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `rev2-p4-${TEST_HOTEL_ID}`,
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-03',
        roomRate: 4000,
        gstMode: 'gst_extra',
        discount: 500,
        extraCharges: [],
        payments: [{ id: `pay-8400-${TEST_HOTEL_ID}`, amount: 8400, method: 'UPI', paymentType: 'Settle Balance', dateTime: '2026-12-03' }],
      },
    });
    assert.equal(rev2.status, 200, `Second Edit Checkout revise failed: ${JSON.stringify(rev2)}`);
    assert.equal(rev2.data.invoice.invoiceNumber, 'QP4-0010', 'Switching to GST on Edit Checkout must use GST series QP4-0010');
    assert.equal(rev2.data.invoice.totalAmount, 8400, '8000 - 500 = 7500 + 12% GST (900) = 8400');

    // Verify GET /api/db/state returns the exact same revised data (full refresh path)
    const bootRes = await httpJson(`/api/db/state?hotelId=${encodeURIComponent(TEST_HOTEL_ID)}`, { headers: adminHeaders });
    assert.equal(bootRes.status, 200);
    const bootInvs = (bootRes.data.data?.invoices || bootRes.data.invoices || []).filter((i: any) => i?.hotelId === TEST_HOTEL_ID);
    const bootActiveInvs = bootInvs.filter((i: any) => !i.isSuperseded && i.invoiceStatus !== 'Superseded');
    assert.equal(bootActiveInvs.length, 1);
    assert.equal(bootActiveInvs[0].invoiceNumber, 'QP4-0010');
    assert.equal(bootActiveInvs[0].totalAmount, 8400);
    console.log('  PASS [3]: Edit Checkout 8000 -> 8500 -> 8400 (GST QP4-0010) persisted cleanly with zero refresh reversion');

    // =========================================================================
    // 5. ZERO-VALUE INCOMPATIBLE SCOPE REJECTION (400 + NO NUMBER CONSUMPTION)
    // =========================================================================
    const ci2 = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `ci-p4-2-${TEST_HOTEL_ID}`,
        checkin: {
          id: `CI-P4-2-${TEST_HOTEL_ID}`,
          guestName: 'Split Reissue Guest',
          mobile: '9876500001',
          roomNumber: '102',
          roomRate: 3000,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02', // 1 night
        },
        booking: {
          id: `CI-P4-2-${TEST_HOTEL_ID}`,
          guestName: 'Split Reissue Guest',
          mobile: '9876500001',
          roomNumber: '102',
          roomType: 'Suite',
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
          nights: 1,
        },
        gstMode: 'non_gst',
      },
    });
    assert.equal(ci2.status, 200);
    const emptyFoodScope = await httpJson('/api/billing/invoices/reissue', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        action: 'scoped_reissue',
        hotelId: TEST_HOTEL_ID,
        bookingId: `CI-P4-2-${TEST_HOTEL_ID}`,
        scope: 'Only Other Services',
        targetWithGst: true,
      },
    });
    assert.equal(emptyFoodScope.status, 400, `Empty "Only Other Services" scope MUST fail 400, got ${emptyFoodScope.status}`);

    // Checkout CI-P4-2 normally with Room (GST) first, then split via EditInvoiceModal (edit_reissue)
    const co2 = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `co-p4-2-${TEST_HOTEL_ID}`,
        bookingId: `CI-P4-2-${TEST_HOTEL_ID}`,
        checkinId: `CI-P4-2-${TEST_HOTEL_ID}`,
        checkOutDate: '2026-12-02',
        gstMode: 'gst_extra',
        additionalPayments: [{ id: `pay-ci2-${TEST_HOTEL_ID}`, amount: 3360, method: 'UPI', date: '2026-12-02' }],
      },
    });
    assert.equal(co2.status, 200);
    const inv2Id = co2.data.invoice.id;
    const inv2Num = co2.data.invoice.invoiceNumber;
    assert.equal(inv2Num, 'QP4-0011', `Previous 400 rejection must NOT have consumed sequence 11; expected QP4-0011, got ${inv2Num}`);

    // Now EditInvoiceModal splits combined invoice -> Non-GST Room Bill + 5% GST Food Bill (-F)
    const editSplit = await httpJson(`/api/billing/invoices/${encodeURIComponent(inv2Id)}/reissue`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        action: 'edit_reissue',
        hotelId: TEST_HOTEL_ID,
        invoiceId: inv2Id,
        guestName: 'Split Reissue Guest',
        guestMobile: '9876500001',
        roomNumbers: ['102'],
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-02',
        notes: 'Split at Invoice Center',
        roomCharges: 3000,
        extraBedCharges: 0,
        extraPersonCharges: 0,
        earlyCheckInCharges: 0,
        serviceCharges: 0,
        fineCharges: 200,
        discount: 0,
        foodLines: [{ id: 'fl1', description: 'Dinner Veg Thali', amount: 400 }],
        gstOn: false,     // Room Non-GST -> BOS series (QP4B-0022 since drafts do not waste numbers!)
        foodGstOn: true,  // Food 5% GST -> GST series (-F)
        splitActive: true,
        wantSplit: true,
        tab: 'combined',
        roomPayments: [{ id: 'rp1', amount: 3200, method: 'UPI', date: '2026-12-02' }],
        foodPayments: [{ id: 'fp1', amount: 420, method: 'Cash', date: '2026-12-02' }],
      },
    });
    assert.equal(editSplit.status, 200, `EditInvoiceModal split reissue failed: ${JSON.stringify(editSplit)}`);
    assert.equal(editSplit.data.created.length, 2, 'Splitting must create 2 invoices (Room + Food -F)');
    const splitRoomInv = editSplit.data.created.find((c: any) => !c.isSeparateInvoice);
    const splitFoodInv = editSplit.data.created.find((c: any) => c.isSeparateInvoice);
    assert.equal(splitRoomInv?.invoiceNumber, 'QP4B-0022', `Room split (Non-GST) expected QP4B-0022, got ${splitRoomInv?.invoiceNumber}`);
    assert.equal(splitRoomInv?.totalAmount, 3200, 'Room 3000 + non-taxable Fine 200 = 3200');
    assert.equal(splitRoomInv?.isWithoutGst, true);
    assert.ok(String(splitFoodInv?.invoiceNumber).endsWith('-F'), `Split Food invoice must end with -F, got ${splitFoodInv?.invoiceNumber}`);
    assert.equal(splitFoodInv?.invoiceNumber, 'QP4-0012-F', `Food 5% GST expected QP4-0012-F, got ${splitFoodInv?.invoiceNumber}`);
    assert.equal(splitFoodInv?.totalAmount, 420, 'Food 400 + 5% GST (20) = 420');
    assert.equal(splitFoodInv?.isWithoutGst, false);

    // Check historical date immutability & superseded status of QP4-0011
    const oldInv2 = (editSplit.data.invoices || []).find((i: any) => i.id === inv2Id);
    assert.equal(oldInv2?.isSuperseded, true, 'Original combined invoice QP4-0011 must become Superseded');
    assert.equal(splitRoomInv?.dateCreated, co2.data.invoice.dateCreated, 'Historical dateCreated must remain immutable on reissue');

    // Check Booking & Checkin synced cleanly to 3200 + 420 = 3620!
    const syncedBkg2 = (editSplit.data.bookings || []).find((b: any) => b.id === `CI-P4-2-${TEST_HOTEL_ID}`);
    assert.equal(syncedBkg2?.totalPayable, 3620, 'Linked booking totalPayable must synchronize to split sum (3200 + 420)');
    console.log('  PASS [4]: Zero-value scope 400 guard, EditInvoiceModal Combined->Split (-F + independent GST + booking sync), & immutable date verified');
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

  console.log('\nALL PHASE 4 INVOICE LIFECYCLE, REISSUE, NUMBERING & PRINT TESTS PASSED!');
}

main().catch((err) => {
  console.error('\nPHASE 4 TEST FAILED:', err);
  process.exit(1);
});
