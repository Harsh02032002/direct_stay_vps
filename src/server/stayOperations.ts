/**
 * DirectStay PMS — Authoritative Stay, Booking, POS & Checkout Domain Operations (Phase 3)
 *
 * Every financial mutation:
 * 1. Enforces idempotency via persistent Mongo `idempotency_keys`.
 * 2. Computes pricing/GST/discounts/balances strictly on the backend via `billingEngine.ts`.
 * 3. Allocates atomic GRC & dynamic GST/BOS invoice numbers server-side.
 * 4. Persists durably (`pms_app_state` + domain collections) synchronously before HTTP 200.
 */

import { Db, MongoClient } from 'mongodb';
import {
  BillCharge,
  BillPayment,
  calculateBill,
  r2,
} from '../utils/billCalculator';
import { buildStayBill, buildInvoiceRecord } from '../utils/stayBilling';
import {
  evaluateAndBuildInvoice,
  normalizeInvoiceConditions,
  deduplicateInvoicesByBooking,
} from '../utils/invoiceConditions';
import {
  InvoiceNumberSeries,
  normalizeInvoiceNumberingSettings,
  resolveLegalInvoiceSeries,
} from '../utils/invoiceNumbering';
import { getSettledFoodInvoiceSummaryForStay, isFoodSettlementPayment } from '../utils/undoCheckoutLifecycle';
import { extractDetailedFoodLinesForStay } from '../utils/pdfDownload';
import { allocatePayRows, dominantMethod, PayRow, resolvePayStatus, sumPayRows, r4 } from '../pms-integrated/utils/posBilling';
import { validateBookingOrCheckinRecord } from '../utils/idValidation';
import { getTodayIst } from '../utils/reportingDates';
import {
  computeAuthoritativeBookingPricing,
  computeAuthoritativePosBill,
  computeAuthoritativePreview,
  resolveAuthoritativeBillSettings,
  resolveHotelRecord,
} from './billingEngine';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  commitAuthoritativeStateMutation,
  releaseIdempotencyKey,
  stampEntityVersion,
} from './persistence';

type AnyRec = Record<string, any>;

export interface OpHttpResult {
  status: number;
  body: Record<string, any>;
}

export interface ServerCallerCtx {
  authenticated: boolean;
  fromSession?: boolean;
  role?: string | null;
  rawRole?: string | null;
  hotelId?: string | null;
  username?: string | null;
}

export interface StayOperationDeps {
  db: Db;
  rawDb: Db | null;
  mongoClient: MongoClient | null;
  isSandbox: boolean;
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  syncMemState: (data: Record<string, any>, updatedAt: string) => void;
  syncDomains: (data: Record<string, any>, keys: Set<string>) => Promise<void>;
  allocateGrc: (
    db: Db,
    opts: {
      hotelId: string;
      prefix?: string;
      financialYear?: string;
      existingMaxSeq?: number;
      minSeq?: number;
      checkinId?: string | null;
      bookingId?: string | null;
      existingUsedSet?: Set<string>;
    }
  ) => Promise<{ grcNumber: string; sequence: number; financialYear: string }>;
  allocateInvoiceNumber: (
    db: Db,
    opts: {
      hotelId: string;
      series: InvoiceNumberSeries;
      settings: any;
      existingInvoices?: any[];
      invoiceId?: string | null;
      bookingId?: string | null;
      suffix?: string;
      exemptionReason?: string;
      allocatedBy?: string;
      date?: Date;
    }
  ) => Promise<{ invoiceNumber: string; sequence: number; financialYear: string; series: InvoiceNumberSeries }>;
  generateAuditId: (prefix?: string) => string;
}

const n = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

const normRoomList = (v: unknown): string[] =>
  Array.from(
    new Set(
      (Array.isArray(v) ? v : String(v || '').split(','))
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    )
  );

const formatIstTimeLabel = (isoStr?: string): string => {
  try {
    const dt = isoStr ? new Date(isoStr) : new Date();
    if (Number.isNaN(dt.getTime())) return '';
    return dt.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '';
  }
};

const deriveMethodSummary = (payments: BillPayment[], fallback = 'Cash'): string => {
  const positive = (payments || []).filter((p) => p && n(p.amount) > 0);
  if (positive.length === 0) return fallback;
  const distinct = Array.from(new Set(positive.map((p) => String(p.method || fallback).trim())));
  if (distinct.length > 1) {
    const summary = distinct
      .map((m) => `${m} ₹${r2(positive.filter((p) => String(p.method).trim() === m).reduce((s, p) => s + n(p.amount), 0))}`)
      .join(' + ');
    return `Hybrid (${summary})`;
  }
  return distinct[0] || fallback;
};

const isActiveInv = (inv: AnyRec | null | undefined): boolean => {
  if (!inv || inv.isSuperseded === true) return false;
  if (inv.isCreditNote === true || String(inv.invoiceType || '').toLowerCase().trim() === 'credit note') return false;
  const st = String(inv.invoiceStatus || '').toLowerCase().trim();
  return st !== 'superseded' && st !== 'cancelled' && st !== 'void';
};

/** Executes idempotent wrapper with automatic release on failure. */
async function withIdempotency<T>(
  deps: StayOperationDeps,
  hotelId: string,
  scope: string,
  key: string | undefined,
  fn: () => Promise<T>
): Promise<{ replayed: boolean; payload: T }> {
  const claim = await claimIdempotencyKey({
    db: deps.db,
    rawDb: deps.rawDb,
    hotelId,
    scope,
    key,
    isSandbox: deps.isSandbox,
  });
  if (claim?.action === 'replay') {
    return { replayed: true, payload: claim.cachedResponse as T };
  }
  try {
    const result = await fn();
    if (claim?.recordId) {
      await completeIdempotencyKey({
        db: deps.db,
        rawDb: deps.rawDb,
        recordId: claim.recordId,
        response: result,
        isSandbox: deps.isSandbox,
      });
    }
    return { replayed: false, payload: result };
  } catch (err) {
    if (claim?.recordId) {
      await releaseIdempotencyKey({
        db: deps.db,
        rawDb: deps.rawDb,
        recordId: claim.recordId,
        isSandbox: deps.isSandbox,
      });
    }
    throw err;
  }
}

/**
 * Authoritative Public Hotel Direct Booking Creation (rejects cross-hotel fallback, overlaps,
 * and client tariff/tax/NC tampering; recomputes from DB room catalog & hotel tax rules).
 */
