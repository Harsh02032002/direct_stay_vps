/**
 * DirectStay PMS — Central Authoritative Backend Billing Engine
 *
 * Single authoritative server-side orchestrator reusing tested calculation primitives
 * (`billCalculator.ts`, hardened `folioCollector.ts`, `stayBilling.ts`, `posBilling.ts`,
 * `undoCheckoutLifecycle.ts`, `checkInExtraCharges.ts`, `stayTimeUtils.ts`, `reportingDates.ts`).
 */

import {
  BillCharge,
  BillPayment,
  BillResult,
  BillSettings,
  calculateBill,
  fromPaise,
  normalizeBillSettings,
  r2,
  sourceKeyFromId,
  toPaise,
} from '../utils/billCalculator';
import { collectStayCharges, kindFromLabel, stayNights } from '../utils/folioCollector';
import {
  reconcileScopedStayInvoice,
  resolveConsistentInvoiceTotals,
  InvoiceScopeType,
} from '../utils/stayBilling';
import { getSettledFoodInvoiceSummaryForStay } from '../utils/undoCheckoutLifecycle';
import {
  cleanOrderItemBaseName,
  computePosBill,
  getConfiguredMenuUnitPrice,
} from '../pms-integrated/utils/posBilling';
import { getTodayIst } from '../utils/reportingDates';
import { calculateEarlyCheckIn } from '../utils/stayTimeUtils';
import { getStateRevision } from './persistence';

type AnyRec = Record<string, any>;

export type BillingPreviewMode =
  | 'booking_quote'
  | 'checkin'
  | 'pos'
  | 'checkout'
  | 'checkout_revise'
  | 'split_reissue'
  | 'folio';

export type GstModeKey = 'gst_extra' | 'including_gst' | 'non_gst';

const n = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

const isActiveNonSupersededInvoice = (inv: AnyRec | null | undefined): boolean => {
  if (!inv) return false;
  if (inv.isSuperseded === true) return false;
  const st = String(inv.invoiceStatus || '').toLowerCase().trim();
  if (st === 'superseded' || st === 'cancelled' || st === 'void') return false;
  const typ = String(inv.invoiceType || '').toLowerCase().trim();
  if (inv.isCreditNote === true || typ === 'credit note' || String(inv.invoiceNumber || '').toUpperCase().startsWith('CN/')) {
    return false;
  }
  return true;
};

/** Resolves hotel record from pms_app_state data without unsafe cross-hotel leakage unless hotelId matches. */
export function resolveHotelRecord(stateData: AnyRec, hotelId: string): AnyRec | null {
  const hotels: AnyRec[] = Array.isArray(stateData?.hotels) ? stateData.hotels : [];
  return hotels.find((h) => h && String(h.id) === String(hotelId)) || null;
}

/**
 * Resolves authoritative BillSettings for a hotel from DB hotel record + optional persisted taxSettings
 * while strictly preserving intentional 0% GST rates and request overrides cleanly.
 */
export function resolveAuthoritativeBillSettings(
  hotelRecord: AnyRec | null,
  stateData?: AnyRec,
  hotelId?: string,
  overrides?: {
    roomGstRate?: number | null;
    foodGstRate?: number | null;
    roomRateIncludesGst?: boolean;
    taxOnAncillary?: boolean;
  }
): BillSettings {
  const taxList: AnyRec[] = Array.isArray(stateData?.taxSettings) ? stateData.taxSettings : [];
  const hotelTaxRec =
    taxList.find((t) => t && hotelId && String(t.hotelId || 'hotel-1') === String(hotelId)) || null;

  const base = normalizeBillSettings(hotelTaxRec, hotelRecord);
  const patched: BillSettings = { ...base };

  if (overrides?.roomGstRate !== undefined && overrides?.roomGstRate !== null && Number.isFinite(Number(overrides.roomGstRate))) {
    patched.roomGstRate = Math.max(0, r2(overrides.roomGstRate));
  }
  if (overrides?.foodGstRate !== undefined && overrides?.foodGstRate !== null && Number.isFinite(Number(overrides.foodGstRate))) {
    patched.foodGstRate = Math.max(0, r2(overrides.foodGstRate));
  }
  if (overrides?.roomRateIncludesGst !== undefined) {
    patched.roomRateIncludesGst = Boolean(overrides.roomRateIncludesGst);
  }
  if (overrides?.taxOnAncillary !== undefined) {
    patched.taxOnAncillary = Boolean(overrides.taxOnAncillary);
  }
  return patched;
}

/**
 * Exact paise-accurate multi-slab & inclusive-safe solver for Negotiated Settlement targets.
 * Finds the exact discount value >= baseDiscount so calculateBill(...).grandTotal <= targetGrandTotal
 * and matches targetGrandTotal to the nearest possible paise.
 */
