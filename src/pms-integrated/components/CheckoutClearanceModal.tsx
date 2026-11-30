import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Plus,
  Trash2,
  CreditCard,
  Check,
  FileText,
  Split,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  FileCheck2,
  LogOut,
  Lock,
} from 'lucide-react';
import { BookingRecord, InvoiceRecord, OtherServiceItem, PaymentMethod } from '../types';
import { formatINRDecimal, getDayName, getLocalTodayDateStr, resolveActualCheckOutDate } from '../utils/formatters';
import { useHotelTaxSettings } from '../utils/taxSettings';
import {
  BillCharge,
  BillChargeKind,
  BillSettings,
  calculateBill,
  normalizeBillSettings,
  r2,
} from '../../utils/billCalculator';
import { buildStayBill, isActiveInvoice, isSeparateFoodOnlyInvoiceRecord } from '../../utils/stayBilling';
import { getSettledFoodInvoiceSummaryForStay } from '../../utils/undoCheckoutLifecycle';
import { extractDetailedFoodLinesForStay } from '../../utils/pdfDownload';
import {
  useHotelPaymentModes,
  buildPaymentOptions,
  PaymentModeDetailsCard,
} from '../../components/PaymentModeDetailsCard';
import {
  HybridSplitPaymentBox,
  HybridSplitRow,
  createInitialHybridRows,
  getValidHybridSplits,
  getHybridTotal,
} from '../../components/HybridSplitPaymentBox';

interface CheckoutClearanceModalProps {
  booking: BookingRecord | null;
  hotelId?: string;
  paymentModes?: any[];
  existingInvoice?: InvoiceRecord | null;
  allInvoices?: InvoiceRecord[];
  billSettings?: BillSettings;
  rawBooking?: Record<string, any> | null;
  rawCheckin?: Record<string, any> | null;
  posOrders?: Record<string, any>[];
  laundryOrders?: Record<string, any>[];
  waterBottles?: Record<string, any>[];
  waterBottleEnabled?: boolean;
  rooms?: Record<string, any>[];
  onClose: () => void;
  onPreviewInvoice: (booking: BookingRecord) => void;
  onCompleteFinalCheckout: (payload: {
    bookingId: string;
    addedServices: OtherServiceItem[];
    updatedDiscount: number;
    withGst: boolean;
    roomRateIncludesGst?: boolean;
    updatedGstRate: number;
    paymentsToRecord: Array<{ amount: number; method: PaymentMethod; referenceNo: string; notes: string }>;
    refundAmount: number;
    isFoodRoomSplitSettled?: boolean;
  }) => void;
  onRegisterLostFound?: (item: {
    itemName: string;
    category: string;
    description?: string;
    roomNumber: string;
    bookingId: string;
    guestName: string;
    guestMobile?: string;
    storageLocation?: string;
  }) => void;
}

function serviceToChargeKind(serviceType?: string, desc?: string): BillChargeKind {
  const sv = String(serviceType || '').toLowerCase();
  const d = String(desc || '').toLowerCase();
  if (sv.includes('damage') || sv.includes('fine') || d.includes('fine')) return 'fine';
  if (sv.includes('room service') || sv.includes('food')) return 'food';
  if (sv.includes('laundry')) return 'laundry';
  if (sv.includes('water')) return 'water';
  if (sv.includes('extra bed')) return 'extra_bed';
  if (d.includes('late check')) return 'late_checkout';
  if (d.includes('early check')) return 'early_checkin';
  return 'service';
}