export async function executeAuthoritativePublicBooking(
  deps: StayOperationDeps,
  params: { requestedHotelId: string; booking: AnyRec; idempotencyKey?: string }
) {
  const { requestedHotelId, booking } = params;
  const guestName = String(booking?.guestName || '').trim();
  const mobile = String(booking?.mobile || '').trim();
  const roomNumber = String(booking?.roomNumber || '').trim();
  const checkInDate = String(booking?.checkInDate || '').trim().slice(0, 10);
  const checkOutDate = String(booking?.checkOutDate || '').trim().slice(0, 10);

  if (!guestName || !mobile || !roomNumber || !checkInDate || !checkOutDate) {
    return { status: 400, body: { success: false, error: 'Guest Name, Mobile, Room Number, Check-In and Check-Out dates are required.' } };
  }
  if (checkOutDate < checkInDate) {
    return { status: 400, body: { success: false, error: 'Check-Out date cannot be before Check-In date.' } };
  }
  const idCheck = validateBookingOrCheckinRecord(booking, null);
  if (!idCheck.valid) {
    return { status: 400, body: { success: false, error: idCheck.error || 'Invalid Guest ID proof or Corporate GSTIN.' } };
  }

  const exec = await withIdempotency(
    deps,
    requestedHotelId,
    'public_booking',
    params.idempotencyKey || (booking.id ? String(booking.id) : undefined),
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        changedKeys: new Set(['bookings', 'notifications', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotelsList: AnyRec[] = Array.isArray(stateData.hotels) ? stateData.hotels : [];
          const targetHotel =
            hotelsList.find((h) => h && h.id === requestedHotelId) ||
            hotelsList.find((h) => h && String(h.name || '').toLowerCase() === requestedHotelId.toLowerCase()) ||
            null;
          if (!targetHotel) {
            return {
              abortPersist: true,
              result: { status: 404, body: { success: false, error: 'Hotel property not found.' } },
            };
          }

          const effectiveHotelId = String(targetHotel.id);
          const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];

          // Check room date conflict on [checkInDate, checkOutDate)
          const conflict = bookingsList.find((b) => {
            if (!b || (b.hotelId || 'hotel-1') !== effectiveHotelId) return false;
            const st = String(b.status || '').toLowerCase();
            if (st === 'cancelled' || st === 'no-show' || st === 'checkedout' || st === 'checked-out' || b.isCompleted) {
              return false;
            }
            const bRooms = normRoomList(b.bookedRooms?.map((r: AnyRec) => r.roomNumber) || b.roomNumber);
            if (!bRooms.includes(roomNumber)) return false;
            const bIn = String(b.checkInDate || '').slice(0, 10);
            const bOut = String(b.checkOutDate || bIn).slice(0, 10);
            if (!bIn || !bOut) return false;
            return bIn < checkOutDate && checkInDate < bOut;
          });
          if (conflict) {
            return {
              abortPersist: true,
              result: {
                status: 409,
                body: { success: false, error: `Room ${roomNumber} is unavailable for ${checkInDate} to ${checkOutDate}.` },
              },
            };
          }

          const quote = computeAuthoritativeBookingPricing({
            stateData,
            hotelId: effectiveHotelId,
            allowExplicitZeroOrOverride: false,
            payload: {
              roomNumber,
              checkInDate,
              checkOutDate,
              adults: booking.adults,
              children: booking.children,
              hasExtraBed: Boolean(booking.hasExtraBed),
              extraBedCount: booking.extraBedCount,
              extraBedRate: booking.extraBedRate,
              hasExtraPerson: Boolean(booking.hasExtraPerson),
              extraPersonCount: booking.extraPersonCount,
              extraPersonRate: booking.extraPersonRate,
              advanceAmount: 0,
              gstMode: targetHotel.roomRateIncludesGst ? 'including_gst' : targetHotel.isGstEnabled === false ? 'non_gst' : 'gst_extra',
            },
          });

          const bkgId = String(booking.id || `WEB-BKG-${Date.now().toString().slice(-6)}`);
          const {
            roomRate: _cRate,
            bookingAmount: _cAmt,
            gstRate: _cGstR,
            gstAmount: _cGstA,
            isNc: _cNc,
            discount: _cDisc,
            discountAmount: _cDiscAmt,
            advanceAmount: _cAdv,
            ...safeDemographics
          } = booking;

          const newBookingRecord = stampEntityVersion(
            {
              ...safeDemographics,
              id: bkgId,
              hotelId: effectiveHotelId,
              guestName,
              mobile,
              roomNumber,
              checkInDate,
              checkOutDate,
              nights: quote.nights,
              roomSubtotal: quote.baseRoomTariff,
              bookingAmount: quote.bill.netSubtotal,
              totalPayable: quote.bill.grandTotal,
              gstRate: quote.isWithoutGst ? 0 : quote.resolvedSettings.roomGstRate,
              gstAmount: quote.bill.totalTax,
              isWithoutGst: quote.isWithoutGst,
              gstInvoice: !quote.isWithoutGst,
              roomRateIncludesGst: quote.gstMode === 'including_gst',
              extraPersonChargeApplied: quote.extraPersonTotal,
              advanceAmount: 0,
              amountPaid: 0,
              dueAmount: quote.bill.grandTotal,
              bookingSource: 'Website',
              status: 'Pending',
              isCheckedIn: false,
              paymentStatus: 'Unpaid',
              bookingDate: getTodayIst(),
            },
            null,
            ctx.nowIso,
            guestName
          );

          const notifRecord = {
            id: `NTF-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            hotelId: effectiveHotelId,
            recipientRole: 'All',
            title: `New Direct Booking (Needs Approval): ${guestName}`,
            message: `Guest ${guestName} (${mobile}) requested Room ${roomNumber} (${checkInDate} → ${checkOutDate}). Authoritative quote: ₹${quote.bill.grandTotal}.`,
            type: 'booking',
            severity: 'warning',
            isRead: false,
            createdAt: ctx.nowIso.replace('T', ' ').slice(0, 16),
            linkPath: '/admin/frontDesk/reservations',
            entityId: bkgId,
            dedupeKey: `${effectiveHotelId}:booking:pending:${bkgId}`,
          };

          const auditRecord = {
            id: deps.generateAuditId('AUD'),
            hotelId: effectiveHotelId,
            timestamp: ctx.nowIso,
            action: 'Direct Guest Booking Submitted (Pending Approval)',
            performedBy: `${guestName} (Guest Booking Link)`,
            actorRole: 'Guest',
            details: `Guest ${guestName} (${mobile}) submitted Direct Booking #${bkgId} for Room ${roomNumber} (${checkInDate} → ${checkOutDate}). Total: ₹${quote.bill.grandTotal}.`,
          };

          stateData.bookings = [...bookingsList.filter((b) => b && b.id !== bkgId), newBookingRecord];
          stateData.notifications = [notifRecord, ...(Array.isArray(stateData.notifications) ? stateData.notifications : [])];
          stateData.auditLogs = [auditRecord, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

          return {
            result: {
              status: 200,
              body: { success: true, data: newBookingRecord, booking: newBookingRecord, notification: notifRecord, bill: quote.bill },
            },
          };
        },
      });
      return committed.result;
    }
  );

  return exec.payload;
}

/**
 * Authoritative Public QR Digital Menu Order (recomputes prices & food GST from DB,
 * eliminates client grandTotal trust and duplicate extraCharge/pendingAmount on replays).
 */
export async function executeAuthoritativeDigitalMenuOrder(
  deps: StayOperationDeps,
  params: { targetHotelId: string; order: AnyRec; idempotencyKey?: string }
) {
  const { targetHotelId, order } = params;
  if (!order || !order.roomNumber || !Array.isArray(order.items) || order.items.length === 0) {
    return { status: 400, body: { success: false, error: 'Room number and order items are required.' } };
  }
  const orderId = String(order.id || `order-qr-${Date.now()}`);
  const cleanRoom = String(order.roomNumber).trim();

  const exec = await withIdempotency(
    deps,
    targetHotelId,
    'digital_menu_order',
    params.idempotencyKey || orderId,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        changedKeys: new Set(['posOrders', 'checkins']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, targetHotelId);
          if (!hotel) {
            return {
              abortPersist: true,
              result: { status: 404, body: { success: false, error: 'Hotel property not found.' } },
            };
          }

          const existingOrders: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const existingSame = existingOrders.find((o) => o && o.id === orderId);
          if (existingSame) {
            return {
              abortPersist: true,
              result: { status: 200, body: { success: true, replayed: true, order: existingSame } },
            };
          }

          const existingCheckins: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const activeStay = existingCheckins.find(
            (c) =>
              c &&
              (c.hotelId || 'hotel-1') === targetHotelId &&
              !c.checkedOutDateTime &&
              c.status !== 'Checked Out' &&
              (String(c.roomNumber).trim().toLowerCase() === cleanRoom.toLowerCase() ||
                (Array.isArray(c.bookedRooms) &&
                  c.bookedRooms.some((br: AnyRec) => String(br?.roomNumber).trim().toLowerCase() === cleanRoom.toLowerCase())))
          );

          const authPos = computeAuthoritativePosBill({
            stateData,
            hotelId: targetHotelId,
            allowManualPriceOverride: false,
            payload: {
              items: order.items,
              applyGst: hotel.isGstEnabled !== false,
              date: getTodayIst(),
            },
          });

          const orderNumber = String(
            order.orderNumber || `QR-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`
          );
          const todayIst = getTodayIst();
          const enrichedItems = authPos.lineDetails.map((ld, idx) => ({
            ...(order.items[idx] || {}),
            itemId: ld.itemId,
            itemName: ld.itemName,
            price: ld.unitPrice,
            taxRate: ld.taxRate,
            quantity: ld.quantity,
            total: r2(ld.unitPrice * ld.quantity),
          }));

          const enrichedOrder = stampEntityVersion(
            {
              ...order,
              id: orderId,
              orderNumber,
              hotelId: targetHotelId,
              roomNumber: cleanRoom,
              checkinId: activeStay?.id || order.checkinId,
              checkInId: activeStay?.id || order.checkInId,
              folioChargeId: activeStay ? `EC-POS-${orderId}` : order.folioChargeId,
              items: enrichedItems,
              subtotal: authPos.bill.subtotal,
              discount: authPos.bill.discount,
              taxAmount: authPos.bill.totalTax,
              cgst: authPos.bill.cgst,
              sgst: authPos.bill.sgst,
              grandTotal: authPos.bill.grandTotal,
              gstRate: authPos.gstEnabled ? authPos.foodGstRate : 0,
              isWithoutGst: !authPos.gstEnabled,
              date: todayIst,
              paymentMethod: 'Room Charge',
              paymentStatus: 'Unpaid',
              postToRoomBill: Boolean(activeStay),
            },
            null,
            ctx.nowIso,
            'Digital QR Menu'
          );

          stateData.posOrders = [enrichedOrder, ...existingOrders.filter((o) => o && o.id !== orderId)];

          let updatedStay: AnyRec | null = null;
          if (activeStay) {
            const folioChargeId = `EC-POS-${orderId}`;
            const itemsSummary = enrichedItems.map((i) => `${i.itemName} x${i.quantity}`).join(', ');
            const extraChargeEntry = {
              id: folioChargeId,
              category: 'Food',
              sourceType: 'pos_order',
              sourceId: orderId,
              amount: enrichedOrder.subtotal,
              preTaxAmount: enrichedOrder.subtotal,
              amountIncludesGst: false,
              taxAmount: enrichedOrder.taxAmount,
              gstRate: enrichedOrder.gstRate,
              isWithoutGst: enrichedOrder.isWithoutGst,
              date: todayIst,
              description: `QR Menu Order #${orderNumber} (${itemsSummary})`,
              dateTime: ctx.nowIso,
              addedBy: 'Digital QR Menu',
            };
            stateData.checkins = existingCheckins.map((c) => {
              if (!c || c.id !== activeStay.id) return c;
              const prevExtras: AnyRec[] = Array.isArray(c.extraCharges) ? c.extraCharges : [];
              if (prevExtras.some((e) => e && (e.id === folioChargeId || (e.sourceType === 'pos_order' && e.sourceId === orderId)))) {
                updatedStay = c;
                return c;
              }
              const nextCi: AnyRec = {
                ...c,
                extraCharges: [...prevExtras, extraChargeEntry],
              };
              const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
              const linkedBkg = bookingsList.find(
                (b) => b && (b.id === c.id || (c.bookingId && b.id === c.bookingId))
              );
              const rebuilt = buildStayBill({
                booking: linkedBkg || null,
                checkin: nextCi,
                posOrders: stateData.posOrders,
                waterBottles: Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [],
                laundryOrders: Array.isArray(stateData.laundryOrders) ? stateData.laundryOrders : [],
                rooms: Array.isArray(stateData.rooms) ? stateData.rooms : [],
                hotelSettings: hotel,
              });
              updatedStay = stampEntityVersion(
                {
                  ...nextCi,
                  totalAmount: rebuilt.bill.grandTotal,
                  pendingAmount: rebuilt.bill.balance,
                },
                c,
                ctx.nowIso,
                'Digital QR Menu'
              );
              return updatedStay;
            });
          }

          return {
            result: {
              status: 200,
              body: {
                success: true,
                order: enrichedOrder,
                checkin: updatedStay,
                stateRevision: ctx.revision,
              },
            },
          };
        },
      });
      return committed.result;
    }
  );

  return exec.payload;
}