export function solveNegotiatedTargetDiscount(params: {
  charges: BillCharge[];
  payments: BillPayment[];
  gstEnabled: boolean;
  settings: BillSettings;
  baseDiscount?: number;
  targetGrandTotal?: number | null;
}): { discount: number; negotiatedAdjustment: number; bill: BillResult } {
  const baseDisc = Math.max(0, r2(params.baseDiscount || 0));
  const baseBill = calculateBill({
    charges: params.charges,
    payments: params.payments,
    discount: baseDisc,
    gstEnabled: params.gstEnabled,
    settings: params.settings,
  });

  if (
    params.targetGrandTotal === undefined ||
    params.targetGrandTotal === null ||
    !Number.isFinite(Number(params.targetGrandTotal))
  ) {
    return { discount: baseBill.discount, negotiatedAdjustment: 0, bill: baseBill };
  }

  const targetPaise = Math.max(0, toPaise(params.targetGrandTotal));
  const baseGrandPaise = toPaise(baseBill.grandTotal);
  if (targetPaise >= baseGrandPaise) {
    return { discount: baseBill.discount, negotiatedAdjustment: 0, bill: baseBill };
  }

  const maxDiscPaise = toPaise(baseBill.subtotal);
  let lo = toPaise(baseBill.discount);
  let hi = maxDiscPaise;
  let bestDiscPaise = lo;
  let bestBill = baseBill;
  let bestDiff = Math.abs(baseGrandPaise - targetPaise);

  const evalAt = (discPaise: number): BillResult =>
    calculateBill({
      charges: params.charges,
      payments: params.payments,
      discount: fromPaise(discPaise),
      gstEnabled: params.gstEnabled,
      settings: params.settings,
    });

  // Binary search across integer paise space (grandTotal decreases monotonically as discount increases)
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = evalAt(mid);
    const candGrandPaise = toPaise(candidate.grandTotal);
    const diff = Math.abs(candGrandPaise - targetPaise);
    if (diff < bestDiff || (diff === bestDiff && candGrandPaise <= targetPaise && toPaise(bestBill.grandTotal) > targetPaise)) {
      bestDiff = diff;
      bestDiscPaise = mid;
      bestBill = candidate;
    }
    if (candGrandPaise === targetPaise) {
      bestDiscPaise = mid;
      bestBill = candidate;
      break;
    } else if (candGrandPaise > targetPaise) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // Sweep +/- 5 paise around the binary search optimum to find exact paise hit under half-up tax rounding
  const scanLo = Math.max(toPaise(baseBill.discount), bestDiscPaise - 5);
  const scanHi = Math.min(maxDiscPaise, bestDiscPaise + 5);
  for (let d = scanLo; d <= scanHi; d++) {
    const candidate = evalAt(d);
    const candGrandPaise = toPaise(candidate.grandTotal);
    const diff = Math.abs(candGrandPaise - targetPaise);
    if (diff < bestDiff || (diff === bestDiff && candGrandPaise === targetPaise)) {
      bestDiff = diff;
      bestDiscPaise = d;
      bestBill = candidate;
      if (diff === 0) break;
    }
  }

  return {
    discount: bestBill.discount,
    negotiatedAdjustment: r2(Math.max(0, bestBill.discount - baseBill.discount)),
    bill: bestBill,
  };
}

/** Resolves effective GST mode & rates safely without silently changing 0% -> 5%. */
export function resolveGstModeAndRates(params: {
  gstMode?: GstModeKey | null;
  gstEnabled?: boolean | null;
  roomGstRate?: number | null;
  foodGstRate?: number | null;
  hotelSettings: BillSettings;
  existingInvoice?: AnyRec | null;
  isNc?: boolean;
  allowUnlockedRateChange?: boolean;
}): {
  gstMode: GstModeKey;
  gstEnabled: boolean;
  roomRateIncludesGst: boolean;
  resolvedRoomGstRate: number;
  resolvedFoodGstRate: number;
} {
  if (params.isNc) {
    return {
      gstMode: 'non_gst',
      gstEnabled: false,
      roomRateIncludesGst: false,
      resolvedRoomGstRate: 0,
      resolvedFoodGstRate: 0,
    };
  }

  const inv = params.existingInvoice;
  const invLocked = Boolean(inv && !params.allowUnlockedRateChange);

  let gstMode: GstModeKey = params.gstMode || 'gst_extra';
  if (!params.gstMode) {
    if (invLocked && inv) {
      const invTotals = resolveConsistentInvoiceTotals(inv);
      if (inv.isWithoutGst === true || (invTotals.totalTax === 0 && n(inv.gstRate) <= 0)) {
        gstMode = 'non_gst';
      } else if (inv.roomRateIncludesGst) {
        gstMode = 'including_gst';
      } else {
        gstMode = 'gst_extra';
      }
    } else if (params.gstEnabled === false) {
      gstMode = 'non_gst';
    } else if (params.hotelSettings.roomRateIncludesGst) {
      gstMode = 'including_gst';
    } else if (params.hotelSettings.roomGstRate <= 0 && (params.roomGstRate === undefined || n(params.roomGstRate) <= 0)) {
      gstMode = 'non_gst';
    } else {
      gstMode = 'gst_extra';
    }
  }

  const gstEnabled = gstMode !== 'non_gst';
  const roomRateIncludesGst = gstMode === 'including_gst';

  let resolvedRoomGstRate = gstEnabled ? params.hotelSettings.roomGstRate : 0;
  if (gstEnabled) {
    if (invLocked && inv && n(inv.gstRate) > 0) {
      resolvedRoomGstRate = n(inv.gstRate);
    } else if (params.roomGstRate !== undefined && params.roomGstRate !== null && Number.isFinite(Number(params.roomGstRate))) {
      resolvedRoomGstRate = Math.max(0, r2(params.roomGstRate));
    }
  }

  const resolvedFoodGstRate =
    gstMode === 'non_gst' && params.foodGstRate === undefined
      ? 0
      : params.foodGstRate !== undefined && params.foodGstRate !== null && Number.isFinite(Number(params.foodGstRate))
      ? Math.max(0, r2(params.foodGstRate))
      : params.hotelSettings.foodGstRate;

  return {
    gstMode: resolvedRoomGstRate <= 0 && gstMode !== 'non_gst' && params.roomGstRate === 0 ? 'non_gst' : gstMode,
    gstEnabled: gstEnabled && resolvedRoomGstRate > 0,
    roomRateIncludesGst: roomRateIncludesGst && resolvedRoomGstRate > 0,
    resolvedRoomGstRate,
    resolvedFoodGstRate,
  };
}