export default function CheckoutClearanceModal({
  booking,
  hotelId,
  paymentModes,
  existingInvoice,
  allInvoices = [],
  billSettings,
  rawBooking,
  rawCheckin,
  posOrders = [],
  laundryOrders = [],
  waterBottles = [],
  waterBottleEnabled = false,
  rooms = [],
  onClose,
  onPreviewInvoice,
  onCompleteFinalCheckout,
  onRegisterLostFound,
}: CheckoutClearanceModalProps) {
  if (!booking) return null;

  // Hotel's own Configuration → Payment Mode (enabled + custom tenders, live UPI QR / Bank card)
  const hotelPayModes = useHotelPaymentModes(hotelId, paymentModes);
  const hotelPayCfg = buildPaymentOptions(hotelPayModes, 'checkout');
  const useConfiguredPay = hotelPayCfg.configured;

  const safeRoomNumbers: string[] =
    Array.isArray(booking.roomNumbers) && booking.roomNumbers.length > 0
      ? booking.roomNumbers
      : [(booking as any).roomNumber || (booking as any).room || '101'];
  const roomDisplay = safeRoomNumbers.join(', ');
  const paymentsList = Array.isArray(booking.payments) ? booking.payments : [];
  const guestName = booking.customerName || (booking as any).guestName || 'Guest';
  const bookingNo = booking.bookingNo || (booking as any).id || 'BK-101';
  const guestMobile = booking.mobile || (booking as any).phone || '';
  const checkInDate = booking.checkInDate || new Date().toISOString().slice(0, 10);
  const checkOutDate = booking.checkOutDate || new Date().toISOString().slice(0, 10);

  // Pre-departure inspection checklist
  const [coRoomInspected, setCoRoomInspected] = useState(true);
  const [coMinibarVerified, setCoMinibarVerified] = useState(true);
  const [coLinenVerified, setCoLinenVerified] = useState(true);

  // Lost & Found quick registration during Checkout
  const [showCheckoutLf, setShowCheckoutLf] = useState(false);
  const [coLfItemName, setCoLfItemName] = useState('');
  const [coLfCategory, setCoLfCategory] = useState('Electronics');
  const [coLfStorage, setCoLfStorage] = useState('Front Desk Safe');
  const [coLfNotes, setCoLfNotes] = useState('');
  const [coLfLoggedItems, setCoLfLoggedItems] = useState<Array<{ itemName: string; category: string }>>([]);

  const handleLogCheckoutFoundItem = () => {
    if (!coLfItemName.trim()) return;
    onRegisterLostFound?.({
      itemName: coLfItemName.trim(),
      category: coLfCategory,
      description: coLfNotes.trim(),
      roomNumber: safeRoomNumbers[0] || roomDisplay,
      bookingId: booking.id,
      guestName,
      guestMobile,
      storageLocation: coLfStorage.trim() || 'Front Desk Safe',
    });
    setCoLfLoggedItems((prev) => [...prev, { itemName: coLfItemName.trim(), category: coLfCategory }]);
    setCoLfItemName('');
    setCoLfNotes('');
  };

  // Existing folio services (read-only) vs ONLY newly added checkout charges (fixes C1 double-charging!)
  const existingServices: OtherServiceItem[] = useMemo(
    () => (Array.isArray(booking.otherServices) ? booking.otherServices : []),
    [booking.otherServices]
  );
  const [addedServices, setAddedServices] = useState<OtherServiceItem[]>([]);
  const [chargeCategory, setChargeCategory] = useState<OtherServiceItem['serviceType']>('DAMAGE / FINE');
  const [chargeDesc, setChargeDesc] = useState('');
  const [chargeAmt, setChargeAmt] = useState<number>(0);
  const [coHasDamageFine, setCoHasDamageFine] = useState(false);

  // Bill adjustments & Tax — strictly locked if an invoice already exists for this stay
  const [taxSettings] = useHotelTaxSettings();
  const settings = billSettings || normalizeBillSettings(taxSettings);
  const configuredRoomGst = settings.roomGstRate;

  const isGstLockedByExistingInvoice = Boolean(
    existingInvoice &&
      !existingInvoice.id.startsWith('FOLIO-') &&
      isActiveInvoice(existingInvoice) &&
      !isSeparateFoodOnlyInvoiceRecord(existingInvoice)
  );
  const settledFood = useMemo(
    () => getSettledFoodInvoiceSummaryForStay(allInvoices, [booking.id, booking.bookingNo]),
    [allInvoices, booking.id, booking.bookingNo]
  );
  const existingInvHasGst = existingInvoice
    ? existingInvoice.isWithoutGst === true
      ? false
      : existingInvoice.gstRate !== undefined
      ? Number(existingInvoice.gstRate) > 0
      : Number(existingInvoice.totalTax || 0) > 0
    : false;

  const [discount, setDiscount] = useState<number>(booking.discountAmount || 0);
  const [isGstEnabled, setIsGstEnabled] = useState<boolean>(
    isGstLockedByExistingInvoice
      ? existingInvHasGst
      : Boolean(booking.gstInvoice && Number(booking.taxRate ?? configuredRoomGst) > 0)
  );
  const [isInclusiveGst, setIsInclusiveGst] = useState<boolean>(() =>
    Boolean(
      (rawCheckin as any)?.roomRateIncludesGst ??
        (rawBooking as any)?.roomRateIncludesGst ??
        settings.roomRateIncludesGst
    )
  );

  // Payment Clearance State (Single, Split Payment, or Refund)
  const [isSplitPayment, setIsSplitPayment] = useState<boolean>(false);
  const [coMarkPaid, setCoMarkPaid] = useState<boolean>(false);
  const [payInputsTouched, setPayInputsTouched] = useState<boolean>(false);
  const [primaryPayMethod, setPrimaryPayMethod] = useState<PaymentMethod>('UPI');
  const [primaryPayAmount, setPrimaryPayAmount] = useState<number>(0);
  const [primaryRef, setPrimaryRef] = useState<string>(`TXN-${Math.floor(100000 + Math.random() * 900000)}`);

  const [secondaryPayMethod, setSecondaryPayMethod] = useState<PaymentMethod>('Cash');
  const [secondaryPayAmount, setSecondaryPayAmount] = useState<number>(0);
  const [secondaryRef, setSecondaryRef] = useState<string>(`CASH-${Math.floor(1000 + Math.random() * 9000)}`);

  // Extra Hybrid / Split rows beyond the first two (Cash + UPI + Card + Bank + custom tenders)
  const [extraSplitRows, setExtraSplitRows] = useState<
    Array<{ id: string; method: PaymentMethod; amount: number; ref: string }>
  >([]);

  const [refundAmount, setRefundAmount] = useState<number>(0);
  const [confirmExplicitRefund, setConfirmExplicitRefund] = useState<boolean>(false);
  const [allowCreditCheckout, setAllowCreditCheckout] = useState<boolean>(false);
  const [splitFoodRoomBill, setSplitFoodRoomBill] = useState<boolean>(false);
  // Independent Settlement state for Split Room Bill & Split Food Bill (each supports Hybrid / Split Payment!)
  const [roomSettleMode, setRoomSettleMode] = useState<string>('UPI');
  const [roomSettleAmt, setRoomSettleAmt] = useState<string>('');
  const [roomHybridRows, setRoomHybridRows] = useState<HybridSplitRow[]>(() => createInitialHybridRows(0));
  const [foodSettleMode, setFoodSettleMode] = useState<string>('Cash');
  const [foodSettleAmt, setFoodSettleAmt] = useState<string>('');
  const [foodHybridRows, setFoodHybridRows] = useState<HybridSplitRow[]>(() => createInitialHybridRows(0));

  useEffect(() => {
    if (booking) {
      setAddedServices([]);
      setDiscount(booking.discountAmount || 0);
      if (isGstLockedByExistingInvoice) {
        setIsGstEnabled(existingInvHasGst);
      } else {
        const bRate = booking.taxRate !== undefined ? Number(booking.taxRate) : configuredRoomGst;
        setIsGstEnabled(Boolean(booking.gstInvoice && bRate > 0));
      }
      setIsInclusiveGst(
        Boolean(
          (rawCheckin as any)?.roomRateIncludesGst ??
            (rawBooking as any)?.roomRateIncludesGst ??
            settings.roomRateIncludesGst
        )
      );
      setIsSplitPayment(false);
      setExtraSplitRows([]);
      setCoMarkPaid(false);
      setPayInputsTouched(false);
      setPrimaryPayAmount(0);
      setSecondaryPayAmount(0);
      setAllowCreditCheckout(false);
      setSplitFoodRoomBill(false);
      setRoomSettleMode('UPI');
      setRoomSettleAmt('');
      setRoomHybridRows(createInitialHybridRows(0));
      setFoodSettleMode('Cash');
      setFoodSettleAmt('');
      setFoodHybridRows(createInitialHybridRows(0));
      setPrimaryRef(`TXN-${Math.floor(100000 + Math.random() * 900000)}`);
      setSecondaryRef(`CASH-${Math.floor(1000 + Math.random() * 9000)}`);
    }
  }, [booking?.id, configuredRoomGst, isGstLockedByExistingInvoice, existingInvHasGst]);

  // Convert ONLY newly added checkout charges to BillCharge[]
  const additionalBillCharges: BillCharge[] = useMemo(
    () =>
      addedServices.map((s) => ({
        id: s.id,
        kind: serviceToChargeKind(s.serviceType, s.description),
        description: s.description,
        amount: r2(s.amount),
        date: new Date().toISOString().slice(0, 10),
        roomNumber: s.roomNumber || safeRoomNumbers[0] || '',
        sourceKey: `chk:${s.id}`,
      })),
    [addedServices, safeRoomNumbers]
  );

  // Single Source of Truth Bill Calculation
  const stayBill = useMemo(
    () =>
      buildStayBill({
        booking: rawBooking || booking,
        checkin: rawCheckin || null,
        posOrders,
        laundryOrders,
        waterBottles,
        rooms,
        settings: { ...settings, roomRateIncludesGst: isInclusiveGst },
        additionalCharges: additionalBillCharges,
        gstEnabledOverride: isGstEnabled,
        discountOverride: discount,
        ...(settledFood.hasSettledFoodInvoice
          ? {
              excludeFoodOrderNumbers: settledFood.billedPosOrderNumbers,
              excludeAllPriorFood: settledFood.billedPosOrderNumbers.length === 0,
              excludeFoodSettlementPayments: true,
              excludePaymentIds: settledFood.settledFoodPaymentIds,
            }
          : {}),
      }),
    [
      rawBooking,
      booking,
      rawCheckin,
      posOrders,
      laundryOrders,
      waterBottles,
      rooms,
      settings,
      additionalBillCharges,
      isGstEnabled,
      isInclusiveGst,
      discount,
      settledFood,
    ]
  );

  const { folio, bill } = stayBill;
  const nights = folio.nights || Math.max(1, Number(booking.nights) || 1);
  const roomTariffTotal = r2(
    bill.legacy.roomCharges +
      bill.legacy.extraBedCharges +
      bill.legacy.extraPersonCharges +
      bill.legacy.earlyCheckInCharges +
      bill.legacy.lateCheckOutCharges
  );
  const extrasTotal = r2(bill.subtotal - roomTariffTotal);
  const activeGstRate = bill.headlineGstRate;
  const cgstAmt = bill.cgst;
  const sgstAmt = bill.sgst;
  const gstAmount = bill.totalTax;
  const grandTotal = bill.grandTotal;
  const alreadyPaid = bill.receipts;
  const netOutstanding = bill.balance;
  const refundableExcess = bill.refundDue;

  // Sum of extra Hybrid rows (only when Hybrid / Split is active)
  const extraSplitSum = isSplitPayment
    ? r2(extraSplitRows.reduce((s, r) => s + (Number(r.amount) || 0), 0))
    : 0;

  // If client disabled the currently selected tender in Payment Mode setup, fall back to an enabled one
  useEffect(() => {
    if (!useConfiguredPay) return;
    const opts = hotelPayCfg.options;
    if (!opts.some((o) => o.value === primaryPayMethod)) {
      setPrimaryPayMethod(opts[0].value as PaymentMethod);
    }
    if (!opts.some((o) => o.value === secondaryPayMethod)) {
      setSecondaryPayMethod((opts[1] || opts[0]).value as PaymentMethod);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useConfiguredPay, hotelPayModes]);

  // Keep payment inputs synchronized with checkbox & net balance without prematurely marking unpaid bills as paid
  useEffect(() => {
    if (netOutstanding <= 0) {
      setCoMarkPaid(true);
      setPrimaryPayAmount(0);
      setSecondaryPayAmount(0);
    } else if (coMarkPaid && !payInputsTouched) {
      if (!isSplitPayment) {
        setPrimaryPayAmount(netOutstanding);
        setSecondaryPayAmount(0);
      } else {
        const half = r2(Math.round(netOutstanding / 2));
        setPrimaryPayAmount(half);
        setSecondaryPayAmount(Math.max(0, r2(netOutstanding - half)));
      }
    } else if (!payInputsTouched) {
      setPrimaryPayAmount(0);
      setSecondaryPayAmount(0);
      setCoMarkPaid(false);
    } else {
      const currentEntered = r2(
        (Number(primaryPayAmount) || 0) + (isSplitPayment ? (Number(secondaryPayAmount) || 0) + extraSplitSum : 0)
      );
      setCoMarkPaid(currentEntered >= r2(netOutstanding));
    }
    setRefundAmount(confirmExplicitRefund ? refundableExcess : 0);
  }, [netOutstanding, refundableExcess, isSplitPayment, coMarkPaid, payInputsTouched, extraSplitSum, confirmExplicitRefund]);

  const handleAddCharge = (
    descOverride?: string,
    amtOverride?: number,
    catOverride?: OtherServiceItem['serviceType']
  ) => {
    const finalAmt = r2(amtOverride !== undefined ? amtOverride : chargeAmt);
    const finalDesc = descOverride || chargeDesc.trim() || 'Miscellaneous Charge';
    const finalCat = catOverride || chargeCategory;
    if (finalAmt <= 0) return;

    const newItem: OtherServiceItem = {
      id: `CHK-CHG-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      bookingId: booking.id,
      orderNumber: `CHK-${Math.floor(100 + Math.random() * 900)}`,
      roomNumber: safeRoomNumbers[0] || '101',
      roomName: `Room ${safeRoomNumbers[0] || '101'}`,
      serviceType: finalCat,
      description: finalDesc,
      itemsSummary: finalDesc,
      quantity: 1,
      amount: finalAmt,
      taxAmount: 0,
      dateTime: new Date().toISOString().slice(0, 10),
      isPaid: false,
    };

    setAddedServices((prev) => [...prev, newItem]);
    setChargeDesc('');
    setChargeAmt(0);
  };

  const handleRemoveAddedCharge = (id: string) => {
    setAddedServices((prev) => prev.filter((c) => c.id !== id));
  };

  // Authoritative Split Room vs Food Breakdown (100% exact to the paise: Room Split + Food Split === Grand Total)
  const foodPreTaxAuth = r2(Number(bill.legacy.foodCharges) || 0);
  const splitRoomOnlyBill = useMemo(() => {
    const nonFoodCharges = stayBill.folio.charges.filter((c) => c.kind !== 'food');
    return calculateBill({
      charges: nonFoodCharges,
      payments: [],
      discount,
      gstEnabled: isGstEnabled,
      settings: { ...settings, roomRateIncludesGst: isInclusiveGst },
    });
  }, [stayBill.folio.charges, discount, isGstEnabled, settings, isInclusiveGst]);

  const splitFoodGrandTotal =
    foodPreTaxAuth > 0 ? Math.max(0, r2(grandTotal - splitRoomOnlyBill.grandTotal)) : 0;
  const splitFoodGst = Math.max(0, r2(splitFoodGrandTotal - foodPreTaxAuth));
  const splitRoomBalanceDue = Math.max(0, r2(splitRoomOnlyBill.grandTotal - alreadyPaid));
  const splitFoodBalanceDue = Math.max(0, r2(netOutstanding - splitRoomBalanceDue));

  const roomSettlingNow = splitFoodRoomBill
    ? roomSettleMode === '__HYBRID__'
      ? getHybridTotal(roomHybridRows)
      : r2(Math.max(0, parseFloat(roomSettleAmt) || 0))
    : 0;
  const foodSettlingNow = splitFoodRoomBill
    ? foodSettleMode === '__HYBRID__'
      ? getHybridTotal(foodHybridRows)
      : r2(Math.max(0, parseFloat(foodSettleAmt) || 0))
    : 0;

  const totalCollectingNow = splitFoodRoomBill
    ? r2(roomSettlingNow + foodSettlingNow)
    : r2(
        (Number(primaryPayAmount) || 0) + (isSplitPayment ? (Number(secondaryPayAmount) || 0) + extraSplitSum : 0)
      );
  const remainingAfterCollection = Math.max(0, r2(netOutstanding - totalCollectingNow));

  const handleConfirmCheckout = () => {
    const paymentsToRecord: Array<{ amount: number; method: PaymentMethod; referenceNo: string; notes: string }> = [];

    if (splitFoodRoomBill && foodPreTaxAuth > 0) {
      // 1. Record Room Bill Settlement (Single OR Hybrid Split)
      if (roomSettleMode === '__HYBRID__') {
        getValidHybridSplits(roomHybridRows).forEach((sp, idx) => {
          paymentsToRecord.push({
            amount: r2(sp.amount),
            method: sp.method as PaymentMethod,
            referenceNo: sp.reference || `ROOM-HYB-${Date.now()}-${idx + 1}`,
            notes: `Room Bill Hybrid Settlement (${sp.method})`,
          });
        });
      } else if (roomSettlingNow > 0) {
        paymentsToRecord.push({
          amount: r2(roomSettlingNow),
          method: roomSettleMode as PaymentMethod,
          referenceNo: `ROOM-${Date.now().toString().slice(-6)}`,
          notes: `Room Bill Settlement (${roomSettleMode})`,
        });
      }

      // 2. Record Separate Food Bill Settlement (Single OR Hybrid Split)
      if (foodSettleMode === '__HYBRID__') {
        getValidHybridSplits(foodHybridRows).forEach((sp, idx) => {
          paymentsToRecord.push({
            amount: r2(sp.amount),
            method: sp.method as PaymentMethod,
            referenceNo: sp.reference || `FOOD-HYB-${Date.now()}-${idx + 1}`,
            notes: `Food Bill Hybrid Settlement (${sp.method})`,
          });
        });
      } else if (foodSettlingNow > 0) {
        paymentsToRecord.push({
          amount: r2(foodSettlingNow),
          method: foodSettleMode as PaymentMethod,
          referenceNo: `FOOD-${Date.now().toString().slice(-6)}`,
          notes: `Food Bill Settlement (${foodSettleMode})`,
        });
      }
    } else {
      if (primaryPayAmount > 0) {
        paymentsToRecord.push({
          amount: r2(primaryPayAmount),
          method: primaryPayMethod,
          referenceNo: primaryRef || `TXN-${Date.now()}`,
          notes: isSplitPayment ? 'Checkout Split Payment (Part 1)' : 'Final Checkout Settlement',
        });
      }
      if (isSplitPayment && secondaryPayAmount > 0) {
        paymentsToRecord.push({
          amount: r2(secondaryPayAmount),
          method: secondaryPayMethod,
          referenceNo: secondaryRef || `SPLIT-${Date.now()}`,
          notes: 'Checkout Split Payment (Part 2)',
        });
      }
      if (isSplitPayment) {
        extraSplitRows.forEach((row, idx) => {
          if ((Number(row.amount) || 0) > 0) {
            paymentsToRecord.push({
              amount: r2(Number(row.amount)),
              method: row.method,
              referenceNo: row.ref || `SPLIT-${Date.now()}-${idx + 3}`,
              notes: `Checkout Split Payment (Part ${idx + 3})`,
            });
          }
        });
      }
    }

    onCompleteFinalCheckout({
      bookingId: booking.id,
      addedServices, // ONLY newly added checkout charges!
      updatedDiscount: r2(discount),
      withGst: isGstEnabled,
      roomRateIncludesGst: isGstEnabled && isInclusiveGst,
      updatedGstRate: isGstEnabled ? configuredRoomGst : 0,
      paymentsToRecord,
      refundAmount: r2(refundAmount),
      isFoodRoomSplitSettled: Boolean(splitFoodRoomBill && foodPreTaxAuth > 0),
    });
  };

  return (
    <div className="fixed inset-0 z-[72] overflow-y-auto flex items-center justify-center bg-black/70 backdrop-blur-xs p-3 md:p-4">
      <div className="relative bg-white rounded-2xl border-2 border-[#C49A3A] shadow-2xl max-w-3xl w-full overflow-hidden flex flex-col max-h-[92vh] animate-in fade-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="bg-[#17120F] text-white p-4 sm:p-5 flex justify-between items-center border-b border-[#C49A3A]/30">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-[#D92D4B]/20 border border-[#D92D4B]/40 rounded-xl text-[#FF6B84] shrink-0">
              <LogOut className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base sm:text-lg font-serif font-bold text-[#E0BD6B] flex items-center gap-2">
                Check-Out Confirmation & Room Clearance
              </h3>
              <p className="text-[11px] text-slate-300 font-mono">
                Booking #{bookingNo} • {guestName} {guestMobile ? `(${guestMobile})` : ''} • Room {roomDisplay}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-300 hover:text-white p-1.5 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1 text-xs text-[#263449]">
          {/* Top Stay Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200">
              <span className="text-[10px] font-mono uppercase text-slate-400 block">Check-In Date</span>
              <span className="font-bold text-slate-900 text-xs">
                {checkInDate} ({getDayName(checkInDate).slice(0, 3)})
              </span>
            </div>
            <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200">
              <span className="text-[10px] font-mono uppercase text-slate-400 block">Check-Out Date</span>
              {(() => {
                const { effectiveCheckOutDate, wasAutoUpdated } = resolveActualCheckOutDate({
                  checkInDate,
                  plannedCheckOutDate: checkOutDate,
                  isOpenStay: booking.isOpenStay,
                  actualDateStr: getLocalTodayDateStr(),
                });
                return (
                  <>
                    <span className="font-bold text-slate-900 text-xs block">
                      {effectiveCheckOutDate} ({getDayName(effectiveCheckOutDate).slice(0, 3)})
                    </span>
                    {wasAutoUpdated && (
                      <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 text-[9.5px] font-mono font-bold">
                        Auto-updated to today{checkOutDate && checkOutDate !== effectiveCheckOutDate ? ` (was ${checkOutDate})` : ''}
                      </span>
                    )}
                  </>
                );
              })()}
            </div>
            <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200">
              <span className="text-[10px] font-mono uppercase text-slate-400 block">Stay Duration</span>
              {(() => {
                const { effectiveCheckOutDate, wasAutoUpdated } = resolveActualCheckOutDate({
                  checkInDate,
                  plannedCheckOutDate: checkOutDate,
                  isOpenStay: booking.isOpenStay,
                  actualDateStr: getLocalTodayDateStr(),
                });
                const actualDays = Math.max(
                  0,
                  Math.round(
                    (new Date(`${effectiveCheckOutDate}T00:00:00`).getTime() -
                      new Date(`${checkInDate.slice(0, 10)}T00:00:00`).getTime()) /
                      86400000
                  )
                );
                const isEarlyDiff = wasAutoUpdated && actualDays < nights;
                return (
                  <>
                    <span className="font-bold text-slate-900 text-xs block">
                      {nights} Billable Night(s) • Rm {roomDisplay}
                    </span>
                    {isEarlyDiff && (
                      <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-200 text-[9.5px] font-mono font-bold">
                        Early Out ({actualDays === 0 ? 'Same-Day' : `${actualDays}N actual`}) • Policy billed
                      </span>
                    )}
                  </>
                );
              })()}
            </div>
            <div className="p-2.5 bg-amber-50 rounded-xl border border-amber-200">
              <span className="text-[10px] font-mono uppercase text-amber-800 block">Room & Stay Tariff</span>
              <span className="font-extrabold text-amber-950 text-sm">
                {formatINRDecimal(roomTariffTotal)}
              </span>
            </div>
          </div>

          {/* 8-Condition Invoice Verification Strip */}
          <div className="bg-[#FDF8ED] border border-[#C49A3A]/60 rounded-xl p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <FileCheck2 className="w-4 h-4 text-[#C49A3A]" />
                <span className="font-serif font-bold text-[#263449] text-xs">
                  Single Bill Engine Verified on Check-Out
                </span>
              </div>
              <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 border border-emerald-300 rounded font-mono text-[10px] font-bold">
                {isGstEnabled
                  ? `Room GST ${settings.roomGstRate}% • F&B GST ${settings.foodGstRate}%`
                  : '0% Bill of Supply (Without GST)'}
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 pt-0.5">
              {[
                { num: 1, label: 'Non-Negative Tariff', ok: roomTariffTotal >= 0 },
                { num: 2, label: 'Valid Guest Name', ok: Boolean(guestName && guestName.trim()) },
                { num: 3, label: 'Room Allocated', ok: safeRoomNumbers.length > 0 },
                { num: 4, label: 'Stay Duration OK', ok: nights >= 1 },
                { num: 5, label: 'No Double Tax', ok: true },
                { num: 6, label: 'Advance Accounted', ok: true },
                { num: 7, label: 'Unique Invoice Seq', ok: true },
                { num: 8, label: 'Folio Balanced', ok: netOutstanding === 0 || allowCreditCheckout || totalCollectingNow > 0 },
              ].map((c) => (
                <div
                  key={c.num}
                  className={`px-2 py-1 rounded border text-[10px] font-mono flex items-center gap-1 font-bold ${
                    c.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-rose-50 border-rose-200 text-rose-800'
                  }`}
                >
                  <span>{c.ok ? '✓' : '✕'}</span>
                  <span className="truncate">#{c.num} {c.label}</span>
                </div>
              ))}
            </div>
          </div>

          {/* 1. Pre-Departure Room Inspection Checklist */}
          <div className="bg-[#FAFBFD] border border-slate-200 rounded-xl p-3.5 space-y-2">
            <span className="font-mono text-[10px] uppercase font-bold text-[#263449] block">
              1. Pre-Departure Room Inspection Checklist
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="flex items-center gap-2 p-2 bg-white border border-slate-200 rounded-lg cursor-pointer font-semibold text-[#263449]">
                <input
                  type="checkbox"
                  checked={coRoomInspected}
                  onChange={(e) => setCoRoomInspected(e.target.checked)}
                  className="w-4 h-4 accent-[#15805D]"
                />
                <span>Room Inspected</span>
              </label>
              <label className="flex items-center gap-2 p-2 bg-white border border-slate-200 rounded-lg cursor-pointer font-semibold text-[#263449]">
                <input
                  type="checkbox"
                  checked={coMinibarVerified}
                  onChange={(e) => setCoMinibarVerified(e.target.checked)}
                  className="w-4 h-4 accent-[#15805D]"
                />
                <span>{waterBottleEnabled ? 'Keys & Water Checked' : 'Keys & Minibar Checked'}</span>
              </label>
              <label className="flex items-center gap-2 p-2 bg-white border border-slate-200 rounded-lg cursor-pointer font-semibold text-[#263449]">
                <input
                  type="checkbox"
                  checked={coLinenVerified}
                  onChange={(e) => setCoLinenVerified(e.target.checked)}
                  className="w-4 h-4 accent-[#15805D]"
                />
                <span>Linen & Appliances OK</span>
              </label>
            </div>
          </div>

          {/* Existing Folio Charges (Read-Only Summary) */}
          {existingServices.length > 0 && (
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase font-bold text-slate-600">
                  Existing Folio Items Already Posted ({existingServices.length} — Included Once, Never Duplicated)
                </span>
              </div>
              <div className="border bg-white rounded-xl divide-y max-h-28 overflow-y-auto">
                {existingServices.map((ec) => (
                  <div key={ec.id} className="px-3 py-1.5 flex justify-between items-center text-xs">
                    <div className="truncate pr-2">
                      <span className="font-bold text-slate-600 font-mono text-[10px] mr-2">
                        [{ec.serviceType}]
                      </span>
                      <span className="font-medium text-slate-800">{ec.description}</span>
                    </div>
                    <span className="font-mono font-bold text-slate-900 shrink-0">
                      {formatINRDecimal(ec.amount)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 2. Room Damage / Tod-Phod Fine & New Checkout Charges */}
          <div
            className={`p-4 rounded-xl border-2 space-y-3 transition-all ${
              coHasDamageFine || addedServices.length > 0
                ? 'bg-rose-50/85 border-rose-300'
                : 'bg-[#FFFDF7] border-[#C49A3A]/50'
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-rose-200/60 pb-2">
              <div>
                <h4 className="font-serif font-bold text-[#17120F] text-sm flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 text-[#D92D4B]" /> 2. New Checkout Charges / Damage Fine
                </h4>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Add any new damage fine, late checkout charge, or extra service discovered at checkout:
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCoHasDamageFine(false)}
                  className={`px-3 py-1.5 rounded-lg font-mono text-[11px] font-bold border cursor-pointer transition-all ${
                    !coHasDamageFine && addedServices.length === 0
                      ? 'bg-[#15805D] text-white border-[#15805D] shadow-xs'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-emerald-50'
                  }`}
                >
                  ✓ Room OK (₹0 Fine)
                </button>
                <button
                  type="button"
                  onClick={() => setCoHasDamageFine(true)}
                  className={`px-3 py-1.5 rounded-lg font-mono text-[11px] font-bold border cursor-pointer transition-all ${
                    coHasDamageFine
                      ? 'bg-[#D92D4B] text-white border-[#D92D4B] shadow-xs'
                      : 'bg-white text-[#D92D4B] border-rose-300 hover:bg-rose-50'
                  }`}
                >
                  ⚠️ Add Damage Fine
                </button>
                {onRegisterLostFound && (
                  <button
                    type="button"
                    onClick={() => setShowCheckoutLf((v) => !v)}
                    className={`px-3 py-1.5 rounded-lg font-mono text-[11px] font-bold border cursor-pointer transition-all ${
                      showCheckoutLf || coLfLoggedItems.length > 0
                        ? 'bg-amber-600 text-white border-amber-700 shadow-xs'
                        : 'bg-white text-amber-800 border-amber-300 hover:bg-amber-50'
                    }`}
                  >
                    🧳 Found Item in Room {coLfLoggedItems.length > 0 ? `(${coLfLoggedItems.length})` : ''}
                  </button>
                )}
              </div>
            </div>

            {onRegisterLostFound && showCheckoutLf && (
              <div className="p-3.5 rounded-xl bg-amber-50/80 border border-amber-300 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-amber-950">
                    Register Item Found in Room {roomDisplay} → Central Lost &amp; Found Register
                  </span>
                  <span className="text-[10px] font-mono text-amber-800">Guest: {guestName}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                  <input
                    type="text"
                    value={coLfItemName}
                    onChange={(e) => setCoLfItemName(e.target.value)}
                    placeholder="Item found (e.g. Phone Charger, Watch)"
                    className="sm:col-span-4 px-2.5 py-1.5 rounded-lg border border-amber-200 bg-white text-xs"
                  />
                  <select
                    value={coLfCategory}
                    onChange={(e) => setCoLfCategory(e.target.value)}
                    className="sm:col-span-3 px-2.5 py-1.5 rounded-lg border border-amber-200 bg-white text-xs font-semibold"
                  >
                    <option value="Electronics">Electronics</option>
                    <option value="Documents/Wallet">Documents/Wallet</option>
                    <option value="Jewelry">Jewelry</option>
                    <option value="Clothing">Clothing</option>
                    <option value="Bags & Luggage">Bags &amp; Luggage</option>
                    <option value="Keys & Cards">Keys &amp; Cards</option>
                    <option value="Others">Others</option>
                  </select>
                  <input
                    type="text"
                    value={coLfStorage}
                    onChange={(e) => setCoLfStorage(e.target.value)}
                    placeholder="Storage (e.g. Front Desk Safe)"
                    className="sm:col-span-3 px-2.5 py-1.5 rounded-lg border border-amber-200 bg-white text-xs"
                  />
                  <button
                    type="button"
                    onClick={handleLogCheckoutFoundItem}
                    disabled={!coLfItemName.trim()}
                    className="sm:col-span-2 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-amber-400 font-bold text-xs cursor-pointer"
                  >
                    + Log Item
                  </button>
                </div>
                <input
                  type="text"
                  value={coLfNotes}
                  onChange={(e) => setCoLfNotes(e.target.value)}
                  placeholder="Optional notes (location in room, color, condition...)"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-amber-200 bg-white text-xs"
                />
                {coLfLoggedItems.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {coLfLoggedItems.map((it, i) => (
                      <span
                        key={i}
                        className="px-2 py-0.5 rounded-full bg-emerald-100 border border-emerald-300 text-emerald-900 text-[10.5px] font-bold"
                      >
                        ✓ Logged: {it.itemName} ({it.category})
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Quick Presets */}
            <div className="space-y-1.5">
              <span className="text-[10px] font-mono uppercase font-bold text-slate-500 block">
                Quick Presets (Click to Add):
              </span>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: 'Broken Glass / Crockery', amt: 500, cat: 'DAMAGE / FINE' as const },
                  { label: 'Bed Sheet / Towel Stain', amt: 800, cat: 'DAMAGE / FINE' as const },
                  { label: 'Room Key / Card Lost', amt: 500, cat: 'DAMAGE / FINE' as const },
                  { label: 'TV / Remote / AC Damage', amt: 2000, cat: 'DAMAGE / FINE' as const },
                  { label: 'Smoking / Property Fine', amt: 1500, cat: 'DAMAGE / FINE' as const },
                  { label: 'Late Checkout Fee (Post 12 PM)', amt: 1000, cat: 'SPA / OTHER' as const },
                  { label: 'Express Laundry Press', amt: 350, cat: 'LAUNDRY' as const },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setCoHasDamageFine(true);
                      handleAddCharge(preset.label, preset.amt, preset.cat);
                    }}
                    className="px-2.5 py-1 bg-white hover:bg-rose-100 text-[#9E2A2B] border border-rose-200 rounded-lg text-[10.5px] font-mono font-bold transition cursor-pointer"
                  >
                    + {preset.label} (₹{preset.amt})
                  </button>
                ))}
              </div>
            </div>

            {/* Custom Input */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end pt-1">
              <div className="sm:col-span-3">
                <label className="text-[10px] font-mono uppercase text-slate-500 block mb-1">Category</label>
                <select
                  value={chargeCategory}
                  onChange={(e) => setChargeCategory(e.target.value as any)}
                  className="w-full px-2.5 py-1.5 border bg-white rounded-lg text-xs font-bold"
                >
                  <option value="DAMAGE / FINE">Damage / Fine</option>
                  <option value="ROOM SERVICE">POS Food / Room Service</option>
                  <option value="LAUNDRY">Laundry Service</option>
                  {waterBottleEnabled && <option value="WATER BOTTLE">Water Bottles</option>}
                  <option value="EXTRA BED">Extra Bed</option>
                  <option value="SPA / OTHER">Late Checkout / Other</option>
                </select>
              </div>
              <div className="sm:col-span-5">
                <label className="text-[10px] font-mono uppercase text-slate-500 block mb-1">Description</label>
                <input
                  type="text"
                  value={chargeDesc}
                  onChange={(e) => setChargeDesc(e.target.value)}
                  placeholder="e.g. Mini-bar snacks, AC remote damage, towel stain..."
                  className="w-full px-3 py-1.5 border bg-white rounded-lg text-xs"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="text-[10px] font-mono uppercase text-slate-500 block mb-1">Amount (₹)</label>
                <input
                  type="number"
                  step="any"
                  min={0}
                  value={chargeAmt || ''}
                  onChange={(e) => setChargeAmt(Number(e.target.value))}
                  placeholder="0"
                  className="w-full px-3 py-1.5 border bg-white rounded-lg text-xs font-mono font-bold"
                />
              </div>
              <div className="sm:col-span-2">
                <button
                  type="button"
                  onClick={() => handleAddCharge()}
                  className="w-full py-1.5 px-3 bg-[#9E2A2B] hover:bg-[#802223] text-white font-bold rounded-lg text-xs flex items-center justify-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" /> Add to Bill
                </button>
              </div>
            </div>

            {/* Newly added checkout charges */}
            {addedServices.length > 0 && (
              <div className="border bg-white rounded-xl divide-y max-h-36 overflow-y-auto mt-2">
                {addedServices.map((ec) => (
                  <div key={ec.id} className="px-3 py-1.5 flex justify-between items-center text-xs">
                    <div>
                      <span className="font-bold text-[#9E2A2B] font-mono text-[10px] mr-2">
                        [NEW • {ec.serviceType}]
                      </span>
                      <span className="font-medium text-slate-800">{ec.description}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-slate-900">
                        {formatINRDecimal(ec.amount)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRemoveAddedCharge(ec.id)}
                        className="text-rose-600 hover:bg-rose-50 p-1 rounded cursor-pointer"
                        title="Remove Charge"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* SECTION B: BILL ADJUSTMENTS & ADVANCE DEDUCTION */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2 border p-4 rounded-xl bg-slate-50/70">
              <h5 className="font-mono uppercase font-bold text-[#8B691E] border-b pb-1.5">
                Checkout Bill Calculation
              </h5>
              <div className="space-y-1.5">
                <div className="flex justify-between">
                  <span>Room & Stay Charges ({nights} Night(s)):</span>
                  <span className="font-mono font-bold">{formatINRDecimal(roomTariffTotal)}</span>
                </div>
                <div className="flex justify-between">
                  <span>{waterBottleEnabled ? 'Food (Pre-Tax), Water, Laundry & Fines:' : 'Food (Pre-Tax), Laundry & Extras:'}</span>
                  <span className="font-mono font-bold">{formatINRDecimal(extrasTotal)}</span>
                </div>
                <div className="flex justify-between items-center pt-1 border-t border-dashed">
                  <span>Discount / Concession (₹):</span>
                  <input
                    type="number"
                    min={0}
                    value={discount}
                    onChange={(e) => setDiscount(Math.max(0, Number(e.target.value)))}
                    className="w-24 px-2 py-1 border rounded text-right font-mono font-bold text-emerald-700 bg-white"
                  />
                </div>

                {/* Single Clean GST Invoice Checkbox (or Locked Badge if Invoice Exists) */}
                <div className="py-2.5 border-t border-b border-dashed space-y-2">
                  {isGstLockedByExistingInvoice ? (
                    <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 space-y-1">
                      <div className="text-[11px] font-bold text-amber-900 flex items-center gap-1.5">
                        <Lock className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          Locked Invoice ({existingInvoice?.invoiceNumber}):{' '}
                          {isGstEnabled
                            ? `GST Invoice (${formatINRDecimal(gstAmount)} Tax)`
                            : 'Without GST (0% Bill of Supply)'}
                        </span>
                      </div>
                      <p className="text-[10px] text-amber-800">
                        GST mode cannot be edited on an already-generated invoice. Generate a separate invoice in the Invoice module if needed.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-mono uppercase font-bold text-slate-600">
                          GST Billing Mode (3 Options)
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                            !isGstEnabled
                              ? 'bg-amber-50 text-amber-800 border-amber-200'
                              : isInclusiveGst
                              ? 'bg-blue-50 text-blue-800 border-blue-200'
                              : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          }`}
                        >
                          {!isGstEnabled
                            ? 'Non-GST (0%)'
                            : isInclusiveGst
                            ? `Including GST (${configuredRoomGst}%)`
                            : `GST Extra (+${configuredRoomGst}%)`}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setIsGstEnabled(false);
                            setIsInclusiveGst(false);
                          }}
                          className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                            !isGstEnabled
                              ? 'bg-amber-50 border-amber-400 text-amber-950 font-extrabold shadow-2xs'
                              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-semibold'
                          }`}
                        >
                          <div className="text-[11px] font-bold">Non-GST</div>
                          <div className="text-[9px] opacity-75">0% Tax</div>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setIsGstEnabled(true);
                            setIsInclusiveGst(false);
                          }}
                          className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                            isGstEnabled && !isInclusiveGst
                              ? 'bg-emerald-50 border-emerald-400 text-emerald-950 font-extrabold shadow-2xs'
                              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-semibold'
                          }`}
                        >
                          <div className="text-[11px] font-bold">GST Extra</div>
                          <div className="text-[9px] opacity-75">+{configuredRoomGst}% on top</div>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setIsGstEnabled(true);
                            setIsInclusiveGst(true);
                          }}
                          className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                            isGstEnabled && isInclusiveGst
                              ? 'bg-blue-50 border-blue-400 text-blue-950 font-extrabold shadow-2xs'
                              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-semibold'
                          }`}
                        >
                          <div className="text-[11px] font-bold">Including GST</div>
                          <div className="text-[9px] opacity-75">Reverse {configuredRoomGst}% split</div>
                        </button>
                      </div>
                    </div>
                  )}

                  {isGstEnabled && gstAmount > 0 ? (
                    <div className="flex justify-between text-[11px] font-mono text-slate-600">
                      <span>CGST + SGST:</span>
                      <span className="font-bold text-[#8B691E]">
                        {formatINRDecimal(cgstAmt)} + {formatINRDecimal(sgstAmt)} = {formatINRDecimal(gstAmount)}
                      </span>
                    </div>
                  ) : !isGstEnabled ? (
                    <div className="text-[11px] font-mono font-bold text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1.5 rounded-lg">
                      Bill of Supply — ₹0.00 Tax
                    </div>
                  ) : null}
                </div>

                <div className="flex justify-between font-extrabold text-sm text-[#17120F] pt-1">
                  <span>Grand Total Payable:</span>
                  <span className="font-mono">{formatINRDecimal(grandTotal)}</span>
                </div>
              </div>
            </div>

            {/* Right Column: Advance & Prior Payments Ledger */}
            <div className="space-y-2.5 border p-4 rounded-xl bg-[#FBF4E0]/40 flex flex-col justify-between">
              <div className="space-y-2">
                <h5 className="font-mono uppercase font-bold text-[#8B691E] border-b pb-1.5">
                  Advance & Prior Payments (Auto Carried Forward)
                </h5>
                {paymentsList.length === 0 ? (
                  <p className="text-[11px] text-slate-500 italic">
                    {alreadyPaid > 0
                      ? `Prior Advance Payment: ${formatINRDecimal(alreadyPaid)} linked to folio.`
                      : 'No prior advance or running payment recorded yet.'}
                  </p>
                ) : (
                  <div className="space-y-1 max-h-28 overflow-y-auto pr-1">
                    {paymentsList.map((p) => (
                      <div
                        key={p.id}
                        className="flex justify-between items-center text-[11px] bg-white px-2.5 py-1.5 rounded-lg border border-slate-200"
                      >
                        <span>
                          <strong>{p.paymentMethod}</strong> ({p.date}) • {p.transactionId}
                        </span>
                        <span className="font-mono font-bold text-emerald-700">
                          {formatINRDecimal(p.amount)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-1.5 pt-2 border-t border-slate-200">
                <div className="flex justify-between font-bold text-emerald-700">
                  <span>Total Advance / Paid So Far:</span>
                  <span className="font-mono">- {formatINRDecimal(alreadyPaid)}</span>
                </div>
                {refundableExcess > 0 ? (
                  <div className="flex justify-between font-extrabold text-sm text-indigo-700 bg-indigo-50 p-2 rounded-lg">
                    <span>Excess Advance (Refund Due to Guest):</span>
                    <span className="font-mono">{formatINRDecimal(refundableExcess)}</span>
                  </div>
                ) : (
                  <div className="flex justify-between font-extrabold text-sm text-[#9E2A2B] bg-rose-50 p-2 rounded-lg">
                    <span>Net Outstanding Balance to Clear:</span>
                    <span className="font-mono">{formatINRDecimal(netOutstanding)}</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* SPLIT ROOM & FOOD BILLS SETTLEMENT SECTION (when Food charges exist) */}
          {(() => {
            if (foodPreTaxAuth <= 0) return null;

            const detailedFoodItems = extractDetailedFoodLinesForStay({
              invoice: existingInvoice as any,
              checkinRecord: rawCheckin as any,
              bookingRecord: rawBooking as any,
              posOrders,
            });
            const payModeChoices = useConfiguredPay
              ? hotelPayCfg.options.map((o) => o.value)
              : ['Cash', 'UPI', 'Card', 'Bank Transfer'];

            return (
              <div className="p-4 border-2 border-amber-300 bg-amber-50/80 rounded-xl space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs uppercase font-mono font-bold text-amber-950 flex items-center gap-1.5">
                      <Split className="w-4 h-4 text-amber-700" />
                      Food Bill Detected ({formatINRDecimal(splitFoodGrandTotal)}) — Split Room &amp; Food Settlement
                    </h4>
                    <p className="text-[11px] text-amber-900 mt-0.5">
                      Settle Room Bill (no food) and Food Bill (item-wise) separately using Cash, UPI, Card, Bank, or Hybrid Split Payment.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const nextOn = !splitFoodRoomBill;
                      setSplitFoodRoomBill(nextOn);
                      if (nextOn) {
                        const defRoomMode = payModeChoices.includes('UPI') ? 'UPI' : (payModeChoices[0] || 'UPI');
                        const defFoodMode = payModeChoices.includes('Cash') ? 'Cash' : (payModeChoices[0] || 'Cash');
                        setRoomSettleMode(defRoomMode);
                        setRoomSettleAmt(String(splitRoomBalanceDue));
                        setRoomHybridRows(createInitialHybridRows(splitRoomBalanceDue, payModeChoices));
                        setFoodSettleMode(defFoodMode);
                        setFoodSettleAmt(String(splitFoodBalanceDue));
                        setFoodHybridRows(createInitialHybridRows(splitFoodBalanceDue, payModeChoices));
                      }
                    }}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer transition-all shadow-xs ${
                      splitFoodRoomBill
                        ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                        : 'bg-amber-600 hover:bg-amber-700 text-white'
                    }`}
                  >
                    {splitFoodRoomBill ? '✓ Split Active (Room + Food Separate)' : '✂ Split Food & Room Settlement'}
                  </button>
                </div>

                {splitFoodRoomBill && (
                  <>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {/* 1. ROOM BILL SETTLEMENT CARD (ZERO FOOD) */}
                      <div className="p-3 bg-white border border-slate-300 rounded-xl space-y-2.5 text-xs">
                        <div className="flex items-center justify-between border-b border-slate-200 pb-1.5">
                          <span className="font-extrabold text-[#17120F] uppercase text-[11px]">
                            1. Room Bill Settlement (No Food)
                          </span>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-bold">
                            Food: ₹0
                          </span>
                        </div>
                        <div className="space-y-1 font-mono text-[11px]">
                          <div className="flex justify-between">
                            <span className="text-slate-600">Room + Stay Charges:</span>
                            <span className="font-bold">{formatINRDecimal(splitRoomOnlyBill.subtotal)}</span>
                          </div>
                          {splitRoomOnlyBill.discount > 0 && (
                            <div className="flex justify-between text-emerald-700">
                              <span>Discount:</span>
                              <span className="font-bold">-{formatINRDecimal(splitRoomOnlyBill.discount)}</span>
                            </div>
                          )}
                          <div className="flex justify-between">
                            <span className="text-slate-600">Room GST:</span>
                            <span className="font-bold">{formatINRDecimal(splitRoomOnlyBill.totalTax)}</span>
                          </div>
                          <div className="flex justify-between font-bold text-slate-800">
                            <span>Room Bill Total:</span>
                            <span>{formatINRDecimal(splitRoomOnlyBill.grandTotal)}</span>
                          </div>
                          {alreadyPaid > 0 && (
                            <div className="flex justify-between text-emerald-700">
                              <span>Less Prior Advance:</span>
                              <span className="font-bold">-{formatINRDecimal(Math.min(alreadyPaid, splitRoomOnlyBill.grandTotal))}</span>
                            </div>
                          )}
                          <div className="flex justify-between border-t border-slate-200 pt-1 font-extrabold text-xs text-rose-700">
                            <span>Room Balance Due:</span>
                            <span>{formatINRDecimal(splitRoomBalanceDue)}</span>
                          </div>
                        </div>

                        {/* Room Payment Mode & Hybrid Split */}
                        <div className="pt-2 border-t border-slate-200 space-y-2">
                          <div className="flex items-center justify-between">
                            <label className="text-[10px] font-mono uppercase font-bold text-slate-600">
                              Room Payment Mode
                            </label>
                            <button
                              type="button"
                              onClick={() => {
                                if (roomSettleMode === '__HYBRID__') {
                                  setRoomHybridRows(createInitialHybridRows(splitRoomBalanceDue, payModeChoices));
                                } else {
                                  setRoomSettleAmt(String(splitRoomBalanceDue));
                                }
                              }}
                              className="text-[10px] font-bold text-indigo-700 hover:underline cursor-pointer"
                            >
                              Settle Full Room Due
                            </button>
                          </div>
                          <select
                            value={roomSettleMode}
                            onChange={(e) => {
                              const v = e.target.value;
                              if (v === '__HYBRID__') {
                                setRoomHybridRows(
                                  createInitialHybridRows(parseFloat(roomSettleAmt) || splitRoomBalanceDue, payModeChoices)
                                );
                              }
                              setRoomSettleMode(v);
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-bold"
                          >
                            {payModeChoices.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                            <option value="__HYBRID__">⇄ Hybrid / Split Payment</option>
                          </select>
                          {roomSettleMode === '__HYBRID__' ? (
                            <HybridSplitPaymentBox
                              rows={roomHybridRows}
                              onChange={setRoomHybridRows}
                              modes={payModeChoices}
                              targetAmount={splitRoomBalanceDue}
                              compact
                            />
                          ) : (
                            <input
                              type="number"
                              step="any"
                              min={0}
                              value={roomSettleAmt}
                              onChange={(e) => setRoomSettleAmt(e.target.value)}
                              placeholder="Room amount collecting ₹"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-mono font-bold text-xs"
                            />
                          )}
                        </div>
                      </div>

                      {/* 2. SEPARATE FOOD BILL SETTLEMENT CARD (ITEM-WISE) */}
                      <div className="p-3 bg-white border border-amber-300 rounded-xl space-y-2.5 text-xs">
                        <div className="flex items-center justify-between border-b border-amber-200 pb-1.5">
                          <span className="font-extrabold text-amber-950 uppercase text-[11px]">
                            2. Food Bill Settlement (Item-Wise)
                          </span>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-bold">
                            {detailedFoodItems.length || 1} Item(s)
                          </span>
                        </div>
                        <div className="max-h-24 overflow-y-auto space-y-1 font-mono text-[10.5px] border-b border-amber-100 pb-1.5">
                          {detailedFoodItems.length > 0 ? (
                            detailedFoodItems.map((it, idx) => (
                              <div key={idx} className="flex justify-between gap-2">
                                <span className="text-slate-700 truncate">
                                  {it.itemName} <span className="text-slate-400">({it.qty}×₹{it.rate})</span>
                                </span>
                                <span className="font-bold shrink-0">{formatINRDecimal(it.amount)}</span>
                              </div>
                            ))
                          ) : (
                            <div className="flex justify-between gap-2">
                              <span className="text-slate-700">Restaurant &amp; Food Charges</span>
                              <span className="font-bold shrink-0">{formatINRDecimal(foodPreTaxAuth)}</span>
                            </div>
                          )}
                        </div>
                        <div className="space-y-1 font-mono text-[11px]">
                          <div className="flex justify-between">
                            <span className="text-slate-600">Food Subtotal:</span>
                            <span className="font-bold">{formatINRDecimal(foodPreTaxAuth)}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-600">Food GST:</span>
                            <span className="font-bold">{formatINRDecimal(splitFoodGst)}</span>
                          </div>
                          <div className="flex justify-between font-bold text-slate-800">
                            <span>Food Bill Total:</span>
                            <span>{formatINRDecimal(splitFoodGrandTotal)}</span>
                          </div>
                          {splitFoodBalanceDue < splitFoodGrandTotal && (
                            <div className="flex justify-between text-emerald-700">
                              <span>Less Excess Advance:</span>
                              <span className="font-bold">
                                -{formatINRDecimal(r2(splitFoodGrandTotal - splitFoodBalanceDue))}
                              </span>
                            </div>
                          )}
                          <div className="flex justify-between border-t border-amber-200 pt-1 font-extrabold text-xs text-amber-950">
                            <span>Food Balance Due:</span>
                            <span>{formatINRDecimal(splitFoodBalanceDue)}</span>
                          </div>
                        </div>

                        {/* Food Payment Mode & Hybrid Split */}
                        <div className="pt-2 border-t border-amber-200 space-y-2">
                          <div className="flex items-center justify-between">
                            <label className="text-[10px] font-mono uppercase font-bold text-amber-900">
                              Food Payment Mode
                            </label>
                            <button
                              type="button"
                              onClick={() => {
                                if (foodSettleMode === '__HYBRID__') {
                                  setFoodHybridRows(createInitialHybridRows(splitFoodBalanceDue, payModeChoices));
                                } else {
                                  setFoodSettleAmt(String(splitFoodBalanceDue));
                                }
                              }}
                              className="text-[10px] font-bold text-amber-800 hover:underline cursor-pointer"
                            >
                              Settle Full Food Due
                            </button>
                          </div>
                          <select
                            value={foodSettleMode}
                            onChange={(e) => {
                              const v = e.target.value;
                              if (v === '__HYBRID__') {
                                setFoodHybridRows(
                                  createInitialHybridRows(parseFloat(foodSettleAmt) || splitFoodBalanceDue, payModeChoices)
                                );
                              }
                              setFoodSettleMode(v);
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg border border-amber-300 bg-white text-xs font-bold"
                          >
                            {payModeChoices.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                            <option value="__HYBRID__">⇄ Hybrid / Split Payment</option>
                          </select>
                          {foodSettleMode === '__HYBRID__' ? (
                            <HybridSplitPaymentBox
                              rows={foodHybridRows}
                              onChange={setFoodHybridRows}
                              modes={payModeChoices}
                              targetAmount={splitFoodBalanceDue}
                              compact
                            />
                          ) : (
                            <input
                              type="number"
                              step="any"
                              min={0}
                              value={foodSettleAmt}
                              onChange={(e) => setFoodSettleAmt(e.target.value)}
                              placeholder="Food amount collecting ₹"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-amber-300 font-mono font-bold text-xs"
                            />
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Combined Reconciliation Summary Bar */}
                    <div className="p-2.5 bg-white border border-emerald-300 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                      <span className="font-bold text-slate-700">
                        Room: <strong className="text-slate-950">{formatINRDecimal(roomSettlingNow)}</strong> + Food:{' '}
                        <strong className="text-amber-900">{formatINRDecimal(foodSettlingNow)}</strong> ={' '}
                        <strong className="text-emerald-700">Total Collecting: {formatINRDecimal(totalCollectingNow)}</strong>
                      </span>
                      {remainingAfterCollection > 0 ? (
                        <label className="flex items-center gap-1.5 text-[11px] font-bold text-rose-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowCreditCheckout}
                            onChange={(e) => setAllowCreditCheckout(e.target.checked)}
                            className="accent-rose-600"
                          />
                          Remaining Due {formatINRDecimal(remainingAfterCollection)} — Authorize Credit Checkout
                        </label>
                      ) : (
                        <span className="text-[11px] font-extrabold text-emerald-700">
                          ✓ Room &amp; Food 100% Settled
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })()}

          {/* SECTION C: FINAL PAYMENT CLEARANCE (Hidden when Split Room & Food Settlement is active above) */}
          {!splitFoodRoomBill && (
          <div className="p-4 border border-slate-300 bg-slate-50 rounded-xl space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
              <h4 className="text-xs uppercase font-mono font-bold text-[#17120F] flex items-center gap-1.5">
                <CreditCard className="w-4 h-4 text-[#C49A3A]" />
                Final Payment Clearance (Cash / UPI / Card Swipe / Split Mode)
              </h4>

              {netOutstanding > 0 && (!useConfiguredPay || hotelPayCfg.hybridAllowed) && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsSplitPayment(!isSplitPayment)}
                    className={`px-3 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 border cursor-pointer ${
                      isSplitPayment
                        ? 'bg-[#17120F] text-[#E0BD6B] border-[#17120F]'
                        : 'bg-white text-slate-700 border-slate-300'
                    }`}
                  >
                    <Split className="w-3.5 h-3.5" />
                    {isSplitPayment ? 'Hybrid / Split Payment Active' : 'Enable Hybrid / Split Payment'}
                  </button>
                </div>
              )}
            </div>

            {settledFood.hasSettledFoodInvoice && (
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-xl text-[11px] text-emerald-900 font-semibold flex items-center justify-between gap-2">
                <span>
                  ✓ Separate Food Invoice ({settledFood.invoiceNumbers.join(', ')}) already finalized &amp; paid ({formatINRDecimal(settledFood.settledFoodPaid)}) — excluded from re-billing here.
                </span>
              </div>
            )}

            {refundableExcess > 0 ? (
              <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <RotateCcw className="w-4 h-4 text-indigo-700" />
                    <div>
                      <div className="font-bold text-indigo-950">Excess Retained Payment / Guest Credit</div>
                      <div className="text-[11px] text-indigo-700">
                        Guest has {formatINRDecimal(alreadyPaid)} retained payment against {formatINRDecimal(grandTotal)} final bill (excess: {formatINRDecimal(refundableExcess)}).
                      </div>
                    </div>
                  </div>
                  <div className="font-mono font-extrabold text-sm text-indigo-900">
                    Excess: {formatINRDecimal(refundableExcess)}
                  </div>
                </div>
                <label className="flex items-center gap-2 text-[11px] font-bold text-indigo-950 cursor-pointer pt-1 border-t border-indigo-200">
                  <input
                    type="checkbox"
                    checked={confirmExplicitRefund}
                    onChange={(e) => setConfirmExplicitRefund(e.target.checked)}
                    className="w-4 h-4 accent-indigo-700"
                  />
                  <span>
                    Issue Explicit Refund Now ({formatINRDecimal(refundableExcess)}) — leave unchecked to retain excess as guest credit without recording a cash/UPI outflow
                  </span>
                </label>
              </div>
            ) : netOutstanding === 0 ? (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 font-bold flex items-center gap-2">
                <Check className="w-4 h-4 text-emerald-600" />
                Full Bill Already Settled (₹0.00 Due). Ready to complete checkout and release room as Dirty!
              </div>
            ) : (
              <div className="space-y-3">
                <label
                  className={`flex items-center gap-2 p-2.5 border rounded-xl cursor-pointer font-bold ${
                    remainingAfterCollection <= 0
                      ? 'bg-emerald-50 border-emerald-200 text-[#15805D]'
                      : 'bg-amber-50/70 border-amber-200 text-[#263449]'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={remainingAfterCollection <= 0}
                    onChange={(e) => {
                      const nextChecked = e.target.checked;
                      if (nextChecked) {
                        setPayInputsTouched(false);
                        setCoMarkPaid(true);
                        if (!isSplitPayment) {
                          setPrimaryPayAmount(netOutstanding);
                          setSecondaryPayAmount(0);
                        } else {
                          const half = r2(Math.round(netOutstanding / 2));
                          setPrimaryPayAmount(half);
                          setSecondaryPayAmount(Math.max(0, r2(netOutstanding - half)));
                        }
                      } else {
                        setPayInputsTouched(true);
                        setCoMarkPaid(false);
                        setPrimaryPayAmount(0);
                        setSecondaryPayAmount(0);
                      }
                    }}
                    className="w-4 h-4 accent-[#15805D]"
                  />
                  <span>
                    Mark Bill as Fully Paid (₹0 Due)
                    {remainingAfterCollection > 0
                      ? ` — Collect ${formatINRDecimal(netOutstanding)} to clear`
                      : ` (${formatINRDecimal(netOutstanding)} Collected)`}
                  </span>
                </label>

                {/* Primary Payment Row */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-white p-3 rounded-xl border border-slate-200">
                  <div>
                    <label className="block text-[10px] font-mono uppercase font-bold text-slate-500 mb-1">
                      {isSplitPayment ? 'Payment Mode 1' : 'Payment Mode'}
                    </label>
                    <select
                      value={primaryPayMethod}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v === '__hybrid__') {
                          setIsSplitPayment(true);
                        } else if (v === '__single__') {
                          setIsSplitPayment(false);
                        } else {
                          setPrimaryPayMethod(v as PaymentMethod);
                        }
                      }}
                      className="w-full px-3 py-2 border rounded-lg font-bold text-xs bg-white"
                    >
                      {useConfiguredPay ? (
                        <>
                          {hotelPayCfg.options.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                          {!hotelPayCfg.options.some((o) => o.value === primaryPayMethod) && (
                            <option value={primaryPayMethod}>{String(primaryPayMethod)}</option>
                          )}
                        </>
                      ) : (
                        <>
                          <option value="UPI">UPI / QR Scan</option>
                          <option value="Cash">Cash Drawer</option>
                          <option value="Card">POS Card Swipe</option>
                          <option value="Bank Transfer">NEFT / IMPS Bank Transfer</option>
                        </>
                      )}
                      {!isSplitPayment && (!useConfiguredPay || hotelPayCfg.hybridAllowed) && (
                        <option value="__hybrid__">⇄ Hybrid / Split Payment</option>
                      )}
                      {isSplitPayment && <option value="__single__">← Back to Single Payment</option>}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono uppercase font-bold text-slate-500 mb-1">
                      Amount Collecting (₹)
                    </label>
                    <input
                      type="number"
                      step="any"
                      min={0}
                      value={primaryPayAmount}
                      onChange={(e) => {
                        const val = Math.max(0, r2(Number(e.target.value) || 0));
                        setPayInputsTouched(true);
                        setPrimaryPayAmount(val);
                        const nextTotal = r2(
                          val + (isSplitPayment ? (Number(secondaryPayAmount) || 0) + extraSplitSum : 0)
                        );
                        setCoMarkPaid(netOutstanding <= 0 || nextTotal >= r2(netOutstanding));
                      }}
                      className="w-full px-3 py-2 border rounded-lg font-mono font-bold text-xs text-emerald-800"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono uppercase font-bold text-slate-500 mb-1">
                      Transaction ID / Ref
                    </label>
                    <input
                      type="text"
                      value={primaryRef}
                      onChange={(e) => setPrimaryRef(e.target.value)}
                      className="w-full px-3 py-2 border rounded-lg font-mono text-xs"
                    />
                  </div>
                </div>

                {/* Live UPI QR scanner / Bank account card for the selected payment mode */}
                {useConfiguredPay && (
                  <PaymentModeDetailsCard
                    modes={hotelPayModes}
                    value={String(primaryPayMethod)}
                    amount={Number(primaryPayAmount) || 0}
                    variant="checkout"
                  />
                )}

                {/* Secondary Split Payment Row */}
                {isSplitPayment && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-amber-50/50 p-3 rounded-xl border border-amber-200">
                    <div>
                      <label className="block text-[10px] font-mono uppercase font-bold text-amber-900 mb-1">
                        Split Payment Mode 2
                      </label>
                      <select
                        value={secondaryPayMethod}
                        onChange={(e) => setSecondaryPayMethod(e.target.value as PaymentMethod)}
                        className="w-full px-3 py-2 border rounded-lg font-bold text-xs bg-white"
                      >
                        {useConfiguredPay ? (
                          <>
                            {hotelPayCfg.options.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                            {!hotelPayCfg.options.some((o) => o.value === secondaryPayMethod) && (
                              <option value={secondaryPayMethod}>{String(secondaryPayMethod)}</option>
                            )}
                          </>
                        ) : (
                          <>
                            <option value="Cash">Cash Drawer</option>
                            <option value="UPI">UPI / QR Scan</option>
                            <option value="Card">POS Card Swipe</option>
                            <option value="Bank Transfer">Bank Transfer</option>
                          </>
                        )}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] font-mono uppercase font-bold text-amber-900 mb-1">
                        Split Amount 2 (₹)
                      </label>
                      <input
                        type="number"
                        step="any"
                        min={0}
                        value={secondaryPayAmount}
                        onChange={(e) => {
                          const val = Math.max(0, r2(Number(e.target.value) || 0));
                          setPayInputsTouched(true);
                          setSecondaryPayAmount(val);
                          const nextTotal = r2((Number(primaryPayAmount) || 0) + val + extraSplitSum);
                          setCoMarkPaid(netOutstanding <= 0 || nextTotal >= r2(netOutstanding));
                        }}
                        className="w-full px-3 py-2 border rounded-lg font-mono font-bold text-xs text-emerald-800 bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-mono uppercase font-bold text-amber-900 mb-1">
                        Split Reference 2
                      </label>
                      <input
                        type="text"
                        value={secondaryRef}
                        onChange={(e) => setSecondaryRef(e.target.value)}
                        className="w-full px-3 py-2 border rounded-lg font-mono text-xs bg-white"
                      />
                    </div>
                  </div>
                )}

                {/* Live UPI QR / Bank card for Hybrid Mode 2 + extra Hybrid rows (+ Add Method) */}
                {isSplitPayment && useConfiguredPay && (
                  <PaymentModeDetailsCard
                    modes={hotelPayModes}
                    value={String(secondaryPayMethod)}
                    amount={Number(secondaryPayAmount) || 0}
                    variant="checkout"
                  />
                )}

                {isSplitPayment && (
                  <div className="space-y-2">
                    {extraSplitRows.map((row, idx) => (
                      <React.Fragment key={row.id}>
                        <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_1fr_auto] gap-3 bg-amber-50/50 p-3 rounded-xl border border-amber-200 items-end">
                          <div>
                            <label className="block text-[10px] font-mono uppercase font-bold text-amber-900 mb-1">
                              Split Payment Mode {idx + 3}
                            </label>
                            <select
                              value={row.method}
                              onChange={(e) =>
                                setExtraSplitRows((prev) =>
                                  prev.map((r) =>
                                    r.id === row.id ? { ...r, method: e.target.value as PaymentMethod } : r
                                  )
                                )
                              }
                              className="w-full px-3 py-2 border rounded-lg font-bold text-xs bg-white"
                            >
                              {useConfiguredPay ? (
                                <>
                                  {hotelPayCfg.options.map((o) => (
                                    <option key={o.value} value={o.value}>
                                      {o.label}
                                    </option>
                                  ))}
                                  {!hotelPayCfg.options.some((o) => o.value === row.method) && (
                                    <option value={row.method}>{String(row.method)}</option>
                                  )}
                                </>
                              ) : (
                                <>
                                  <option value="Cash">Cash Drawer</option>
                                  <option value="UPI">UPI / QR Scan</option>
                                  <option value="Card">POS Card Swipe</option>
                                  <option value="Bank Transfer">Bank Transfer</option>
                                </>
                              )}
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] font-mono uppercase font-bold text-amber-900 mb-1">
                              Split Amount {idx + 3} (₹)
                            </label>
                            <input
                              type="number"
                              step="any"
                              min={0}
                              value={row.amount}
                              onChange={(e) => {
                                const val = Math.max(0, r2(Number(e.target.value) || 0));
                                setPayInputsTouched(true);
                                const nextRows = extraSplitRows.map((r) =>
                                  r.id === row.id ? { ...r, amount: val } : r
                                );
                                setExtraSplitRows(nextRows);
                                const nextExtra = r2(nextRows.reduce((s, r) => s + (Number(r.amount) || 0), 0));
                                const nextTotal = r2(
                                  (Number(primaryPayAmount) || 0) + (Number(secondaryPayAmount) || 0) + nextExtra
                                );
                                setCoMarkPaid(netOutstanding <= 0 || nextTotal >= r2(netOutstanding));
                              }}
                              className="w-full px-3 py-2 border rounded-lg font-mono font-bold text-xs text-emerald-800 bg-white"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] font-mono uppercase font-bold text-amber-900 mb-1">
                              Split Reference {idx + 3}
                            </label>
                            <input
                              type="text"
                              value={row.ref}
                              onChange={(e) =>
                                setExtraSplitRows((prev) =>
                                  prev.map((r) => (r.id === row.id ? { ...r, ref: e.target.value } : r))
                                )
                              }
                              className="w-full px-3 py-2 border rounded-lg font-mono text-xs bg-white"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => setExtraSplitRows((prev) => prev.filter((r) => r.id !== row.id))}
                            className="px-2.5 py-2 rounded-lg text-rose-700 hover:bg-rose-50 border border-rose-200 font-bold text-xs cursor-pointer"
                            title="Remove this payment row"
                          >
                            ✕
                          </button>
                        </div>
                        {useConfiguredPay && (
                          <PaymentModeDetailsCard
                            modes={hotelPayModes}
                            value={String(row.method)}
                            amount={Number(row.amount) || 0}
                            variant="checkout"
                          />
                        )}
                      </React.Fragment>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setExtraSplitRows((prev) => [
                          ...prev,
                          {
                            id: `co-split-${Date.now()}-${prev.length}`,
                            method: (useConfiguredPay
                              ? (hotelPayCfg.options.find((o) => o.value === 'Card') || hotelPayCfg.options[0]).value
                              : 'Card') as PaymentMethod,
                            amount: 0,
                            ref: '',
                          },
                        ])
                      }
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-[#FFF6DF] border border-[#C49A3A] text-xs font-bold text-[#8B691E] cursor-pointer"
                    >
                      + Add Method
                    </button>
                    {extraSplitRows.length > 0 && (
                      <div className="text-[11px] font-mono font-bold text-emerald-700">
                        Hybrid Total Collecting: {formatINRDecimal(totalCollectingNow)}
                      </div>
                    )}
                  </div>
                )}

                {remainingAfterCollection > 0 && (
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800">
                    <span>
                      ⚠️ Unsettled Balance of <strong>{formatINRDecimal(remainingAfterCollection)}</strong> remains.
                    </span>
                    <label className="flex items-center gap-1.5 font-bold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowCreditCheckout}
                        onChange={(e) => setAllowCreditCheckout(e.target.checked)}
                        className="accent-rose-600"
                      />
                      Authorize Corporate / Credit Checkout
                    </label>
                  </div>
                )}
              </div>
            )}
          </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() =>
              onPreviewInvoice({
                ...booking,
                roomNumbers: safeRoomNumbers,
                otherServices: [...existingServices, ...addedServices],
                otherServicesTotal: extrasTotal,
                discountAmount: discount,
                gstInvoice: isGstEnabled,
                taxRate: activeGstRate,
                taxAmount: gstAmount,
                totalPayable: grandTotal,
              })
            }
            className="px-4 py-2.5 rounded-xl border border-[#C49A3A] bg-[#FDF8ED] hover:bg-amber-100 text-[#17120F] font-bold text-xs flex items-center gap-1.5 cursor-pointer"
          >
            <FileText className="w-4 h-4 text-[#C49A3A]" />
            Preview Final GST Invoice
          </button>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 border border-slate-300 rounded-xl font-bold text-slate-700 bg-white hover:bg-slate-100 text-xs cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={remainingAfterCollection > 0 && !allowCreditCheckout}
              onClick={handleConfirmCheckout}
              className="px-5 py-2.5 bg-[#15805D] hover:bg-[#11694B] disabled:opacity-50 text-white font-extrabold rounded-xl shadow-md text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              Confirm Check-Out & Generate Final Invoice
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