/**
 * Authoritative Check-In Execution (`POST /api/billing/stays/checkin`).
 * Computes authoritative room/extra-bed/extra-person/early-checkin/discount/GST,
 * allocates GRC atomically, syncs CheckIn + Booking + Room + Water Stock + optional Invoice.
 */
export async function executeAuthoritativeCheckIn(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
) {
  const { hotelId, caller, payload } = params;
  const ciInput = payload.checkin || payload;
  const guestName = String(ciInput?.guestName || '').trim();
  const mobile = String(ciInput?.mobile || '').trim();
  if (!guestName || !mobile) {
    return { status: 400, body: { success: false, error: 'Guest name and mobile are required.' } };
  }
  const idCheck = validateBookingOrCheckinRecord(ciInput, null);
  if (!idCheck.valid) {
    return { status: 400, body: { success: false, error: idCheck.error || 'Invalid Guest ID proof or Corporate GSTIN.' } };
  }

  const exec = await withIdempotency(
    deps,
    hotelId,
    'checkin_create',
    params.idempotencyKey,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        expectedRevision: params.expectedRevision,
        changedKeys: new Set([
          'checkins',
          'bookings',
          'rooms',
          'invoices',
          'waterBottles',
          'inventoryProducts',
          'inventoryStockMovements',
          'auditLogs',
          'notifications',
        ]),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, hotelId);
          const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
          const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const roomsList: AnyRec[] = Array.isArray(stateData.rooms) ? stateData.rooms : [];
          const invoicesList: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
          const billSettings = resolveAuthoritativeBillSettings(hotel, stateData, hotelId);

          const pricing = computeAuthoritativeBookingPricing({
            stateData,
            hotelId,
            allowExplicitZeroOrOverride: true,
            payload: {
              ...ciInput,
              ...payload,
              checkInDate: ciInput.checkInDate || payload.checkInDate || getTodayIst(),
              checkOutDate: ciInput.checkOutDate || payload.checkOutDate,
              gstMode:
                payload.gstMode ||
                (ciInput.isNc || ciInput.isWithoutGst ? 'non_gst' : ciInput.roomRateIncludesGst ? 'including_gst' : undefined),
            },
          });

          const targetId = String(ciInput.id || payload.bookingId || `CI-${Date.now()}`);
          const prevCi = checkinsList.find((c) => c && String(c.id) === targetId);
          const linkedBkg = bookingsList.find(
            (b) => b && (String(b.id) === String(ciInput.bookingId || targetId))
          );

          let grcNumber = String(ciInput.grcNumber || prevCi?.grcNumber || '').trim();
          if (!grcNumber) {
            const alloc = await deps.allocateGrc(deps.db, {
              hotelId,
              prefix: billSettings.grcPrefix,
              checkinId: targetId,
              bookingId: linkedBkg?.id || null,
            });
            grcNumber = alloc.grcNumber;
          }

          const bill = pricing.bill;
          const roomNums = normRoomList(ciInput.bookedRooms?.map((br: AnyRec) => br.roomNumber) || ciInput.roomNumber || payload.roomNumber);
          const primaryRoom = roomNums[0] || String(ciInput.roomNumber || '');
          const roomRateScalar =
            pricing.isNc
              ? 0
              : r2(pricing.baseRoomTariff / Math.max(1, pricing.nights * Math.max(1, roomNums.length)));

          const nextPayments = bill.paymentItems.map((p) => ({
            id: p.id,
            amount: p.amount,
            paymentMethod: p.method,
            paymentType: String(p.note || '').toLowerCase().includes('advance') ? 'Advance Deposit' : 'Partial Payment',
            dateTime: p.date || String(ciInput.checkInDate || getTodayIst()).slice(0, 10),
            referenceNo: p.reference,
            notes: p.note,
          }));

          const cashPaid = r2(nextPayments.filter((p) => String(p.paymentMethod).toLowerCase() === 'cash').reduce((s, p) => s + p.amount, 0));
          const onlinePaid = r2(nextPayments.filter((p) => String(p.paymentMethod).toLowerCase() !== 'cash').reduce((s, p) => s + p.amount, 0));

          const checkinRecord = stampEntityVersion(
            {
              ...ciInput,
              id: targetId,
              hotelId,
              bookingId: linkedBkg?.id || ciInput.bookingId || targetId,
              grcNumber,
              guestName,
              mobile,
              roomNumber: roomNums.join(', ') || primaryRoom,
              checkInDate: String(ciInput.checkInDate || getTodayIst()).slice(0, 10),
              checkOutDate: String(ciInput.checkOutDate || ciInput.checkInDate || getTodayIst()).slice(0, 10),
              nights: pricing.nights,
              roomRate: roomRateScalar,
              baseAmount: bill.subtotal,
              discount: bill.discount,
              discountAmount: bill.discount,
              gstRate: pricing.isWithoutGst ? 0 : pricing.resolvedSettings.roomGstRate,
              gstAmount: bill.totalTax,
              isWithoutGst: pricing.isWithoutGst,
              roomRateIncludesGst: pricing.gstMode === 'including_gst',
              isNc: pricing.isNc,
              extraPersonChargeApplied: pricing.extraPersonTotal,
              advanceAmount: bill.receipts,
              cashAmountPaid: cashPaid,
              onlineAmountPaid: onlinePaid,
              payments: nextPayments,
              paymentMethod: deriveMethodSummary(bill.paymentItems, String(ciInput.paymentMethod || 'Cash')),
              totalAmount: bill.grandTotal,
              pendingAmount: bill.balance,
              status: 'Active',
              isCheckedIn: true,
              isCheckedOut: false,
            },
            prevCi,
            ctx.nowIso,
            caller.username || caller.role || 'Front Desk'
          );

          stateData.checkins = prevCi
            ? checkinsList.map((c) => (c && c.id === targetId ? checkinRecord : c))
            : [checkinRecord, ...checkinsList];

          let updatedBooking: AnyRec | null = null;
          if (linkedBkg) {
            updatedBooking = stampEntityVersion(
              {
                ...linkedBkg,
                guestName,
                mobile,
                roomNumber: checkinRecord.roomNumber,
                checkInDate: checkinRecord.checkInDate,
                checkOutDate: checkinRecord.checkOutDate,
                nights: pricing.nights,
                hasExtraBed: Boolean(checkinRecord.hasExtraBed),
                extraBedCount: checkinRecord.extraBedCount,
                extraBedRate: checkinRecord.extraBedRate,
                hasExtraPerson: Boolean(checkinRecord.hasExtraPerson || pricing.extraPersonTotal > 0),
                extraPersonCount: checkinRecord.extraPersonCount,
                extraPersonRate: checkinRecord.extraPersonRate,
                extraPersonChargeApplied: pricing.extraPersonTotal,
                roomSubtotal: pricing.baseRoomTariff,
                bookingAmount: bill.netSubtotal,
                totalPayable: bill.grandTotal,
                discountAmount: bill.discount,
                gstRate: checkinRecord.gstRate,
                gstAmount: bill.totalTax,
                isWithoutGst: pricing.isWithoutGst,
                gstInvoice: !pricing.isWithoutGst,
                roomRateIncludesGst: checkinRecord.roomRateIncludesGst,
                isNc: pricing.isNc,
                advanceAmount: bill.receipts,
                amountPaid: bill.receipts,
                dueAmount: bill.balance,
                status: 'Checked In',
                isCheckedIn: true,
                payments: nextPayments,
                paymentStatus: bill.balance <= 0 && bill.grandTotal > 0 ? 'Fully Paid' : bill.receipts > 0 ? 'Partially Paid' : 'Unpaid',
              },
              linkedBkg,
              ctx.nowIso,
              caller.username || 'Front Desk'
            );
            stateData.bookings = bookingsList.map((b) => (b && b.id === linkedBkg.id ? updatedBooking! : b));
          } else if (payload.booking && typeof payload.booking === 'object') {
            updatedBooking = stampEntityVersion(
              {
                ...payload.booking,
                id: String(payload.booking.id || targetId),
                hotelId,
                grcNumber,
                guestName,
                mobile,
                roomNumber: checkinRecord.roomNumber,
                checkInDate: checkinRecord.checkInDate,
                checkOutDate: checkinRecord.checkOutDate,
                nights: pricing.nights,
                hasExtraBed: Boolean(checkinRecord.hasExtraBed),
                extraBedCount: checkinRecord.extraBedCount,
                extraBedRate: checkinRecord.extraBedRate,
                hasExtraPerson: Boolean(checkinRecord.hasExtraPerson || pricing.extraPersonTotal > 0),
                extraPersonCount: checkinRecord.extraPersonCount,
                extraPersonRate: checkinRecord.extraPersonRate,
                extraPersonChargeApplied: pricing.extraPersonTotal,
                roomSubtotal: pricing.baseRoomTariff,
                bookingAmount: bill.netSubtotal,
                totalPayable: bill.grandTotal,
                discountAmount: bill.discount,
                gstRate: checkinRecord.gstRate,
                gstAmount: bill.totalTax,
                isWithoutGst: pricing.isWithoutGst,
                gstInvoice: !pricing.isWithoutGst,
                roomRateIncludesGst: checkinRecord.roomRateIncludesGst,
                isNc: pricing.isNc,
                advanceAmount: bill.receipts,
                amountPaid: bill.receipts,
                dueAmount: bill.balance,
                status: payload.booking.status || 'Confirmed',
                isCheckedIn: true,
                payments: nextPayments,
                paymentStatus: bill.balance <= 0 && bill.grandTotal > 0 ? 'Fully Paid' : bill.receipts > 0 ? 'Partially Paid' : 'Unpaid',
              },
              null,
              ctx.nowIso,
              caller.username || 'Front Desk'
            );
            stateData.bookings = [updatedBooking, ...bookingsList.filter((b) => b && b.id !== updatedBooking!.id)];
          }

          if (roomNums.length > 0) {
            stateData.rooms = roomsList.map((r) =>
              r && (r.hotelId || 'hotel-1') === hotelId && roomNums.includes(String(r.number).trim())
                ? { ...r, status: 'Occupied', currentGuest: guestName }
                : r
            );
          }

          // Optional Water inventory stock deduction + WaterBottle & StockMovement records
          if (payload.waterProductId && n(payload.waterDeductQty) > 0 && Array.isArray(stateData.inventoryProducts)) {
            const qty = Math.max(0, n(payload.waterDeductQty));
            stateData.inventoryProducts = stateData.inventoryProducts.map((p: AnyRec) => {
              if (!p || String(p.id) !== String(payload.waterProductId)) return p;
              const nextStock = Math.max(0, r2(n(p.currentStock) - qty));
              return { ...p, currentStock: nextStock, status: nextStock <= 0 ? 'Out of Stock' : p.status, lastRestockedDate: getTodayIst() };
            });
          }
          if (Array.isArray(payload.waterBottleRecords) && payload.waterBottleRecords.length > 0) {
            const existingWb: AnyRec[] = Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [];
            const wbIds = new Set(payload.waterBottleRecords.map((w: AnyRec) => String(w?.id || '')));
            stateData.waterBottles = [
              ...payload.waterBottleRecords.map((w: AnyRec) => ({ ...w, hotelId })),
              ...existingWb.filter((w) => w && !wbIds.has(String(w.id))),
            ];
          }
          if (Array.isArray(payload.inventoryMovements) && payload.inventoryMovements.length > 0) {
            const existingMv: AnyRec[] = Array.isArray(stateData.inventoryStockMovements) ? stateData.inventoryStockMovements : [];
            const mvIds = new Set(payload.inventoryMovements.map((m: AnyRec) => String(m?.id || '')));
            stateData.inventoryStockMovements = [
              ...payload.inventoryMovements.map((m: AnyRec) => ({ ...m, hotelId })),
              ...existingMv.filter((m) => m && !mvIds.has(String(m.id))),
            ];
          }

          let generatedInvoice: AnyRec | null = null;
          if (payload.generateCheckinInvoice !== false) {
            const evalRes = evaluateAndBuildInvoice({
              hotelId,
              hotelSettings: hotel,
              conditions: hotel?.invoiceConditions,
              booking: updatedBooking as any,
              checkin: checkinRecord as any,
              rooms: roomsList.filter((r) => r && (r.hotelId || 'hotel-1') === hotelId) as any,
              existingInvoices: invoicesList.filter((i) => i && (i.hotelId || 'hotel-1') === hotelId) as any,
              generationMethod: 'automatic',
              triggerContext: 'checkin',
            });
            if (evalRes.allowed && evalRes.invoice && !evalRes.duplicatePrevented) {
              let invRec: AnyRec = evalRes.invoice;
              if (invRec.isFinalInvoice || invRec.invoiceStatus === 'Finalized') {
                const series: InvoiceNumberSeries = invRec.isWithoutGst ? 'NON_GST' : 'GST';
                const alloc = await deps.allocateInvoiceNumber(deps.db, {
                  hotelId,
                  series,
                  settings: normalizeInvoiceNumberingSettings(hotel),
                  existingInvoices: invoicesList.filter((i) => i && (i.hotelId || 'hotel-1') === hotelId) as any,
                  invoiceId: invRec.id,
                  bookingId: updatedBooking?.id || checkinRecord.id,
                  allocatedBy: caller.username || caller.role || 'Front Desk',
                });
                invRec = {
                  ...invRec,
                  invoiceNumber: alloc.invoiceNumber,
                  invoiceSeries: alloc.series,
                  financialYear: alloc.financialYear,
                };
              }
              generatedInvoice = stampEntityVersion(invRec, null, ctx.nowIso, caller.username || 'Front Desk');
              stateData.invoices = deduplicateInvoicesByBooking([generatedInvoice as any, ...(invoicesList as any)]);
            }
          }

          const auditEntry = {
            id: deps.generateAuditId('AUD-CI'),
            hotelId,
            timestamp: ctx.nowIso,
            dateTime: ctx.nowIso,
            action: 'Guest Checked In',
            performedBy: `${caller.username || caller.role || 'Staff'} (${caller.role || 'Staff'})`,
            actorRole: caller.role || 'Staff',
            details: `Checked in ${guestName} (Room ${checkinRecord.roomNumber}, GRC ${grcNumber}). Grand Total: ₹${bill.grandTotal}, Paid: ₹${bill.receipts}, Pending: ₹${bill.balance}.`,
          };
          stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

          return {
            result: {
              status: 200,
              body: {
                success: true,
                stateRevision: ctx.revision,
                bill,
                checkin: checkinRecord,
                booking: updatedBooking,
                invoice: generatedInvoice,
                checkins: (stateData.checkins as AnyRec[]).filter((c) => c && (c.hotelId || 'hotel-1') === hotelId),
                bookings: (stateData.bookings as AnyRec[]).filter((b) => b && (b.hotelId || 'hotel-1') === hotelId),
                rooms: (stateData.rooms as AnyRec[]).filter((r) => r && (r.hotelId || 'hotel-1') === hotelId),
                invoices: (stateData.invoices as AnyRec[]).filter((i) => i && (i.hotelId || 'hotel-1') === hotelId),
                waterBottles: (Array.isArray(stateData.waterBottles) ? stateData.waterBottles : []).filter((w: AnyRec) => w && (w.hotelId || 'hotel-1') === hotelId),
                inventoryProducts: (Array.isArray(stateData.inventoryProducts) ? stateData.inventoryProducts : []).filter((p: AnyRec) => p && (p.hotelId || 'hotel-1') === hotelId),
                inventoryStockMovements: (Array.isArray(stateData.inventoryStockMovements) ? stateData.inventoryStockMovements : []).filter((m: AnyRec) => m && (m.hotelId || 'hotel-1') === hotelId),
                auditLogs: (stateData.auditLogs as AnyRec[]).filter((a) => a && (a.hotelId || 'hotel-1') === hotelId),
              },
            },
          };
        },
      });
      return committed.result;
    }
  );

  return exec.payload;
}