/** Authoritative booking/walk-in quote computation using DB room catalog & hotel settings (zero extra-pax double pack). */
export function computeAuthoritativeBookingPricing(params: {
  stateData: AnyRec;
  hotelId: string;
  payload: AnyRec;
  allowExplicitZeroOrOverride?: boolean;
}) {
  const hotel = resolveHotelRecord(params.stateData, params.hotelId);
  const hotelRooms: AnyRec[] = (Array.isArray(params.stateData?.rooms) ? params.stateData.rooms : []).filter(
    (r) => r && String(r.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const serviceCatalog: AnyRec[] = (Array.isArray(params.stateData?.waterBottles) ? params.stateData.waterBottles : []).filter(
    (w) => w && w.recordType === 'service_catalog' && String(w.hotelId || 'hotel-1') === String(params.hotelId)
  );

  const p = params.payload || {};
  const isNc = Boolean(params.allowExplicitZeroOrOverride && p.isNc === true);
  const checkInDate = String(p.checkInDate || getTodayIst()).slice(0, 10);
  const checkOutDate = String(p.checkOutDate || checkInDate).slice(0, 10);
  const nights = stayNights(checkInDate, checkOutDate, p.nights);

  const baseSettings = resolveAuthoritativeBillSettings(hotel, params.stateData, params.hotelId);
  const gstInfo = resolveGstModeAndRates({
    gstMode: p.gstMode,
    gstEnabled: p.gstEnabled !== undefined ? Boolean(p.gstEnabled) : p.isWithoutGst === true ? false : undefined,
    roomGstRate: p.gstRate !== undefined ? n(p.gstRate) : undefined,
    hotelSettings: baseSettings,
    isNc,
    allowUnlockedRateChange: true,
  });
  const effectiveSettings: BillSettings = {
    ...baseSettings,
    roomGstRate: gstInfo.resolvedRoomGstRate,
    foodGstRate: gstInfo.resolvedFoodGstRate,
    roomRateIncludesGst: gstInfo.roomRateIncludesGst,
  };

  const charges: BillCharge[] = [];
  let baseRoomTariff = 0;
  let extraBedTotal = 0;
  let extraPersonTotal = 0;

  if (!isNc) {
    const bookedRoomsInput: AnyRec[] = Array.isArray(p.bookedRooms) ? p.bookedRooms : [];
    const reqsInput: AnyRec[] = Array.isArray(p.requirements) ? p.requirements : [];

    if (bookedRoomsInput.length > 0) {
      bookedRoomsInput.forEach((br, idx) => {
        const rn = String(br.roomNumber || p.roomNumber || '');
        const catalogRoom = hotelRooms.find((r) => String(r.number) === rn);
        const catalogRate = n(catalogRoom?.rate);
        const hasBrRate = br.rate !== undefined && br.rate !== null && br.rate !== '';
        const rate =
          params.allowExplicitZeroOrOverride && hasBrRate
            ? Math.max(0, r2(br.rate))
            : catalogRate > 0
            ? catalogRate
            : Math.max(0, r2(br.rate));
        const rmAmt = r2(rate * nights);
        baseRoomTariff = r2(baseRoomTariff + rmAmt);
        charges.push({
          id: `room-${rn || idx}`,
          kind: 'room',
          description: 'Room Charges',
          amount: rmAmt,
          rate,
          nights,
          roomNumber: rn,
          sourceKey: `room:${rn || idx}`,
        });
        if (br.hasExtraBed) {
          const cnt = Math.max(1, Math.floor(n(br.extraBedCount, 1)));
          const ebRate = Math.max(0, r2(br.extraBedRate ?? p.extraBedRate ?? hotel?.defaultExtraBedRate ?? 0));
          const ebNights = Math.max(1, Math.floor(n(br.extraBedNights, nights)));
          const ebAmt = r2(cnt * ebRate * ebNights);
          extraBedTotal = r2(extraBedTotal + ebAmt);
          if (ebAmt > 0) {
            charges.push({
              id: `xbed-${rn || idx}`,
              kind: 'extra_bed',
              description: `Extra Bed / Mattress (${cnt} × ₹${ebRate} × ${ebNights}N)`,
              amount: ebAmt,
              quantity: cnt,
              rate: ebRate,
              nights: ebNights,
              roomNumber: rn,
              sourceKey: `xbed:${rn || idx}`,
            });
          }
        }
      });
    } else if (reqsInput.length > 0) {
      reqsInput.forEach((req, idx) => {
        const assigned = Array.isArray(req.assignedRooms) && req.assignedRooms.length ? req.assignedRooms : [String(p.roomNumber || '')];
        const qty = Math.max(1, assigned.length || Math.floor(n(req.qty, 1)));
        const firstCatalog = hotelRooms.find((r) => String(r.number) === String(assigned[0] || '') || String(r.category) === String(req.category || ''));
        const rate = params.allowExplicitZeroOrOverride && req.unitPrice !== undefined && req.unitPrice !== ''
          ? Math.max(0, r2(req.unitPrice))
          : n(firstCatalog?.rate) || Math.max(0, r2(req.unitPrice));
        for (let i = 0; i < qty; i++) {
          const rn = String(assigned[i] || p.roomNumber || '');
          const rmAmt = r2(rate * nights);
          baseRoomTariff = r2(baseRoomTariff + rmAmt);
          charges.push({
            id: `room-${rn || `${idx}-${i}`}`,
            kind: 'room',
            description: 'Room Charges',
            amount: rmAmt,
            rate,
            nights,
            roomNumber: rn,
            sourceKey: `room:${rn || `${idx}-${i}`}`,
          });
        }
      });
    } else {
      const rn = String(p.roomNumber || (Array.isArray(p.roomNumbers) ? p.roomNumbers[0] : '') || '');
      const catalogRoom = hotelRooms.find((r) => String(r.number) === rn);
      const catalogRate = n(catalogRoom?.rate);
      const rate =
        params.allowExplicitZeroOrOverride && p.roomRate !== undefined && p.roomRate !== null && p.roomRate !== ''
          ? Math.max(0, r2(p.roomRate))
          : catalogRate > 0
          ? catalogRate
          : Math.max(0, r2(p.roomRate));
      baseRoomTariff = r2(rate * nights);
      charges.push({
        id: `room-${rn || 'primary'}`,
        kind: 'room',
        description: 'Room Charges',
        amount: baseRoomTariff,
        rate,
        nights,
        roomNumber: rn,
        sourceKey: `room:${rn || 'primary'}`,
      });
    }

    if (p.hasExtraBed && extraBedTotal <= 0) {
      const cnt = Math.max(1, Math.floor(n(p.extraBedCount, 1)));
      const ebRate = Math.max(0, r2(p.extraBedRate));
      const ebNights = Math.max(1, Math.floor(n(p.extraBedNights, nights)));
      extraBedTotal = r2(cnt * ebRate * ebNights);
      if (extraBedTotal > 0) {
        charges.push({
          id: 'xbed-booking',
          kind: 'extra_bed',
          description: `Extra Bed / Mattress (${cnt} × ₹${ebRate} × ${ebNights}N)`,
          amount: extraBedTotal,
          quantity: cnt,
          rate: ebRate,
          nights: ebNights,
          roomNumber: String(p.roomNumber || ''),
          sourceKey: 'xbed:booking',
        });
      }
    }

    const explicitEpApplied = n(p.extraPersonChargeApplied);
    const epCnt = p.hasExtraPerson ? Math.max(1, Math.floor(n(p.extraPersonCount, 1))) : Math.max(0, Math.floor(n(p.extraPersonCount, 0)));
    const epRate = Math.max(0, r2(p.extraPersonRate));
    const epNights = Math.max(1, Math.floor(n(p.extraPersonNights, nights)));
    extraPersonTotal =
      explicitEpApplied > 0 && p.hasExtraPerson !== false
        ? r2(explicitEpApplied)
        : p.hasExtraPerson && epRate > 0
        ? r2(epCnt * epRate * epNights)
        : 0;
    if (extraPersonTotal > 0) {
      charges.push({
        id: 'xpax-booking',
        kind: 'extra_person',
        description: epRate > 0 ? `Extra Person (${epCnt || 1} × ₹${epRate} × ${epNights}N)` : 'Extra Person Charges',
        amount: extraPersonTotal,
        quantity: epCnt || 1,
        rate: epRate || undefined,
        nights: epNights,
        roomNumber: String(p.roomNumber || ''),
        sourceKey: 'xpax:booking',
      });
    }

    const earlyFee =
      p.earlyCheckInCharge !== undefined && Number(p.earlyCheckInCharge) > 0
        ? r2(p.earlyCheckInCharge)
        : p.checkInTime && hotel?.earlyCheckInEnabled
        ? calculateEarlyCheckIn(String(p.checkInTime), hotel as any).chargeAmount
        : 0;
    if (earlyFee > 0) {
      charges.push({
        id: 'early-booking',
        kind: 'early_checkin',
        description: 'Early Check-In Charges',
        amount: earlyFee,
        roomNumber: String(p.roomNumber || ''),
        sourceKey: 'early:booking',
      });
    }

    const lateFee = Math.max(0, r2(p.lateCheckOutCharge));
    if (lateFee > 0) {
      charges.push({
        id: 'late-booking',
        kind: 'late_checkout',
        description: 'Late Check-Out Charges',
        amount: lateFee,
        roomNumber: String(p.roomNumber || ''),
        sourceKey: 'late:booking',
      });
    }

    const extraLines: AnyRec[] = Array.isArray(p.extraCharges) ? p.extraCharges : [];
    extraLines.forEach((ec, i) => {
      if (!ec) return;
      const matchedCatalog = ec.serviceId
        ? serviceCatalog.find((s) => String(s.id) === String(ec.serviceId))
        : null;
      const amt = matchedCatalog
        ? Math.max(0, r2(matchedCatalog.configuredAmount ?? matchedCatalog.amount)) * Math.max(1, n(ec.quantity, 1))
        : Math.max(0, r2(ec.amount));
      if (amt <= 0) return;
      const kind = kindFromLabel(ec.category, ec.sourceType, ec.serviceType, ec.description);
      charges.push({
        id: String(ec.id || `extra-${i}`),
        kind,
        description: String(matchedCatalog?.serviceName || ec.description || ec.category || 'Service'),
        amount: r2(amt),
        date: String(ec.date || '').slice(0, 10),
        roomNumber: String(ec.roomNumber || p.roomNumber || ''),
        sourceKey: sourceKeyFromId(ec.id, ec.sourceType, ec.sourceId),
        gstExempt: Boolean(ec.isWithoutGst || ec.gstExempt),
      });
    });
  }

  const payments: BillPayment[] = (Array.isArray(p.payments) ? p.payments : [])
    .filter((pay) => pay && n(pay.amount) !== 0)
    .map((pay, i) => ({
      id: String(pay.id || `pay-${i}`),
      amount: r2(pay.amount),
      method: String(pay.paymentMethod || pay.method || 'Cash'),
      date: String(pay.date || pay.dateTime || checkInDate).slice(0, 10),
      reference: pay.referenceNo || pay.transactionId || pay.reference,
      note: pay.notes || pay.note || pay.paymentType,
    }));

  if (payments.length === 0 && n(p.advanceAmount) > 0) {
    const stayAdvKey = String(p.checkinId || p.bookingId || p.id || '').trim();
    payments.push({
      id: stayAdvKey ? `adv-${stayAdvKey}` : `adv-preview-${Date.now()}`,
      amount: r2(p.advanceAmount),
      method: String(p.paymentMethod || 'Cash'),
      date: checkInDate,
      note: 'Advance Deposit',
    });
  }

  const preDiscBill = calculateBill({
    charges,
    payments,
    discount: 0,
    gstEnabled: gstInfo.gstEnabled,
    settings: effectiveSettings,
  });

  const rawDiscVal = Math.max(0, n(p.discountValue ?? p.discount ?? p.discountAmount));
  const baseDiscount =
    p.discountType === 'percent' || p.discountType === 'percentage'
      ? r2((preDiscBill.subtotal * Math.min(100, rawDiscVal)) / 100)
      : Math.min(preDiscBill.subtotal, r2(rawDiscVal));

  const solved = solveNegotiatedTargetDiscount({
    charges,
    payments,
    gstEnabled: gstInfo.gstEnabled,
    settings: effectiveSettings,
    baseDiscount,
    targetGrandTotal: p.negotiatedTargetGrandTotal,
  });

  return {
    nights,
    baseRoomTariff,
    extraBedTotal,
    extraPersonTotal,
    gstMode: gstInfo.gstMode,
    isWithoutGst: !gstInfo.gstEnabled,
    isNc,
    resolvedSettings: effectiveSettings,
    charges,
    payments,
    baseDiscount,
    negotiatedAdjustment: solved.negotiatedAdjustment,
    bill: solved.bill,
  };
}

/**
 * Authoritative POS Order bill computation from DB `posItems` menu prices, hotel food GST rate,
 * item-level discounts + %/flat order discount (preserving item discounts!), packagingCharge & settlement target.
 */
export function computeAuthoritativePosBill(params: {
  stateData: AnyRec;
  hotelId: string;
  payload: AnyRec;
  allowManualPriceOverride?: boolean;
}) {
  const hotel = resolveHotelRecord(params.stateData, params.hotelId);
  const posItems: AnyRec[] = (Array.isArray(params.stateData?.posItems) ? params.stateData.posItems : []).filter(
    (it) => it && String(it.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const baseSettings = resolveAuthoritativeBillSettings(hotel, params.stateData, params.hotelId);
  const p = params.payload || {};

  const gstEnabled =
    p.applyGst === false || p.isWithoutGst === true || hotel?.isGstEnabled === false
      ? false
      : p.gstRate !== undefined && p.gstRate !== null
      ? n(p.gstRate) > 0
      : baseSettings.foodGstRate > 0;

  const foodGstRate = gstEnabled
    ? p.gstRate !== undefined && p.gstRate !== null && Number.isFinite(Number(p.gstRate))
      ? Math.max(0, r2(p.gstRate))
      : baseSettings.foodGstRate
    : 0;

  const rawItems: AnyRec[] = Array.isArray(p.items) ? p.items : [];
  const lineDetails: Array<{
    itemId?: string;
    itemName: string;
    variantName?: string;
    quantity: number;
    catalogUnitPrice: number;
    unitPrice: number;
    itemDiscount: number;
    lineNetPreDisc: number;
    taxRate: number;
  }> = [];

  const charges: BillCharge[] = [];
  let itemLevelDiscountPaise = 0;

  rawItems.forEach((rawLine, idx) => {
    if (!rawLine) return;
    const qty = Math.max(0, n(rawLine.quantity, 1));
    if (qty <= 0) return;

    const menuItem =
      posItems.find((m) => String(m.id) === String(rawLine.itemId || rawLine.menuItemId || '')) ||
      posItems.find(
        (m) =>
          String(m.name || '').trim().toLowerCase() ===
          cleanOrderItemBaseName(String(rawLine.itemName || rawLine.name || '')).toLowerCase()
      );

    let catalogUnitPrice = 0;
    const rawVariantName =
      rawLine.variantName !== undefined && rawLine.variantName !== null && String(rawLine.variantName).trim() !== ''
        ? String(rawLine.variantName)
        : rawLine.variant !== undefined && rawLine.variant !== null && String(rawLine.variant).trim() !== ''
        ? String(rawLine.variant)
        : rawLine.selectedVariant !== undefined && rawLine.selectedVariant !== null && String(rawLine.selectedVariant).trim() !== ''
        ? String(rawLine.selectedVariant)
        : undefined;
    if (menuItem) {
      const variants: AnyRec[] = Array.isArray(menuItem.variants) ? menuItem.variants : [];
      const matchedVariant = rawVariantName
        ? variants.find((v) => String(v?.name || '').trim().toLowerCase() === rawVariantName.trim().toLowerCase())
        : null;
      if (matchedVariant && matchedVariant.price !== undefined && matchedVariant.price !== null && Number(matchedVariant.price) === 0) {
        const addonExtra = getConfiguredMenuUnitPrice(
          { price: 0, addons: menuItem.addons },
          undefined,
          Array.isArray(rawLine.addons) ? rawLine.addons : undefined
        ).addonTotal;
        catalogUnitPrice = r2(addonExtra);
      } else {
        catalogUnitPrice = getConfiguredMenuUnitPrice(
          menuItem as any,
          rawVariantName,
          Array.isArray(rawLine.addons) ? rawLine.addons : undefined
        ).configuredUnitPrice;
      }
    }

    const rawClientPrice =
      rawLine.unitPrice !== undefined && rawLine.unitPrice !== null && rawLine.unitPrice !== ''
        ? rawLine.unitPrice
        : rawLine.price !== undefined && rawLine.price !== null && rawLine.price !== ''
        ? rawLine.price
        : undefined;
    const hasValidClientPrice = rawClientPrice !== undefined && Number.isFinite(Number(rawClientPrice));
    const clientUnitPrice = hasValidClientPrice ? r2(rawClientPrice) : catalogUnitPrice;
    const effectiveUnitPrice =
      menuItem && !params.allowManualPriceOverride
        ? catalogUnitPrice
        : hasValidClientPrice
        ? Math.max(0, clientUnitPrice)
        : catalogUnitPrice;

    const lineGross = r2(effectiveUnitPrice * qty);
    const lineItemDisc = Math.min(lineGross, Math.max(0, r2(rawLine.itemDiscount ?? rawLine.discount ?? 0)));
    itemLevelDiscountPaise += toPaise(lineItemDisc);

    const itemTaxRate = !gstEnabled
      ? 0
      : rawLine.taxRate !== undefined && Number.isFinite(Number(rawLine.taxRate)) && params.allowManualPriceOverride
      ? Math.max(0, r2(rawLine.taxRate))
      : menuItem?.taxRate !== undefined && Number.isFinite(Number(menuItem.taxRate))
      ? Math.max(0, r2(menuItem.taxRate))
      : foodGstRate;

    lineDetails.push({
      itemId: menuItem?.id || rawLine.itemId,
      itemName: String(menuItem?.name || rawLine.itemName || rawLine.name || `Item #${idx + 1}`),
      variantName: rawVariantName,
      quantity: qty,
      catalogUnitPrice,
      unitPrice: effectiveUnitPrice,
      itemDiscount: lineItemDisc,
      lineNetPreDisc: lineGross,
      taxRate: itemTaxRate,
    });

    if (lineGross > 0) {
      charges.push({
        id: String(rawLine.id || `pos-line-${idx}`),
        kind: 'food',
        description: `${String(menuItem?.name || rawLine.itemName || 'Food Item')}`,
        itemName: String(menuItem?.name || rawLine.itemName || 'Food Item'),
        amount: lineGross,
        quantity: qty,
        rate: effectiveUnitPrice,
        gstExempt: !gstEnabled || itemTaxRate <= 0,
        explicitGstRate: itemTaxRate,
        date: String(p.date || getTodayIst()).slice(0, 10),
      });
    }
  });

  const packagingCharge = Math.max(0, r2(p.packagingCharge ?? 0));
  if (packagingCharge > 0) {
    charges.push({
      id: 'pos-packaging',
      kind: 'service',
      description: 'Packaging Charges',
      amount: packagingCharge,
      gstExempt: !gstEnabled || foodGstRate <= 0,
      explicitGstRate: gstEnabled ? foodGstRate : 0,
      date: String(p.date || getTodayIst()).slice(0, 10),
    });
  }

  const posSettings: BillSettings = {
    ...baseSettings,
    roomGstRate: foodGstRate,
    foodGstRate,
    taxOnAncillary: gstEnabled,
    roomRateIncludesGst: false,
  };

  const subtotalBeforeDisc = fromPaise(charges.reduce((s, c) => s + toPaise(c.amount), 0));
  const itemLevelDiscount = fromPaise(itemLevelDiscountPaise);
  const netAfterItemDisc = Math.max(0, r2(subtotalBeforeDisc - itemLevelDiscount));
  const orderDiscInput = Math.max(0, n(p.orderDiscountValue ?? p.discountValue ?? p.discount ?? 0));
  const orderDiscountAmt =
    p.discountType === 'percent' || p.discountType === 'percentage'
      ? r2((netAfterItemDisc * Math.min(100, orderDiscInput)) / 100)
      : Math.min(netAfterItemDisc, r2(orderDiscInput));

  const combinedDiscount = Math.min(subtotalBeforeDisc, r2(itemLevelDiscount + orderDiscountAmt));

  const payments: BillPayment[] = (Array.isArray(p.payments) ? p.payments : [])
    .filter((pay) => pay && n(pay.amount) !== 0)
    .map((pay, i) => ({
      id: String(pay.id || `pos-pay-${i}`),
      amount: r2(pay.amount),
      method: String(pay.paymentMethod || pay.method || 'Cash'),
      date: String(pay.date || getTodayIst()).slice(0, 10),
    }));

  // Use solveNegotiatedTargetDiscount so both normal discounts & reverse GST negotiated settlement agree identically
  const solved = solveNegotiatedTargetDiscount({
    charges,
    payments,
    gstEnabled,
    settings: posSettings,
    baseDiscount: combinedDiscount,
    targetGrandTotal: p.settlementEnabled ? p.settlementFinalAmount ?? p.negotiatedTargetGrandTotal : p.negotiatedTargetGrandTotal,
  });

  // Also compute computePosBill metrics cleanly when single-rate order matches
  const posSummary = computePosBill({
    lines: lineDetails.map((l) => ({ unitPrice: l.unitPrice, qty: l.quantity })),
    discountEnabled: combinedDiscount > 0,
    discountType: 'fixed',
    discountValue: combinedDiscount,
    gstPct: foodGstRate,
    settlementEnabled: Boolean(p.settlementEnabled),
    settlementFinal:
      p.settlementFinalAmount !== undefined && p.settlementFinalAmount !== '' && Number.isFinite(Number(p.settlementFinalAmount))
        ? Number(p.settlementFinalAmount)
        : '',
  });

  return {
    lineDetails,
    packagingCharge,
    itemLevelDiscount,
    orderDiscount: orderDiscountAmt,
    gstEnabled,
    foodGstRate,
    resolvedSettings: posSettings,
    bill: solved.bill,
    posSummary,
  };
}

/**
 * Authoritative unified billing preview for Booking Quote, Check-In, Checkout,
 * Post-Checkout Revise, Split/Combined Reissue, and POS Orders.
 */
export function computeAuthoritativePreview(params: {
  stateData: AnyRec;
  hotelId: string;
  payload: AnyRec;
}) {
  const mode: BillingPreviewMode = params.payload?.mode || 'checkout';
  const p = params.payload || {};
  const stateRevision = getStateRevision(params.stateData);

  if (mode === 'pos') {
    const pos = computeAuthoritativePosBill({
      stateData: params.stateData,
      hotelId: params.hotelId,
      payload: p,
      allowManualPriceOverride: p.allowManualPriceOverride !== false,
    });
    return {
      mode,
      stateRevision,
      gstMode: pos.gstEnabled ? 'gst_extra' : 'non_gst',
      isWithoutGst: !pos.gstEnabled,
      isNc: false,
      validForIssue: pos.bill.grandTotal >= 0 && pos.lineDetails.length > 0,
      validationError: pos.lineDetails.length === 0 ? 'Add at least one POS item to calculate bill.' : undefined,
      resolvedSettings: pos.resolvedSettings,
      bill: pos.bill,
      pos,
      taxBreakdown: {
        taxableAmount: pos.bill.taxableAmount,
        cgst: pos.bill.cgst,
        sgst: pos.bill.sgst,
        totalTax: pos.bill.totalTax,
        grandTotal: pos.bill.grandTotal,
        taxRows: pos.bill.taxRows,
      },
      warnings: [] as string[],
    };
  }

  if (mode === 'booking_quote') {
    const quote = computeAuthoritativeBookingPricing({
      stateData: params.stateData,
      hotelId: params.hotelId,
      payload: p,
      allowExplicitZeroOrOverride: p.allowExplicitZeroOrOverride !== false,
    });
    return {
      mode,
      stateRevision,
      gstMode: quote.gstMode,
      isWithoutGst: quote.isWithoutGst,
      isNc: quote.isNc,
      validForIssue: true,
      resolvedSettings: quote.resolvedSettings,
      bill: quote.bill,
      folio: {
        nights: quote.nights,
        baseRoomTariff: quote.baseRoomTariff,
        extraBedTotal: quote.extraBedTotal,
        extraPersonTotal: quote.extraPersonTotal,
        charges: quote.charges,
        payments: quote.payments,
      },
      taxBreakdown: {
        taxableAmount: quote.bill.taxableAmount,
        cgst: quote.bill.cgst,
        sgst: quote.bill.sgst,
        totalTax: quote.bill.totalTax,
        grandTotal: quote.bill.grandTotal,
        taxRows: quote.bill.taxRows,
      },
      warnings: [] as string[],
    };
  }

  // Stay-based modes: checkin, checkout, checkout_revise, split_reissue, folio
  const hotel = resolveHotelRecord(params.stateData, params.hotelId);
  const hotelBookings: AnyRec[] = (Array.isArray(params.stateData?.bookings) ? params.stateData.bookings : []).filter(
    (b) => b && String(b.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const hotelCheckins: AnyRec[] = (Array.isArray(params.stateData?.checkins) ? params.stateData.checkins : []).filter(
    (c) => c && String(c.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const hotelInvoices: AnyRec[] = (Array.isArray(params.stateData?.invoices) ? params.stateData.invoices : []).filter(
    (i) => i && String(i.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const hotelRooms: AnyRec[] = (Array.isArray(params.stateData?.rooms) ? params.stateData.rooms : []).filter(
    (r) => r && String(r.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const hotelPosOrders: AnyRec[] = (Array.isArray(params.stateData?.posOrders) ? params.stateData.posOrders : []).filter(
    (o) => o && String(o.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const hotelWaterBottles: AnyRec[] = (Array.isArray(params.stateData?.waterBottles) ? params.stateData.waterBottles : []).filter(
    (w) => w && String(w.hotelId || 'hotel-1') === String(params.hotelId)
  );
  const hotelLaundryOrders: AnyRec[] = (Array.isArray(params.stateData?.laundryOrders) ? params.stateData.laundryOrders : []).filter(
    (l) => l && String(l.hotelId || 'hotel-1') === String(params.hotelId)
  );

  const dbBooking =
    (p.bookingId ? hotelBookings.find((b) => String(b.id) === String(p.bookingId)) : null) ||
    (p.checkinId ? hotelBookings.find((b) => String(b.id) === String(p.checkinId)) : null) ||
    null;
  const dbCheckin =
    (p.checkinId ? hotelCheckins.find((c) => String(c.id) === String(p.checkinId)) : null) ||
    (p.bookingId
      ? hotelCheckins.find((c) => String(c.id) === String(p.bookingId) || String(c.bookingId || '') === String(p.bookingId))
      : null) ||
    null;

  const stayKeySet = new Set<string>(
    [dbBooking?.id, dbCheckin?.id, dbCheckin?.bookingId, p.bookingId, p.checkinId].filter(Boolean).map(String)
  );

  const activeStayInvoices = hotelInvoices.filter(
    (inv) =>
      isActiveNonSupersededInvoice(inv) &&
      (stayKeySet.has(String(inv.bookingId || '')) || stayKeySet.has(String(inv.checkInId || '')))
  );
  const existingPrimaryInv =
    (p.invoiceId ? hotelInvoices.find((i) => String(i.id) === String(p.invoiceId)) : null) ||
    activeStayInvoices.find((i) => !i.isSeparateInvoice) ||
    null;

  const isNc = Boolean(p.isNc ?? dbCheckin?.isNc ?? dbBooking?.isNc);
  const mergedBooking: AnyRec | null = dbBooking || p.booking ? { ...(dbBooking || {}), ...(p.booking || {}) } : null;
  const mergedCheckin: AnyRec | null = dbCheckin || p.checkin ? { ...(dbCheckin || {}), ...(p.checkin || {}) } : null;

  if (mergedCheckin && p.checkInDate) mergedCheckin.checkInDate = String(p.checkInDate).slice(0, 10);
  if (mergedCheckin && p.checkOutDate) mergedCheckin.checkOutDate = String(p.checkOutDate).slice(0, 10);
  if (mergedBooking && p.checkInDate) mergedBooking.checkInDate = String(p.checkInDate).slice(0, 10);
  if (mergedBooking && p.checkOutDate) mergedBooking.checkOutDate = String(p.checkOutDate).slice(0, 10);

  if (mergedCheckin && p.roomRate !== undefined) mergedCheckin.roomRate = Math.max(0, r2(p.roomRate));
  if (mergedCheckin && p.extraCharges) mergedCheckin.extraCharges = p.extraCharges;
  if (mergedCheckin && p.payments) mergedCheckin.payments = p.payments;
  if (mergedBooking && p.payments && !p.checkin?.payments) mergedBooking.payments = p.payments;
  if (isNc) {
    if (mergedBooking) {
      mergedBooking.isNc = true;
      mergedBooking.bookingAmount = 0;
      mergedBooking.roomSubtotal = 0;
    }
    if (mergedCheckin) {
      mergedCheckin.isNc = true;
      mergedCheckin.roomRate = 0;
    }
  }

  const baseSettings = resolveAuthoritativeBillSettings(hotel, params.stateData, params.hotelId);
  const allowUnlockedRateChange = mode === 'checkout_revise' || mode === 'split_reissue' || Boolean(p.allowGstModeChange);
  const gstInfo = resolveGstModeAndRates({
    gstMode: p.gstMode,
    gstEnabled: p.gstEnabledOverride,
    roomGstRate: p.overrideGstRate ?? p.gstRate,
    foodGstRate: p.overrideFoodGstRate ?? p.foodGstRate,
    hotelSettings: baseSettings,
    existingInvoice: existingPrimaryInv,
    isNc,
    allowUnlockedRateChange,
  });

  const effectiveSettings: BillSettings = {
    ...baseSettings,
    roomGstRate: gstInfo.resolvedRoomGstRate,
    foodGstRate: gstInfo.resolvedFoodGstRate,
    roomRateIncludesGst: gstInfo.roomRateIncludesGst,
  };

  // Preserve already-settled separate Food Bills (-F) so checkout doesn't double-bill them
  const primaryId = String(mergedBooking?.id || mergedCheckin?.id || p.bookingId || p.checkinId || '');
  const settledFood = primaryId
    ? getSettledFoodInvoiceSummaryForStay(hotelInvoices, [primaryId, ...Array.from(stayKeySet)])
    : { hasSettledFoodInvoice: false, billedPosOrderNumbers: [] as string[], settledFoodPaymentIds: [] as string[] };

  const rawDiscVal = p.discountOverride !== undefined ? n(p.discountOverride) : p.discount !== undefined ? n(p.discount) : undefined;
  const collected = collectStayCharges({
    booking: mergedBooking,
    checkin: mergedCheckin,
    posOrders: hotelPosOrders,
    waterBottles: hotelWaterBottles,
    laundryOrders: hotelLaundryOrders,
    rooms: hotelRooms,
    settings: effectiveSettings,
    additionalCharges: Array.isArray(p.additionalCharges) ? p.additionalCharges : undefined,
    additionalPayments: Array.isArray(p.additionalPayments) ? p.additionalPayments : undefined,
    discountOverride: rawDiscVal,
    gstEnabledOverride: gstInfo.gstEnabled,
    excludeFoodOrderNumbers: p.excludeFoodOrderNumbers ?? (settledFood.hasSettledFoodInvoice ? settledFood.billedPosOrderNumbers : undefined),
    excludeAllPriorFood: Boolean(p.excludeAllPriorFood),
    excludePaymentIds: p.excludePaymentIds ?? settledFood.settledFoodPaymentIds,
    excludeFoodSettlementPayments: p.excludeFoodSettlementPayments ?? settledFood.hasSettledFoodInvoice,
  });

  // Apply explicit category overrides (like FrontDeskView manual checkout bucket overrides) if present
  let finalCharges = collected.charges;
  const hasCategoryOverrides =
    p.overrideRoomCharges !== undefined ||
    p.overrideExtraBedCharges !== undefined ||
    p.overrideExtraPersonCharges !== undefined ||
    p.overrideFoodCharges !== undefined ||
    p.overrideWaterOrLaundryCharges !== undefined;

  if (hasCategoryOverrides) {
    finalCharges = collected.charges.map((ch) => {
      if (ch.kind === 'room' && p.overrideRoomCharges !== undefined) {
        return { ...ch, amount: Math.max(0, r2(p.overrideRoomCharges)) };
      }
      return ch;
    });
    const replaceKind = (kind: BillCharge['kind'], val: unknown, desc: string) => {
      if (val === undefined) return;
      finalCharges = finalCharges.filter((c) => c.kind !== kind);
      const amt = Math.max(0, r2(val));
      if (amt > 0) {
        finalCharges.push({
          id: `ov-${kind}`,
          kind,
          description: desc,
          amount: amt,
          sourceKey: `ov:${kind}`,
        });
      }
    };
    replaceKind('extra_bed', p.overrideExtraBedCharges, 'Extra Bed Charges');
    replaceKind('extra_person', p.overrideExtraPersonCharges, 'Extra Person Charges');
    replaceKind('food', p.overrideFoodCharges, 'Food & Restaurant Charges');
    if (p.overrideWaterOrLaundryCharges !== undefined) {
      finalCharges = finalCharges.filter((c) => c.kind !== 'water' && c.kind !== 'laundry');
      const wl = Math.max(0, r2(p.overrideWaterOrLaundryCharges));
      if (wl > 0) {
        finalCharges.push({
          id: 'ov-water-laundry',
          kind: 'other',
          description: 'Water & Laundry Charges',
          amount: wl,
          sourceKey: 'ov:water_laundry',
        });
      }
    }
  }

  // Handle scoped stay invoices ('Only Booking' / 'Only Room', 'Only Other Services', 'Booking + Other Services') cleanly
  const rawScope = String(p.scope || '').trim();
  const normalizedScope: InvoiceScopeType | undefined =
    rawScope === 'Only Room' || rawScope === 'Only Booking'
      ? 'Only Booking'
      : rawScope === 'Only Other Services'
      ? 'Only Other Services'
      : rawScope === 'Booking + Other Services' || rawScope === 'Combined' || rawScope === 'Entire Stay'
      ? 'Booking + Other Services'
      : undefined;
  const warnings: string[] = [];
  let validForIssue = true;
  let validationError: string | undefined;

  let resultBill: BillResult;
  if (normalizedScope && (normalizedScope === 'Only Booking' || normalizedScope === 'Only Other Services')) {
    const scoped = reconcileScopedStayInvoice({
      folio: { ...collected, charges: finalCharges },
      scope: normalizedScope,
      withGst: gstInfo.gstEnabled,
      settings: effectiveSettings,
      existingInvoicesForStay: hotelInvoices.filter(
        (inv) => inv && (stayKeySet.has(String(inv.bookingId || '')) || stayKeySet.has(String(inv.checkInId || '')))
      ),
      confirmedRefundAmount: p.confirmedRefundAmount !== undefined ? n(p.confirmedRefundAmount) : undefined,
      forceNoGstOverride: gstInfo.gstEnabled ? false : true,
      retainedInvoicesAlreadyExcludedFromPayments:
        p.excludeFoodSettlementPayments ?? settledFood.hasSettledFoodInvoice,
    });
    if (scoped.scopedCharges.length === 0 || (!isNc && scoped.bill.subtotal <= 0)) {
      validForIssue = false;
      validationError =
        normalizedScope === 'Only Other Services'
          ? 'No chargeable food, POS, laundry, water, or other service items found for this scope.'
          : 'No chargeable room tariff items found for this scope.';
    }
    resultBill = scoped.bill;
  } else {
    const preDisc = calculateBill({
      charges: finalCharges,
      payments: collected.payments,
      discount: 0,
      gstEnabled: gstInfo.gstEnabled,
      settings: effectiveSettings,
    });
    const baseDiscount =
      p.discountType === 'percent' || p.discountType === 'percentage'
        ? r2((preDisc.subtotal * Math.min(100, Math.max(0, n(p.discountValue)))) / 100)
        : collected.discount;
    const solved = solveNegotiatedTargetDiscount({
      charges: finalCharges,
      payments: collected.payments,
      gstEnabled: gstInfo.gstEnabled,
      settings: effectiveSettings,
      baseDiscount,
      targetGrandTotal: p.negotiatedTargetGrandTotal,
    });
    resultBill = solved.bill;
  }

  if (existingPrimaryInv && (existingPrimaryInv.isFinalInvoice || existingPrimaryInv.invoiceStatus === 'Finalized')) {
    const prevWasNoGst = existingPrimaryInv.isWithoutGst === true || n(existingPrimaryInv.gstRate) <= 0;
    if (prevWasNoGst !== !gstInfo.gstEnabled && mode !== 'checkout_revise' && mode !== 'split_reissue') {
      warnings.push('Finalized invoice GST/Non-GST mode is locked unless reissuing.');
    }
  }

  return {
    mode,
    stateRevision,
    gstMode: gstInfo.gstMode,
    isWithoutGst: !gstInfo.gstEnabled,
    isNc,
    validForIssue,
    validationError,
    resolvedSettings: effectiveSettings,
    bill: resultBill,
    folio: {
      nights: collected.nights,
      checkInDate: collected.checkInDate,
      checkOutDate: collected.checkOutDate,
      roomNumbers: collected.roomNumbers,
      charges: finalCharges,
      payments: collected.payments,
      discount: resultBill.discount,
      gstEnabled: gstInfo.gstEnabled,
    },
    taxBreakdown: {
      taxableAmount: resultBill.taxableAmount,
      cgst: resultBill.cgst,
      sgst: resultBill.sgst,
      totalTax: resultBill.totalTax,
      grandTotal: resultBill.grandTotal,
      taxRows: resultBill.taxRows,
    },
    warnings,
  };
}
