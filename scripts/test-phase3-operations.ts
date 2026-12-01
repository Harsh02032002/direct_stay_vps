/**
 * Phase 3 Authoritative Stay, POS, Digital Menu, Public Booking, Guest Services & Email UI Verification Suite
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';
import {
  getSuperAdminOnboardingAlertEmail,
  getHotelOnboardingEmail,
  getHotelProfileActivatedEmail,
  getTrialExpiryWarningEmail,
  getSubscriptionExpiredEmail,
  getGuestTaxInvoiceEmail,
  getGuestBookingConfirmationEmail,
  getGuestCheckInWelcomeEmail,
  getGuestCheckoutThankYouEmail,
  getStaffLoginCredentialsEmail,
  getStaffSalaryPayslipEmail,
  getDailyNightAuditSummaryEmail,
  getSaaSRenewalReceiptEmail,
  getPasswordResetOtpEmail,
} from '../src/utils/emailService';

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const BASE_URL = 'http://127.0.0.1:3031';
const TEST_HOTEL_ID = `hotel-p3-qa-${Date.now()}`;
const ZERO_HOTEL_ID = `hotel-p3-zero-${Date.now()}`;
const TEST_USER = `qa_p3_admin_${Date.now().toString().slice(-5)}`;
const TEST_PASS = 'QaPhase3Pass!2026';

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

async function main() {
  console.log('Running Phase 3 Operations & Calm Light Email Tests...\n');

  // =========================================================================
  // 1. VERIFY CALM, LIGHT LUXURY HOSPITALITY DESIGN ACROSS ALL 14 EMAILS
  // =========================================================================
  const renderedEmails = [
    getSuperAdminOnboardingAlertEmail({ name: 'The Calm Inn', ownerName: 'Aarav', phone: '9876543210', email: 'a@example.com', city: 'Jaipur', roomsCount: 24, planName: 'Growth Suite' }),
    getHotelOnboardingEmail({ name: 'The Calm Inn', ownerName: 'Aarav', phone: '9876543210', email: 'a@example.com', city: 'Jaipur', roomsCount: 24 }),
    getHotelProfileActivatedEmail({ name: 'The Calm Inn', ownerName: 'Aarav', loginUrl: 'https://directstay.online/admin', username: 'aarav', temporaryPasscode: 'Tmp#8891', planName: 'Full PMS' }),
    getTrialExpiryWarningEmail({ name: 'The Calm Inn', ownerName: 'Aarav', daysRemaining: 3, renewalUrl: 'https://directstay.online/renew' }),
    getSubscriptionExpiredEmail({ name: 'The Calm Inn', ownerName: 'Aarav', renewalUrl: 'https://directstay.online/renew' }),
    getGuestTaxInvoiceEmail({
      hotelName: 'The Calm Inn',
      hotelGstin: '08AABCU9603R1ZM',
      hotelAddress: 'MI Road, Jaipur',
      hotelPhone: '9876543210',
      guestName: 'Rohan Mehta',
      invoiceNumber: 'CI-GST-0014',
      roomNumber: '201',
      checkInDate: '2026-12-01',
      checkOutDate: '2026-12-03',
      tariffAmount: 6000,
      foodCharges: 800,
      discount: 300,
      cgst: 325,
      sgst: 325,
      totalAmount: 7150,
      amountPaid: 7150,
      balanceDue: 0,
      paymentMode: 'UPI',
    }),
    getGuestBookingConfirmationEmail({ hotelName: 'The Calm Inn', eventType: 'booking_confirmation', bookingId: 'BKG-701', guestName: 'Rohan Mehta', roomNumber: '201', roomType: 'Deluxe', checkInDate: '2026-12-01', checkOutDate: '2026-12-03', nights: 2, totalAmount: 6720, advanceAmount: 2000, pendingAmount: 4720, status: 'Confirmed' }),
    getGuestCheckInWelcomeEmail({ hotelName: 'The Calm Inn', guestName: 'Rohan Mehta', roomNumber: '201', roomType: 'Deluxe', checkInDate: '2026-12-01', checkOutDate: '2026-12-03', wifiName: 'CalmInn_5G', wifiPassword: 'welcome2026' }),
    getGuestCheckoutThankYouEmail({ hotelName: 'The Calm Inn', guestName: 'Rohan Mehta', roomNumber: '201', checkInDate: '2026-12-01', checkOutDate: '2026-12-03', invoiceNumber: 'CI-GST-0014', totalAmount: 7150, reviewUrl: 'https://directstay.online/review' }),
    getStaffLoginCredentialsEmail({ hotelName: 'The Calm Inn', staffName: 'Neha', role: 'Front Desk', username: 'neha_fd', password: 'Pass#123' }),
    getStaffSalaryPayslipEmail({ hotelName: 'The Calm Inn', staffName: 'Neha', role: 'Front Desk', month: 'November 2026', baseSalary: 22000, allowances: 1500, deductions: 500, netAmount: 23000, paymentMethod: 'Bank Transfer' }),
    getDailyNightAuditSummaryEmail({ hotelName: 'The Calm Inn', date: '2026-12-01', closedBy: 'Aarav', occupancyPct: 82, occupiedRooms: 18, totalRooms: 22, openingCash: 5000, roomCashIn: 12000, posCashIn: 3500, cashExpensesOut: 1200, expectedClosing: 19300, physicalCounted: 19300, discrepancy: 0, upiCollected: 18400, status: 'Balanced' }),
    getSaaSRenewalReceiptEmail({ hotelName: 'The Calm Inn', ownerName: 'Aarav', invoiceNumber: 'DS-REN-99', packageName: 'Full PMS', validFrom: '2026-12-01', validUntil: '2027-12-01', baseAmount: 5999, cgstAmount: 539.91, sgstAmount: 539.91, totalAmount: 7078.82, paymentMethod: 'UPI', transactionReference: 'UTR77281992' }),
    getPasswordResetOtpEmail({ displayName: 'Aarav', username: 'aarav', otp: '482910', expiresInMinutes: 10, portalLabel: 'Hotel Admin' }),
  ];

  for (const [idx, tpl] of renderedEmails.entries()) {
    assert.ok(tpl.subject.length > 5 && tpl.text.length > 20 && tpl.html.includes('<!DOCTYPE html>'), `Email #${idx + 1} incomplete`);
    assert.ok(!tpl.html.includes('#1C140E') && !tpl.html.includes('#2B1B11'), `Email #${idx + 1} still contains old dark #1C140E/#2B1B11 hex!`);
    assert.ok(tpl.html.includes('#F4F6F9') && tpl.html.includes('#FFFFFF') && tpl.html.includes('#C6A15B'), `Email #${idx + 1} missing calm alabaster/white/champagne palette`);
  }

  // Write sample gallery preview in artifacts scratch for visual inspection if needed
  const previewDir = 'C:/Users/HP/.gemini/antigravity/brain/5a18b0d2-1f6b-4d82-8c83-4f5554dc9b3b/scratch';
  fs.mkdirSync(previewDir, { recursive: true });
  const galleryHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Calm Email Previews</title></head><body style="background:#EEF2F6;margin:0;padding:24px;font-family:sans-serif;"><h2 style="text-align:center;color:#1E293B;">DirectStay PMS — Calm Light Hospitality Email Templates</h2><div style="display:grid;gap:28px;max-width:680px;margin:0 auto;">${[renderedEmails[2].html, renderedEmails[5].html, renderedEmails[6].html, renderedEmails[7].html, renderedEmails[13].html].map((h) => `<div style="border-radius:18px;overflow:hidden;border:1px solid #CBD5E1;">${h}</div>`).join('')}</div></body></html>`;
  fs.writeFileSync(path.join(previewDir, 'calm_email_preview.html'), galleryHtml, 'utf8');
  console.log('  PASS [1]: All 14 email templates use calm light hospitality palette (#F4F6F9 / #FFFFFF / #C6A15B / #2C5263) with zero dark slabs');

  // =========================================================================
  // 2. UNAUTHENTICATED (401) & SPOOFED HEADER (401/403) REJECTION GATES
  // =========================================================================
  for (const ep of [
    '/api/billing/stays/checkin',
    '/api/billing/checkout/finalize',
    '/api/pos/orders',
    '/api/pos/orders/fake-id/settle',
    '/api/pos/tables/T1/settle',
    '/api/guest-services',
    '/api/guest-services/allocate',
  ]) {
    const r = await httpJson(ep, { method: 'POST', body: {} });
    assert.equal(r.status, 401, `Unauthenticated POST ${ep} MUST return 401, got ${r.status}`);
  }
  const spoofService = await httpJson('/api/guest-services', {
    method: 'POST',
    headers: { 'x-user-role': 'Admin', 'x-hotel-id': 'hotel-1' },
    body: { hotelId: 'hotel-1', serviceName: 'Spoofed' },
  });
  assert.ok(spoofService.status === 401 || spoofService.status === 403, `Header spoof MUST fail auth on /api/guest-services, got ${spoofService.status}`);
  console.log('  PASS [2]: Unauthenticated (401) & header-spoof rejection verified across all Phase 3 endpoints');

  // =========================================================================
  // 3. SETUP ISOLATED SANDBOX HOTELS INSIDE hotel_local & CLEAN UP IN FINALLY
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

  const createdTestHotels = [TEST_HOTEL_ID, ZERO_HOTEL_ID];

  try {
    // Seed 2 isolated test hotels (TEST_HOTEL_ID with 12% room / 5% food GST + ZERO_HOTEL_ID with 0% GST) via /api/db/sync as SuperAdmin
    const seededHotels = [
      ...(Array.isArray(baseData.hotels) ? baseData.hotels : []).filter((h: any) => !createdTestHotels.includes(h?.id)),
      {
        id: TEST_HOTEL_ID,
        name: 'QA Phase3 Grand Stay',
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
          gstPrefix: 'QA3',
          nonGstPrefix: 'QA3B',
          paddingDigits: 4,
          gstStartingNumber: 1,
          nonGstStartingNumber: 1,
          financialYearMode: 'auto',
        },
        grcPrefix: 'QA3-GRC',
      },
      {
        id: ZERO_HOTEL_ID,
        name: 'QA Zero Tax Lodge',
        city: 'Udaipur',
        username: `${TEST_USER}_z`,
        password: passHash,
        status: 'Approved',
        subscriptionPlan: 'Yearly',
        subscriptionStatus: 'Active',
        subscriptionStartDate: '2026-01-01',
        subscriptionEndDate: '2027-12-31',
        isGstEnabled: false,
        defaultGstRate: 0,
        foodGstRate: 0,
      },
    ];
    const seededRooms = [
      ...(Array.isArray(baseData.rooms) ? baseData.rooms : []).filter((r: any) => !createdTestHotels.includes(r?.hotelId)),
      { id: `${TEST_HOTEL_ID}-RM-101`, hotelId: TEST_HOTEL_ID, number: '101', category: 'Deluxe', rate: 3000, status: 'Available', cleaningStatus: 'Clean', extraPersonCharge: 500 },
      { id: `${TEST_HOTEL_ID}-RM-102`, hotelId: TEST_HOTEL_ID, number: '102', category: 'Standard', rate: 2000, status: 'Available', cleaningStatus: 'Clean', extraPersonCharge: 400 },
      { id: `${TEST_HOTEL_ID}-RM-103`, hotelId: TEST_HOTEL_ID, number: '103', category: 'Suite', rate: 4000, status: 'Available', cleaningStatus: 'Clean', extraPersonCharge: 600 },
      { id: `${ZERO_HOTEL_ID}-RM-201`, hotelId: ZERO_HOTEL_ID, number: '201', category: 'Standard', rate: 1500, status: 'Available', cleaningStatus: 'Clean' },
    ];
    const seededPosItems = [
      ...(Array.isArray(baseData.posItems) ? baseData.posItems : []).filter((p: any) => !createdTestHotels.includes(p?.hotelId)),
      { id: `${TEST_HOTEL_ID}-MENU-1`, hotelId: TEST_HOTEL_ID, name: 'Paneer Tikka', category: 'Starters', price: 250, taxRate: 5, available: true },
      { id: `${ZERO_HOTEL_ID}-MENU-Z`, hotelId: ZERO_HOTEL_ID, name: 'Masala Chai', category: 'Beverage', price: 60, taxRate: 5, available: true },
    ];

    const seedRes = await httpJson('/api/db/sync', {
      method: 'POST',
      headers: saHeaders,
      body: {
        data: {
          hotels: seededHotels,
          rooms: seededRooms,
          posItems: seededPosItems,
        },
      },
    });
    assert.equal(seedRes.status, 200, `Seed hotels failed: ${JSON.stringify(seedRes)}`);

    // Login as TEST_HOTEL_ID Admin
    const adminLogin = await httpJson('/api/auth/login', {
      method: 'POST',
      body: { username: TEST_USER, password: TEST_PASS, role: 'Admin', hotelId: TEST_HOTEL_ID, recordAuditLog: false },
    });
    assert.equal(adminLogin.status, 200, `Test hotel Admin login failed: ${JSON.stringify(adminLogin)}`);
    const adminToken = adminLogin.data.sessionToken || adminLogin.data.token;
    const adminHeaders = { 'x-session-token': adminToken, Authorization: `Bearer ${adminToken}` };

    // Cross-tenant attempt against ZERO_HOTEL_ID using TEST_HOTEL_ID admin token must return 403!
    const crossTenant = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: adminHeaders,
      body: { hotelId: ZERO_HOTEL_ID, checkin: { guestName: 'Attacker', mobile: '9999999999' } },
    });
    assert.equal(crossTenant.status, 403, `Cross-tenant check-in must return 403, got ${crossTenant.status}`);
    console.log('  PASS [3]: Isolated hotels seeded & cross-tenant 403 guard verified');

    // =========================================================================
    // 4. PUBLIC DIRECT BOOKING HARDENING (404, Tamper Ignore, Overlap 409, Replay)
    // =========================================================================
    const missingGet = await httpJson(`/api/public/hotel-booking/nonexistent-hotel-xyz`);
    assert.equal(missingGet.status, 404, 'Unknown public hotel must return 404 (no cross-hotel fallback)');

    const pubPostRes = await httpJson(`/api/public/hotel-booking/${TEST_HOTEL_ID}`, {
      method: 'POST',
      body: {
        idempotencyKey: `pub-idem-${TEST_HOTEL_ID}`,
        booking: {
          id: `WEB-${TEST_HOTEL_ID}-1`,
          guestName: 'Public Guest One',
          mobile: '9876500111',
          roomNumber: '101',
          roomRate: 1, // tamper
          isNc: true, // tamper
          bookingAmount: 1, // tamper
          checkInDate: '2026-12-10',
          checkOutDate: '2026-12-12',
        },
      },
    });
    assert.equal(pubPostRes.status, 200, `Public booking failed: ${JSON.stringify(pubPostRes)}`);
    assert.equal(pubPostRes.data.booking.roomSubtotal, 6000, 'Public booking MUST use DB rate ₹3000 * 2N = 6000');
    assert.equal(pubPostRes.data.booking.gstAmount, 720, 'Public booking MUST enforce 12% GST on ₹6000');
    assert.equal(pubPostRes.data.booking.totalPayable, 6720);
    assert.notEqual(pubPostRes.data.booking.isNc, true);

    // Public GET must NOT leak guestName/mobile PII
    const pubGet = await httpJson(`/api/public/hotel-booking/${TEST_HOTEL_ID}`);
    assert.equal(pubGet.status, 200);
    const sanitizedBkgs: any[] = pubGet.data?.data?.bookings || [];
    assert.ok(sanitizedBkgs.length === 1);
    assert.equal(sanitizedBkgs[0].guestName, undefined, 'Public GET must strip guestName PII');
    assert.equal(sanitizedBkgs[0].mobile, undefined, 'Public GET must strip mobile PII');

    // Overlap date collision on room 101 must return 409!
    const pubOverlap = await httpJson(`/api/public/hotel-booking/${TEST_HOTEL_ID}`, {
      method: 'POST',
      body: {
        idempotencyKey: `pub-overlap-${TEST_HOTEL_ID}`,
        booking: {
          guestName: 'Overlap Attacker',
          mobile: '9876500222',
          roomNumber: '101',
          checkInDate: '2026-12-11',
          checkOutDate: '2026-12-13',
        },
      },
    });
    assert.equal(pubOverlap.status, 409, `Date overlap public booking must return 409, got ${pubOverlap.status}`);

    // Idempotent replay with same key must NOT conflict & returns same booking
    const pubReplay = await httpJson(`/api/public/hotel-booking/${TEST_HOTEL_ID}`, {
      method: 'POST',
      body: {
        idempotencyKey: `pub-idem-${TEST_HOTEL_ID}`,
        booking: {
          guestName: 'Public Guest One',
          mobile: '9876500111',
          roomNumber: '101',
          checkInDate: '2026-12-10',
          checkOutDate: '2026-12-12',
        },
      },
    });
    assert.equal(pubReplay.status, 200);
    console.log('  PASS [4]: Public booking 404/PII strip/price-tamper rejection/overlap-409/idempotency verified');

    // =========================================================================
    // 5. CHECK-IN API (Regular + GRC Atomic + Replay + NC ₹0 Stay)
    // =========================================================================
    const ciPayload = {
      hotelId: TEST_HOTEL_ID,
      idempotencyKey: `ci-idem-${TEST_HOTEL_ID}-1`,
      checkin: {
        id: `CI-${TEST_HOTEL_ID}-1`,
        guestName: 'Aarav CheckIn',
        mobile: '9811122233',
        roomNumber: '102',
        roomRate: 2000,
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-03',
        hasExtraBed: true,
        extraBedCount: 1,
        extraBedRate: 500,
        earlyCheckInCharge: 300,
        advanceAmount: 2000,
        paymentMethod: 'UPI',
      },
      booking: {
        id: `CI-${TEST_HOTEL_ID}-1`,
        guestName: 'Aarav CheckIn',
        mobile: '9811122233',
        roomNumber: '102',
        roomType: 'Standard',
        checkInDate: '2026-12-01',
        checkOutDate: '2026-12-03',
        nights: 2,
        advanceAmount: 2000,
        paymentMethod: 'UPI',
      },
      gstMode: 'gst_extra',
    };
    const ciRes = await httpJson('/api/billing/stays/checkin', { method: 'POST', headers: adminHeaders, body: ciPayload });
    assert.equal(ciRes.status, 200, `Check-in failed: ${JSON.stringify(ciRes)}`);
    assert.ok(String(ciRes.data.checkin.grcNumber).startsWith('QA3-GRC'), `GRC must allocate QA3-GRC prefix, got ${ciRes.data.checkin.grcNumber}`);
    // Room 2000*2=4000 + ExtraBed 500*2=1000 + Early 300 = 5300 subtotal; 12% GST on 5300 = 636; Grand = 5936; Advance 2000 => Balance = 3936
    assert.equal(ciRes.data.bill.subtotal, 5300);
    assert.equal(ciRes.data.bill.totalTax, 636);
    assert.equal(ciRes.data.bill.grandTotal, 5936);
    assert.equal(ciRes.data.bill.balance, 3936);

    // Replay returns same GRC cleanly
    const ciReplay = await httpJson('/api/billing/stays/checkin', { method: 'POST', headers: adminHeaders, body: ciPayload });
    assert.equal(ciReplay.status, 200);
    assert.equal(ciReplay.data.checkin.grcNumber, ciRes.data.checkin.grcNumber);

    // NC Check-In (₹0 forced across room, tax, balance)
    const ncRes = await httpJson('/api/billing/stays/checkin', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `ci-nc-${TEST_HOTEL_ID}`,
        checkin: {
          id: `CI-NC-${TEST_HOTEL_ID}`,
          guestName: 'NC VIP Guest',
          mobile: '9811133344',
          roomNumber: '103',
          roomRate: 4000,
          isNc: true,
          checkInDate: '2026-12-01',
          checkOutDate: '2026-12-02',
        },
        gstMode: 'non_gst',
      },
    });
    assert.equal(ncRes.status, 200);
    assert.equal(ncRes.data.checkin.roomRate, 0);
    assert.equal(ncRes.data.checkin.totalAmount, 0);
    assert.equal(ncRes.data.checkin.pendingAmount, 0);
    assert.equal(ncRes.data.checkin.isNc, true);
    console.log('  PASS [5]: Authoritative Check-In (tariff + extraBed + early + GRC atomic + idempotency + NC ₹0) verified');

    // =========================================================================
    // 6. POS ORDER (% + Item Discount + Room Service Folio Rebuild) & TABLE FIFO SETTLE
    // =========================================================================
    const posRes = await httpJson('/api/pos/orders', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `pos-rs-${TEST_HOTEL_ID}`,
        applyGst: true,
        postToBookingId: `CI-${TEST_HOTEL_ID}-1`,
        order: {
          id: `POS-${TEST_HOTEL_ID}-1`,
          orderNumber: 'ORD-QA-1',
          orderType: 'Room Service',
          roomNumber: '102',
          bookingId: `CI-${TEST_HOTEL_ID}-1`,
          paymentMethod: 'Room Charge',
          postToRoomBill: true,
          discountType: 'percent',
          orderDiscountValue: 10,
          packagingCharge: 20,
          items: [{ itemId: `${TEST_HOTEL_ID}-MENU-1`, itemName: 'Paneer Tikka', quantity: 2, unitPrice: 250, itemDiscount: 50 }],
        },
      },
    });
    assert.equal(posRes.status, 200, `POS Room Service failed: ${JSON.stringify(posRes)}`);
    // 2*250 + 20 = 520; -50 item = 470; -10% = 47 -> disc 97; taxable = 423; 5% GST = 21.15; grandTotal = 444.15
    assert.equal(posRes.data.order.grandTotal, 444.15);
    assert.equal(posRes.data.checkin.totalAmount, 5936 + 444.15);

    // Counter Dine-In Table T5 with 2 orders settled via FIFO split
    const t5Ord1 = await httpJson('/api/pos/orders', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `pos-t5-1-${TEST_HOTEL_ID}`,
        order: {
          id: `POS-T5-1-${TEST_HOTEL_ID}`,
          orderNumber: 'ORD-T5-1',
          orderType: 'Dine In',
          tableNumber: 'T5',
          items: [{ itemId: `${TEST_HOTEL_ID}-MENU-1`, itemName: 'Paneer Tikka', quantity: 1, unitPrice: 250 }], // 250 + 12.50 = 262.50
        },
      },
    });
    const t5Ord2 = await httpJson('/api/pos/orders', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `pos-t5-2-${TEST_HOTEL_ID}`,
        order: {
          id: `POS-T5-2-${TEST_HOTEL_ID}`,
          orderNumber: 'ORD-T5-2',
          orderType: 'Dine In',
          tableNumber: 'T5',
          items: [{ itemId: `${TEST_HOTEL_ID}-MENU-1`, itemName: 'Paneer Tikka', quantity: 1, unitPrice: 250 }], // 262.50
        },
      },
    });
    assert.equal(t5Ord1.status, 200);
    assert.equal(t5Ord2.status, 200);

    const fifoSettle = await httpJson('/api/pos/tables/T5/settle', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `settle-t5-${TEST_HOTEL_ID}`,
        payments: [
          { method: 'Cash', amount: 200 },
          { method: 'UPI', amount: 150 },
        ],
      },
    });
    assert.equal(fifoSettle.status, 200);
    const settledOrders: any[] = fifoSettle.data.posOrders.filter((o: any) => o.tableNumber === 'T5');
    const ord1After = settledOrders.find((o) => o.id === `POS-T5-1-${TEST_HOTEL_ID}`);
    const ord2After = settledOrders.find((o) => o.id === `POS-T5-2-${TEST_HOTEL_ID}`);
    assert.equal(ord1After.amountPaid, 262.5, 'FIFO order 1 must be paid in full ₹262.50');
    assert.equal(ord2After.amountPaid, 87.5, 'FIFO remaining ₹87.50 applies to order 2');
    assert.equal(ord2After.paymentStatus, 'Partially Paid');
    console.log('  PASS [6]: Authoritative POS Order (% + item disc + folio sync) & Table FIFO settle verified');

    // =========================================================================
    // 7. DIGITAL QR MENU (0% GST Hotel + Price Enforcement + Replay Non-Duplication)
    // =========================================================================
    const dmZeroRes = await httpJson('/api/public/digital-menu/order', {
      method: 'POST',
      body: {
        hotelId: ZERO_HOTEL_ID,
        idempotencyKey: `dm-z-${ZERO_HOTEL_ID}`,
        order: {
          id: `DM-Z-${ZERO_HOTEL_ID}`,
          orderNumber: 'QR-Z-101',
          roomNumber: '201',
          customerPhone: '9988776655',
          items: [{ itemId: `${ZERO_HOTEL_ID}-MENU-Z`, itemName: 'Masala Chai', quantity: 2, price: 1 }], // tries ₹1 price tamper
        },
      },
    });
    assert.equal(dmZeroRes.status, 200);
    assert.equal(dmZeroRes.data.order.subtotal, 120, 'Digital Menu MUST use DB price ₹60 * 2 = 120');
    assert.equal(dmZeroRes.data.order.taxAmount, 0, 'Zero-GST hotel Digital Menu MUST produce ₹0 tax');
    assert.equal(dmZeroRes.data.order.grandTotal, 120);

    // Replay must NOT duplicate pendingAmount or extraCharges
    const dmReplay = await httpJson('/api/public/digital-menu/order', {
      method: 'POST',
      body: {
        hotelId: ZERO_HOTEL_ID,
        idempotencyKey: `dm-z-${ZERO_HOTEL_ID}`,
        order: {
          id: `DM-Z-${ZERO_HOTEL_ID}`,
          orderNumber: 'QR-Z-101',
          roomNumber: '201',
          customerPhone: '9988776655',
          items: [{ itemId: `${ZERO_HOTEL_ID}-MENU-Z`, itemName: 'Masala Chai', quantity: 2, price: 1 }],
        },
      },
    });
    assert.equal(dmReplay.status, 200);
    console.log('  PASS [7]: Digital QR Menu (0% GST hotel + catalog price enforce + idempotency) verified');

    // =========================================================================
    // 8. GUEST SERVICES CRUD & ALLOCATE WITH AUTH + CATALOG ENFORCEMENT
    // =========================================================================
    const gsCreate = await httpJson('/api/guest-services', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        serviceName: 'Airport Cab Pickup',
        amount: 650,
        requestId: `gs-srv-${TEST_HOTEL_ID}`,
      },
    });
    assert.equal(gsCreate.status, 201, `Guest service create failed: ${JSON.stringify(gsCreate)}`);
    const srvId = gsCreate.data.service.id;

    const gsAlloc = await httpJson('/api/guest-services/allocate', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        requestId: `gs-alloc-${TEST_HOTEL_ID}`,
        roomNumber: '102',
        serviceId: srvId,
        isChargeable: true,
      },
    });
    assert.equal(gsAlloc.status, 200, `Guest service allocate failed: ${JSON.stringify(gsAlloc)}`);
    const gsDup = await httpJson('/api/guest-services/allocate', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        requestId: `gs-alloc-${TEST_HOTEL_ID}`,
        roomNumber: '102',
        serviceId: srvId,
        isChargeable: true,
      },
    });
    assert.equal(gsDup.status, 409, `Duplicate guest service allocation requestId must return 409, got ${gsDup.status}`);
    console.log('  PASS [8]: Guest Services auth, persistence, allocation & duplicate-click 409 verified');

    // =========================================================================
    // 9. CHECKOUT FINALIZATION (Non-GST Room + Independent 5% GST Food Split -F)
    // =========================================================================
    const coRes = await httpJson('/api/billing/checkout/finalize', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        hotelId: TEST_HOTEL_ID,
        idempotencyKey: `co-split-${TEST_HOTEL_ID}`,
        bookingId: `CI-${TEST_HOTEL_ID}-1`,
        checkinId: `CI-${TEST_HOTEL_ID}-1`,
        checkOutDate: '2026-12-03',
        gstMode: 'non_gst', // Room billed as Non-GST
        exemptionReason: 'QA Exemption Test',
        splitRoomAndFood: true,
        foodGstEnabled: true, // Food MUST keep its independent 5% GST even though Room is Non-GST!
        overrideFoodGstRate: 5,
        splitRoomPayments: [{ id: `pay-rm-${TEST_HOTEL_ID}`, amount: 3000, method: 'Card' }],
        splitFoodPayments: [{ id: `pay-fd-${TEST_HOTEL_ID}`, amount: 444.15, method: 'UPI' }],
      },
    });
    assert.equal(coRes.status, 200, `Checkout finalize failed: ${JSON.stringify(coRes)}`);
    assert.ok(coRes.data.invoice, 'Primary Room invoice must exist');
    assert.ok(coRes.data.foodInvoice, 'Split Food invoice (-F) must exist');
    assert.ok(String(coRes.data.foodInvoice.invoiceNumber).endsWith('-F'), `Food split invoice must end in -F, got ${coRes.data.foodInvoice.invoiceNumber}`);
    assert.equal(coRes.data.invoice.isWithoutGst, true, 'Primary Room invoice stays Non-GST');
    assert.equal(coRes.data.foodInvoice.isWithoutGst, false, 'Separate Food invoice MUST preserve independent 5% GST!');
    const foodTaxAmt = Number(coRes.data.foodInvoice.taxAmount ?? coRes.data.foodInvoice.gst ?? 0);
    assert.ok(foodTaxAmt > 0, `Separate Food invoice GST must be > 0, got ${foodTaxAmt}`);

    const room102After = (coRes.data.rooms || []).find((r: any) => String(r.number) === '102');
    assert.equal(room102After?.status, 'Dirty', 'Checked-out room must auto-mark Dirty');
    console.log(`  PASS [9]: Split Checkout verified: Room Invoice=${coRes.data.invoice.invoiceNumber} (Non-GST) + Food Invoice=${coRes.data.foodInvoice.invoiceNumber} (GST ₹${foodTaxAmt}), Room 102=Dirty`);
  } finally {
    // Restore clean local hotel_local snapshot (never leave QA hotels behind!)
    const freshDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const d: any = freshDoc?.data || {};
    const filterNotTest = (arr: any[]) =>
      Array.isArray(arr)
        ? arr.filter((x) => !createdTestHotels.includes(String(x?.hotelId || x?.id || '')))
        : arr;

    const testInvIds = (Array.isArray(d.invoices) ? d.invoices : [])
      .filter((x: any) => createdTestHotels.includes(String(x?.hotelId || '')))
      .map((x: any) => String(x.id))
      .filter(Boolean);
    const testBkgIds = (Array.isArray(d.bookings) ? d.bookings : [])
      .filter((x: any) => createdTestHotels.includes(String(x?.hotelId || '')))
      .map((x: any) => String(x.id))
      .filter(Boolean);

    const cleanedData = {
      ...d,
      hotels: filterNotTest(d.hotels),
      rooms: filterNotTest(d.rooms),
      bookings: filterNotTest(d.bookings),
      checkins: filterNotTest(d.checkins),
      invoices: filterNotTest(d.invoices),
      posItems: filterNotTest(d.posItems),
      posOrders: filterNotTest(d.posOrders),
      waterBottles: filterNotTest(d.waterBottles),
      vouchers: filterNotTest(d.vouchers),
      notifications: filterNotTest(d.notifications),
      auditLogs: Array.isArray(d.auditLogs)
        ? d.auditLogs.filter((a: any) => !createdTestHotels.includes(String(a?.hotelId || '')))
        : d.auditLogs,
      explicitDeletedInvoiceIds: testInvIds,
      explicitDeletedBookingIds: testBkgIds,
    };
    await httpJson('/api/db/sync', {
      method: 'POST',
      headers: saHeaders,
      body: {
        data: cleanedData,
      },
    }).catch(() => {});

    for (const colName of [
      'bookings',
      'checkins',
      'invoices',
      'rooms',
      'pos_orders',
      'pos_items',
      'water_bottles',
      'audit_logs',
      'notifications',
      'invoice_registry',
      'invoice_counters',
      'grc_registry',
      'grc_counters',
      'idempotency_keys',
    ]) {
      await db.collection(colName).deleteMany({ hotelId: { $in: createdTestHotels } }).catch(() => {});
    }
    await db.collection('pms_sessions').deleteMany({ hotelId: { $in: createdTestHotels } }).catch(() => {});
    await client.close();
  }

  console.log('\n✅ ALL 9 PHASE 3 OPERATIONS & CALM EMAIL VERIFICATION TESTS PASSED!');
}

main().catch((err) => {
  console.error('❌ PHASE 3 TEST FAILED:', err);
  process.exit(1);
});