/**
 * Authoritative POS Order Create/Update (`POST /api/pos/orders`) with DB price/GST verification,
 * item + % discount preservation, packagingCharge, and Room-Charge folio rebuild.
 */
export async function executeAuthoritativePosOrder(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
) {
  const { hotelId, caller, payload } = params;
  const orderInput = payload.order || payload;
  if (!orderInput || !Array.isArray(orderInput.items) || orderInput.items.length === 0) {
    return { status: 400, body: { success: false, error: 'POS order must contain at least one item.' } };
  }

  const exec = await withIdempotency(
    deps,
    hotelId,
    'pos_order_upsert',
    params.idempotencyKey,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        expectedRevision: params.expectedRevision,
        changedKeys: new Set(['posOrders', 'bookings', 'checkins', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, hotelId);
          const existingOrders: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const existingBookings: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
          const existingCheckins: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const orderId = String(orderInput.id || `POS-${Date.now()}`);
          const prevOrder = existingOrders.find((o) => o && String(o.id) === orderId);

          const authPos = computeAuthoritativePosBill({
            stateData,
            hotelId,
            allowManualPriceOverride: true,
            payload: {
              items: orderInput.items,
              packagingCharge: orderInput.packagingCharge ?? 0,
              discountType: orderInput.discountMeta?.type || orderInput.discountType || 'flat',
              orderDiscountValue: orderInput.discountMeta?.value ?? orderInput.orderDiscountValue ?? orderInput.discount ?? 0,
              applyGst: orderInput.isWithoutGst === true ? false : payload.applyGst ?? hotel?.isGstEnabled !== false,
              gstRate: orderInput.gstRate,
              settlementEnabled: Boolean(orderInput.settlement?.enabled),
              settlementFinalAmount: orderInput.settlement?.finalAmount,
              payments: Array.isArray(orderInput.payments) ? orderInput.payments : [],
              date: String(orderInput.date || getTodayIst()).slice(0, 10),
            },
          });

          const payRows: PayRow[] = (Array.isArray(orderInput.payments) ? orderInput.payments : []).map((p: AnyRec) => ({
            method: String(p.method || p.paymentMethod || 'Cash'),
            amount: r2(p.amount),
            reference: p.reference,
            notes: p.notes,
          }));
          const isPostToRoom =
            orderInput.postToRoomBill === true ||
            orderInput.paymentMethod === 'Room Charge' ||
            String(orderInput.orderType || '').toLowerCase() === 'room service';
          const paidSum = isPostToRoom ? 0 : sumPayRows(payRows);
          const payStatus = isPostToRoom ? 'Unpaid' : resolvePayStatus(authPos.bill.grandTotal, paidSum);
          const balanceDue = isPostToRoom
            ? authPos.bill.grandTotal
            : Math.max(0, r2(authPos.bill.grandTotal - paidSum));

          const mergedItems = orderInput.items.map((it: AnyRec, idx: number) => {
            const ld = authPos.lineDetails[idx];
            return {
              ...it,
              itemName: ld?.itemName || it.itemName,
              unitPrice: ld?.unitPrice ?? r2(it.unitPrice ?? it.price),
              price: ld?.unitPrice ?? r2(it.price ?? it.unitPrice),
              taxRate: ld?.taxRate ?? authPos.foodGstRate,
              quantity: ld?.quantity ?? n(it.quantity, 1),
              total: r2((ld?.unitPrice ?? r2(it.unitPrice ?? it.price)) * (ld?.quantity ?? n(it.quantity, 1))),
            };
          });

          const savedOrder = stampEntityVersion(
            {
              ...orderInput,
              id: orderId,
              hotelId,
              items: mergedItems,
              subtotal: authPos.bill.subtotal,
              discount: authPos.bill.discount,
              taxAmount: authPos.bill.totalTax,
              gstAmount: authPos.bill.totalTax,
              cgst: authPos.bill.cgst,
              sgst: authPos.bill.sgst,
              grandTotal: authPos.bill.grandTotal,
              totalAmount: authPos.bill.grandTotal,
              gstRate: authPos.gstEnabled ? authPos.foodGstRate : 0,
              isWithoutGst: !authPos.gstEnabled,
              amountPaid: paidSum,
              balanceDue,
              paymentStatus: payStatus,
              paymentMethod: isPostToRoom ? 'Room Charge' : dominantMethod(payRows, String(orderInput.paymentMethod || 'Cash')),
              postToRoomBill: isPostToRoom,
              date: String(orderInput.date || getTodayIst()).slice(0, 10),
              createdAt: orderInput.createdAt || prevOrder?.createdAt || ctx.nowIso,
            },
            prevOrder,
            ctx.nowIso,
            caller.username || 'POS'
          );

          stateData.posOrders = prevOrder
            ? existingOrders.map((o) => (o && o.id === orderId ? savedOrder : o))
            : [savedOrder, ...existingOrders];

          // Reconcile room-posted stay totals cleanly when linked to a stay
          const linkStayId = String(savedOrder.bookingId || savedOrder.checkInId || savedOrder.checkinId || payload.postToBookingId || '').trim();
          let updatedBooking: AnyRec | null = null;
          let updatedCheckin: AnyRec | null = null;
          if (isPostToRoom && linkStayId) {
            const billSettings = resolveAuthoritativeBillSettings(hotel, stateData, hotelId);
            const targetBkg = existingBookings.find((b) => b && b.id === linkStayId) || null;
            const targetCi = existingCheckins.find((c) => c && (c.id === linkStayId || c.bookingId === linkStayId)) || null;
            if (targetCi || targetBkg) {
              const stayRebuilt = buildStayBill({
                booking: targetBkg,
                checkin: targetCi,
                posOrders: stateData.posOrders.filter((o: AnyRec) => o && (o.hotelId || 'hotel-1') === hotelId),
                waterBottles: Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [],
                laundryOrders: Array.isArray(stateData.laundryOrders) ? stateData.laundryOrders : [],
                rooms: Array.isArray(stateData.rooms) ? stateData.rooms : [],
                settings: billSettings,
              });
              if (targetBkg) {
                updatedBooking = stampEntityVersion(
                  {
                    ...targetBkg,
                    totalPayable: stayRebuilt.bill.grandTotal,
                    gstAmount: stayRebuilt.bill.totalTax,
                    dueAmount: stayRebuilt.bill.balance,
                  },
                  targetBkg,
                  ctx.nowIso,
                  caller.username || 'POS'
                );
                stateData.bookings = existingBookings.map((b) => (b && b.id === targetBkg.id ? updatedBooking! : b));
              }
              if (targetCi) {
                updatedCheckin = stampEntityVersion(
                  {
                    ...targetCi,
                    totalAmount: stayRebuilt.bill.grandTotal,
                    pendingAmount: stayRebuilt.bill.balance,
                  },
                  targetCi,
                  ctx.nowIso,
                  caller.username || 'POS'
                );
                stateData.checkins = existingCheckins.map((c) => (c && c.id === targetCi.id ? updatedCheckin! : c));
              }
            }
          }

          return {
            result: {
              status: 200,
              body: {
                success: true,
                stateRevision: ctx.revision,
                order: savedOrder,
                bill: authPos.bill,
                booking: updatedBooking,
                checkin: updatedCheckin,
                posOrders: (stateData.posOrders as AnyRec[]).filter((o) => o && (o.hotelId || 'hotel-1') === hotelId),
              },
            },
          };
        },
      });
      return committed.result;
    }
  );

  return exec.payload;
}

