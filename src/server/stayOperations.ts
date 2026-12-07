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
import {
  buildStayBill,
  buildInvoiceRecord,
  isActiveInvoice,
  isProvisionalFolioInvoice,
  isSeparateFoodOnlyInvoiceRecord,
  reconcileScopedStayInvoice,
  InvoiceScopeType,
  ROOM_ONLY_CHARGE_KINDS,
} from '../utils/stayBilling';
import { stayNights } from '../utils/folioCollector';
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
import { buildLedgerDocsFromStayPayments, upsertPaymentLedgerEntries } from './paymentLedger';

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
  syncDomains: (
    data: Record<string, any>,
    keys: Set<string>,
    previous?: Record<string, any>
  ) => Promise<void>;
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

/** Returns only hotel-scoped records that were added or modified in this mutation (keeps HTTP responses ~3 KB vs 3 MB). */
function diffChangedHotelItems(
  prevList: AnyRec[],
  nextList: AnyRec[],
  hotelId: string
): AnyRec[] {
  const prevById = new Map<string, AnyRec>();
  for (const item of prevList || []) {
    if (item?.id && (item.hotelId || 'hotel-1') === hotelId) {
      prevById.set(String(item.id), item);
    }
  }
  const out: AnyRec[] = [];
  for (const item of nextList || []) {
    if (!item?.id || (item.hotelId || 'hotel-1') !== hotelId) continue;
    const prev = prevById.get(String(item.id));
    if (!prev || prev !== item) {
      out.push(item);
    }
  }
  return out;
}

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
    const resStatus = Number((result as any)?.status ?? 200);
    if (claim?.recordId) {
      if (resStatus >= 200 && resStatus < 300) {
        await completeIdempotencyKey({
          db: deps.db,
          rawDb: deps.rawDb,
          recordId: claim.recordId,
          response: result,
          isSandbox: deps.isSandbox,
        });
      } else {
        await releaseIdempotencyKey({
          db: deps.db,
          rawDb: deps.rawDb,
          recordId: claim.recordId,
          isSandbox: deps.isSandbox,
        });
      }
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

          const waterBefore: AnyRec[] = Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [];
          const inventoryBefore: AnyRec[] = Array.isArray(stateData.inventoryProducts) ? stateData.inventoryProducts : [];
          const movementBefore: AnyRec[] = Array.isArray(stateData.inventoryStockMovements) ? stateData.inventoryStockMovements : [];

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
              } else {
                // Provisional check-in proforma must NOT consume official GST/BOS invoice numbers before finalization
                invRec = {
                  ...invRec,
                  invoiceNumber: `FOLIO/${updatedBooking?.id || checkinRecord.id}`,
                  invoiceStatus: 'Generated',
                  isFinalInvoice: false,
                };
              }
              generatedInvoice = stampEntityVersion(invRec, null, ctx.nowIso, caller.username || 'Front Desk');
              // Dedupe only against this stay's own invoices. Legacy duplicates of OTHER bookings are left alone so
              // the common case stays a pure prepend (tiny $push to Atlas instead of re-uploading every invoice).
              const genStayKey = String((generatedInvoice as any).bookingId || (generatedInvoice as any).checkInId || '');
              const genHotelKey = String((generatedInvoice as any).hotelId || hotelId);
              const isSameStay = (inv: any) =>
                Boolean(genStayKey) &&
                inv &&
                String(inv.hotelId || 'hotel-1') === genHotelKey &&
                String(inv.bookingId || inv.checkInId || '') === genStayKey;
              const sameStayInvoices = invoicesList.filter(isSameStay);
              stateData.invoices =
                sameStayInvoices.length === 0
                  ? [generatedInvoice, ...invoicesList]
                  : [
                      ...deduplicateInvoicesByBooking([generatedInvoice as any, ...(sameStayInvoices as any)]),
                      ...invoicesList.filter((inv) => !isSameStay(inv)),
                    ];
            }
          }

          const stayKeyForLedger = String(updatedBooking?.id || checkinRecord.id);
          const ledgerDocs = buildLedgerDocsFromStayPayments({
            hotelId,
            stayKey: stayKeyForLedger,
            bookingId: updatedBooking?.id,
            checkinId: checkinRecord.id,
            defaultEntryType: 'advance',
            recordedBy: caller.username || caller.role || 'Front Desk',
            nowIso: ctx.nowIso,
            payments: nextPayments,
          });
          await upsertPaymentLedgerEntries(deps.db, ledgerDocs);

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

          const changedForHotel = (before: AnyRec[], after: AnyRec[]) => {
            const prevById = new Map<string, AnyRec>();
            for (const item of before || []) {
              if (item?.id != null) prevById.set(String(item.id), item);
            }
            return (after || []).filter((item) => {
              if (!item?.id || (item.hotelId || 'hotel-1') !== hotelId) return false;
              const prev = prevById.get(String(item.id));
              if (!prev) return true;
              return (
                prev.updatedAt !== item.updatedAt ||
                prev._version !== item._version ||
                prev.status !== item.status ||
                prev.currentGuest !== item.currentGuest ||
                prev.currentStock !== item.currentStock ||
                prev.pendingAmount !== item.pendingAmount ||
                prev.invoiceNumber !== item.invoiceNumber
              );
            });
          };

          return {
            result: {
              status: 200,
              body: {
                success: true,
                mergeMode: 'upsert',
                stateRevision: ctx.revision,
                bill,
                checkin: checkinRecord,
                booking: updatedBooking,
                invoice: generatedInvoice,
                checkins: changedForHotel(checkinsList, stateData.checkins as AnyRec[]),
                bookings: changedForHotel(bookingsList, stateData.bookings as AnyRec[]),
                rooms: changedForHotel(roomsList, stateData.rooms as AnyRec[]),
                invoices: changedForHotel(invoicesList, stateData.invoices as AnyRec[]),
                waterBottles: changedForHotel(waterBefore, (stateData.waterBottles as AnyRec[]) || []),
                inventoryProducts: changedForHotel(inventoryBefore, (stateData.inventoryProducts as AnyRec[]) || []),
                inventoryStockMovements: changedForHotel(movementBefore, (stateData.inventoryStockMovements as AnyRec[]) || []),
                auditLogs: [auditEntry],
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
        changedKeys: new Set(['posOrders', 'bookings', 'checkins', 'invoices', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, hotelId);
          const existingOrders: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const existingBookings: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
          const existingCheckins: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const existingInvoices: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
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

          // Reconcile room-posted stay totals (and any provisional non-finalized FOLIO/... invoice) cleanly when linked to a stay
          let linkStayId = String(savedOrder.bookingId || savedOrder.checkInId || savedOrder.checkinId || payload.postToBookingId || '').trim();
          let targetCi = linkStayId
            ? existingCheckins.find((c) => c && (c.id === linkStayId || c.bookingId === linkStayId)) || null
            : null;
          if (isPostToRoom && !targetCi && savedOrder.roomNumber) {
            const normRoom = String(savedOrder.roomNumber).trim();
            targetCi =
              existingCheckins.find(
                (c) =>
                  c &&
                  String(c.hotelId || 'hotel-1') === hotelId &&
                  !c.checkedOutDateTime &&
                  (String(c.roomNumber || '').trim() === normRoom ||
                    (Array.isArray(c.bookedRooms) && c.bookedRooms.some((br: AnyRec) => String(br?.roomNumber || '').trim() === normRoom)))
              ) || null;
            if (targetCi) {
              linkStayId = String(targetCi.bookingId || targetCi.id);
              savedOrder.bookingId = linkStayId;
              savedOrder.checkInId = targetCi.id;
              stateData.posOrders = stateData.posOrders.map((o: AnyRec) => (o && o.id === orderId ? savedOrder : o));
            }
          }
          let updatedBooking: AnyRec | null = null;
          let updatedCheckin: AnyRec | null = null;
          let updatedProvisionalInvoice: AnyRec | null = null;
          if (isPostToRoom && linkStayId) {
            const billSettings = resolveAuthoritativeBillSettings(hotel, stateData, hotelId);
            const targetBkg = existingBookings.find((b) => b && b.id === linkStayId) || null;
            if (!targetCi) {
              targetCi = existingCheckins.find((c) => c && (c.id === linkStayId || c.bookingId === linkStayId)) || null;
            }
            if (targetCi || targetBkg) {
              const hotelInvoices = existingInvoices.filter((i) => i && String(i.hotelId || 'hotel-1') === hotelId);
              const stayRefIds = [targetBkg?.id, targetCi?.id, targetCi?.bookingId, linkStayId].filter(Boolean).map(String);
              const settledFood = getSettledFoodInvoiceSummaryForStay(hotelInvoices, stayRefIds);
              const stayRebuilt = buildStayBill({
                booking: targetBkg,
                checkin: targetCi,
                posOrders: stateData.posOrders.filter((o: AnyRec) => o && (o.hotelId || 'hotel-1') === hotelId),
                waterBottles: Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [],
                laundryOrders: Array.isArray(stateData.laundryOrders) ? stateData.laundryOrders : [],
                rooms: Array.isArray(stateData.rooms) ? stateData.rooms : [],
                settings: billSettings,
                ...(settledFood.hasSettledFoodInvoice
                  ? {
                      excludeFoodOrderNumbers: settledFood.billedPosOrderNumbers,
                      excludeAllPriorFood: settledFood.billedPosOrderNumbers.length === 0,
                      excludeFoodSettlementPayments: true,
                      excludePaymentIds: settledFood.settledFoodPaymentIds,
                    }
                  : {}),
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

              // Keep any active, non-finalized provisional FOLIO/... invoice in sync with the updated live stay bill
              // (NEVER mutate finalized legal invoices!).
              const stayIdSet = new Set(stayRefIds);
              const provisionalInv = existingInvoices.find(
                (inv) =>
                  inv &&
                  String(inv.hotelId || 'hotel-1') === hotelId &&
                  isActiveInvoice(inv) &&
                  isProvisionalFolioInvoice(inv) &&
                  !isSeparateFoodOnlyInvoiceRecord(inv) &&
                  (stayIdSet.has(String(inv.bookingId || '')) || stayIdSet.has(String(inv.checkInId || '')))
              );
              if (provisionalInv) {
                const roomNums =
                  stayRebuilt.folio.roomNumbers.length > 0
                    ? stayRebuilt.folio.roomNumbers
                    : Array.isArray(provisionalInv.roomNumbers) && provisionalInv.roomNumbers.length > 0
                    ? provisionalInv.roomNumbers
                    : [String(provisionalInv.roomNumber || targetCi?.roomNumber || targetBkg?.roomNumber || '')].filter(Boolean);
                const rebuiltInv = buildInvoiceRecord({
                  id: String(provisionalInv.id),
                  invoiceNumber: String(provisionalInv.invoiceNumber),
                  hotelId,
                  bookingId: String(provisionalInv.bookingId || targetBkg?.id || targetCi?.id || linkStayId),
                  checkInId: String(provisionalInv.checkInId || targetCi?.id || linkStayId),
                  guestName: String(provisionalInv.guestName || targetCi?.guestName || targetBkg?.guestName || 'Guest'),
                  guestMobile: String(provisionalInv.guestMobile || provisionalInv.mobile || targetCi?.mobile || targetBkg?.mobile || ''),
                  guestAddress: String(provisionalInv.guestAddress || targetCi?.address || targetBkg?.address || ''),
                  companyName: provisionalInv.companyName || targetCi?.companyName || targetBkg?.companyName,
                  guestGstNumber: provisionalInv.guestGstNumber || provisionalInv.gstNumber || targetCi?.gstNumber || targetBkg?.gstNumber,
                  roomNumbers: roomNums,
                  checkInDate: stayRebuilt.folio.checkInDate || String(provisionalInv.checkInDate || targetCi?.checkInDate || ''),
                  checkOutDate: stayRebuilt.folio.checkOutDate || String(provisionalInv.checkOutDate || targetCi?.checkOutDate || ''),
                  nights: stayRebuilt.folio.nights,
                  bill: stayRebuilt.bill,
                  paymentMethod: String(provisionalInv.paymentMethod || targetCi?.paymentMethod || targetBkg?.paymentMethod || 'Cash'),
                  invoiceScope: 'Booking + Other Services',
                  dateCreated: String(provisionalInv.dateCreated || provisionalInv.date || getTodayIst()),
                  invoiceStatus: 'Generated',
                  extra: {
                    isFinalInvoice: false,
                    grcNumber: provisionalInv.grcNumber || targetCi?.grcNumber || targetBkg?.grcNumber,
                    ...(Array.isArray(provisionalInv.paymentHistory) && provisionalInv.paymentHistory.length > 0
                      ? { paymentHistory: provisionalInv.paymentHistory }
                      : {}),
                  },
                });
                updatedProvisionalInvoice = stampEntityVersion(
                  rebuiltInv,
                  provisionalInv,
                  ctx.nowIso,
                  caller.username || 'POS'
                );
                stateData.invoices = existingInvoices.map((inv) =>
                  inv && String(inv.id) === String(provisionalInv.id) ? updatedProvisionalInvoice! : inv
                );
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
                invoice: updatedProvisionalInvoice,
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

          for (const ordId of updatedIds) {
            const ord = (stateData.posOrders as AnyRec[]).find((x) => x && String(x.id) === ordId);
            if (ord && Array.isArray(ord.payments)) {
              const posLedger = buildLedgerDocsFromStayPayments({
                hotelId,
                stayKey: String(ord.bookingId || ord.id),
                bookingId: ord.bookingId,
                posOrderId: ord.id,
                defaultEntryType: 'pos_settlement',
                recordedBy: caller.username || caller.role || 'POS',
                nowIso: ctx.nowIso,
                payments: ord.payments,
              });
              await upsertPaymentLedgerEntries(deps.db, posLedger);
            }
          }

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

          const supersededPairs: Array<{ oldInv: AnyRec; newInv: AnyRec }> = [];
          const allocatedSoFar: AnyRec[] = [];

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
            const existing = invOpts.existingInv || null;
            let invNumber = existing?.invoiceNumber || '';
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
            const existingIsFinalized = Boolean(
              existing &&
                invNumber &&
                !String(invNumber).startsWith('FOLIO/') &&
                (existing.isFinalInvoice === true || existing.invoiceStatus === 'Finalized')
            );
            const existingSeries: InvoiceNumberSeries | null = existing
              ? existing.invoiceSeries === 'NON_GST' || existing.isWithoutGst
                ? 'NON_GST'
                : 'GST'
              : null;
            const seriesChanged = Boolean(existingSeries && existingSeries !== legalCheck.series);
            const totalsChanged = Boolean(
              existing &&
                (Math.abs(n(existing.totalAmount ?? existing.finalAmount) - targetBill.grandTotal) > 0.01 ||
                  Math.abs(n(existing.taxAmount ?? existing.gst) - targetBill.totalTax) > 0.01)
            );
            const mustIssueFreshRevision =
              !invNumber ||
              !existingIsFinalized ||
              seriesChanged ||
              String(invNumber).startsWith('FOLIO/') ||
              invOpts.isSeparateInvoice ||
              (existingIsFinalized && totalsChanged);

            const finalInvId =
              existingIsFinalized && mustIssueFreshRevision && !invOpts.isSeparateInvoice
                ? `INV-CO-${dbCheckin?.id || dbBooking?.id}-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`
                : invOpts.id;

            let allocMeta: { financialYear?: string; series?: InvoiceNumberSeries } = {};
            if (mustIssueFreshRevision) {
              const alloc = await deps.allocateInvoiceNumber(deps.db, {
                hotelId,
                series: legalCheck.series,
                settings: numberingSettings,
                existingInvoices: [...allocatedSoFar, ...hotelInvoices] as any,
                invoiceId: finalInvId,
                bookingId: dbBooking?.id || dbCheckin?.id || null,
                suffix: invOpts.suffix,
                exemptionReason: payload.exemptionReason,
                allocatedBy: caller.username || caller.role || 'Front Desk',
              });
              invNumber = alloc.invoiceNumber;
              allocMeta = { financialYear: alloc.financialYear, series: alloc.series };
            }

            const rec = buildInvoiceRecord({
              id: finalInvId,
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
              dateCreated:
                String(payload.invoiceDate || '').slice(0, 10) ||
                (existingIsFinalized ? existing?.dateCreated : '') ||
                (checkOutDate && checkOutDate < todayIst
                  ? checkOutDate
                  : existing?.dateCreated || todayIst),
              invoiceStatus: 'Finalized',
              extra: {
                isFinalInvoice: true,
                checkedOutDateTime: ctx.nowIso,
                ...(allocMeta.financialYear ? { financialYear: allocMeta.financialYear } : {}),
                ...(allocMeta.series ? { invoiceSeries: allocMeta.series } : {}),
                ...(existingIsFinalized && mustIssueFreshRevision && existing?.invoiceNumber
                  ? {
                      revisedFromInvoiceNumber: existing.invoiceNumber,
                      revisedFromInvoiceId: existing.id,
                      revisedAt: ctx.nowIso,
                    }
                  : {}),
                ...(coTimeLabel ? { departureTime: coTimeLabel, checkOutTime: coTimeLabel } : {}),
                ...(invOpts.extra || {}),
              },
            });
            const stamped = stampEntityVersion(rec, existing && !mustIssueFreshRevision ? existing : null, ctx.nowIso, caller.username || 'Front Desk');
            allocatedSoFar.unshift(stamped);
            if (existingIsFinalized && mustIssueFreshRevision && existing && finalInvId !== existing.id) {
              supersededPairs.push({ oldInv: existing, newInv: stamped });
            }
            return stamped;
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
            const mappedExplicitRoom: BillPayment[] =
              explicitSplitRoom && explicitSplitRoom.length > 0
                ? explicitSplitRoom
                    .filter((p: AnyRec) => p && r2(p.amount) > 0)
                    .map((p: AnyRec, idx: number) => ({
                      id: String(p.id || `pay-room-${Date.now()}-${idx}`),
                      amount: r2(p.amount),
                      method: String(p.method || p.paymentMethod || 'Cash'),
                      date: String(p.date || checkOutDate).slice(0, 10),
                      reference: p.reference || p.referenceNo,
                      note: p.note || p.notes || 'Room Bill Settlement',
                    }))
                : [];
            const mappedExplicitFood: BillPayment[] =
              explicitSplitFood && explicitSplitFood.length > 0
                ? explicitSplitFood
                    .filter((p: AnyRec) => p && r2(p.amount) > 0)
                    .map((p: AnyRec, idx: number) => ({
                      id: String(p.id || `pay-food-${Date.now()}-${idx}`),
                      amount: r2(p.amount),
                      method: String(p.method || p.paymentMethod || 'Cash'),
                      date: String(p.date || checkOutDate).slice(0, 10),
                      reference: p.reference || p.referenceNo,
                      note: p.note || p.notes || 'Food Bill Settlement',
                    }))
                : [];
            const hasExplicitAdditionalPays =
              Array.isArray(payload.additionalPayments) && payload.additionalPayments.length > 0;
            const explicitRoomIds = new Set(mappedExplicitRoom.map((p) => p.id));
            const explicitFoodIds = new Set(mappedExplicitFood.map((p) => p.id));
            const priorRoomItems = bill.paymentItems.filter(
              (p) => p && r2(p.amount) > 0 && !explicitRoomIds.has(p.id) && !explicitFoodIds.has(p.id)
            );
            const explicitRoomSum = r2(mappedExplicitRoom.reduce((s, p) => s + p.amount, 0));
            const priorRoomItemsSum = r2(priorRoomItems.reduce((s, p) => s + p.amount, 0));
            const shouldPrependPriorToSplitRoom =
              mappedExplicitRoom.length > 0 &&
              !hasExplicitAdditionalPays &&
              priorRoomItems.length > 0 &&
              r2(priorRoomItemsSum + explicitRoomSum) <= r2(roomBillPrePay.grandTotal) + 0.01;
            const roomPays: BillPayment[] =
              mappedExplicitRoom.length > 0
                ? shouldPrependPriorToSplitRoom
                  ? [...priorRoomItems, ...mappedExplicitRoom]
                  : mappedExplicitRoom
                : priorForRoom > 0
                ? [{ id: `pay-room-${Date.now()}`, amount: priorForRoom, method: deriveMethodSummary(bill.paymentItems), date: checkOutDate, note: 'Room Bill Settlement' }]
                : [];
            const foodPays: BillPayment[] =
              mappedExplicitFood.length > 0
                ? mappedExplicitFood
                : priorForFood > 0
                ? [{ id: `pay-food-${Date.now()}`, amount: priorForFood, method: deriveMethodSummary(bill.paymentItems), date: checkOutDate, note: 'Food Bill Settlement' }]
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
              parentInvoiceId: mainInvoice.id,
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

          for (const pair of supersededPairs) {
            if (pair.oldInv?.invoiceNumber) {
              const oldNumRaw = String(pair.oldInv.invoiceNumber).trim();
              await deps.db.collection('invoice_registry').updateOne(
                { hotelId, invoiceNumberUpper: oldNumRaw.toUpperCase() },
                {
                  $set: {
                    status: 'Superseded',
                    supersededByInvoiceId: pair.newInv.id,
                    supersededByInvoiceNumber: pair.newInv.invoiceNumber,
                    supersededAt: ctx.nowIso,
                    updatedAt: ctx.nowIso,
                  },
                }
              ).catch(() => {});
            }
          }

          const supersededMap = new Map(supersededPairs.map((p) => [String(p.oldInv.id), p.newInv]));
          const createdIds = new Set(createdInvoices.map((i) => String(i.id)));
          const prevOtherAndSuperseded = invoicesList
            .map((inv) => {
              if (!inv) return inv;
              const supNew = supersededMap.get(String(inv.id));
              if (supNew) {
                return {
                  ...inv,
                  isSuperseded: true,
                  invoiceStatus: 'Superseded',
                  supersededByInvoiceId: supNew.id,
                  supersededByInvoiceNumber: supNew.invoiceNumber,
                  supersededAt: ctx.nowIso,
                };
              }
              return inv;
            })
            .filter(
              (inv) =>
                inv &&
                !createdIds.has(String(inv.id)) &&
                (supersededMap.has(String(inv.id)) ||
                  !(
                    (inv.hotelId || 'hotel-1') === hotelId &&
                    isActiveInv(inv) &&
                    !inv.isSeparateInvoice &&
                    (inv.bookingId === (dbBooking?.id || dbCheckin?.id) || inv.checkInId === (dbCheckin?.id || dbBooking?.id))
                  ))
            );
          stateData.invoices = deduplicateInvoicesByBooking([...(createdInvoices as any), ...(prevOtherAndSuperseded as any)]);

          // When splitRoomAndFood is used without duplicating room settlement into additionalPayments,
          // ensure mainInvoice's room paymentHistory is merged into stay formattedPays & payment_ledger
          // so Undo Checkout retains ALL room receipts (advance + split room settlement) cleanly!
          const stayPaySourceItems: BillPayment[] = (() => {
            const out: BillPayment[] = [...bill.paymentItems];
            const seenPayIds = new Set(out.map((p) => String(p.id || '')));
            if (isSplitFoodCheckout && Array.isArray(mainInvoice?.paymentHistory)) {
              const hasExplicitAdditional =
                Array.isArray(payload.additionalPayments) && payload.additionalPayments.length > 0;
              if (!hasExplicitAdditional) {
                for (const ph of mainInvoice.paymentHistory) {
                  if (!ph || r2(ph.amount) <= 0) continue;
                  const pid = String(ph.id || '');
                  if (pid && seenPayIds.has(pid)) continue;
                  if (pid) seenPayIds.add(pid);
                  out.push({
                    id: pid || `pay-room-${Date.now()}-${out.length}`,
                    amount: r2(ph.amount),
                    method: String(ph.paymentMethod || ph.method || 'Cash'),
                    date: String(ph.date || checkOutDate).slice(0, 10),
                    reference: ph.referenceNo || ph.reference,
                    note: ph.notes || ph.note || 'Room Bill Settlement',
                  });
                }
              }
            }
            return out;
          })();
          const formattedPays = stayPaySourceItems.map((p) => ({
            id: p.id,
            amount: p.amount,
            paymentMethod: p.method,
            paymentType: String(p.note || '').toLowerCase().includes('advance') ? 'Advance Deposit' : 'Settle Balance',
            dateTime: p.date || checkOutDate,
            date: p.date || checkOutDate,
            referenceNo: p.reference,
            notes: p.note,
          }));
          const effectiveStayPaidTotal = r2(formattedPays.reduce((s, p) => s + n(p.amount), 0));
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
                amountPaid: Math.max(bill.receipts, effectiveStayPaidTotal),
                dueAmount: Math.max(0, r2(bill.grandTotal - Math.max(bill.receipts, effectiveStayPaidTotal) - (foodInvoice ? r2(foodInvoice.amountPaid || foodInvoice.paidAmount || 0) : 0))),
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

          const coLedger = buildLedgerDocsFromStayPayments({
            hotelId,
            stayKey: String(dbBooking?.id || dbCheckin?.id || checkinId),
            bookingId: dbBooking?.id,
            checkinId: dbCheckin?.id,
            invoiceId: mainInvoice.id,
            invoiceNumber: mainInvoice.invoiceNumber,
            defaultEntryType: 'settlement',
            recordedBy: caller.username || caller.role || 'Front Desk',
            nowIso: ctx.nowIso,
            payments: formattedPays,
          });
          if (foodInvoice && Array.isArray(foodInvoice.paymentHistory)) {
            coLedger.push(
              ...buildLedgerDocsFromStayPayments({
                hotelId,
                stayKey: String(dbBooking?.id || dbCheckin?.id || checkinId),
                bookingId: dbBooking?.id,
                checkinId: dbCheckin?.id,
                invoiceId: foodInvoice.id,
                invoiceNumber: foodInvoice.invoiceNumber,
                defaultEntryType: 'settlement',
                recordedBy: caller.username || caller.role || 'Front Desk',
                nowIso: ctx.nowIso,
                payments: foodInvoice.paymentHistory,
              })
            );
          }
          await upsertPaymentLedgerEntries(deps.db, coLedger);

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
                mergeMode: 'upsert',
                stateRevision: ctx.revision,
                bill,
                invoice: mainInvoice,
                foodInvoice,
                checkin: updatedCheckin,
                booking: updatedBooking,
                invoices: diffChangedHotelItems(invoicesList, stateData.invoices as AnyRec[], hotelId),
                checkins: diffChangedHotelItems(checkinsList, stateData.checkins as AnyRec[], hotelId),
                bookings: diffChangedHotelItems(bookingsList, stateData.bookings as AnyRec[], hotelId),
                rooms: diffChangedHotelItems(roomsList, stateData.rooms as AnyRec[], hotelId),
                vouchers: diffChangedHotelItems(vouchersList, (stateData.vouchers as AnyRec[]) || [], hotelId),
                auditLogs: [auditEntry],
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

const isValidIsoYmd = (raw: unknown): boolean => /^\d{4}-\d{2}-\d{2}$/.test(String(raw || '').trim());

const normalizePayMode = (raw?: unknown): string => {
  const m = String(raw || '').toLowerCase();
  if (m.includes('cash')) return 'Cash';
  if (m.includes('card') || m.includes('pos')) return 'Card';
  if (m.includes('bank') || m.includes('neft') || m.includes('rtgs') || m.includes('imps') || m.includes('icici')) {
    return 'Bank Transfer';
  }
  if (m.includes('cheque')) return 'Cheque';
  if (m.includes('online')) return 'Online';
  return m.includes('upi') ? 'UPI' : String(raw || 'Cash').trim() || 'Cash';
};

/**
 * Authoritative Post-Checkout Revision (`POST /api/billing/checkout/:stayId/revise`).
 * Fixes repeated Edit Checkout refresh-reset regression (`8000 -> 8500 -> 8000`):
 * Never mutates finalized invoices in place; instead atomically marks previous active
 * primary finalized invoice(s) as `Superseded` (registry + state), allocates a fresh
 * dynamic GST/BOS invoice number, recalculates via `billCalculator`, and commits
 * `invoices`, `checkins`, `bookings`, and `auditLogs` durably before returning HTTP 200.
 */
export async function executeAuthoritativeCheckoutRevise(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    stayId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload } = params;
  const stayId = String(params.stayId || payload.checkinId || payload.bookingId || '').trim();
  if (!stayId) {
    return { status: 400, body: { success: false, error: 'stayId, checkinId, or bookingId is required to revise checkout.' } };
  }

  const checkInYmd = payload.checkInDate ? String(payload.checkInDate).slice(0, 10) : '';
  const checkOutYmd = payload.checkOutDate ? String(payload.checkOutDate).slice(0, 10) : '';
  if ((checkInYmd && !isValidIsoYmd(checkInYmd)) || (checkOutYmd && !isValidIsoYmd(checkOutYmd))) {
    return { status: 400, body: { success: false, error: 'Valid YYYY-MM-DD Check-In and Check-Out dates are required.' } };
  }
  if (checkInYmd && checkOutYmd && checkOutYmd < checkInYmd) {
    return { status: 400, body: { success: false, error: 'Check-Out date cannot be before Check-In date.' } };
  }

  const effectiveIdemKey =
    params.idempotencyKey ||
    `revise:${stayId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

  const exec = await withIdempotency(
    deps,
    hotelId,
    'checkout_revise',
    effectiveIdemKey,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        expectedRevision: payload.expectedCheckoutEntities === undefined ? params.expectedRevision : undefined,
        changedKeys: new Set(['invoices', 'checkins', 'bookings', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, hotelId);
          const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
          const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const invoicesList: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
          const roomsList: AnyRec[] = Array.isArray(stateData.rooms) ? stateData.rooms : [];
          const posList: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const waterList: AnyRec[] = Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [];
          const laundryList: AnyRec[] = Array.isArray(stateData.laundryOrders) ? stateData.laundryOrders : [];

          const hotelInvoices = invoicesList.filter((i) => i && (i.hotelId || 'hotel-1') === hotelId);
          const hotelRooms = roomsList.filter((r) => r && (r.hotelId || 'hotel-1') === hotelId);
          const hotelPos = posList.filter((o) => o && (o.hotelId || 'hotel-1') === hotelId);
          const hotelWater = waterList.filter((w) => w && (w.hotelId || 'hotel-1') === hotelId);
          const hotelLaundry = laundryList.filter((l) => l && (l.hotelId || 'hotel-1') === hotelId);

          const dbCheckin =
            checkinsList.find(
              (c) =>
                c &&
                (c.hotelId || 'hotel-1') === hotelId &&
                (c.id === stayId || c.bookingId === stayId || (payload.checkinId && c.id === payload.checkinId))
            ) || null;
          const bkgLookupId = String(payload.bookingId || dbCheckin?.bookingId || stayId);
          const dbBooking =
            bookingsList.find(
              (b) => b && (b.hotelId || 'hotel-1') === hotelId && (b.id === bkgLookupId || b.id === stayId)
            ) || null;

          if (!dbCheckin && !dbBooking) {
            return {
              abortPersist: true,
              result: { status: 404, body: { success: false, error: 'Target checked-out stay not found.' } },
            };
          }

          const stayKeySet = new Set(
            [dbCheckin?.id, dbCheckin?.bookingId, dbBooking?.id, stayId].filter(Boolean).map(String)
          );
          const prevActivePrimaries = hotelInvoices.filter(
            (inv) =>
              inv &&
              !inv.isSeparateInvoice &&
              !String(inv.id || '').startsWith('FOLIO-') &&
              isActiveInvoice(inv) &&
              (stayKeySet.has(String(inv.bookingId || '')) || stayKeySet.has(String(inv.checkInId || '')))
          );
          const prevPrimaryInv = prevActivePrimaries[0] || null;
          if (payload.expectedCheckoutEntities !== undefined) {
            const expected = payload.expectedCheckoutEntities;
            const same = (stamp: AnyRec, entity: AnyRec | null) => Boolean(
              stamp && entity && stamp.id === entity.id &&
              stamp.version === Number(entity._version ?? 0) &&
              stamp.updatedAt === String(entity.updatedAt ?? '')
            );
            if (!same(expected?.checkin, dbCheckin) ||
                (expected.booking !== undefined && !same(expected.booking, dbBooking)) ||
                (expected.invoice !== undefined && !same(expected.invoice, prevPrimaryInv))) {
              return {
                abortPersist: true,
                result: {
                  status: 409,
                  body: {
                    success: false,
                    conflict: true,
                    latestRevision: ctx.revision - 1,
                    error: 'This stay or invoice changed. Close the editor and reopen the latest checkout before saving.',
                  },
                },
              };
            }
          }
          const settledFood = getSettledFoodInvoiceSummaryForStay(hotelInvoices, Array.from(stayKeySet));

          const todayIst = getTodayIst();
          const finalCheckInDate = checkInYmd || String(dbCheckin?.checkInDate || dbBooking?.checkInDate || todayIst).slice(0, 10);
          const finalCheckOutDate =
            checkOutYmd || String(dbCheckin?.checkOutDate || dbCheckin?.checkedOutDateTime || dbBooking?.checkOutDate || todayIst).slice(0, 10);
          if (finalCheckOutDate < finalCheckInDate) {
            return {
              abortPersist: true,
              result: { status: 400, body: { success: false, error: 'Check-Out date cannot be before Check-In date.' } },
            };
          }

          const baseSettings = resolveAuthoritativeBillSettings(hotel, stateData, hotelId);
          const prevGstRate = n(prevPrimaryInv?.gstRate ?? dbCheckin?.gstRate ?? dbBooking?.gstRate);
          const gstModeRaw = String(payload.gstMode || '').trim();
          const editGstMode: 'non_gst' | 'gst_extra' | 'including_gst' =
            gstModeRaw === 'non_gst' || gstModeRaw === 'gst_extra' || gstModeRaw === 'including_gst'
              ? (gstModeRaw as any)
              : dbCheckin?.isWithoutGst === true || prevPrimaryInv?.isWithoutGst === true
              ? 'non_gst'
              : dbCheckin?.roomRateIncludesGst || prevPrimaryInv?.roomRateIncludesGst
              ? 'including_gst'
              : 'gst_extra';

          const isNc = Boolean(payload.isNc ?? dbCheckin?.isNc ?? dbBooking?.isNc);
          const resolvedGstRate =
            isNc || editGstMode === 'non_gst'
              ? 0
              : payload.gstRate !== undefined && Number.isFinite(Number(payload.gstRate))
              ? Math.max(0, r2(payload.gstRate))
              : prevGstRate > 0
              ? prevGstRate
              : baseSettings.roomGstRate;
          const gstEnabled = !isNc && editGstMode !== 'non_gst' && resolvedGstRate > 0;
          const roomRateIncludesGst = gstEnabled && editGstMode === 'including_gst';
          const effectiveFoodRate =
            isNc || editGstMode === 'non_gst'
              ? 0
              : payload.foodGstRate !== undefined && Number.isFinite(Number(payload.foodGstRate))
              ? Math.max(0, r2(payload.foodGstRate))
              : baseSettings.foodGstRate > 0
              ? baseSettings.foodGstRate
              : resolvedGstRate;

          const effectiveSettings = {
            ...baseSettings,
            roomGstRate: gstEnabled ? resolvedGstRate : 0,
            foodGstRate: effectiveFoodRate,
            roomRateIncludesGst,
          };

          const roomNumPrimary = String(dbCheckin?.roomNumber || dbBooking?.roomNumber || '101');
          const roomFallbackRate = n(
            hotelRooms.find((r) => String(r.number) === roomNumPrimary)?.rate || dbCheckin?.roomRate || 2000
          );
          const finalRoomRate = isNc
            ? 0
            : payload.roomRate !== undefined && Number.isFinite(Number(payload.roomRate))
            ? Math.max(0, r2(payload.roomRate))
            : n(dbCheckin?.roomRate) > 0
            ? n(dbCheckin?.roomRate)
            : roomFallbackRate;

          const rawExtraCharges: AnyRec[] = Array.isArray(payload.extraCharges)
            ? payload.extraCharges
            : Array.isArray(dbCheckin?.extraCharges)
            ? dbCheckin!.extraCharges
            : [];
          const sanitizedExtraCharges = rawExtraCharges
            .filter((ec) => ec && n(ec.amount) > 0)
            .map((ec, idx) => ({
              ...ec,
              id: String(ec.id || `EC-REV-${Date.now()}-${idx}`),
              amount: Math.max(0, r2(ec.amount)),
              description: String(ec.description || ec.category || 'Extra Charge').trim(),
            }));

          const guestName = String(payload.guestName ?? dbCheckin?.guestName ?? dbBooking?.guestName ?? 'Guest').trim() || 'Guest';
          const guestMobile = String(payload.mobile ?? dbCheckin?.mobile ?? dbBooking?.mobile ?? '').trim();
          const guestEmail = String(payload.emailAddress ?? dbCheckin?.emailAddress ?? dbBooking?.email ?? '').trim();
          const companyName = String(payload.companyName ?? dbCheckin?.companyName ?? prevPrimaryInv?.companyName ?? '').trim();
          const guestGstNumber = String(payload.gstNumber ?? dbCheckin?.gstNumber ?? prevPrimaryInv?.guestGstNumber ?? '').trim();
          const guestAddress = String(payload.address ?? dbCheckin?.address ?? dbBooking?.address ?? prevPrimaryInv?.billingAddress ?? '').trim();
          const idType = String(payload.idType ?? dbCheckin?.idType ?? 'Aadhaar').trim();
          const idNumber = String(payload.idNumber ?? dbCheckin?.idNumber ?? dbBooking?.aadhaarNumber ?? '').trim();
          const numGuests = Math.max(1, Math.floor(n(payload.numberOfGuests ?? dbCheckin?.numberOfGuests ?? dbCheckin?.adults ?? dbBooking?.adults ?? 1) || 1));

          const hasExtraBedVal =
            payload.hasExtraBed !== undefined
              ? Boolean(payload.hasExtraBed)
              : Boolean(dbCheckin?.hasExtraBed ?? dbBooking?.hasExtraBed);
          const extraBedCountVal = hasExtraBedVal
            ? Math.max(1, Math.floor(n(payload.extraBedCount ?? dbCheckin?.extraBedCount ?? dbBooking?.extraBedCount ?? 1) || 1))
            : 0;
          const extraBedRateVal =
            payload.extraBedRate !== undefined
              ? Math.max(0, r2(payload.extraBedRate))
              : Math.max(0, r2(dbCheckin?.extraBedRate ?? dbBooking?.extraBedRate ?? 0));
          const extraBedNightsVal =
            payload.extraBedNights !== undefined
              ? Math.max(0, Math.floor(n(payload.extraBedNights)))
              : dbCheckin?.extraBedNights ?? dbBooking?.extraBedNights;

          const hasExtraPersonVal =
            payload.hasExtraPerson !== undefined
              ? Boolean(payload.hasExtraPerson)
              : Boolean(dbCheckin?.hasExtraPerson ?? dbBooking?.hasExtraPerson);
          const extraPersonCountVal = hasExtraPersonVal
            ? Math.max(1, Math.floor(n(payload.extraPersonCount ?? dbCheckin?.extraPersonCount ?? dbBooking?.extraPersonCount ?? 1) || 1))
            : 0;
          const extraPersonRateVal =
            payload.extraPersonRate !== undefined
              ? Math.max(0, r2(payload.extraPersonRate))
              : Math.max(0, r2(dbCheckin?.extraPersonRate ?? dbBooking?.extraPersonRate ?? 0));
          const extraPersonNightsVal =
            payload.extraPersonNights !== undefined
              ? Math.max(0, Math.floor(n(payload.extraPersonNights)))
              : dbCheckin?.extraPersonNights ?? dbBooking?.extraPersonNights;

          const extraBedPatch =
            payload.hasExtraBed !== undefined || payload.extraBedCount !== undefined || payload.extraBedRate !== undefined
              ? {
                  hasExtraBed: hasExtraBedVal,
                  extraBedCount: extraBedCountVal,
                  extraBedRate: extraBedRateVal,
                  ...(extraBedNightsVal !== undefined ? { extraBedNights: extraBedNightsVal } : {}),
                }
              : {};
          const extraPersonPatch =
            payload.hasExtraPerson !== undefined || payload.extraPersonCount !== undefined || payload.extraPersonRate !== undefined
              ? {
                  hasExtraPerson: hasExtraPersonVal,
                  extraPersonCount: extraPersonCountVal,
                  extraPersonRate: extraPersonRateVal,
                  ...(extraPersonNightsVal !== undefined ? { extraPersonNights: extraPersonNightsVal } : {}),
                }
              : {};

          const tempCheckin = dbCheckin
            ? {
                ...dbCheckin,
                guestName,
                mobile: guestMobile,
                companyName,
                gstNumber: guestGstNumber,
                checkInDate: finalCheckInDate,
                checkOutDate: finalCheckOutDate,
                roomRate: finalRoomRate,
                roomRateIncludesGst,
                isWithoutGst: editGstMode === 'non_gst',
                gstRate: resolvedGstRate,
                extraCharges: sanitizedExtraCharges,
                ...extraBedPatch,
                ...extraPersonPatch,
                payments: [],
                advanceAmount: 0,
                cashAmountPaid: 0,
                onlineAmountPaid: 0,
              }
            : null;
          const tempBooking = dbBooking
            ? {
                ...dbBooking,
                guestName,
                mobile: guestMobile,
                companyName,
                gstNumber: guestGstNumber,
                checkInDate: finalCheckInDate,
                checkOutDate: finalCheckOutDate,
                roomRate: finalRoomRate,
                roomRateIncludesGst,
                isWithoutGst: editGstMode === 'non_gst',
                gstRate: resolvedGstRate,
                ...extraBedPatch,
                ...extraPersonPatch,
                payments: [],
                advanceAmount: 0,
              }
            : null;

          const discountVal =
            payload.discount !== undefined
              ? Math.max(0, r2(payload.discount))
              : Math.max(0, r2(prevPrimaryInv?.discount ?? dbCheckin?.discount ?? dbBooking?.discount ?? 0));

          const stayBill = buildStayBill({
            booking: tempBooking as any,
            checkin: tempCheckin as any,
            posOrders: hotelPos as any,
            waterBottles: hotelWater as any,
            laundryOrders: hotelLaundry as any,
            rooms: hotelRooms as any,
            settings: effectiveSettings,
            gstEnabledOverride: gstEnabled,
            discountOverride: discountVal,
            excludeFoodOrderNumbers: settledFood.hasSettledFoodInvoice ? settledFood.billedPosOrderNumbers : undefined,
            excludePaymentIds: settledFood.settledFoodPaymentIds,
            excludeFoodSettlementPayments: settledFood.hasSettledFoodInvoice,
          });

          if (!isNc && stayBill.folio.charges.length === 0) {
            return {
              abortPersist: true,
              result: {
                status: 400,
                body: { success: false, error: 'Cannot issue a revised invoice with zero charges.' },
              },
            };
          }

          const rawPaymentRows: AnyRec[] = Array.isArray(payload.payments)
            ? payload.payments
            : Array.isArray(dbCheckin?.payments)
            ? dbCheckin!.payments
            : [];
          const normalizedPayments = rawPaymentRows
            .filter((p) => p && n(p.amount) > 0)
            .map((p, idx) => ({
              id: String(p.id || `PAY-REV-${stayId}-${Date.now()}-${idx + 1}`),
              amount: r2(p.amount),
              paymentMethod: normalizePayMode(p.method || p.paymentMethod),
              paymentType:
                p.paymentType === 'Advance Deposit'
                  ? 'Advance Deposit'
                  : p.paymentType === 'Room Service'
                  ? 'Room Service'
                  : 'Settle Balance',
              dateTime: String(p.date || p.dateTime || finalCheckOutDate).slice(0, 10),
              date: String(p.date || p.dateTime || finalCheckOutDate).slice(0, 10),
              referenceId: p.referenceId || p.referenceNo || p.reference || (p.notes ? String(p.notes) : undefined),
              referenceNo: p.referenceNo || p.reference || undefined,
              notes:
                String(p.notes || p.note || '').trim() ||
                (p.paymentType === 'Advance Deposit'
                  ? `Advance Payment (${normalizePayMode(p.method || p.paymentMethod)})`
                  : `Checkout Settlement (${normalizePayMode(p.method || p.paymentMethod)})`),
            }));

          const billPayments: BillPayment[] = normalizedPayments.map((p) => ({
            id: p.id,
            amount: p.amount,
            method: p.paymentMethod,
            date: p.date,
            reference: p.referenceNo,
            note: p.notes,
          }));

          const finalBill = calculateBill({
            charges: stayBill.folio.charges,
            payments: billPayments,
            discount: discountVal,
            gstEnabled,
            settings: effectiveSettings,
          });

          const totalPaidNow = finalBill.receipts;
          if (payload.rejectOverpayment !== false && totalPaidNow > finalBill.grandTotal + 0.5) {
            return {
              abortPersist: true,
              result: {
                status: 400,
                body: {
                  success: false,
                  error: `Total paid amount (₹${totalPaidNow.toLocaleString('en-IN')}) cannot exceed Final Payable Bill (₹${finalBill.grandTotal.toLocaleString('en-IN')}).`,
                },
              },
            };
          }

          const legalCheck = resolveLegalInvoiceSeries({
            gstEnabled: finalBill.isGstInvoice,
            isWithoutGst: !finalBill.isGstInvoice,
            taxableAmount: finalBill.taxableAmount,
            totalTax: finalBill.totalTax,
            hotelGstNumber: hotel?.gstNumber,
            hotelIsGstEnabled: hotel?.isGstEnabled !== false && effectiveSettings.roomGstRate > 0,
            exemptionReason: payload.exemptionReason,
            isExemptTransaction: finalBill.subtotal <= 0 || isNc,
          });
          if (legalCheck.complianceError && finalBill.subtotal > 0 && !isNc) {
            return {
              abortPersist: true,
              result: { status: 400, body: { success: false, error: legalCheck.complianceError } },
            };
          }

          const numberingSettings = normalizeInvoiceNumberingSettings(hotel);
          const historicalInvDate = String(prevPrimaryInv?.dateCreated || finalCheckOutDate || todayIst).slice(0, 10);
          const allocDate = isValidIsoYmd(historicalInvDate)
            ? new Date(`${historicalInvDate}T12:00:00+05:30`)
            : new Date();
          const newInvId = `INV-REV-${stayId}-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

          const alloc = await deps.allocateInvoiceNumber(deps.db, {
            hotelId,
            series: legalCheck.series,
            settings: numberingSettings,
            existingInvoices: hotelInvoices as any,
            invoiceId: newInvId,
            bookingId: dbBooking?.id || dbCheckin?.id || stayId,
            suffix: settledFood.hasSettledFoodInvoice ? undefined : undefined,
            exemptionReason: payload.exemptionReason,
            allocatedBy: caller.username || caller.role || 'Front Desk',
            date: allocDate,
          });

          const prevOutYmd = String(dbCheckin?.checkedOutDateTime || '').slice(0, 10);
          const resolvedCheckedOutIso =
            dbCheckin?.checkedOutDateTime && prevOutYmd === finalCheckOutDate
              ? dbCheckin.checkedOutDateTime
              : `${finalCheckOutDate}T12:00:00`;

          const advSum = r2(
            normalizedPayments
              .filter((p) => p.paymentType === 'Advance Deposit')
              .reduce((s, p) => s + p.amount, 0)
          );
          const nonAdvCash = r2(
            normalizedPayments
              .filter((p) => p.paymentType !== 'Advance Deposit' && p.paymentMethod === 'Cash')
              .reduce((s, p) => s + p.amount, 0)
          );
          const nonAdvOnline = r2(
            normalizedPayments
              .filter((p) => p.paymentType !== 'Advance Deposit' && p.paymentMethod !== 'Cash')
              .reduce((s, p) => s + p.amount, 0)
          );

          const modeBuckets: Record<string, number> = {};
          normalizedPayments.forEach((p) => {
            modeBuckets[p.paymentMethod] = r2((modeBuckets[p.paymentMethod] || 0) + p.amount);
          });
          const modeKeys = Object.keys(modeBuckets);
          const summaryMethod =
            modeKeys.length > 1
              ? modeKeys.map((k) => `${k} ₹${modeBuckets[k]}`).join(' + ')
              : modeKeys[0] || String(dbCheckin?.paymentMethod || 'Cash');

          const nightsCount = stayNights(finalCheckInDate, finalCheckOutDate);
          const roomNumsList =
            stayBill.folio.roomNumbers.length > 0 ? stayBill.folio.roomNumbers : [roomNumPrimary];
          const isRoomOnlyPostFood = Boolean(settledFood.hasSettledFoodInvoice && finalBill.legacy.foodCharges <= 0);
          const prevDatePreserveIn = String(prevPrimaryInv?.checkInDate || '').slice(0, 10) === finalCheckInDate;
          const prevDatePreserveOut = String(prevPrimaryInv?.checkOutDate || '').slice(0, 10) === finalCheckOutDate;

          const builtRevised = buildInvoiceRecord({
            id: newInvId,
            invoiceNumber: alloc.invoiceNumber,
            hotelId,
            bookingId: dbBooking?.id || dbCheckin?.id || stayId,
            checkInId: dbCheckin?.id || stayId,
            guestName,
            guestMobile,
            guestAddress,
            companyName,
            guestGstNumber,
            roomNumbers: roomNumsList,
            checkInDate: finalCheckInDate,
            checkOutDate: finalCheckOutDate,
            nights: nightsCount,
            bill: finalBill,
            paymentMethod: summaryMethod,
            invoiceScope: isRoomOnlyPostFood
              ? 'Only Booking'
              : finalBill.legacy.foodCharges > 0 || finalBill.legacy.otherCharges > 0
              ? 'Booking + Other Services'
              : 'Only Booking',
            dateCreated: historicalInvDate,
            invoiceStatus: 'Finalized',
            extra: {
              isFinalInvoice: true,
              isFoodRoomSplitSettled: isRoomOnlyPostFood,
              ...(isRoomOnlyPostFood ? { invoiceScope: 'room_only' } : {}),
              extraBedCount: hasExtraBedVal ? extraBedCountVal : 0,
              extraBedRate: extraBedRateVal || dbCheckin?.extraBedRate || 500,
              notes: prevPrimaryInv?.notes,
              guestEmail,
              billingAddress: guestAddress,
              extraCharges: sanitizedExtraCharges,
              revisedFromInvoiceNumber: prevPrimaryInv?.invoiceNumber || undefined,
              revisedFromInvoiceId: prevPrimaryInv?.id || undefined,
              revisedAt: ctx.nowIso,
              financialYear: alloc.financialYear,
              invoiceSeries: alloc.series,
              ...(prevDatePreserveIn && prevPrimaryInv?.arrivalTime ? { arrivalTime: prevPrimaryInv.arrivalTime } : {}),
              ...(prevDatePreserveOut && (prevPrimaryInv?.departureTime || prevPrimaryInv?.checkOutTime)
                ? {
                    departureTime: prevPrimaryInv.departureTime || prevPrimaryInv.checkOutTime,
                    checkOutTime: prevPrimaryInv.checkOutTime || prevPrimaryInv.departureTime,
                  }
                : {}),
              checkedOutDateTime: resolvedCheckedOutIso,
            },
          });

          const revisedInvoice: AnyRec = stampEntityVersion<AnyRec>(
            {
              ...builtRevised,
              gstRate: editGstMode === 'non_gst' || isNc ? 0 : finalBill.headlineGstRate || resolvedGstRate,
              isWithoutGst: editGstMode === 'non_gst' || isNc || !finalBill.isGstInvoice,
              roomRateIncludesGst,
              invoiceType: !finalBill.isGstInvoice || editGstMode === 'non_gst' || isNc ? 'Bill of Supply' : 'Tax Invoice',
              extraCharges: sanitizedExtraCharges,
              paymentHistory: normalizedPayments.map((p) => ({
                id: p.id,
                amount: p.amount,
                paymentMethod: p.paymentMethod,
                date: p.date,
                notes: p.notes,
              })),
            },
            null,
            ctx.nowIso,
            caller.username || caller.role || 'Front Desk'
          );

          // Atomically supersede prior active primary invoice(s) & mark old numbers Superseded in registry
          const supersededIds = new Set(prevActivePrimaries.map((i) => String(i.id)));
          const draftFolioIds = new Set(
            hotelInvoices
              .filter(
                (i) =>
                  i &&
                  String(i.id || '').startsWith('FOLIO-') &&
                  (stayKeySet.has(String(i.bookingId || '')) || stayKeySet.has(String(i.checkInId || '')))
              )
              .map((i) => String(i.id))
          );

          for (const oldInv of prevActivePrimaries) {
            if (oldInv?.invoiceNumber) {
              const oldNumRaw = String(oldInv.invoiceNumber).trim();
              const oldNumUpper = oldNumRaw.toUpperCase();
              const oldSeries: InvoiceNumberSeries =
                oldInv.invoiceSeries === 'NON_GST' || oldInv.isWithoutGst ? 'NON_GST' : 'GST';
              await deps.db.collection('invoice_registry').updateOne(
                { hotelId, invoiceNumberUpper: oldNumUpper },
                {
                  $set: {
                    status: 'Superseded',
                    supersededByInvoiceId: revisedInvoice.id,
                    supersededByInvoiceNumber: revisedInvoice.invoiceNumber,
                    supersededAt: ctx.nowIso,
                    updatedAt: ctx.nowIso,
                  },
                  $setOnInsert: {
                    hotelId,
                    invoiceNumber: oldNumRaw,
                    invoiceNumberUpper: oldNumUpper,
                    series: oldSeries,
                    prefix: oldSeries === 'GST' ? numberingSettings.gstPrefix : numberingSettings.nonGstPrefix,
                    financialYear: oldInv.financialYear || alloc.financialYear,
                    invoiceId: oldInv.id || null,
                    bookingId: oldInv.bookingId || dbBooking?.id || null,
                    allocatedBy: 'LegacyHistoricalLock',
                    createdAt: oldInv.dateCreated || ctx.nowIso,
                  },
                },
                { upsert: true }
              ).catch(() => {});
            }
          }

          const mappedExisting = invoicesList
            .filter((inv) => inv && !draftFolioIds.has(String(inv.id)))
            .map((inv) =>
              supersededIds.has(String(inv.id))
                ? {
                    ...inv,
                    isSuperseded: true,
                    invoiceStatus: 'Superseded',
                    supersededByInvoiceId: revisedInvoice.id,
                    supersededByInvoiceNumber: revisedInvoice.invoiceNumber,
                    supersededAt: ctx.nowIso,
                  }
                : inv
            );
          stateData.invoices = deduplicateInvoicesByBooking([revisedInvoice as any, ...mappedExisting]);

          let updatedCheckin: AnyRec | null = null;
          if (dbCheckin) {
            updatedCheckin = stampEntityVersion(
              {
                ...dbCheckin,
                guestName,
                mobile: guestMobile,
                emailAddress: guestEmail,
                companyName,
                gstNumber: guestGstNumber,
                address: guestAddress,
                idType,
                idNumber,
                numberOfGuests: numGuests,
                adults: numGuests,
                checkInDate: finalCheckInDate,
                checkOutDate: finalCheckOutDate,
                nights: nightsCount,
                roomRate: finalRoomRate,
                roomRateIncludesGst,
                isWithoutGst: revisedInvoice.isWithoutGst,
                gstRate: revisedInvoice.gstRate,
                gstAmount: finalBill.totalTax,
                discount: finalBill.discount,
                discountAmount: finalBill.discount,
                extraCharges: sanitizedExtraCharges,
                ...extraBedPatch,
                ...extraPersonPatch,
                advanceAmount: advSum,
                cashAmountPaid: nonAdvCash,
                onlineAmountPaid: nonAdvOnline,
                payments: normalizedPayments,
                paymentMethod: modeKeys[0] || dbCheckin.paymentMethod || 'Cash',
                totalAmount: finalBill.grandTotal,
                pendingAmount: finalBill.balance,
                checkedOutDateTime: resolvedCheckedOutIso,
                checkedOutBy: dbCheckin.checkedOutBy || caller.username || 'Front Desk',
              },
              dbCheckin,
              ctx.nowIso,
              caller.username || 'Front Desk'
            );
            stateData.checkins = checkinsList.map((c) => (c && c.id === dbCheckin.id ? updatedCheckin! : c));
          }

          let updatedBooking: AnyRec | null = null;
          if (dbBooking) {
            updatedBooking = stampEntityVersion(
              {
                ...dbBooking,
                guestName,
                mobile: guestMobile,
                email: guestEmail || dbBooking.email,
                companyName,
                gstNumber: guestGstNumber,
                address: guestAddress || dbBooking.address,
                aadhaarNumber: idNumber || dbBooking.aadhaarNumber,
                adults: numGuests,
                checkInDate: finalCheckInDate,
                checkOutDate: finalCheckOutDate,
                nights: nightsCount,
                roomRate: finalRoomRate,
                roomRateIncludesGst,
                isWithoutGst: revisedInvoice.isWithoutGst,
                gstInvoice: !revisedInvoice.isWithoutGst,
                gstRate: revisedInvoice.gstRate,
                taxRate: revisedInvoice.gstRate,
                gstAmount: finalBill.totalTax,
                taxAmount: finalBill.totalTax,
                ...extraBedPatch,
                ...extraPersonPatch,
                discount: finalBill.discount,
                discountAmount: finalBill.discount,
                bookingAmount: finalBill.netSubtotal,
                totalPayable: finalBill.grandTotal,
                totalAmount: finalBill.grandTotal,
                advanceAmount: advSum > 0 ? advSum : dbBooking.advanceAmount,
                amountPaid: totalPaidNow,
                dueAmount: finalBill.balance,
                isCheckedIn: false,
                isCompleted: true,
                isCheckedOut: true,
                status: 'CheckedOut',
                paymentStatus:
                  finalBill.balance <= 0 ? 'Paid' : totalPaidNow > 0 ? 'Partially Paid' : 'Unpaid',
                payments: normalizedPayments.map((p) => ({
                  id: p.id,
                  amount: p.amount,
                  method: p.paymentMethod,
                  paymentMethod: p.paymentMethod,
                  paymentType: p.paymentType,
                  date: p.date,
                  notes: p.notes,
                })),
              },
              dbBooking,
              ctx.nowIso,
              caller.username || 'Front Desk'
            );
            stateData.bookings = bookingsList.map((b) => (b && b.id === dbBooking.id ? updatedBooking! : b));
          }

          const revLedger = buildLedgerDocsFromStayPayments({
            hotelId,
            stayKey: String(dbBooking?.id || dbCheckin?.id || stayId),
            bookingId: dbBooking?.id,
            checkinId: dbCheckin?.id,
            invoiceId: revisedInvoice.id,
            invoiceNumber: revisedInvoice.invoiceNumber,
            defaultEntryType: 'settlement',
            recordedBy: caller.username || caller.role || 'Front Desk',
            nowIso: ctx.nowIso,
            payments: normalizedPayments,
          });
          await upsertPaymentLedgerEntries(deps.db, revLedger);

          const prevNumStr = prevPrimaryInv?.invoiceNumber ? ` (Superseded ${prevPrimaryInv.invoiceNumber})` : '';
          const auditEntry = {
            id: deps.generateAuditId('AUD-REV'),
            hotelId,
            timestamp: ctx.nowIso,
            dateTime: ctx.nowIso,
            action: 'Check-Out Revised (Authoritative)',
            performedBy: `${caller.username || caller.role || 'Staff'} (${caller.role || 'Staff'})`,
            details: `Revised Check-Out for ${guestName} (Room ${roomNumPrimary}). New Invoice: #${revisedInvoice.invoiceNumber}${prevNumStr}. Final Bill: ₹${finalBill.grandTotal}, Paid: ₹${totalPaidNow} (${summaryMethod}), Balance: ₹${finalBill.balance}.`,
          };
          stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

          return {
            result: {
              status: 200,
              body: {
                success: true,
                mergeMode: 'upsert',
                stateRevision: ctx.revision,
                bill: finalBill,
                invoice: revisedInvoice,
                supersededInvoiceNumbers: prevActivePrimaries.map((i) => i.invoiceNumber).filter(Boolean),
                checkin: updatedCheckin,
                booking: updatedBooking,
                invoices: diffChangedHotelItems(invoicesList, stateData.invoices as AnyRec[], hotelId),
                checkins: diffChangedHotelItems(checkinsList, stateData.checkins as AnyRec[], hotelId),
                bookings: diffChangedHotelItems(bookingsList, stateData.bookings as AnyRec[], hotelId),
                auditLogs: [auditEntry],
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
 * Authoritative Invoice Center Reissue / Split / Combine (`POST /api/billing/invoices/:id/reissue`).
 * Handles BOTH `EditInvoiceModal` ('edit_reissue') and Hub `InvoicePreviewModal` split/scope creation ('scoped_reissue').
 * Guarantees:
 * - Zero-value incompatible scopes rejected with HTTP 400 without consuming invoice numbers.
 * - Superseded finalized invoices are immutably linked & marked in `invoice_registry` (zero double revenue).
 * - Invoices, bookings, checkins, and auditLogs stay durably synchronized across refresh & restart.
 */
export async function executeAuthoritativeInvoiceReissue(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    invoiceId?: string;
    stayId?: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload } = params;
  const action = String(payload.action || 'edit_reissue').trim();
  const targetInvoiceId = String(params.invoiceId || payload.invoiceId || '').trim();
  const targetStayId = String(params.stayId || payload.bookingId || payload.checkinId || '').trim();

  if (action === 'edit_reissue' && !targetInvoiceId) {
    return { status: 400, body: { success: false, error: 'invoiceId is required to reissue invoice.' } };
  }
  if (action === 'scoped_reissue' && !targetStayId) {
    return { status: 400, body: { success: false, error: 'bookingId or stayId is required for scoped invoice issue.' } };
  }

  const effectiveIdemKey =
    params.idempotencyKey ||
    `reissue:${targetInvoiceId || targetStayId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

  const exec = await withIdempotency(
    deps,
    hotelId,
    'invoice_reissue',
    effectiveIdemKey,
    async () => {
      const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
        db: deps.db,
        rawDb: deps.rawDb,
        mongoClient: deps.mongoClient,
        isSandbox: deps.isSandbox,
        withLock: deps.withLock,
        expectedRevision: params.expectedRevision,
        changedKeys: new Set(['invoices', 'bookings', 'checkins', 'vouchers', 'auditLogs']),
        syncMemState: deps.syncMemState,
        syncDomains: deps.syncDomains,
        mutate: async (stateData, ctx) => {
          const hotel = resolveHotelRecord(stateData, hotelId);
          const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
          const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
          const invoicesList: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
          const roomsList: AnyRec[] = Array.isArray(stateData.rooms) ? stateData.rooms : [];
          const posList: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
          const waterList: AnyRec[] = Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [];
          const laundryList: AnyRec[] = Array.isArray(stateData.laundryOrders) ? stateData.laundryOrders : [];
          const vouchersList: AnyRec[] = Array.isArray(stateData.vouchers) ? stateData.vouchers : [];

          const hotelInvoices = invoicesList.filter((i) => i && (i.hotelId || 'hotel-1') === hotelId);
          const hotelRooms = roomsList.filter((r) => r && (r.hotelId || 'hotel-1') === hotelId);
          const hotelPos = posList.filter((o) => o && (o.hotelId || 'hotel-1') === hotelId);
          const hotelWater = waterList.filter((w) => w && (w.hotelId || 'hotel-1') === hotelId);
          const hotelLaundry = laundryList.filter((l) => l && (l.hotelId || 'hotel-1') === hotelId);
          const baseSettings = resolveAuthoritativeBillSettings(hotel, stateData, hotelId);
          const numberingSettings = normalizeInvoiceNumberingSettings(hotel);
          const todayIst = getTodayIst();

          const markSupersededInRegistry = async (oldInvs: AnyRec[], replacedBy: AnyRec) => {
            for (const oldInv of oldInvs) {
              if (oldInv?.invoiceNumber) {
                const oldNumRaw = String(oldInv.invoiceNumber).trim();
                const oldNumUpper = oldNumRaw.toUpperCase();
                const oldSeries: InvoiceNumberSeries =
                  oldInv.invoiceSeries === 'NON_GST' || oldInv.isWithoutGst ? 'NON_GST' : 'GST';
                await deps.db.collection('invoice_registry').updateOne(
                  { hotelId, invoiceNumberUpper: oldNumUpper },
                  {
                    $set: {
                      status: 'Superseded',
                      supersededByInvoiceId: replacedBy.id,
                      supersededByInvoiceNumber: replacedBy.invoiceNumber,
                      supersededAt: ctx.nowIso,
                      updatedAt: ctx.nowIso,
                    },
                    $setOnInsert: {
                      hotelId,
                      invoiceNumber: oldNumRaw,
                      invoiceNumberUpper: oldNumUpper,
                      series: oldSeries,
                      prefix: oldSeries === 'GST' ? numberingSettings.gstPrefix : numberingSettings.nonGstPrefix,
                      financialYear: oldInv.financialYear || replacedBy.financialYear || '',
                      invoiceId: oldInv.id || null,
                      bookingId: oldInv.bookingId || null,
                      allocatedBy: 'LegacyHistoricalLock',
                      createdAt: oldInv.dateCreated || ctx.nowIso,
                    },
                  },
                  { upsert: true }
                ).catch(() => {});
              }
            }
          };

          // -----------------------------------------------------------------
          // MODE 1: Scoped Split / Tax-Mode Reissue (Hub InvoicePreviewModal)
          // -----------------------------------------------------------------
          if (action === 'scoped_reissue') {
            const scope = String(payload.scope || 'Booking + Other Services') as InvoiceScopeType;
            const withGst = Boolean(payload.targetWithGst);
            const confirmedRefundAmount = Math.max(0, r2(payload.confirmedRefundAmount || 0));

            const dbBooking =
              bookingsList.find(
                (b) =>
                  b &&
                  (b.hotelId || 'hotel-1') === hotelId &&
                  (b.id === targetStayId || b.bookingNo === targetStayId)
              ) || null;
            const dbCheckin =
              checkinsList.find(
                (c) =>
                  c &&
                  (c.hotelId || 'hotel-1') === hotelId &&
                  (c.id === targetStayId || c.bookingId === (dbBooking?.id || targetStayId))
              ) || null;

            if (!dbBooking && !dbCheckin) {
              return {
                abortPersist: true,
                result: { status: 404, body: { success: false, error: 'Target stay booking not found.' } },
              };
            }

            const stayBill = buildStayBill({
              booking: dbBooking as any,
              checkin: dbCheckin as any,
              posOrders: hotelPos as any,
              laundryOrders: hotelLaundry as any,
              waterBottles: hotelWater as any,
              rooms: hotelRooms as any,
              settings: baseSettings,
              gstEnabledOverride: withGst,
            });

            let folioForReconcile = stayBill.folio;
            if (scope === 'Only Other Services') {
              const folioFoodCharges = stayBill.folio.charges.filter((c) => c.kind === 'food');
              if (folioFoodCharges.length > 0) {
                const detailedFood = extractDetailedFoodLinesForStay({
                  checkinRecord: dbCheckin as any,
                  bookingRecord: dbBooking as any,
                  posOrders: hotelPos as any,
                });
                if (detailedFood.length > 0) {
                  const folioFoodTotal = r2(folioFoodCharges.reduce((s, c) => s + r2(c.amount), 0));
                  const detTotal = r2(detailedFood.reduce((s, d) => s + r2(d.amount), 0));
                  const shouldScale = folioFoodTotal > 0 && detTotal > 0 && Math.abs(detTotal - folioFoodTotal) > 0.05;
                  let running = 0;
                  const fallbackRoom =
                    stayBill.folio.roomNumbers[0] || String(dbBooking?.roomNumber || dbCheckin?.roomNumber || '');
                  const expandedFoodCharges: BillCharge[] = detailedFood.map((it, idx) => {
                    let amt = r2(it.amount);
                    if (shouldScale) {
                      amt =
                        idx === detailedFood.length - 1
                          ? Math.max(0, r2(folioFoodTotal - running))
                          : r2((amt / detTotal) * folioFoodTotal);
                    }
                    running = r2(running + amt);
                    return {
                      id: `sep-food-${idx}-${it.orderNo}`,
                      kind: 'food' as const,
                      description: it.description,
                      amount: amt,
                      date: it.dateLabel || it.dateIso || todayIst,
                      roomNumber: fallbackRoom,
                      itemName: it.itemName,
                      quantity: it.qty,
                      rate: it.rate,
                      orderNo: it.orderNo,
                    };
                  });
                  folioForReconcile = {
                    ...stayBill.folio,
                    charges: [
                      ...stayBill.folio.charges.filter((c) => c.kind !== 'food'),
                      ...expandedFoodCharges,
                    ],
                  };
                }
              }
            }

            if (Array.isArray(payload.payments) && payload.payments.length > 0) {
              const explicitScopedPays: BillPayment[] = payload.payments
                .filter((p: AnyRec) => p && Number.isFinite(Number(p.amount)) && r2(p.amount) !== 0)
                .map((p: AnyRec, idx: number) => ({
                  id: String(p.id || `PAY-SCP-${Date.now()}-${idx}`),
                  amount: r2(p.amount),
                  method: String(p.method || p.paymentMethod || 'UPI'),
                  date: String(p.date || todayIst).slice(0, 10),
                  reference: p.reference || p.referenceNo || p.transactionId,
                  note:
                    p.note ||
                    p.notes ||
                    (scope === 'Only Other Services' ? 'Separate Food Bill Settlement' : 'Scoped Invoice Settlement'),
                }));
              if (explicitScopedPays.length > 0) {
                folioForReconcile = {
                  ...folioForReconcile,
                  payments: explicitScopedPays,
                };
              }
            }

            const stayKeySet = new Set(
              [dbBooking?.id, dbBooking?.bookingNo, dbCheckin?.id, dbCheckin?.bookingId, targetStayId]
                .filter(Boolean)
                .map(String)
            );
            const existingForStay = hotelInvoices.filter(
              (inv) =>
                inv &&
                !String(inv.id || '').startsWith('FOLIO-') &&
                (stayKeySet.has(String(inv.bookingId || '')) ||
                  stayKeySet.has(String(inv.checkInId || '')) ||
                  stayKeySet.has(String(inv.bookingNo || '')))
            );

            const reconciled = reconcileScopedStayInvoice({
              folio: folioForReconcile,
              scope,
              withGst,
              settings: baseSettings,
              existingInvoicesForStay: existingForStay,
              confirmedRefundAmount,
              forceNoGstOverride: true,
            });

            if (
              reconciled.scopedCharges.length === 0 ||
              (!(dbBooking?.isNc || dbCheckin?.isNc) && reconciled.bill.subtotal <= 0)
            ) {
              return {
                abortPersist: true,
                result: {
                  status: 400,
                  body: {
                    success: false,
                    error: `Cannot generate "${scope}" invoice: no chargeable items exist in that scope.`,
                  },
                },
              };
            }

            const finalBill = reconciled.bill;
            const hasFoodInScoped = r2(finalBill.legacy.foodCharges) > 0;
            const nonFoodScopedCharges = reconciled.scopedCharges.filter(
              (c) => !ROOM_ONLY_CHARGE_KINDS.includes(c.kind) && c.kind !== 'food'
            );
            const isPureFoodSeparate =
              scope === 'Only Other Services' && hasFoodInScoped && nonFoodScopedCharges.length === 0;
            const isFoodSplitInvoice = scope === 'Only Other Services' && hasFoodInScoped;
            const hasRetainedSplit = reconciled.retainedActiveInvoices.length > 0;
            const isSeparate = hasRetainedSplit || scope === 'Only Other Services';

            const legalCheck = resolveLegalInvoiceSeries({
              gstEnabled: finalBill.isGstInvoice,
              isWithoutGst: !finalBill.isGstInvoice,
              taxableAmount: finalBill.taxableAmount,
              totalTax: finalBill.totalTax,
              hotelGstNumber: hotel?.gstNumber,
              hotelIsGstEnabled: hotel?.isGstEnabled !== false && baseSettings.roomGstRate > 0,
              exemptionReason: payload.exemptionReason,
              isExemptTransaction: finalBill.subtotal <= 0 || Boolean(dbBooking?.isNc || dbCheckin?.isNc),
            });
            if (legalCheck.complianceError && finalBill.subtotal > 0) {
              return {
                abortPersist: true,
                result: { status: 400, body: { success: false, error: legalCheck.complianceError } },
              };
            }

            const newInvId = `INV-SCP-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
            const alloc = await deps.allocateInvoiceNumber(deps.db, {
              hotelId,
              series: legalCheck.series,
              settings: numberingSettings,
              existingInvoices: hotelInvoices as any,
              invoiceId: newInvId,
              bookingId: dbBooking?.id || dbCheckin?.id || null,
              suffix: isPureFoodSeparate ? '-F' : undefined,
              exemptionReason: payload.exemptionReason,
              allocatedBy: caller.username || caller.role || 'Admin',
              date: new Date(),
            });

            const existingPrimary =
              existingForStay.find((i) => !i.isSeparateInvoice && isActiveInvoice(i)) || null;
            const safeRooms =
              stayBill.folio.roomNumbers.length > 0
                ? stayBill.folio.roomNumbers
                : Array.isArray(dbBooking?.roomNumbers) && dbBooking!.roomNumbers.length > 0
                ? dbBooking!.roomNumbers
                : [String(dbCheckin?.roomNumber || dbBooking?.roomNumber || '101')];
            const firstPayMethod = String(
              finalBill.paymentItems?.[0]?.method ||
                dbBooking?.payments?.[0]?.paymentMethod ||
                dbCheckin?.paymentMethod ||
                'UPI'
            );

            const builtScopedInv = buildInvoiceRecord({
              id: newInvId,
              invoiceNumber: alloc.invoiceNumber,
              hotelId,
              bookingId: dbBooking?.id || dbCheckin?.id || targetStayId,
              checkInId: dbCheckin?.id,
              guestName: String(dbBooking?.customerName || dbBooking?.guestName || dbCheckin?.guestName || 'Guest'),
              guestMobile: String(dbBooking?.mobile || dbCheckin?.mobile || ''),
              guestAddress: String(dbBooking?.address || dbCheckin?.address || ''),
              companyName: String(dbBooking?.companyName || dbCheckin?.companyName || ''),
              guestGstNumber: String(dbBooking?.companyGst || dbBooking?.gstNumber || dbCheckin?.gstNumber || ''),
              roomNumbers: safeRooms,
              checkInDate: String(dbBooking?.checkInDate || dbCheckin?.checkInDate || todayIst).slice(0, 10),
              checkOutDate: String(dbBooking?.checkOutDate || dbCheckin?.checkOutDate || todayIst).slice(0, 10),
              nights: stayBill.folio.nights,
              bill: finalBill,
              paymentMethod: firstPayMethod,
              isSeparateInvoice: isSeparate,
              parentInvoiceId: existingPrimary?.id,
              invoiceScope: isPureFoodSeparate ? 'Only Other Services' : scope,
              dateCreated: todayIst,
              invoiceStatus: 'Finalized',
              extra: {
                bookingNo: dbBooking?.bookingNo,
                isFinalInvoice: true,
                financialYear: alloc.financialYear,
                invoiceSeries: alloc.series,
                ...(isFoodSplitInvoice ? { isFoodRoomSplitSettled: true } : {}),
                ...(isPureFoodSeparate ? { invoiceScope: 'food_only', rawInvoiceScope: 'food_only' } : { rawInvoiceScope: scope }),
              },
            });
            const newInvoice = stampEntityVersion(builtScopedInv, null, ctx.nowIso, caller.username || 'Admin');

            const supersededSet = new Set(reconciled.supersededInvoiceIds);
            const retainedSet = new Set(reconciled.retainedActiveInvoices.map((i) => String(i.id)));
            const oldSuperseded = hotelInvoices.filter((i) => supersededSet.has(String(i.id)));
            await markSupersededInRegistry(oldSuperseded, newInvoice);

            const updatedInvoices = [
              newInvoice as any,
              ...invoicesList.map((inv) =>
                supersededSet.has(String(inv?.id))
                  ? {
                      ...inv,
                      invoiceStatus: 'Superseded',
                      isSuperseded: true,
                      supersededByInvoiceId: newInvId,
                      supersededByInvoiceNumber: alloc.invoiceNumber,
                      supersededAt: ctx.nowIso,
                    }
                  : isFoodSplitInvoice && retainedSet.has(String(inv?.id))
                  ? { ...inv, isFoodRoomSplitSettled: true }
                  : inv
              ),
            ];
            stateData.invoices = deduplicateInvoicesByBooking(updatedInvoices);

            if (Array.isArray(payload.payments) && payload.payments.length > 0 && finalBill.paymentItems.length > 0) {
              await upsertPaymentLedgerEntries(
                deps.db,
                buildLedgerDocsFromStayPayments({
                  hotelId,
                  stayKey: String(dbBooking?.id || dbCheckin?.id || targetStayId),
                  bookingId: dbBooking?.id,
                  checkinId: dbCheckin?.id,
                  invoiceId: newInvoice.id,
                  invoiceNumber: newInvoice.invoiceNumber,
                  defaultEntryType: isPureFoodSeparate ? 'settlement' : 'invoice_payment',
                  recordedBy: caller.username || caller.role || 'Admin',
                  nowIso: ctx.nowIso,
                  payments: finalBill.paymentItems.map((ap, idx) => ({
                    id: ap.id || `PAY-SCP-${newInvoice.id}-${idx}`,
                    amount: ap.amount,
                    paymentMethod: ap.method,
                    date: ap.date || todayIst,
                    referenceId: ap.reference,
                    notes: ap.note,
                  })),
                })
              );
            }

            // Synchronize Booking & Checkin when replacing full-bill invoice or updating totals
            if (dbBooking && scope === 'Booking + Other Services' && supersededSet.size > 0) {
              const reconciledPays = finalBill.paymentItems.map((ap, idx) => ({
                id: ap.id || `PAY-REC-${idx}`,
                bookingId: dbBooking.id,
                amount: r2(ap.amount),
                paymentMethod: ap.method || 'UPI',
                transactionId: ap.reference || `TXN-${idx + 1}`,
                date: ap.date || todayIst,
                time: '',
                recordedBy: caller.username || 'Admin',
                notes: ap.note || 'Stay Receipt',
              }));
              if (confirmedRefundAmount > 0 && finalBill.refundDue > 0) {
                reconciledPays.push({
                  id: `REF-REC-${Date.now()}`,
                  bookingId: dbBooking.id,
                  amount: -r2(finalBill.refundDue),
                  paymentMethod: reconciledPays[0]?.paymentMethod || 'UPI',
                  transactionId: `REF-${Date.now().toString().slice(-6)}`,
                  date: todayIst,
                  time: '',
                  recordedBy: caller.username || 'Admin',
                  notes: 'Confirmed refund on tax-mode re-issue',
                });
              }
              const updBkg = stampEntityVersion(
                {
                  ...dbBooking,
                  gstInvoice: finalBill.isGstInvoice,
                  isWithoutGst: !finalBill.isGstInvoice,
                  gstRate: finalBill.headlineGstRate,
                  taxRate: finalBill.headlineGstRate,
                  taxAmount: finalBill.totalTax,
                  gstAmount: finalBill.totalTax,
                  totalPayable: finalBill.grandTotal,
                  totalAmount: finalBill.grandTotal,
                  amountPaid: finalBill.receipts,
                  dueAmount: finalBill.balance,
                  refundAmount: finalBill.refundDue,
                  paymentStatus:
                    finalBill.refundDue > 0 && finalBill.balance <= 0
                      ? 'Refunded'
                      : finalBill.paymentStatus === 'Paid'
                      ? 'Fully Paid'
                      : finalBill.paymentStatus,
                  payments: reconciledPays,
                },
                dbBooking,
                ctx.nowIso,
                caller.username || 'Admin'
              );
              stateData.bookings = bookingsList.map((b) => (b && b.id === dbBooking.id ? updBkg : b));
              if (dbCheckin) {
                const updCi = stampEntityVersion(
                  {
                    ...dbCheckin,
                    isWithoutGst: !finalBill.isGstInvoice,
                    gstRate: finalBill.headlineGstRate,
                    gstAmount: finalBill.totalTax,
                    totalAmount: finalBill.grandTotal,
                    pendingAmount: finalBill.balance,
                  },
                  dbCheckin,
                  ctx.nowIso,
                  caller.username || 'Admin'
                );
                stateData.checkins = checkinsList.map((c) => (c && c.id === dbCheckin.id ? updCi : c));
              }
            }

            if (confirmedRefundAmount > 0 && finalBill.refundDue > 0) {
              const refVoucher = {
                id: `VCH-REF-${Date.now()}`,
                hotelId,
                date: todayIst,
                voucherNumber: `REF-${Date.now().toString().slice(-6)}`,
                type: 'Payment',
                category: 'Guest Refund',
                partyName: newInvoice.guestName,
                amount: r2(finalBill.refundDue),
                paymentMode: firstPayMethod,
                narration: `Refund on invoice reissue ${alloc.invoiceNumber}`,
                createdBy: caller.username || 'Admin',
                createdAt: ctx.nowIso,
              };
              stateData.vouchers = [refVoucher, ...vouchersList];
            }

            const oldNums = oldSuperseded.map((i) => i.invoiceNumber).join(', ');
            const auditEntry = {
              id: deps.generateAuditId('AUD-ISS'),
              hotelId,
              timestamp: ctx.nowIso,
              dateTime: ctx.nowIso,
              action:
                supersededSet.size > 0
                  ? 'Invoice Superseded & Re-Issued'
                  : isSeparate
                  ? 'Split-Scope Separate Invoice Generated'
                  : 'Official Invoice Generated',
              performedBy: `${caller.username || caller.role || 'Admin'} (${caller.role || 'Admin'})`,
              details: `Generated Invoice ${alloc.invoiceNumber} [${isPureFoodSeparate ? 'Separate Food Bill' : scope}, ${
                finalBill.isGstInvoice ? `With GST ${finalBill.headlineGstRate}%` : 'No GST 0%'
              }]${oldNums ? ` — Superseded ${oldNums}` : ''}.`,
            };
            stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

            return {
              result: {
                status: 200,
                body: {
                  success: true,
                  mergeMode: 'upsert',
                  stateRevision: ctx.revision,
                  invoice: newInvoice,
                  created: [newInvoice],
                  supersededIds: Array.from(supersededSet),
                  supersededNumbers: oldNums,
                  summary: `Generated Invoice ${alloc.invoiceNumber}${oldNums ? ` (Superseded ${oldNums})` : ''}`,
                  invoices: diffChangedHotelItems(invoicesList, stateData.invoices as AnyRec[], hotelId),
                  bookings: diffChangedHotelItems(bookingsList, stateData.bookings as AnyRec[], hotelId),
                  checkins: diffChangedHotelItems(checkinsList, stateData.checkins as AnyRec[], hotelId),
                  vouchers: diffChangedHotelItems(vouchersList, (stateData.vouchers as AnyRec[]) || [], hotelId),
                  auditLogs: [auditEntry],
                },
              },
            };
          }

          // -----------------------------------------------------------------
          // MODE 2: EditInvoiceModal Re-Issue ('edit_reissue': Room / Food / Split / Combined)
          // -----------------------------------------------------------------
          const clickedInv = hotelInvoices.find((i) => i && String(i.id) === targetInvoiceId) || null;
          if (!clickedInv) {
            return {
              abortPersist: true,
              result: { status: 404, body: { success: false, error: 'Target invoice not found.' } },
            };
          }

          const guestName = String(payload.guestName ?? clickedInv.guestName ?? '').trim();
          const guestMobile = String(payload.guestMobile ?? clickedInv.guestMobile ?? clickedInv.mobile ?? '').trim();
          const checkInDate = String(payload.checkInDate ?? clickedInv.checkInDate ?? todayIst).slice(0, 10);
          const checkOutDate = String(payload.checkOutDate ?? clickedInv.checkOutDate ?? todayIst).slice(0, 10);
          if (!guestName) {
            return { abortPersist: true, result: { status: 400, body: { success: false, error: 'Guest name is required.' } } };
          }
          if (!isValidIsoYmd(checkInDate) || !isValidIsoYmd(checkOutDate)) {
            return { abortPersist: true, result: { status: 400, body: { success: false, error: 'Valid Check-In and Check-Out dates are required.' } } };
          }
          if (checkOutDate < checkInDate) {
            return { abortPersist: true, result: { status: 400, body: { success: false, error: 'Check-Out date cannot be before Check-In date.' } } };
          }

          const scopeOfInv = (i: AnyRec | null | undefined): string => {
            const raw = String(i?.invoiceScope || '').toLowerCase().trim();
            if (raw === 'room_only' || raw === 'food_only') return raw;
            if (raw === 'only other services' && n(i?.foodCharges) > 0 && n(i?.roomCharges) <= 0) return 'food_only';
            if (raw === 'only booking' && i?.isFoodRoomSplitSettled === true) return 'room_only';
            return raw;
          };

          const clickedScope = scopeOfInv(clickedInv);
          const alreadySplit = clickedScope === 'room_only' || clickedScope === 'food_only';
          const wantSplit = Boolean(payload.wantSplit);
          const splitActive = payload.splitActive !== undefined ? Boolean(payload.splitActive) : alreadySplit || wantSplit;
          const tab = String(
            payload.tab || (alreadySplit ? (clickedScope === 'food_only' ? 'food' : 'room') : 'combined')
          ) as 'room' | 'food' | 'combined';
          const converting = !alreadySplit && wantSplit;
          const issueRoom = splitActive ? tab !== 'food' || converting : true;
          const issueFood = splitActive ? tab !== 'room' || converting : false;

          const roomNoList: string[] = Array.isArray(payload.roomNumbers)
            ? payload.roomNumbers.map((x: any) => String(x).trim()).filter(Boolean)
            : String(payload.roomNumbers || clickedInv.roomNumber || '101')
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean);
          const primaryRoom = roomNoList[0] || 'N/A';

          const origInDate = String(clickedInv.checkInDate || '').slice(0, 10);
          const origOutDate = String(clickedInv.checkOutDate || '').slice(0, 10);
          const nights =
            checkInDate === origInDate && checkOutDate === origOutDate && Number(clickedInv.nights) > 0
              ? Number(clickedInv.nights)
              : stayNights(checkInDate, checkOutDate);

          const roomChargesAmt = Math.max(0, r2(payload.roomCharges ?? 0));
          const extraBedAmt = Math.max(0, r2(payload.extraBedCharges ?? 0));
          const extraPersonAmt = Math.max(0, r2(payload.extraPersonCharges ?? 0));
          const earlyLateAmt = Math.max(0, r2(payload.earlyCheckInCharges ?? payload.earlyLateCharges ?? 0));
          const lateOnlyAmt = Math.max(0, r2(payload.lateCheckOutCharges ?? 0));
          const servicesAmt = Math.max(0, r2(payload.serviceCharges ?? 0));
          const fineAmt = Math.max(0, r2(payload.fineCharges ?? 0));
          const discountAmt = Math.max(0, r2(payload.discount ?? 0));

          const roomCh: BillCharge[] = [];
          const pushRm = (id: string, kind: BillCharge['kind'], description: string, amt: number, extra: Partial<BillCharge> = {}) => {
            if (amt > 0) roomCh.push({ id, kind, description, amount: r2(amt), roomNumber: primaryRoom, ...extra });
          };
          pushRm('edit-room', 'room', 'Room Charges', roomChargesAmt, { nights, rate: r2(roomChargesAmt / Math.max(1, nights)) });
          pushRm('edit-xbed', 'extra_bed', 'Extra Bed Charges', extraBedAmt);
          pushRm('edit-xpax', 'extra_person', 'Extra Person Charges', extraPersonAmt);
          pushRm('edit-early', 'early_checkin', 'Early Check-In / Late Check-Out Charges', earlyLateAmt);
          pushRm('edit-late', 'late_checkout', 'Late Check-Out Charges', lateOnlyAmt);
          pushRm('edit-svc', 'service', 'Water / Laundry / Other Services', servicesAmt);
          pushRm('edit-fine', 'fine', 'Room Damage / Fine', fineAmt);

          const rawFoodLines: AnyRec[] = Array.isArray(payload.foodLines) ? payload.foodLines : [];
          const gstOn = payload.gstOn !== undefined ? Boolean(payload.gstOn) : !clickedInv.isWithoutGst;
          const foodGstOn = payload.foodGstOn !== undefined ? Boolean(payload.foodGstOn) : gstOn;
          const effectiveRoomRate = gstOn
            ? baseSettings.roomGstRate > 0
              ? baseSettings.roomGstRate
              : n(clickedInv.gstRate) > 0
              ? n(clickedInv.gstRate)
              : 5
            : 0;
          const effectiveFoodRate = foodGstOn
            ? baseSettings.foodGstRate > 0
              ? baseSettings.foodGstRate
              : 5
            : 0;

          const foodCh: BillCharge[] = rawFoodLines
            .filter((l) => l && n(l.amount) > 0)
            .map((l, i) => ({
              id: `edit-food-${i}`,
              kind: 'food' as const,
              description: String(l.description || 'Restaurant & Food Charges').trim() || 'Restaurant & Food Charges',
              amount: r2(l.amount),
              date: String(l.date || checkOutDate || todayIst).slice(0, 10),
              roomNumber: primaryRoom,
              gstExempt: !foodGstOn,
              explicitGstRate: foodGstOn ? effectiveFoodRate : 0,
            }));

          if (issueRoom && roomCh.length === 0 && !(!splitActive && foodCh.length > 0)) {
            return {
              abortPersist: true,
              result: { status: 400, body: { success: false, error: 'Room Bill needs at least one charge greater than ₹0.' } },
            };
          }
          if (issueFood && foodCh.length === 0) {
            return {
              abortPersist: true,
              result: { status: 400, body: { success: false, error: 'Add at least one food line (amount above ₹0) to issue a Food Bill.' } },
            };
          }

          const toPays = (rows: AnyRec[], tag: string): BillPayment[] =>
            (Array.isArray(rows) ? rows : [])
              .filter((r) => r && n(r.amount) > 0)
              .map((r, i) => ({
                id: String(r.id || `${tag}-${Date.now()}-${i}`),
                amount: r2(r.amount),
                method: normalizePayMode(r.method || r.paymentMethod),
                date: String(r.date || todayIst).slice(0, 10),
                reference: r.reference || r.referenceNo || undefined,
                note:
                  tag === 'food'
                    ? 'Food Bill Settlement'
                    : tag === 'room'
                    ? 'Room Bill Settlement'
                    : undefined,
              }));

          const roomPays = toPays(payload.roomPayments, splitActive ? 'room' : 'pay');
          const foodPays = toPays(payload.foodPayments, 'food');
          const settingsForBill = {
            ...baseSettings,
            roomGstRate: effectiveRoomRate,
            foodGstRate: effectiveFoodRate,
            roomRateIncludesGst: false,
          };

          const roomBill = calculateBill({ charges: roomCh, payments: roomPays, discount: discountAmt, gstEnabled: gstOn && effectiveRoomRate > 0, settings: settingsForBill });
          const foodBill = calculateBill({ charges: foodCh, payments: foodPays, discount: 0, gstEnabled: foodGstOn && effectiveFoodRate > 0, settings: settingsForBill });
          const taggedRoomForCombined = roomCh.map((c) => ({
            ...c,
            gstExempt: c.kind === 'fine' ? true : !gstOn,
            explicitGstRate: c.kind === 'fine' ? 0 : gstOn ? effectiveRoomRate : 0,
          }));
          const combinedUnsplitBill = calculateBill({
            charges: [...taggedRoomForCombined, ...foodCh],
            payments: roomPays,
            discount: discountAmt,
            gstEnabled: (gstOn && effectiveRoomRate > 0) || (foodGstOn && effectiveFoodRate > 0),
            settings: settingsForBill,
          });

          const sameStayActive = hotelInvoices.filter(
            (i) =>
              i &&
              isActiveInvoice(i) &&
              !String(i.id || '').startsWith('FOLIO-') &&
              String(i.bookingId || '') === String(clickedInv.bookingId || '')
          );
          const matchedRoomInv = alreadySplit
            ? clickedScope === 'room_only'
              ? clickedInv
              : sameStayActive.find((i) => scopeOfInv(i) === 'room_only') || null
            : null;
          const matchedFoodInv = alreadySplit
            ? clickedScope === 'food_only'
              ? clickedInv
              : sameStayActive.find((i) => scopeOfInv(i) === 'food_only') || null
            : null;

          const supersedeIds = new Set<string>();
          if (!splitActive || converting) supersedeIds.add(String(clickedInv.id));
          else {
            if (issueRoom && matchedRoomInv) supersedeIds.add(String(matchedRoomInv.id));
            if (issueFood && matchedFoodInv) supersedeIds.add(String(matchedFoodInv.id));
          }
          const supersededInvList = hotelInvoices.filter((i) => supersedeIds.has(String(i.id)));
          const oldNumbers = supersededInvList.map((i) => i.invoiceNumber).filter(Boolean);
          const keepDate = String(clickedInv.dateCreated || todayIst).slice(0, 10);
          const allocDate = isValidIsoYmd(keepDate) ? new Date(`${keepDate}T12:00:00+05:30`) : new Date();
          const preserveInSnap = checkInDate === origInDate;
          const preserveOutSnap = checkOutDate === origOutDate;
          const commonExtra = {
            isFinalInvoice: true,
            bookingNo: clickedInv.bookingNo,
            notes: String(payload.notes ?? clickedInv.notes ?? '').trim(),
            revisedFromInvoiceNumber: oldNumbers.join(', ') || undefined,
            revisedFromInvoiceId: clickedInv.id,
            revisedAt: ctx.nowIso,
            ...(preserveInSnap && clickedInv.arrivalTime ? { arrivalTime: clickedInv.arrivalTime } : {}),
            ...(preserveOutSnap && (clickedInv.departureTime || clickedInv.checkOutTime)
              ? {
                  departureTime: clickedInv.departureTime || clickedInv.checkOutTime,
                  checkOutTime: clickedInv.checkOutTime || clickedInv.departureTime,
                }
              : {}),
            ...(preserveOutSnap && clickedInv.checkedOutDateTime
              ? { checkedOutDateTime: clickedInv.checkedOutDateTime }
              : {}),
            ...(preserveOutSnap && clickedInv.plannedCheckOutDate
              ? {
                  plannedCheckOutDate: clickedInv.plannedCheckOutDate,
                  isEarlyCheckOut: Boolean(clickedInv.isEarlyCheckOut ?? true),
                }
              : {}),
          };

          const created: AnyRec[] = [];
          const runningExistingInvoices: AnyRec[] = [...hotelInvoices];
          let roomId = '';

          if (issueRoom) {
            roomId = `INV-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
            const roomBillRef = splitActive ? roomBill : combinedUnsplitBill;
            const roomLegal = resolveLegalInvoiceSeries({
              gstEnabled: roomBillRef.isGstInvoice,
              isWithoutGst: !roomBillRef.isGstInvoice,
              taxableAmount: roomBillRef.taxableAmount,
              totalTax: roomBillRef.totalTax,
              hotelGstNumber: hotel?.gstNumber,
              hotelIsGstEnabled: hotel?.isGstEnabled !== false && effectiveRoomRate > 0,
              isExemptTransaction: roomBillRef.subtotal <= 0,
            });
            const roomAlloc = await deps.allocateInvoiceNumber(deps.db, {
              hotelId,
              series: roomLegal.series,
              settings: numberingSettings,
              existingInvoices: runningExistingInvoices as any,
              invoiceId: roomId,
              bookingId: clickedInv.bookingId || null,
              allocatedBy: caller.username || caller.role || 'Admin',
              date: allocDate,
            });
            const roomRecRaw = buildInvoiceRecord({
              id: roomId,
              invoiceNumber: roomAlloc.invoiceNumber,
              hotelId,
              bookingId: clickedInv.bookingId,
              checkInId: clickedInv.checkInId,
              guestName,
              guestMobile,
              guestAddress: clickedInv.guestAddress,
              companyName: clickedInv.companyName,
              guestGstNumber: clickedInv.guestGstNumber || clickedInv.gstNumber,
              roomNumbers: roomNoList.length > 0 ? roomNoList : [primaryRoom],
              checkInDate,
              checkOutDate,
              nights,
              bill: roomBillRef,
              paymentMethod: deriveMethodSummary(roomPays.length > 0 ? roomPays : [{ id: 'f', amount: 0, method: String(clickedInv.paymentMethod || 'Cash'), date: todayIst }]) || String(clickedInv.paymentMethod || 'Cash'),
              isSeparateInvoice: splitActive ? false : Boolean(clickedInv.isSeparateInvoice),
              parentInvoiceId: splitActive ? undefined : clickedInv.parentInvoiceId,
              invoiceScope: ['Only Booking', 'Only Other Services', 'Booking + Other Services'].includes(String(clickedInv.invoiceScope))
                ? (clickedInv.invoiceScope as any)
                : 'Booking + Other Services',
              dateCreated: keepDate,
              invoiceStatus: 'Finalized',
              extra: {
                ...commonExtra,
                financialYear: roomAlloc.financialYear,
                invoiceSeries: roomAlloc.series,
                ...(splitActive ? { isFoodRoomSplitSettled: true, invoiceScope: 'room_only' } : {}),
              },
            });
            if (splitActive) (roomRecRaw as AnyRec).foodCharges = 0;
            const roomRec = stampEntityVersion(roomRecRaw, null, ctx.nowIso, caller.username || 'Admin');
            created.push(roomRec);
            runningExistingInvoices.unshift(roomRec);
          }

          if (issueFood) {
            const foodId = `INV-FOOD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
            const foodLegal = resolveLegalInvoiceSeries({
              gstEnabled: foodBill.isGstInvoice,
              isWithoutGst: !foodBill.isGstInvoice,
              taxableAmount: foodBill.taxableAmount,
              totalTax: foodBill.totalTax,
              hotelGstNumber: hotel?.gstNumber,
              hotelIsGstEnabled: hotel?.isGstEnabled !== false && effectiveFoodRate > 0,
              isExemptTransaction: foodBill.subtotal <= 0,
            });
            const foodAlloc = await deps.allocateInvoiceNumber(deps.db, {
              hotelId,
              series: foodLegal.series,
              settings: numberingSettings,
              existingInvoices: runningExistingInvoices as any,
              invoiceId: foodId,
              bookingId: clickedInv.bookingId || null,
              suffix: '-F',
              allocatedBy: caller.username || caller.role || 'Admin',
              date: allocDate,
            });
            const foodRecRaw = buildInvoiceRecord({
              id: foodId,
              invoiceNumber: foodAlloc.invoiceNumber,
              hotelId,
              bookingId: clickedInv.bookingId,
              checkInId: clickedInv.checkInId,
              guestName,
              guestMobile,
              guestAddress: clickedInv.guestAddress,
              companyName: clickedInv.companyName,
              guestGstNumber: clickedInv.guestGstNumber || clickedInv.gstNumber,
              roomNumbers: roomNoList.length > 0 ? roomNoList : [primaryRoom],
              checkInDate,
              checkOutDate,
              nights,
              bill: foodBill,
              paymentMethod: deriveMethodSummary(foodPays) || String(clickedInv.paymentMethod || 'Cash'),
              isSeparateInvoice: true,
              parentInvoiceId: roomId || matchedRoomInv?.id,
              invoiceScope: 'Only Other Services',
              dateCreated: keepDate,
              invoiceStatus: 'Finalized',
              extra: {
                ...commonExtra,
                financialYear: foodAlloc.financialYear,
                invoiceSeries: foodAlloc.series,
                isFoodRoomSplitSettled: true,
                isSeparateInvoice: true,
                invoiceScope: 'food_only',
              },
            });
            (foodRecRaw as AnyRec).roomCharges = 0;
            const foodRec = stampEntityVersion(foodRecRaw, null, ctx.nowIso, caller.username || 'Admin');
            created.push(foodRec);
          }

          const newPrimaryRef = created[0];
          await markSupersededInRegistry(supersededInvList, newPrimaryRef);

          stateData.invoices = deduplicateInvoicesByBooking([
            ...(created as any),
            ...invoicesList.map((inv) =>
              supersedeIds.has(String(inv?.id))
                ? {
                    ...inv,
                    isSuperseded: true,
                    invoiceStatus: 'Superseded',
                    supersededByInvoiceId: newPrimaryRef.id,
                    supersededByInvoiceNumber: newPrimaryRef.invoiceNumber,
                    supersededAt: ctx.nowIso,
                  }
                : inv
            ),
          ]);

          // Keep matching Booking & Check-In synchronized with the reissued invoice totals & guest details
          const stayKeySet = new Set(
            [clickedInv.bookingId, clickedInv.checkInId].filter(Boolean).map(String)
          );
          const allActiveStayInvs = (stateData.invoices as AnyRec[]).filter(
            (i) =>
              i &&
              (i.hotelId || 'hotel-1') === hotelId &&
              isActiveInvoice(i) &&
              !String(i.id || '').startsWith('FOLIO-') &&
              (stayKeySet.has(String(i.bookingId || '')) || stayKeySet.has(String(i.checkInId || '')))
          );
          const aggGrand = r2(
            allActiveStayInvs.reduce(
              (s, inv) => s + r2(inv.totalAmount ?? inv.finalAmount ?? inv.grandTotal ?? 0),
              0
            )
          );
          const aggPaid = r2(
            allActiveStayInvs.reduce((s, inv) => s + r2(inv.paidAmount ?? inv.amountPaid ?? 0), 0)
          );
          const aggDue = Math.max(0, r2(aggGrand - aggPaid));
          const aggTax = r2(allActiveStayInvs.reduce((s, inv) => s + r2(inv.taxAmount ?? inv.gst ?? 0), 0));

          const dbBooking = bookingsList.find((b) => b && (b.hotelId || 'hotel-1') === hotelId && stayKeySet.has(String(b.id))) || null;
          if (dbBooking) {
            const updBkg = stampEntityVersion(
              {
                ...dbBooking,
                guestName,
                mobile: guestMobile,
                checkInDate,
                checkOutDate,
                nights,
                discount: discountAmt,
                discountAmount: discountAmt,
                isWithoutGst: !created[0].isWithoutGst ? false : true,
                gstInvoice: !created[0].isWithoutGst,
                gstRate: created[0].gstRate,
                taxAmount: aggTax,
                gstAmount: aggTax,
                totalPayable: aggGrand,
                totalAmount: aggGrand,
                amountPaid: aggPaid,
                dueAmount: aggDue,
                paymentStatus: aggDue <= 0 ? 'Paid' : aggPaid > 0 ? 'Partially Paid' : 'Unpaid',
              },
              dbBooking,
              ctx.nowIso,
              caller.username || 'Admin'
            );
            stateData.bookings = bookingsList.map((b) => (b && b.id === dbBooking.id ? updBkg : b));
          }

          const dbCheckin =
            checkinsList.find(
              (c) =>
                c &&
                (c.hotelId || 'hotel-1') === hotelId &&
                (stayKeySet.has(String(c.id)) || stayKeySet.has(String(c.bookingId || '')))
            ) || null;
          if (dbCheckin) {
            const updCi = stampEntityVersion(
              {
                ...dbCheckin,
                guestName,
                mobile: guestMobile,
                checkInDate,
                checkOutDate,
                nights,
                discount: discountAmt,
                discountAmount: discountAmt,
                isWithoutGst: created[0].isWithoutGst,
                gstRate: created[0].gstRate,
                gstAmount: aggTax,
                totalAmount: aggGrand,
                pendingAmount: aggDue,
              },
              dbCheckin,
              ctx.nowIso,
              caller.username || 'Admin'
            );
            stateData.checkins = checkinsList.map((c) => (c && c.id === dbCheckin.id ? updCi : c));
          }

          const grandAll = splitActive ? r2(roomBill.grandTotal + foodBill.grandTotal) : combinedUnsplitBill.grandTotal;
          const paidAll = splitActive ? r2(roomBill.receipts + foodBill.receipts) : combinedUnsplitBill.receipts;
          const dueAll = splitActive ? r2(roomBill.balance + foodBill.balance) : combinedUnsplitBill.balance;
          const label = !splitActive
            ? 'Combined Bill'
            : converting
            ? 'Split into Room Bill + Food Bill'
            : tab === 'room'
            ? 'Room Bill'
            : tab === 'food'
            ? 'Food Bill'
            : 'Room + Food Bills';
          const summary = `${label} edited for ${guestName} — ${oldNumbers.join(', ')} → ${created
            .map((c) => c.invoiceNumber)
            .join(' & ')} (Total ₹${grandAll.toFixed(2)}, Paid ₹${paidAll.toFixed(2)}, Due ₹${dueAll.toFixed(2)}).`;

          const auditEntry = {
            id: deps.generateAuditId('AUD-REI'),
            hotelId,
            timestamp: ctx.nowIso,
            dateTime: ctx.nowIso,
            action: 'Invoice Edited & Re-Issued (Authoritative)',
            performedBy: `${caller.username || caller.role || 'Admin'} (${caller.role || 'Admin'})`,
            details: summary,
          };
          stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

          return {
            result: {
              status: 200,
              body: {
                success: true,
                mergeMode: 'upsert',
                stateRevision: ctx.revision,
                created,
                supersededIds: Array.from(supersedeIds),
                summary,
                invoices: diffChangedHotelItems(invoicesList, stateData.invoices as AnyRec[], hotelId),
                bookings: diffChangedHotelItems(bookingsList, stateData.bookings as AnyRec[], hotelId),
                checkins: diffChangedHotelItems(checkinsList, stateData.checkins as AnyRec[], hotelId),
                auditLogs: [auditEntry],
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