/**
 * Authoritative Multi-Order / Table FIFO POS Settlement (`POST /api/pos/orders/:id/settle` &
 * `POST /api/pos/tables/:tableId/settle`).
 */
export async function executeAuthoritativePosSettle(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    orderIds: string[];
    payments: PayRow[];
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
) {
  const { hotelId, caller, orderIds, payments } = params;
  if (!orderIds || orderIds.length === 0) {
    return { status: 400, body: { success: false, error: 'At least one POS order ID is required to settle.' } };
  }

  const exec = await withIdempotency(
    deps,
    hotelId,
    'pos_settle',
    params.idempotencyKey,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        expectedRevision: params.expectedRevision,
        changedKeys: new Set(['posOrders', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const allOrders: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const orderIdxMap = new Map(orderIds.map((id, idx) => [String(id), idx]));
          const targetOrders = allOrders
            .filter((o) => o && (o.hotelId || 'hotel-1') === hotelId && orderIds.includes(String(o.id)))
            .sort((a, b) => {
              const ta = String(a.createdAt || a.dateTime || a.date || '');
              const tb = String(b.createdAt || b.dateTime || b.date || '');
              if (ta && tb && ta !== tb) return ta.localeCompare(tb);
              return (orderIdxMap.get(String(a.id)) ?? 0) - (orderIdxMap.get(String(b.id)) ?? 0);
            });
          if (targetOrders.length === 0) {
            return {
              abortPersist: true,
              result: { status: 404, body: { success: false, error: 'Target POS orders not found.' } },
            };
          }

          const orderDues = targetOrders.map((o) => {
            const grand = r2(o.grandTotal ?? o.totalAmount);
            const already = r2(o.amountPaid || 0);
            return { id: String(o.id), due: Math.max(0, r2(grand - already)) };
          });
          const allocated = allocatePayRows(orderDues, payments || []);
          const todayIst = getTodayIst();
          const updatedIds = new Set<string>();

          stateData.posOrders = allOrders.map((o) => {
            if (!o || (o.hotelId || 'hotel-1') !== hotelId || !orderIds.includes(String(o.id))) return o;
            updatedIds.add(String(o.id));
            const newRows = allocated.byOrder[String(o.id)] || [];
            const prevRows: AnyRec[] = Array.isArray(o.payments) ? o.payments : [];
            const combinedRows = [
              ...prevRows,
              ...newRows.map((nr, i) => ({
                id: `PAY-POS-${o.id}-${Date.now()}-${i}`,
                amount: r2(nr.amount),
                method: nr.method,
                paymentMethod: nr.method,
                date: todayIst,
                reference: nr.reference,
                notes: nr.notes,
              })),
            ];
            const totalPaid = r2(combinedRows.reduce((s, r) => s + n(r.amount), 0));
            const grand = r2(o.grandTotal ?? o.totalAmount);
            const balanceDue = Math.max(0, r2(grand - totalPaid));
            const status = resolvePayStatus(grand, totalPaid);
            return stampEntityVersion(
              {
                ...o,
                payments: combinedRows,
                amountPaid: totalPaid,
                balanceDue,
                paymentStatus: status,
                paymentMethod: dominantMethod(combinedRows as any, String(o.paymentMethod || 'Cash')),
                isOpenCheck: false,
              },
              o,
              ctx.nowIso,
              caller.username || 'POS'
            );
          });

          const auditEntry = {
            id: deps.generateAuditId('AUD-POS-SET'),
            hotelId,
            timestamp: ctx.nowIso,
            dateTime: ctx.nowIso,
            action: 'POS Order Settled',
            performedBy: `${caller.username || caller.role || 'Staff'}`,
            details: `Settled POS order(s) [${Array.from(updatedIds).join(', ')}] with ₹${sumPayRows(payments || [])}. Unallocated: ₹${allocated.unallocated}.`,
          };
          stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

          return {
            result: {
              status: 200,
              body: {
                success: true,
                stateRevision: ctx.revision,
                settledOrderIds: Array.from(updatedIds),
                unallocated: allocated.unallocated,
                posOrders: (stateData.posOrders as AnyRec[]).filter((o) => o && (o.hotelId || 'hotel-1') === hotelId),
              },
            },
          };
        },
      });
      return committed.result;
    }
  );

  return exec.payload;
}

/**
 * Authoritative Checkout Finalization (`POST /api/billing/checkout/finalize`).
 * Used by both Legacy FrontDeskView & Hub CheckoutClearanceModal.
 * Computes bills cleanly on backend, allocates atomic GST/BOS invoice numbers (including -F splits),
 * updates invoices + checkins + bookings + rooms ('Dirty') + vouchers + auditLogs durably in one step.
 */
export async function executeAuthoritativeCheckoutFinalize(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
) {
  const { hotelId, caller, payload } = params;
  const bookingId = String(payload.bookingId || payload.checkinId || '').trim();
  const checkinId = String(payload.checkinId || payload.bookingId || '').trim();
  if (!bookingId && !checkinId) {
    return { status: 400, body: { success: false, error: 'bookingId or checkinId is required for checkout.' } };
  }

  const exec = await withIdempotency(
    deps,
    hotelId,
    'checkout_finalize',
    params.idempotencyKey || `${bookingId || checkinId}:finalize:${payload.splitRoomAndFood ? 'split' : 'combined'}`,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        expectedRevision: params.expectedRevision,
        changedKeys: new Set(['invoices', 'checkins', 'bookings', 'rooms', 'vouchers', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, hotelId);
          const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
          const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const invoicesList: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
          const roomsList: AnyRec[] = Array.isArray(stateData.rooms) ? stateData.rooms : [];
          const posList: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const vouchersList: AnyRec[] = Array.isArray(stateData.vouchers) ? stateData.vouchers : [];

          const hotelInvoices = invoicesList.filter((i) => i && (i.hotelId || 'hotel-1') === hotelId);
          const hotelRooms = roomsList.filter((r) => r && (r.hotelId || 'hotel-1') === hotelId);
          const hotelPos = posList.filter((o) => o && (o.hotelId || 'hotel-1') === hotelId);

          const preview = computeAuthoritativePreview({
            stateData,
            hotelId,
            payload: {
              ...payload,
              mode: 'checkout',
              bookingId,
              checkinId,
            },
          });

          const dbBooking = bookingsList.find((b) => b && (b.hotelId || 'hotel-1') === hotelId && b.id === bookingId) || null;
          const dbCheckin =
            checkinsList.find(
              (c) => c && (c.hotelId || 'hotel-1') === hotelId && (c.id === checkinId || c.bookingId === bookingId)
            ) || null;
          if (!dbBooking && !dbCheckin) {
            return {
              abortPersist: true,
              result: { status: 404, body: { success: false, error: 'Target stay record not found.' } },
            };
          }

          const bill = preview.bill;
          const todayIst = getTodayIst();
          const coTimeLabel = formatIstTimeLabel(ctx.nowIso);
          const checkOutDate = String(payload.checkOutDate || preview.folio?.checkOutDate || todayIst).slice(0, 10);
          const existingPrimaryInv = hotelInvoices.find(
            (inv) =>
              isActiveInv(inv) &&
              !inv.isSeparateInvoice &&
              (inv.bookingId === (dbBooking?.id || dbCheckin?.id) || inv.checkInId === (dbCheckin?.id || dbBooking?.id))
          );

          const isSplitFoodCheckout = Boolean(payload.splitRoomAndFood && bill.legacy.foodCharges > 0);
          const numberingSettings = normalizeInvoiceNumberingSettings(hotel);
          const stayIds = [dbBooking?.id, dbCheckin?.id, dbCheckin?.bookingId].filter(Boolean).map(String);
          const settledFood = getSettledFoodInvoiceSummaryForStay(hotelInvoices, stayIds);
          const isRoomOnlyPostFood = Boolean(settledFood.hasSettledFoodInvoice && bill.legacy.foodCharges <= 0);

          const guestName = String(payload.guestName || dbCheckin?.guestName || dbBooking?.guestName || 'Guest');
          const guestMobile = String(payload.guestMobile || dbCheckin?.mobile || dbBooking?.mobile || '');
          const roomNums = preview.folio?.roomNumbers?.length
            ? preview.folio.roomNumbers
            : normRoomList(dbCheckin?.roomNumber || dbBooking?.roomNumber);

          const buildAndAllocate = async (
            targetBill: typeof bill,
            invOpts: {
              id: string;
              existingInv?: AnyRec | null;
              isSeparateInvoice: boolean;
              parentInvoiceId?: string;
              invoiceScope: any;
              suffix?: string;
              extra?: AnyRec;
            }
          ) => {
            let invNumber = invOpts.existingInv?.invoiceNumber || '';
            const series: InvoiceNumberSeries = !targetBill.isGstInvoice ? 'NON_GST' : 'GST';
            if (!invNumber || String(invNumber).startsWith('FOLIO/') || invOpts.isSeparateInvoice) {
              const legalCheck = resolveLegalInvoiceSeries({
                gstEnabled: targetBill.isGstInvoice,
                isWithoutGst: !targetBill.isGstInvoice,
                taxableAmount: targetBill.taxableAmount,
                totalTax: targetBill.totalTax,
                hotelGstNumber: hotel?.gstNumber,
                hotelIsGstEnabled: hotel?.isGstEnabled !== false && preview.resolvedSettings.roomGstRate > 0,
                exemptionReason: payload.exemptionReason,
                isExemptTransaction: targetBill.subtotal <= 0 || preview.isNc,
              });
              const alloc = await deps.allocateInvoiceNumber(deps.db, {
                hotelId,
                series: legalCheck.series,
                settings: numberingSettings,
                existingInvoices: hotelInvoices as any,
                invoiceId: invOpts.id,
                bookingId: dbBooking?.id || dbCheckin?.id || null,
                suffix: invOpts.suffix,
                exemptionReason: payload.exemptionReason,
                allocatedBy: caller.username || caller.role || 'Front Desk',
              });
              invNumber = alloc.invoiceNumber;
            }
            const rec = buildInvoiceRecord({
              id: invOpts.id,
              invoiceNumber: invNumber,
              hotelId,
              bookingId: dbBooking?.id || dbCheckin?.id || checkinId,
              checkInId: dbCheckin?.id || checkinId,
              guestName,
              guestMobile,
              guestAddress: String(dbCheckin?.address || dbBooking?.address || ''),
              companyName: String(dbCheckin?.companyName || dbBooking?.companyName || ''),
              guestGstNumber: String(dbCheckin?.gstNumber || dbBooking?.gstNumber || ''),
              roomNumbers: roomNums,
              checkInDate: String(preview.folio?.checkInDate || dbCheckin?.checkInDate || dbBooking?.checkInDate || todayIst).slice(0, 10),
              checkOutDate,
              nights: preview.folio?.nights || 1,
              bill: targetBill,
              paymentMethod: deriveMethodSummary(targetBill.paymentItems),
              isSeparateInvoice: invOpts.isSeparateInvoice,
              parentInvoiceId: invOpts.parentInvoiceId,
              invoiceScope: invOpts.invoiceScope,
              dateCreated: invOpts.existingInv?.dateCreated || todayIst,
              invoiceStatus: 'Finalized',
              extra: {
                isFinalInvoice: true,
                checkedOutDateTime: ctx.nowIso,
                ...(coTimeLabel ? { departureTime: coTimeLabel, checkOutTime: coTimeLabel } : {}),
                ...(invOpts.extra || {}),
              },
            });
            return stampEntityVersion(rec, invOpts.existingInv, ctx.nowIso, caller.username || 'Front Desk');
          };

          const createdInvoices: AnyRec[] = [];
          let mainInvoice: AnyRec;
          let foodInvoice: AnyRec | null = null;

          if (isSplitFoodCheckout) {
            const rawCharges: BillCharge[] = preview.folio?.charges || [];
            const nonFoodCharges = rawCharges.filter((c) => c.kind !== 'food');
            const foodCharges = rawCharges.filter((c) => c.kind === 'food');
            const roomBillPrePay = calculateBill({
              charges: nonFoodCharges,
              payments: [],
              discount: bill.discount,
              gstEnabled: bill.isGstInvoice,
              settings: preview.resolvedSettings,
            });
            const priorPaid = bill.receipts;
            const priorForRoom = Math.min(priorPaid, roomBillPrePay.grandTotal);
            const priorForFood = Math.max(0, r2(priorPaid - priorForRoom));
            const explicitSplitRoom: AnyRec[] | null = Array.isArray(payload.splitRoomPayments) ? payload.splitRoomPayments : null;
            const explicitSplitFood: AnyRec[] | null = Array.isArray(payload.splitFoodPayments) ? payload.splitFoodPayments : null;
            const roomPays: BillPayment[] = explicitSplitRoom && explicitSplitRoom.length > 0
              ? explicitSplitRoom.map((p: AnyRec, idx: number) => ({
                  id: String(p.id || `pay-room-${Date.now()}-${idx}`),
                  amount: r2(p.amount),
                  method: String(p.method || p.paymentMethod || 'Cash'),
                  date: String(p.date || checkOutDate).slice(0, 10),
                  reference: p.reference || p.referenceNo,
                  note: p.note || p.notes || 'Room Bill Settlement',
                }))
              : priorForRoom > 0
              ? [{ id: `pay-room-${Date.now()}`, amount: priorForRoom, method: deriveMethodSummary(bill.paymentItems), date: todayIst, note: 'Room Bill Settlement' }]
              : [];
            const foodPays: BillPayment[] = explicitSplitFood && explicitSplitFood.length > 0
              ? explicitSplitFood.map((p: AnyRec, idx: number) => ({
                  id: String(p.id || `pay-food-${Date.now()}-${idx}`),
                  amount: r2(p.amount),
                  method: String(p.method || p.paymentMethod || 'Cash'),
                  date: String(p.date || checkOutDate).slice(0, 10),
                  reference: p.reference || p.referenceNo,
                  note: p.note || p.notes || 'Food Bill Settlement',
                }))
              : priorForFood > 0
              ? [{ id: `pay-food-${Date.now()}`, amount: priorForFood, method: deriveMethodSummary(bill.paymentItems), date: todayIst, note: 'Food Bill Settlement' }]
              : [];

            const roomFinalBill = calculateBill({
              charges: nonFoodCharges,
              payments: roomPays,
              discount: bill.discount,
              gstEnabled: bill.isGstInvoice,
              settings: preview.resolvedSettings,
            });
            const foodGstActive =
              payload.foodGstEnabled !== undefined
                ? Boolean(payload.foodGstEnabled)
                : preview.resolvedSettings.foodGstRate > 0;
            const baseHotelSettings = resolveAuthoritativeBillSettings(hotel, stateData, hotelId);
            const resolvedSplitFoodRate = foodGstActive
              ? preview.resolvedSettings.foodGstRate > 0
                ? preview.resolvedSettings.foodGstRate
                : baseHotelSettings.foodGstRate > 0
                ? baseHotelSettings.foodGstRate
                : 5
              : 0;
            const foodSettings = {
              ...preview.resolvedSettings,
              foodGstRate: resolvedSplitFoodRate,
              roomGstRate: resolvedSplitFoodRate,
              taxOnAncillary: foodGstActive,
              roomRateIncludesGst: false,
            };
            const foodFinalBill = calculateBill({
              charges: foodCharges,
              payments: foodPays,
              discount: 0,
              gstEnabled: foodGstActive,
              settings: foodSettings,
            });

            const roomInvId = existingPrimaryInv?.id || `INV-STAY-${dbCheckin?.id || dbBooking?.id}`;
            mainInvoice = await buildAndAllocate(roomFinalBill, {
              id: roomInvId,
              existingInv: existingPrimaryInv,
              isSeparateInvoice: false,
              invoiceScope: 'room_only',
              extra: { isFoodRoomSplitSettled: true },
            });
            const foodInvId = `INV-FOOD-${dbCheckin?.id || dbBooking?.id}-${Date.now()}`;
            foodInvoice = await buildAndAllocate(foodFinalBill, {
              id: foodInvId,
              isSeparateInvoice: true,
              parentInvoiceId: roomInvId,
              invoiceScope: 'Only Other Services',
              suffix: '-F',
              extra: { isFoodRoomSplitSettled: true, invoiceScope: 'food_only' },
            });
            createdInvoices.push(mainInvoice, foodInvoice);
          } else {
            const invId = existingPrimaryInv?.id || `INV-STAY-${dbCheckin?.id || dbBooking?.id}`;
            mainInvoice = await buildAndAllocate(bill, {
              id: invId,
              existingInv: existingPrimaryInv,
              isSeparateInvoice: false,
              invoiceScope: isRoomOnlyPostFood
                ? 'room_only'
                : bill.legacy.foodCharges > 0 || bill.legacy.otherCharges > 0
                ? 'Booking + Other Services'
                : 'Only Booking',
              extra: { isFoodRoomSplitSettled: isRoomOnlyPostFood },
            });
            createdInvoices.push(mainInvoice);
          }

          const createdIds = new Set(createdInvoices.map((i) => String(i.id)));
          const prevOtherAndSuperseded = invoicesList.filter(
            (inv) =>
              inv &&
              !createdIds.has(String(inv.id)) &&
              !(
                (inv.hotelId || 'hotel-1') === hotelId &&
                isActiveInv(inv) &&
                !inv.isSeparateInvoice &&
                (inv.bookingId === (dbBooking?.id || dbCheckin?.id) || inv.checkInId === (dbCheckin?.id || dbBooking?.id))
              )
          );
          stateData.invoices = deduplicateInvoicesByBooking([...(createdInvoices as any), ...(prevOtherAndSuperseded as any)]);

          const formattedPays = bill.paymentItems.map((p) => ({
            id: p.id,
            amount: p.amount,
            paymentMethod: p.method,
            paymentType: String(p.note || '').toLowerCase().includes('advance') ? 'Advance Deposit' : 'Settle Balance',
            dateTime: p.date || checkOutDate,
            date: p.date || checkOutDate,
            referenceNo: p.reference,
            notes: p.note,
          }));
          const cashSum = r2(formattedPays.filter((p) => String(p.paymentMethod).toLowerCase() === 'cash').reduce((s, p) => s + n(p.amount), 0));
          const onlineSum = r2(formattedPays.filter((p) => String(p.paymentMethod).toLowerCase() !== 'cash').reduce((s, p) => s + n(p.amount), 0));

          let updatedCheckin: AnyRec | null = null;
          if (dbCheckin) {
            const undoSnap = {
              takenAt: ctx.nowIso,
              guest: {
                checkOutDate: dbCheckin.checkOutDate,
                payments: Array.isArray(dbCheckin.payments) ? dbCheckin.payments.map((p: AnyRec) => ({ ...p })) : undefined,
                extraCharges: Array.isArray(dbCheckin.extraCharges) ? dbCheckin.extraCharges.map((e: AnyRec) => ({ ...e })) : undefined,
                cashAmountPaid: Number(dbCheckin.cashAmountPaid || 0),
                onlineAmountPaid: Number(dbCheckin.onlineAmountPaid || 0),
                advanceAmount: Number(dbCheckin.advanceAmount || 0),
                totalAmount: dbCheckin.totalAmount,
                gstAmount: dbCheckin.gstAmount,
                discount: dbCheckin.discount,
                pendingAmount: dbCheckin.pendingAmount,
              },
              rooms: roomsList
                .filter((r) => r && (r.hotelId || 'hotel-1') === hotelId && roomNums.includes(String(r.number).trim()))
                .map((r) => ({ number: r.number, status: r.status, cleaningStatus: r.cleaningStatus })),
              booking: dbBooking
                ? {
                    id: dbBooking.id,
                    checkOutDate: dbBooking.checkOutDate,
                    isCheckedIn: dbBooking.isCheckedIn,
                    isCompleted: dbBooking.isCompleted,
                    status: dbBooking.status,
                    payments: Array.isArray(dbBooking.payments) ? dbBooking.payments.map((p: AnyRec) => ({ ...p })) : undefined,
                    amountPaid: dbBooking.amountPaid,
                    dueAmount: dbBooking.dueAmount,
                    paymentStatus: dbBooking.paymentStatus,
                    totalAmount: dbBooking.totalAmount,
                  }
                : null,
              hadInvoice: Boolean(existingPrimaryInv),
              invoice: existingPrimaryInv || null,
              finalInvoiceId: mainInvoice.id,
            };
            const mergedExtraCharges = [
              ...(Array.isArray(dbCheckin.extraCharges) ? dbCheckin.extraCharges : []),
              ...(Array.isArray(payload.additionalCharges)
                ? payload.additionalCharges.filter(
                    (ac: AnyRec) =>
                      ac && !(Array.isArray(dbCheckin.extraCharges) && dbCheckin.extraCharges.some((ex: AnyRec) => ex && ex.id === ac.id))
                  )
                : []),
            ];
            updatedCheckin = stampEntityVersion(
              {
                ...dbCheckin,
                guestName,
                mobile: guestMobile,
                checkOutDate,
                nights: preview.folio?.nights || 1,
                discount: bill.discount,
                discountAmount: bill.discount,
                gstRate: mainInvoice.gstRate,
                gstAmount: bill.totalTax,
                isWithoutGst: mainInvoice.isWithoutGst,
                roomRateIncludesGst: preview.gstMode === 'including_gst',
                extraCharges: mergedExtraCharges,
                totalAmount: bill.grandTotal,
                pendingAmount: bill.balance,
                cashAmountPaid: cashSum,
                onlineAmountPaid: onlineSum,
                payments: formattedPays,
                paymentMethod: deriveMethodSummary(bill.paymentItems),
                status: 'Checked Out',
                isCheckedIn: false,
                isCheckedOut: true,
                checkedOutDateTime: ctx.nowIso,
                checkedOutBy: caller.username || caller.role || 'Front Desk',
                checkoutUndoSnapshot: undoSnap,
                checkoutUndoneAt: undefined,
                checkoutUndoneBy: undefined,
              },
              dbCheckin,
              ctx.nowIso,
              caller.username || 'Front Desk'
            );
            stateData.checkins = checkinsList.map((c) => (c && c.id === dbCheckin.id ? updatedCheckin! : c));
          }

          let updatedBooking: AnyRec | null = null;
          if (dbBooking) {
            const mergedOtherServices = Array.isArray(payload.addedServices)
              ? [
                  ...(Array.isArray(dbBooking.otherServices) ? dbBooking.otherServices : []),
                  ...payload.addedServices.filter(
                    (s: AnyRec) =>
                      s && !(Array.isArray(dbBooking.otherServices) && dbBooking.otherServices.some((es: AnyRec) => es && es.id === s.id))
                  ),
                ]
              : dbBooking.otherServices;
            updatedBooking = stampEntityVersion(
              {
                ...dbBooking,
                guestName,
                mobile: guestMobile,
                checkOutDate,
                nights: preview.folio?.nights || 1,
                discount: bill.discount,
                discountAmount: bill.discount,
                otherServices: mergedOtherServices,
                bookingAmount: bill.netSubtotal,
                totalPayable: bill.grandTotal,
                gstRate: mainInvoice.gstRate,
                gstAmount: bill.totalTax,
                isWithoutGst: mainInvoice.isWithoutGst,
                gstInvoice: !mainInvoice.isWithoutGst,
                roomRateIncludesGst: preview.gstMode === 'including_gst',
                amountPaid: bill.receipts,
                dueAmount: bill.balance,
                payments: formattedPays,
                status: 'CheckedOut',
                isCheckedIn: false,
                isCompleted: true,
                isCheckedOut: true,
                paymentStatus: bill.balance <= 0 && bill.grandTotal > 0 ? 'Paid' : bill.receipts > 0 ? 'Partially Paid' : 'Unpaid',
              },
              dbBooking,
              ctx.nowIso,
              caller.username || 'Front Desk'
            );
            stateData.bookings = bookingsList.map((b) => (b && b.id === dbBooking.id ? updatedBooking! : b));
          }

          if (Array.isArray(payload.vouchers) && payload.vouchers.length > 0) {
            const vIds = new Set(payload.vouchers.map((v: AnyRec) => String(v?.id || '')));
            stateData.vouchers = [
              ...payload.vouchers.map((v: AnyRec) => ({ ...v, hotelId })),
              ...vouchersList.filter((v) => v && !vIds.has(String(v.id))),
            ];
          }

          const dirtyStatus = hotel?.autoMarkDirtyOnCheckout !== false ? 'Dirty' : 'Available';
          if (roomNums.length > 0) {
            stateData.rooms = roomsList.map((r) =>
              r && (r.hotelId || 'hotel-1') === hotelId && roomNums.includes(String(r.number).trim())
                ? { ...r, status: dirtyStatus, cleaningStatus: dirtyStatus === 'Dirty' ? 'Dirty' : r.cleaningStatus }
                : r
            );
          }

          const auditEntry = {
            id: deps.generateAuditId('AUD-CO'),
            hotelId,
            timestamp: ctx.nowIso,
            dateTime: ctx.nowIso,
            action: 'Checkout Finalized (Authoritative)',
            performedBy: `${caller.username || caller.role || 'Staff'} (${caller.role || 'Staff'})`,
            details: `Checked out ${guestName} (Room ${roomNums.join(', ')}). Invoice #${mainInvoice.invoiceNumber}${foodInvoice ? ` + #${foodInvoice.invoiceNumber}` : ''}, Total: ₹${bill.grandTotal}, Paid: ₹${bill.receipts}, Balance: ₹${bill.balance}.`,
          };
          stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

          return {
            result: {
              status: 200,
              body: {
                success: true,
                stateRevision: ctx.revision,
                bill,
                invoice: mainInvoice,
                foodInvoice,
                checkin: updatedCheckin,
                booking: updatedBooking,
                invoices: (stateData.invoices as AnyRec[]).filter((i) => i && (i.hotelId || 'hotel-1') === hotelId),
                checkins: (stateData.checkins as AnyRec[]).filter((c) => c && (c.hotelId || 'hotel-1') === hotelId),
                bookings: (stateData.bookings as AnyRec[]).filter((b) => b && (b.hotelId || 'hotel-1') === hotelId),
                rooms: (stateData.rooms as AnyRec[]).filter((r) => r && (r.hotelId || 'hotel-1') === hotelId),
                vouchers: (Array.isArray(stateData.vouchers) ? stateData.vouchers : []).filter((v: AnyRec) => v && (v.hotelId || 'hotel-1') === hotelId),
                auditLogs: (stateData.auditLogs as AnyRec[]).filter((a) => a && (a.hotelId || 'hotel-1') === hotelId),
              },
            },
          };
        },
      });
      return committed.result;
    }
  );

  return exec.payload;
}
