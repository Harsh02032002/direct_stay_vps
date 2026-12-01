import { Booking, Invoice, GuestCheckIn, HotelSettings, SubscriptionInvoice } from '../types';
import {
  amountToIndianWords,
  BillCharge,
  BillLedgerLine,
  BillPayment,
  BillResult,
  calculateBill,
  formatDateLabel,
  normalizeBillSettings,
  r2,
} from './billCalculator';
import { stayNights } from './folioCollector';
import { openPrintWindow } from './printDocument';
import { defaultGrcTerms, InvoicePrintData, renderGrcHtml, renderInvoiceHtml } from './printTemplates';
import {
  hotelToPrintHotel,
  resolveConsistentInvoiceTotals,
  resolveInvoiceSnapshotSchedule,
  toGrcPrintData,
} from './stayBilling';
import { showToast } from './toast';

function sanitizePdfText(input: unknown): string {
  const raw = String(input ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/→/g, 'to')
    .replace(/[•·]/g, '-')
    .replace(/[—–]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x20-\x7E]/g, '');
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function formatInr(amount: unknown): string {
  const num = Number(amount || 0);
  return `Rs. ${num.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function calcNights(inDate?: string, outDate?: string): number {
  if (!inDate || !outDate) return 1;
  const d1 = new Date(inDate);
  const d2 = new Date(outDate);
  const diff = Math.abs(d2.getTime() - d1.getTime());
  const days = Math.ceil(diff / (1000 * 60 * 60 * 24));
  return isNaN(days) || days <= 0 ? 1 : days;
}

class PdfCanvasBuilder {
  private ops: string[] = [];

  setFillRgb(r: number, g: number, b: number) {
    this.ops.push(`${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} rg`);
  }

  setStrokeRgb(r: number, g: number, b: number) {
    this.ops.push(`${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} RG`);
  }

  setLineWidth(w: number) {
    this.ops.push(`${w.toFixed(2)} w`);
  }

  fillRect(x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }

  strokeRect(x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
  }

  fillAndStrokeRect(x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re B`);
  }

  line(x1: number, yTop1: number, x2: number, yTop2: number) {
    const y1 = 841.89 - yTop1;
    const y2 = 841.89 - yTop2;
    this.ops.push(`${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }

  text(
    str: unknown,
    x: number,
    yTop: number,
    size = 10,
    bold = false,
    color: [number, number, number] = [38, 52, 73],
    align: 'left' | 'right' | 'center' = 'left'
  ) {
    const clean = sanitizePdfText(str);
    if (!clean) return;
    const rawLen = String(str ?? '')
      .replace(/₹/g, 'Rs. ')
      .replace(/[^\x20-\x7E]/g, '').length;
    const approxWidth = rawLen * size * (bold ? 0.54 : 0.50);
    let drawX = x;
    if (align === 'right') drawX = x - approxWidth;
    if (align === 'center') drawX = x - approxWidth / 2;
    const y = 841.89 - yTop;
    this.setFillRgb(color[0], color[1], color[2]);
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${drawX.toFixed(2)} ${y.toFixed(2)} Td (${clean}) Tj ET`);
  }

  buildPdfBytes(): Uint8Array {
    const contentStream = this.ops.join('\n');
    const encoder = new TextEncoder();
    const streamBytes = encoder.encode(contentStream);

    const objects: string[] = [
      `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
      `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n`,
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
      `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`,
      `5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`,
      `6 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    ];

    let fullStr = `%PDF-1.4\n`;
    const offsets: number[] = [];

    for (const obj of objects) {
      offsets.push(encoder.encode(fullStr).length);
      fullStr += obj;
    }

    const xrefOffset = encoder.encode(fullStr).length;
    fullStr += `xref\n0 ${objects.length + 1}\n`;
    fullStr += `0000000000 65535 f \n`;
    for (const off of offsets) {
      fullStr += `${String(off).padStart(10, '0')} 00000 n \n`;
    }
    fullStr += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

    return encoder.encode(fullStr);
  }
}

function triggerBlobDownload(bytes: Uint8Array, filename: string) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 500);
}

function extractInvoicePaymentItems(
  invoice: Invoice,
  checkinRecord?: GuestCheckIn | null
): BillPayment[] {
  const out: BillPayment[] = [];
  const seen = new Set<string>();
  const pushPay = (p: BillPayment) => {
    if (!p || Number(p.amount || 0) === 0) return;
    const k = p.id || `${p.date}|${p.method}|${p.amount}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ ...p, amount: r2(Number(p.amount)) });
  };

  if (Array.isArray(invoice.paymentHistory) && invoice.paymentHistory.length > 0) {
    invoice.paymentHistory.forEach((ph, idx) => {
      pushPay({
        id: String(ph.id || `ph-${idx}`),
        amount: Number(ph.amount || 0),
        method: String(ph.paymentMethod || 'Cash'),
        date: String(ph.date || invoice.dateCreated || '').slice(0, 10),
        reference: ph.referenceNo,
        note: ph.notes,
      });
    });
  } else if (checkinRecord && Array.isArray(checkinRecord.payments) && checkinRecord.payments.length > 0) {
    checkinRecord.payments.forEach((cp, idx) => {
      pushPay({
        id: String(cp.id || `cp-${idx}`),
        amount: Number(cp.amount || 0),
        method: String(cp.paymentMethod || 'Cash'),
        date: String(cp.date || cp.dateTime || invoice.dateCreated || '').slice(0, 10),
        reference: cp.referenceNo,
        note: cp.notes || cp.paymentType,
      });
    });
  }

  out.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
  return out;
}

function summarizePaymentsByMode(items: BillPayment[]): Array<{ method: string; amount: number; count: number }> {
  const m = new Map<string, { method: string; amount: number; count: number }>();
  items.forEach((p) => {
    const label = String(p.method || 'Cash').trim() || 'Cash';
    const key = label.toUpperCase();
    const cur = m.get(key) || { method: label, amount: 0, count: 0 };
    cur.amount = r2(cur.amount + Number(p.amount || 0));
    cur.count += 1;
    m.set(key, cur);
  });
  return Array.from(m.values());
}

function buildBillResultFromInvoice(
  invoice: Invoice,
  hotelSettings?: Partial<HotelSettings> | null,
  checkinRecord?: GuestCheckIn | null
): BillResult {
  const isCreditNoteInv = Boolean(
    (invoice as any).isCreditNote === true ||
      String(invoice.invoiceType || '').toLowerCase().trim() === 'credit note' ||
      String(invoice.invoiceNumber || '').toUpperCase().startsWith('CN/')
  );
  const extractedPayments = isCreditNoteInv ? [] : extractInvoicePaymentItems(invoice, checkinRecord);
  const isNoGst =
    invoice.isWithoutGst === true ||
    (invoice.gstRate !== undefined && Number(invoice.gstRate) <= 0) ||
    (invoice.gstRate === undefined && Math.abs(Number(invoice.gst || 0)) <= 0);

  if (
    invoice.billEngine === 'v2' &&
    Array.isArray(invoice.ledgerLines) &&
    invoice.ledgerLines.length > 0
  ) {
    const resolved = resolveConsistentInvoiceTotals(invoice);
    const {
      subtotal,
      discount,
      netSubtotal,
      taxableAmount,
      cgst,
      sgst,
      totalTax,
      grandTotal,
      receipts,
      balance,
      refundDue,
      paymentStatus: resolvedPayStatus,
      headlineGstRate,
    } = resolved;
    const legacy = {
      roomCharges: r2(Number(invoice.roomCharges || 0)),
      extraBedCharges: r2(Number(invoice.extraBedCharges || 0)),
      extraPersonCharges: r2(Number(invoice.extraPersonCharges || 0)),
      earlyCheckInCharges: r2(Number(invoice.earlyCheckInCharges || 0)),
      lateCheckOutCharges: r2(Number(invoice.lateCheckOutCharges || 0)),
      foodCharges: r2(Number(invoice.foodCharges || 0)),
      waterCharges: r2(Number(invoice.waterCharges || 0)),
      laundryCharges: r2(Number(invoice.laundryCharges || 0)),
      serviceCharges: r2(Number(invoice.serviceCharges || 0)),
      fineCharges: r2(Number(invoice.fineCharges || 0)),
      otherCharges: r2(
        Math.max(0, Number(invoice.otherCharges || 0) - Number(invoice.fineCharges || 0))
      ),
    };
    const typedLines = invoice.ledgerLines as unknown as BillLedgerLine[];
    const fallbackItems: BillPayment[] =
      extractedPayments.length > 0
        ? extractedPayments
        : typedLines
            .filter((l) => l.type === 'receipt' && Number(l.receipts || 0) !== 0)
            .map((l, idx) => {
              const parts = String(l.description || '').split(/\n|—/);
              const modePart = parts.length > 1 ? parts[1].trim() : String(invoice.paymentMethod || 'Cash');
              return {
                id: String(l.sourceId || `rcpt-${idx}`),
                amount: r2(Number(l.receipts || 0)),
                method: modePart || 'Cash',
                date: l.dateLabel || invoice.dateCreated || '',
              };
            });
    return {
      lines: typedLines,
      chargeLines: typedLines.filter((l) => l.type === 'charge'),
      taxRows: Array.isArray(invoice.taxRows)
        ? invoice.taxRows
        : Math.abs(totalTax) > 0
        ? [
            {
              rate: headlineGstRate || Number(invoice.gstRate || 5),
              taxable: taxableAmount,
              cgst,
              sgst,
              tax: totalTax,
            },
          ]
        : [],
      totalsByKind: {
        room: legacy.roomCharges,
        extra_bed: legacy.extraBedCharges,
        extra_person: legacy.extraPersonCharges,
        early_checkin: legacy.earlyCheckInCharges,
        late_checkout: legacy.lateCheckOutCharges,
        food: legacy.foodCharges,
        water: legacy.waterCharges,
        laundry: legacy.laundryCharges,
        service: legacy.serviceCharges,
        fine: legacy.fineCharges,
        other: legacy.otherCharges,
      },
      paymentItems: fallbackItems,
      paymentsByMode: summarizePaymentsByMode(fallbackItems),
      subtotal,
      discount,
      netSubtotal,
      taxableAmount,
      cgst,
      sgst,
      totalTax,
      grandTotal,
      receipts,
      balance,
      refundDue,
      paymentStatus: resolvedPayStatus,
      isGstInvoice: !resolved.isNoGst,
      headlineGstRate: resolved.isNoGst ? 0 : headlineGstRate,
      amountInWords: invoice.amountInWords || amountToIndianWords(grandTotal),
      legacy,
    };
  }

  // Synthesize ledger lines via calculateBill for legacy/manually-created Invoice records
  const baseSettings = normalizeBillSettings(hotelSettings);
  const headlineRate =
    !isNoGst && invoice.gstRate !== undefined && Number(invoice.gstRate) > 0
      ? Number(invoice.gstRate)
      : baseSettings.roomGstRate || 5;
  const settings = {
    ...baseSettings,
    roomGstRate: isNoGst ? 0 : headlineRate,
    foodGstRate: isNoGst ? 0 : baseSettings.foodGstRate || headlineRate,
    roomRateIncludesGst: false, // Stored invoice breakdown fields are already pre-tax
  };

  const nights = Number(invoice.nights) || stayNights(invoice.checkInDate, invoice.checkOutDate);
  const roomNo = String(invoice.roomNumber || '');
  const charges: BillCharge[] = [];
  const addC = (ch: BillCharge) => {
    if (Number(ch.amount) > 0) charges.push({ ...ch, amount: r2(ch.amount) });
  };

  addC({
    id: `inv-room-${invoice.id}`,
    kind: 'room',
    description: `Room Charges (${nights} Night${nights > 1 ? 's' : ''})`,
    amount: Number(invoice.roomCharges || 0),
    date: invoice.checkInDate,
    roomNumber: roomNo,
    nights,
    rate: nights > 0 ? r2(Number(invoice.roomCharges || 0) / nights) : undefined,
  });
  addC({
    id: `inv-xbed-${invoice.id}`,
    kind: 'extra_bed',
    description: `Extra Bed Charges${invoice.extraBedCount ? ` (${invoice.extraBedCount} Bed)` : ''}`,
    amount: Number(invoice.extraBedCharges || 0),
    date: invoice.checkInDate,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-xpax-${invoice.id}`,
    kind: 'extra_person',
    description: 'Extra Person Charges',
    amount: Number(invoice.extraPersonCharges || 0),
    date: invoice.checkInDate,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-early-${invoice.id}`,
    kind: 'early_checkin',
    description: 'Early Check-In Charges',
    amount: Number(invoice.earlyCheckInCharges || 0),
    date: invoice.checkInDate,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-late-${invoice.id}`,
    kind: 'late_checkout',
    description: 'Late Check-Out Charges',
    amount: Number(invoice.lateCheckOutCharges || 0),
    date: invoice.checkOutDate,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-food-${invoice.id}`,
    kind: 'food',
    description: 'Food & Restaurant Charges',
    amount: Number(invoice.foodCharges || 0),
    date: invoice.checkOutDate || invoice.dateCreated,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-water-${invoice.id}`,
    kind: 'water',
    description: 'Water Bottle Charges',
    amount: Number(invoice.waterCharges || 0),
    date: invoice.checkOutDate || invoice.dateCreated,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-laundry-${invoice.id}`,
    kind: 'laundry',
    description: 'Laundry Charges',
    amount: Number(invoice.laundryCharges || 0),
    date: invoice.checkOutDate || invoice.dateCreated,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-svc-${invoice.id}`,
    kind: 'service',
    description: 'Extra Guest Services',
    amount: Number(invoice.serviceCharges || 0),
    date: invoice.checkOutDate || invoice.dateCreated,
    roomNumber: roomNo,
  });
  const fineAmt = Number(invoice.fineCharges || 0);
  const rawOtherAmt = Math.max(0, Number(invoice.otherCharges || 0) - fineAmt);
  addC({
    id: `inv-other-${invoice.id}`,
    kind: 'other',
    description: 'Other / Miscellaneous Charges',
    amount: rawOtherAmt,
    date: invoice.checkOutDate || invoice.dateCreated,
    roomNumber: roomNo,
  });
  addC({
    id: `inv-fine-${invoice.id}`,
    kind: 'fine',
    description: 'Damage / Fine Charges',
    amount: fineAmt,
    date: invoice.checkOutDate || invoice.dateCreated,
    roomNumber: roomNo,
  });

  const paidAmt = r2(
    Number(
      invoice.paidAmount ??
        invoice.advancePaid ??
        (invoice.isPaid ? invoice.finalAmount : 0)
    )
  );
  const payments: BillPayment[] =
    extractedPayments.length > 0
      ? extractedPayments
      : paidAmt > 0
      ? [
          {
            id: `inv-pay-${invoice.id}`,
            amount: paidAmt,
            method: String(invoice.paymentMethod || 'Cash'),
            date: invoice.dateCreated,
            note: 'Payment Received',
          },
        ]
      : [];

  return calculateBill({
    charges,
    payments,
    discount: Number(invoice.discount || 0),
    gstEnabled: !isNoGst,
    settings,
  });
}

/**
 * Renders any stored Guest Invoice record into the exact client PDF HTML replica
 * ("HOTEL M M PRESTIGE" Tax Invoice / Bill of Supply ledger layout).
 */
export const FOOD_LINE_REGEX =
  /Food & Beverage|Food & Restaurant|POS Room Charge|Food Bill|Room Service|KOT|Restaurant Order|Dining|F&B/i;

/**
 * Returns true if a food ledger line description is only a generic summary
 * (e.g. "Food Bill — Order #POS-101" or "Food & Beverage Charges") rather than an
 * item-wise dish line (e.g. "Paneer Tikka (2 × ₹250.00) [Order #POS-101]").
 */
export function isGenericFoodSummaryLine(desc?: string | null): boolean {
  const d = String(desc || '').trim();
  if (!d) return true;
  return /^(food\s*bill(?:\s*\([^)]+\)|\s*#[A-Za-z0-9/_-]+)?(?:\s*[—–-]|$)|food\s*&\s*(beverage|restaurant)|restaurant\s*&\s*food|pos\s*room\s*charge|restaurant\s*order\s*#|room\s*service(\s*charges?)?$|f&b(\s*charges?)?$)/i.test(
    d
  );
}

/**
 * Collapses itemized food dish rows in Combined invoices (`all`) into one summary line per order
 * (`Food Bill — Order #POS-...` + amount) while preserving all non-food rows and exact totals.
 */
export function summarizeCombinedFoodLedgerLines(
  lines: BillLedgerLine[],
  fallbackRoomNo = ''
): { lines: BillLedgerLine[]; changed: boolean } {
  const isFoodCharge = (l: BillLedgerLine) =>
    l.type === 'charge' && (l.kind === 'food' || FOOD_LINE_REGEX.test(l.description || ''));
  const foodChargeLines = lines.filter(isFoodCharge);
  const hasDetailedDishes = foodChargeLines.some((l) => !isGenericFoodSummaryLine(l.description));
  if (foodChargeLines.length === 0 || !hasDetailedDishes) {
    return { lines, changed: false };
  }
  const firstFoodIdx = lines.findIndex(isFoodCharge);
  const nonFoodLines = lines.filter((l) => !isFoodCharge(l));
  const groupedByOrder = new Map<
    string,
    { orderNo: string; amount: number; dateLabel?: string; roomNumber?: string; explicitSummary?: string }
  >();
  foodChargeLines.forEach((l) => {
    const descStr = String(l.description || '');
    const mOrd = descStr.match(/(?:Order\s*#?\s*|#\s*)(POS-[\w-]+|ORD-[\w-]+|KOT-[\w-]+)/i);
    const ordKey = String(l.orderNo || mOrd?.[1] || 'FOOD').trim() || 'FOOD';
    const prev = groupedByOrder.get(ordKey) || {
      orderNo: ordKey,
      amount: 0,
      dateLabel: l.dateLabel,
      roomNumber: l.roomNumber || fallbackRoomNo,
    };
    prev.amount = r2(prev.amount + (Number(l.charges) || 0));
    if (isGenericFoodSummaryLine(descStr) && !prev.explicitSummary) {
      prev.explicitSummary = descStr;
    }
    groupedByOrder.set(ordKey, prev);
  });
  const summarizedFoodRows: BillLedgerLine[] = Array.from(groupedByOrder.values())
    .filter((g) => g.amount > 0)
    .map((g) => ({
      type: 'charge' as const,
      kind: 'food' as const,
      dateLabel: g.dateLabel,
      roomNumber: g.roomNumber || fallbackRoomNo,
      description:
        g.explicitSummary ||
        (g.orderNo !== 'FOOD' ? `Food Bill — Order #${g.orderNo}` : 'Restaurant & Food Charges'),
      sac: '996331',
      charges: g.amount,
      receipts: 0,
      ...(g.orderNo !== 'FOOD' ? { orderNo: g.orderNo } : {}),
    }));
  const insertAt = firstFoodIdx >= 0 ? Math.min(firstFoodIdx, nonFoodLines.length) : nonFoodLines.length;
  return {
    lines: [...nonFoodLines.slice(0, insertAt), ...summarizedFoodRows, ...nonFoodLines.slice(insertAt)],
    changed: true,
  };
}

export interface DetailedFoodItemLine {
  dateLabel: string;
  dateIso?: string;
  orderNo: string;
  itemName: string;
  qty: number;
  rate: number;
  amount: number;
  description: string;
  isWithoutGst?: boolean;
  gstRate?: number;
}

const splitRoomList = (raw: unknown): string[] =>
  String(raw || '')
    .split(/[,/]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Extracts item-wise Food & Beverage details from linked POS orders and manual food extra charges
 * so Separate Food Bills show every ordered dish (Name, Qty, Rate, Amount).
 */
export function extractDetailedFoodLinesForStay(params: {
  invoice?: Partial<Invoice> | null;
  checkinRecord?: GuestCheckIn | null;
  bookingRecord?: Booking | null;
  posOrders?: any[];
}): DetailedFoodItemLine[] {
  const { invoice, checkinRecord, bookingRecord, posOrders = [] } = params;
  const stayIds = new Set(
    [
      invoice?.bookingId,
      (invoice as any)?.bookingNo,
      invoice?.checkInId,
      (invoice as any)?.checkinId,
      checkinRecord?.id,
      checkinRecord?.bookingId,
      (checkinRecord as any)?.bookingNo,
      (checkinRecord as any)?.checkInId,
      bookingRecord?.id,
      (bookingRecord as any)?.bookingNo,
    ]
      .filter(Boolean)
      .map(String)
  );
  const stayRoomNums = new Set(
    [
      ...splitRoomList(invoice?.roomNumber),
      ...(Array.isArray(invoice?.roomNumbers) ? invoice!.roomNumbers.flatMap(splitRoomList) : []),
      ...splitRoomList(checkinRecord?.roomNumber),
      ...(Array.isArray(checkinRecord?.bookedRooms)
        ? checkinRecord!.bookedRooms.flatMap((r) => splitRoomList(r.roomNumber))
        : []),
      ...splitRoomList(bookingRecord?.roomNumber),
      ...(Array.isArray((bookingRecord as any)?.roomNumbers)
        ? (bookingRecord as any).roomNumbers.flatMap(splitRoomList)
        : []),
    ]
      .filter(Boolean)
      .map((r) => String(r).trim())
  );
  const checkInIso = String(checkinRecord?.checkInDate || invoice?.checkInDate || bookingRecord?.checkInDate || '').slice(0, 10);
  const checkOutIso = String(checkinRecord?.checkOutDate || invoice?.checkOutDate || bookingRecord?.checkOutDate || '').slice(0, 10);
  const stayGuest = String(
    checkinRecord?.guestName ||
      invoice?.guestName ||
      (bookingRecord as any)?.customerName ||
      bookingRecord?.guestName ||
      ''
  )
    .toLowerCase()
    .trim();

  const detailed: DetailedFoodItemLine[] = [];
  const coveredOrderIds = new Set<string>();
  const coveredOrderNos = new Set<string>();

  for (const po of posOrders || []) {
    if (!po) continue;
    const st = String(po.status || '').toLowerCase();
    const kotSt = String(po.kotStatus || '').toLowerCase();
    const kitSt = String(po.kitchenStatus || '').toLowerCase();
    if (
      st === 'cancelled' ||
      st === 'voided' ||
      st === 'held' ||
      kotSt === 'cancelled' ||
      kitSt === 'cancelled' ||
      po.isHeld
    ) {
      continue;
    }

    const methodLower = String(po.paymentMethod || '').toLowerCase();
    const payStLower = String(po.paymentStatus || '').toLowerCase();
    const orderTypeLower = String(po.orderType || '').toLowerCase();
    const toRoom =
      po.postToRoomBill === true ||
      methodLower.includes('room') ||
      orderTypeLower === 'room charge' ||
      orderTypeLower === 'room service' ||
      payStLower === 'posted to room';
    // Match folioCollector.ts: skip orders settled directly at POS counter (not billed to room)
    const paidAtCounter = payStLower === 'paid' && !toRoom;
    if (paidAtCounter) continue;

    const poCkId = String(po.checkInId || po.checkinId || '');
    const poBkgId = String(po.bookingId || '');
    const poRoom = String(po.roomNumber || '').trim();
    const poDate = String(po.date || po.createdAt || po.orderTime || po.dateTime || po.timestamp || '').slice(0, 10);

    const isRoomOrder = toRoom || Boolean(poCkId || poBkgId || poRoom);
    if (!isRoomOrder) continue;

    const matchedById = (poCkId && stayIds.has(poCkId)) || (poBkgId && stayIds.has(poBkgId));
    const poGuest = String(po.guestName || po.customerName || '').toLowerCase().trim();
    const guestCompatible =
      !poGuest ||
      !stayGuest ||
      poGuest.length <= 1 ||
      poGuest.includes(stayGuest) ||
      stayGuest.includes(poGuest);
    const matchedByRoomDate =
      !poCkId &&
      !poBkgId &&
      poRoom &&
      stayRoomNums.has(poRoom) &&
      (!checkInIso || !poDate || poDate >= checkInIso) &&
      (!checkOutIso || !poDate || poDate <= checkOutIso) &&
      guestCompatible;

    if (!matchedById && !matchedByRoomDate) continue;
    if (po.id) coveredOrderIds.add(String(po.id).toLowerCase());
    if (po.orderNumber) coveredOrderNos.add(String(po.orderNumber).toLowerCase());
    if (po.kotNumber) coveredOrderNos.add(String(po.kotNumber).toLowerCase());

    const orderNo = String(po.orderNumber || po.kotNumber || po.id || 'POS');
    const dateIso = poDate || checkInIso;
    const dateLabel = formatDateLabel(dateIso);
    const items: any[] = Array.isArray(po.items) ? po.items : [];
    const orderDisc = Math.max(0, Number(po.discount || 0));
    const rawItemsSum = items.reduce(
      (s, it) => s + Math.max(1, Number(it?.quantity ?? it?.qty ?? 1)) * Math.max(0, Number(it?.price ?? it?.rate ?? 0)),
      0
    );

    const poGross = Math.max(0, Number(po.grandTotal ?? po.totalAmount ?? 0));
    const poTax = Math.max(0, Number(po.taxAmount ?? po.gstAmount ?? 0));
    const poSub = Math.max(0, Number(po.subtotal || 0));
    const targetOrderPreTax =
      po.settlement && poGross > 0 && poTax > 0
        ? Math.max(0, r2(poGross - poTax))
        : poSub > 0
        ? Math.max(0, r2(poSub - orderDisc))
        : poGross > 0 && poTax > 0
        ? Math.max(0, r2(poGross - poTax))
        : Math.max(0, r2(rawItemsSum - orderDisc));

    const poExplicitNoGst =
      po.isWithoutGst === true ||
      (po.gstRate !== undefined && Number(po.gstRate) <= 0 && poTax <= 0);
    const poExplicitGstRate = poExplicitNoGst
      ? 0
      : Number(po.gstRate ?? po.taxRate) > 0
      ? Number(po.gstRate ?? po.taxRate)
      : poTax > 0 && targetOrderPreTax > 0
      ? r2((poTax / targetOrderPreTax) * 100)
      : po.isWithoutGst === false
      ? 5
      : undefined;

    if (items.length > 0) {
      const needsProportionalScale =
        rawItemsSum > 0 &&
        targetOrderPreTax > 0 &&
        Math.abs(r2(rawItemsSum - orderDisc) - targetOrderPreTax) > 0.05;
      let runningSum = 0;
      const startIdx = detailed.length;

      items.forEach((it, idx) => {
        const qty = Math.max(1, Number(it?.quantity ?? it?.qty ?? 1));
        const rawRate = Math.max(0, Number(it?.price ?? it?.rate ?? 0));
        const gross = r2(qty * rawRate);
        let netAmt: number;
        let displayRate = rawRate;

        if (needsProportionalScale) {
          if (idx === items.length - 1) {
            netAmt = Math.max(0, r2(targetOrderPreTax - runningSum));
          } else {
            netAmt = Math.max(0, r2((gross / rawItemsSum) * targetOrderPreTax));
          }
          displayRate = qty > 0 ? r2(netAmt / qty) : netAmt;
        } else {
          const shareDisc = orderDisc > 0 && rawItemsSum > 0 ? r2((gross / rawItemsSum) * orderDisc) : 0;
          netAmt = Math.max(0, r2(gross - shareDisc));
        }
        runningSum = r2(runningSum + netAmt);

        const baseName = String(it?.name || it?.itemName || 'Food Item').trim();
        const variant = String(it?.selectedVariant || it?.variant || '').trim();
        const itemName = variant && !baseName.endsWith(`(${variant})`) ? `${baseName} (${variant})` : baseName;

        detailed.push({
          dateLabel,
          dateIso,
          orderNo,
          itemName,
          qty,
          rate: displayRate,
          amount: netAmt,
          description: `${itemName} (${qty} × ₹${displayRate.toFixed(2)}) [Order #${orderNo}]`,
          ...(po.isWithoutGst !== undefined || poTax > 0 ? { isWithoutGst: poExplicitNoGst } : {}),
          ...(poExplicitGstRate !== undefined ? { gstRate: poExplicitGstRate } : {}),
        });
      });

      // Guard exact pre-tax sum when not scaled and discount rounding left ±0.01
      if (!needsProportionalScale && targetOrderPreTax > 0 && detailed.length > startIdx) {
        const diff = r2(targetOrderPreTax - runningSum);
        if (Math.abs(diff) > 0 && Math.abs(diff) <= 0.05) {
          const last = detailed[detailed.length - 1];
          last.amount = Math.max(0, r2(last.amount + diff));
        }
      }
    } else if (targetOrderPreTax > 0) {
      detailed.push({
        dateLabel,
        dateIso,
        orderNo,
        itemName: `Restaurant Order #${orderNo}`,
        qty: 1,
        rate: targetOrderPreTax,
        amount: targetOrderPreTax,
        description: `Restaurant Order #${orderNo}`,
      });
    }
  }

  // Include manual non-POS food extra charges on checkinRecord (not already covered by POS orders)
  const seenExtraIds = new Set<string>();
  const extraCharges: any[] = Array.isArray(checkinRecord?.extraCharges) ? checkinRecord!.extraCharges : [];
  for (const ec of extraCharges) {
    if (!ec) continue;
    const cat = String(ec.category || '').toLowerCase();
    const desc = String(ec.description || '');
    const isFood =
      cat === 'food' ||
      cat === 'restaurant' ||
      cat === 'room service' ||
      cat === 'f&b' ||
      FOOD_LINE_REGEX.test(desc);
    if (!isFood) continue;
    const srcId = String(ec.sourceId || '').toLowerCase();
    const ecId = String(ec.id || '').toLowerCase();
    const descLower = desc.toLowerCase();
    const linkedPosId = ecId.startsWith('ec-pos-') ? ecId.replace(/^ec-pos-/, '') : srcId;
    if (linkedPosId && (coveredOrderIds.has(linkedPosId) || coveredOrderNos.has(linkedPosId))) continue;
    // Skip extraCharge duplicates whose description references an already-covered POS order number (e.g. "Food Bill — Order #POS-17217")
    let alreadyCoveredByOrderNo = false;
    for (const ordNo of coveredOrderNos) {
      if (ordNo && ordNo.length >= 3 && descLower.includes(ordNo)) {
        alreadyCoveredByOrderNo = true;
        break;
      }
    }
    if (alreadyCoveredByOrderNo) continue;
    if (String(ec.sourceType || '').toLowerCase() === 'pos' && coveredOrderIds.size > 0) continue;
    const amt = r2(Number(ec.amount || 0));
    if (amt <= 0) continue;
    if (ecId) seenExtraIds.add(ecId);
    const ecDateIso = String(ec.date || ec.dateTime || checkInIso).slice(0, 10);
    detailed.push({
      dateLabel: formatDateLabel(ecDateIso),
      dateIso: ecDateIso,
      orderNo: ec.id || 'FOOD',
      itemName: desc || 'Food & Beverage',
      qty: 1,
      rate: amt,
      amount: amt,
      description: desc || 'Food & Beverage Service',
    });
  }

  // Include manual non-POS food services saved on bookingRecord.otherServices (e.g. Room Service added at Checkout)
  const bookingOtherServices: any[] = Array.isArray((bookingRecord as any)?.otherServices)
    ? (bookingRecord as any).otherServices
    : [];
  for (const srv of bookingOtherServices) {
    if (!srv) continue;
    const srvId = String(srv.id || '').toLowerCase();
    if (srvId && (seenExtraIds.has(srvId) || coveredOrderIds.has(srvId))) continue;
    const svType = String(srv.serviceType || '').toLowerCase();
    const desc = String(srv.description || srv.itemsSummary || '');
    const isFood =
      svType.includes('food') ||
      svType.includes('room service') ||
      svType.includes('restaurant') ||
      FOOD_LINE_REGEX.test(desc);
    if (!isFood) continue;
    const ordLower = String(srv.orderNumber || '').toLowerCase();
    const descLower = desc.toLowerCase();
    if (ordLower && (coveredOrderNos.has(ordLower) || coveredOrderIds.has(ordLower))) continue;
    let covered = false;
    for (const ordNo of coveredOrderNos) {
      if (ordNo && ordNo.length >= 3 && descLower.includes(ordNo)) {
        covered = true;
        break;
      }
    }
    if (covered) continue;
    if (srvId.startsWith('pos-') && coveredOrderIds.size > 0) continue;
    const amt = r2(Number(srv.amount || 0));
    if (amt <= 0) continue;
    const srvDateIso = String(srv.dateTime || srv.date || checkInIso).slice(0, 10);
    detailed.push({
      dateLabel: formatDateLabel(srvDateIso),
      dateIso: srvDateIso,
      orderNo: srv.orderNumber || srv.id || 'FOOD',
      itemName: desc || 'Food & Beverage',
      qty: Math.max(1, Number(srv.quantity || 1)),
      rate: Math.max(1, Number(srv.quantity || 1)) > 1 ? r2(amt / Math.max(1, Number(srv.quantity || 1))) : amt,
      amount: amt,
      description: desc || 'Food & Beverage Service',
    });
  }

  return detailed;
}

export function invoiceRecordToPrintHtml(
  invoice: Invoice,
  hotelSettings?: Partial<HotelSettings> | Record<string, any> | null,
  checkinRecord?: GuestCheckIn | null,
  bookingRecord?: Booking | null,
  filterKind: 'all' | 'room_only' | 'food_only' = 'all',
  posOrders?: any[]
): string {
  let bill = buildBillResultFromInvoice(invoice, hotelSettings as Partial<HotelSettings>, checkinRecord);
  let docTitle: string | undefined = undefined;
  const fallbackRoomNo = String(
    invoice.roomNumber || checkinRecord?.roomNumber || bookingRecord?.roomNumber || ''
  );

  const isFoodPaymentItem = (p: BillPayment): boolean =>
    /food\s*bill|food\s*split|food\s*settlement|applied\s*to\s*food/i.test(String(p?.note || ''));
  const allRealPayItems: BillPayment[] = Array.isArray(bill.paymentItems) ? bill.paymentItems : [];

  const rawInvScopeLower = String(
    (invoice as any).rawInvoiceScope || (invoice as any).invoiceScope || ''
  ).toLowerCase();
  const isExplicitCombinedRec = Boolean(
    rawInvScopeLower === 'all' ||
      rawInvScopeLower === 'booking + other services' ||
      String(invoice.invoiceNumber || '').includes(' + ') ||
      Number(invoice.roomCharges || 0) > 0
  );
  const isAlreadyStandaloneFoodInv = Boolean(
    !(invoice as any).isCreditNote &&
      !String(invoice.invoiceNumber || '').toUpperCase().startsWith('CN/') &&
      !isExplicitCombinedRec &&
      (rawInvScopeLower === 'food_only' ||
        String(invoice.invoiceNumber || '').toUpperCase().endsWith('-F') ||
        (Number(invoice.roomCharges || 0) <= 0 &&
          Number(invoice.foodCharges || 0) > 0 &&
          bill.chargeLines.length > 0 &&
          bill.chargeLines.every((l) => l.kind === 'food' || FOOD_LINE_REGEX.test(l.description || ''))))
  );
  const effectiveFilterKind: 'all' | 'room_only' | 'food_only' =
    filterKind === 'all' && isAlreadyStandaloneFoodInv ? 'food_only' : filterKind;

  if (effectiveFilterKind === 'food_only') {
    const detailedFoodItems = extractDetailedFoodLinesForStay({
      invoice,
      checkinRecord,
      bookingRecord,
      posOrders,
    });
    const existingFoodLines = bill.lines.filter(
      (l) =>
        l.type === 'charge' &&
        (l.kind === 'food' || FOOD_LINE_REGEX.test(l.description || ''))
    );
    const rawScopeLower = String((invoice as any).invoiceScope || '').toLowerCase();
    const isStandaloneFoodInvoice =
      !isExplicitCombinedRec &&
      (rawScopeLower === 'food_only' ||
        rawScopeLower === 'only other services' ||
        String(invoice.invoiceNumber || '').toUpperCase().endsWith('-F') ||
        (Number(invoice.roomCharges || 0) <= 0 && Number(invoice.foodCharges || 0) > 0));
    const hasSavedDetailedFoodLines =
      (isStandaloneFoodInvoice || Boolean((invoice as any).revisedAt)) &&
      existingFoodLines.length > 0 &&
      existingFoodLines.some((l) => !isGenericFoodSummaryLine(l.description));

    const foodLines: BillLedgerLine[] = hasSavedDetailedFoodLines
      ? existingFoodLines.map((l) => ({
          ...l,
          kind: 'food' as const,
          sac: l.sac || '996331',
          roomNumber: l.roomNumber || fallbackRoomNo,
        }))
      : detailedFoodItems.length > 0
      ? detailedFoodItems.map((it) => ({
          type: 'charge' as const,
          kind: 'food' as const,
          dateLabel: it.dateLabel,
          roomNumber: fallbackRoomNo,
          description: it.description,
          sac: '996331',
          charges: it.amount,
          receipts: 0,
          itemName: it.itemName,
          qty: it.qty,
          unitRate: it.rate,
          orderNo: it.orderNo,
        }))
      : existingFoodLines;

    const foodTaxable = r2(foodLines.reduce((acc, l) => acc + (Number(l.charges) || 0), 0));
    const taxedDetailedItem = detailedFoodItems.find(
      (it) => it.isWithoutGst === false && Number(it.gstRate || 0) > 0
    );
    const hasMixedFoodTaxRow =
      !isStandaloneFoodInvoice &&
      Array.isArray(bill.taxRows) &&
      bill.taxRows.some((r) => Number(r?.rate || 0) > 0 && Number(r?.tax || 0) > 0);
    const isFoodNoGst = isStandaloneFoodInvoice
      ? invoice.isWithoutGst === true ||
        (invoice.gstRate !== undefined &&
          Number(invoice.gstRate) <= 0 &&
          Math.abs(Number(invoice.taxAmount ?? invoice.gst ?? 0)) <= 0)
      : (invoice.isWithoutGst === true || (invoice.gstRate !== undefined && Number(invoice.gstRate) <= 0)) &&
        !taxedDetailedItem &&
        !hasMixedFoodTaxRow;
    const foodGstPct = isFoodNoGst
      ? 0
      : Number(
          (isStandaloneFoodInvoice && Number(invoice.gstRate) > 0 ? invoice.gstRate : undefined) ??
            taxedDetailedItem?.gstRate ??
            hotelSettings?.foodGstRate ??
            hotelSettings?.defaultGstRate ??
            5
        ) || 5;
    const hasMixedOrderGst =
      !isStandaloneFoodInvoice &&
      detailedFoodItems.some((it) => it.isWithoutGst === false && Number(it.gstRate || 0) > 0) &&
      detailedFoodItems.some((it) => it.isWithoutGst === true);
    const foodTax =
      foodGstPct <= 0
        ? 0
        : hasMixedOrderGst
        ? r2(
            foodLines.reduce((acc, l) => {
              const matched =
                detailedFoodItems.find((d) => d.orderNo === l.orderNo && d.itemName === l.itemName) ||
                detailedFoodItems.find((d) => d.orderNo === l.orderNo);
              const lineRate = matched?.isWithoutGst === true ? 0 : matched?.gstRate ?? foodGstPct;
              return acc + ((Number(l.charges) || 0) * lineRate) / 100;
            }, 0)
          )
        : r2((foodTaxable * foodGstPct) / 100);
    const foodCgst = r2(foodTax / 2);
    const foodSgst = r2(foodTax - foodCgst);
    const foodGrandTotal = r2(foodTaxable + foodTax);

    // Real Food Bill payment accounting — NEVER hardcode paid/0 due when no settlement occurred!
    const nonFoodLinesForAlloc = bill.lines.filter(
      (l) =>
        l.type === 'charge' &&
        l.kind !== 'food' &&
        !FOOD_LINE_REGEX.test(l.description || '')
    );
    const roomSubtotalForAlloc = r2(nonFoodLinesForAlloc.reduce((acc, l) => acc + (Number(l.charges) || 0), 0));
    const roomDiscForAlloc = Math.min(roomSubtotalForAlloc, r2(Number(invoice.discount || 0)));
    const netRoomForAlloc = Math.max(0, r2(roomSubtotalForAlloc - roomDiscForAlloc));
    const fineForAlloc = r2(
      nonFoodLinesForAlloc
        .filter((l) => l.kind === 'fine')
        .reduce((acc, l) => acc + (Number(l.charges) || 0), 0)
    );
    const taxableRoomForAlloc = Math.max(0, r2(netRoomForAlloc - fineForAlloc));
    const roomGstPctForAlloc =
      invoice.isWithoutGst === true
        ? 0
        : Number(invoice.gstRate ?? hotelSettings?.defaultGstRate ?? 5) || 5;
    const roomGrandForAlloc = r2(
      netRoomForAlloc + (roomGstPctForAlloc > 0 ? r2((taxableRoomForAlloc * roomGstPctForAlloc) / 100) : 0)
    );

    const explicitFoodPayItems = allRealPayItems.filter(isFoodPaymentItem);

    let foodReceipts = 0;
    let scopedFoodPayItems: BillPayment[] = [];
    if (explicitFoodPayItems.length > 0) {
      foodReceipts = r2(explicitFoodPayItems.reduce((s, p) => s + (Number(p.amount) || 0), 0));
      scopedFoodPayItems = explicitFoodPayItems;
    } else if (isStandaloneFoodInvoice) {
      foodReceipts = Math.max(0, r2(Number(bill.receipts) || 0));
      scopedFoodPayItems = allRealPayItems;
    } else {
      // Combined / unsplit invoice: only excess payment AFTER full Room Bill is covered counts toward Food
      const excessOverRoom = Math.max(0, r2((Number(bill.receipts) || 0) - roomGrandForAlloc));
      foodReceipts = Math.min(foodGrandTotal, excessOverRoom);
      scopedFoodPayItems = [];
    }
    const foodBalance = Math.max(0, r2(foodGrandTotal - foodReceipts));
    const foodRefundDue = Math.max(0, r2(foodReceipts - foodGrandTotal));
    const foodPayStatus: BillResult['paymentStatus'] =
      foodGrandTotal > 0 && foodBalance <= 0 ? 'Paid' : foodReceipts > 0 ? 'Partially Paid' : 'Unpaid';

    const foodSlabMap = new Map<number, number>();
    if (foodGstPct > 0) {
      foodLines.forEach((l) => {
        const matched =
          detailedFoodItems.find((d) => d.orderNo === l.orderNo && d.itemName === l.itemName) ||
          detailedFoodItems.find((d) => d.orderNo === l.orderNo);
        const lineRate =
          hasMixedOrderGst && matched
            ? matched.isWithoutGst === true
              ? 0
              : Number(matched.gstRate ?? foodGstPct)
            : foodGstPct;
        foodSlabMap.set(lineRate, r2((foodSlabMap.get(lineRate) || 0) + (Number(l.charges) || 0)));
      });
    }
    const foodTaxRows =
      foodGstPct > 0
        ? hasMixedOrderGst
          ? Array.from(foodSlabMap.entries())
              .filter(([rt, base]) => rt > 0 && base > 0)
              .map(([rt, base]) => {
                const slabTax = r2((base * rt) / 100);
                const slabCgst = r2(slabTax / 2);
                const slabSgst = r2(slabTax - slabCgst);
                return { rate: rt, taxable: base, cgst: slabCgst, sgst: slabSgst, tax: slabTax };
              })
          : [{ rate: foodGstPct, taxable: foodTaxable, cgst: foodCgst, sgst: foodSgst, tax: foodTax }]
        : [];
    const taxableFoodBase =
      foodTaxRows.length > 0 ? r2(foodTaxRows.reduce((s, r) => s + r.taxable, 0)) : foodGstPct > 0 ? 0 : foodTaxable;

    bill = {
      ...bill,
      isGstInvoice: foodGstPct > 0 && foodTax > 0,
      headlineGstRate: foodGstPct,
      lines: foodLines,
      chargeLines: foodLines,
      taxableAmount: taxableFoodBase,
      subtotal: foodTaxable,
      netSubtotal: foodTaxable,
      discount: 0,
      cgst: foodCgst,
      sgst: foodSgst,
      totalTax: foodTax,
      grandTotal: foodGrandTotal,
      amountInWords: amountToIndianWords(foodGrandTotal),
      receipts: foodReceipts,
      balance: foodBalance,
      refundDue: foodRefundDue,
      paymentStatus: foodPayStatus,
      paymentItems: scopedFoodPayItems,
      paymentsByMode: summarizePaymentsByMode(scopedFoodPayItems),
      taxRows: foodTaxRows,
    };
    docTitle = foodGstPct > 0 ? 'RESTAURANT & FOOD TAX INVOICE' : 'RESTAURANT & FOOD BILL OF SUPPLY';
  } else if (effectiveFilterKind === 'room_only') {
    // Strictly filter charge lines ONLY (never include type==='discount' negative rows, which caused
    // double-discounting & dropped non-taxable Damage Fines on pure room split bills!)
    const nonFoodLines = bill.lines.filter(
      (l) =>
        l.type === 'charge' &&
        l.kind !== 'food' &&
        !FOOD_LINE_REGEX.test(l.description || '')
    );
    const roomGrossSubtotal = r2(nonFoodLines.reduce((acc, l) => acc + (Number(l.charges) || 0), 0));
    const roomDiscount = Math.min(roomGrossSubtotal, r2(Number(invoice.discount || 0)));
    const netRoomSubtotal = Math.max(0, r2(roomGrossSubtotal - roomDiscount));
    const nonTaxableFineSum = r2(
      nonFoodLines
        .filter((l) => l.kind === 'fine')
        .reduce((acc, l) => acc + (Number(l.charges) || 0), 0)
    );
    const computedRoomTaxable = Math.max(0, r2(netRoomSubtotal - nonTaxableFineSum));
    const isRoomNoGst =
      invoice.isWithoutGst === true ||
      (invoice.gstRate !== undefined && Number(invoice.gstRate) <= 0);
    const roomGstPct = isRoomNoGst
      ? 0
      : Number(invoice.gstRate ?? hotelSettings?.defaultGstRate ?? 5) || 5;
    const isAlreadyPureRoomBill =
      bill.chargeLines.length > 0 &&
      bill.chargeLines.length === nonFoodLines.length &&
      bill.chargeLines.every((l) => l.kind !== 'food' && !FOOD_LINE_REGEX.test(l.description || ''));
    const roomTaxable = isAlreadyPureRoomBill ? r2(bill.taxableAmount) : computedRoomTaxable;
    const roomTax = isAlreadyPureRoomBill
      ? r2(bill.totalTax)
      : roomGstPct > 0
      ? r2((computedRoomTaxable * roomGstPct) / 100)
      : 0;
    const roomCgst = isAlreadyPureRoomBill ? r2(bill.cgst) : r2(roomTax / 2);
    const roomSgst = isAlreadyPureRoomBill ? r2(bill.sgst) : r2(roomTax - roomCgst);
    const roomGrandTotal = isAlreadyPureRoomBill ? r2(bill.grandTotal) : r2(netRoomSubtotal + roomTax);

    // Real Room Bill payment accounting — exclude explicit Food Bill settlement rows;
    // on an already-pure Room Invoice, preserve the full payment ledger sum without artificial capping.
    const nonFoodPayItems = allRealPayItems.filter((p) => !isFoodPaymentItem(p));
    const nonFoodPaySum = r2(nonFoodPayItems.reduce((s, p) => s + (Number(p.amount) || 0), 0));
    const roomReceipts = isAlreadyPureRoomBill
      ? allRealPayItems.length > 0
        ? nonFoodPaySum
        : Math.max(0, r2(Number(bill.receipts) || 0))
      : allRealPayItems.length > 0
      ? Math.min(roomGrandTotal, nonFoodPaySum)
      : Math.min(roomGrandTotal, Math.max(0, r2(Number(bill.receipts) || 0)));
    const roomBalance = Math.max(0, r2(roomGrandTotal - roomReceipts));
    const roomRefundDue = Math.max(0, r2(roomReceipts - roomGrandTotal));
    const roomPayStatus: BillResult['paymentStatus'] =
      roomGrandTotal > 0 && roomBalance <= 0 ? 'Paid' : roomReceipts > 0 ? 'Partially Paid' : 'Unpaid';

    bill = {
      ...bill,
      isGstInvoice: roomGstPct > 0,
      headlineGstRate: roomGstPct,
      lines: nonFoodLines,
      chargeLines: nonFoodLines,
      taxableAmount: roomTaxable,
      subtotal: isAlreadyPureRoomBill ? r2(bill.subtotal) : roomGrossSubtotal,
      netSubtotal: isAlreadyPureRoomBill ? r2(bill.netSubtotal ?? netRoomSubtotal) : netRoomSubtotal,
      discount: roomDiscount,
      cgst: roomCgst,
      sgst: roomSgst,
      totalTax: roomTax,
      grandTotal: roomGrandTotal,
      amountInWords: amountToIndianWords(roomGrandTotal),
      receipts: roomReceipts,
      balance: roomBalance,
      refundDue: roomRefundDue,
      paymentStatus: roomPayStatus,
      paymentItems: nonFoodPayItems,
      paymentsByMode: summarizePaymentsByMode(nonFoodPayItems),
      taxRows:
        isAlreadyPureRoomBill && Array.isArray(bill.taxRows) && bill.taxRows.length > 0
          ? bill.taxRows
          : roomGstPct > 0
          ? [{ rate: roomGstPct, taxable: roomTaxable, cgst: roomCgst, sgst: roomSgst, tax: roomTax }]
          : [],
    };
    docTitle = roomGstPct > 0 ? 'ROOM TARIFF TAX INVOICE' : 'ROOM TARIFF BILL OF SUPPLY';
  } else if (
    effectiveFilterKind === 'all' &&
    !isAlreadyStandaloneFoodInv &&
    !(invoice as any).isCreditNote &&
    !String(invoice.invoiceNumber || '').toUpperCase().startsWith('CN/')
  ) {
    // Combined Bill strictly shows Food summary (Food Bill / Order # + Amount) without individual dish itemization
    const summarized = summarizeCombinedFoodLedgerLines(bill.lines, fallbackRoomNo);
    if (summarized.changed) {
      bill = {
        ...bill,
        lines: summarized.lines,
        chargeLines: summarized.lines.filter((l) => l.type === 'charge'),
      };
    }
  }
  const nights = Number(invoice.nights) || stayNights(invoice.checkInDate, invoice.checkOutDate);
  const roomType = String(
    checkinRecord?.roomType || bookingRecord?.roomType || ''
  ).trim();
  const roomBase =
    Array.isArray(invoice.roomNumbers) && invoice.roomNumbers.length > 0
      ? invoice.roomNumbers.join(', ')
      : String(
          invoice.roomNumber ||
            checkinRecord?.roomNumber ||
            bookingRecord?.roomNumber ||
            ''
        );
  const roomLabel = `${roomBase}${roomType ? ` (${roomType})` : ''}`;
  const guestAddr =
    invoice.guestAddress ||
    [
      checkinRecord?.address || bookingRecord?.address,
      [checkinRecord?.city, checkinRecord?.state].filter(Boolean).join(', '),
      (checkinRecord as any)?.pincode,
    ]
      .filter(Boolean)
      .join('\n');

  const isCreditNoteDoc = Boolean(
    (invoice as any).isCreditNote === true ||
      String(invoice.invoiceType || '').toLowerCase().trim() === 'credit note' ||
      String(invoice.invoiceNumber || '').toUpperCase().startsWith('CN/')
  );
  const originalInvNum =
    String((invoice as any).originalInvoiceNumber || '').trim() ||
    (isCreditNoteDoc && String(invoice.invoiceNumber || '').toUpperCase().startsWith('CN/')
      ? String(invoice.invoiceNumber).slice(3)
      : '');
  const reversedPayList = isCreditNoteDoc
    ? (Array.isArray((invoice as any).reversedPayments)
        ? (invoice as any).reversedPayments
        : []
      ).map((p: any) => ({
        date: String(p.date || p.dateTime || invoice.dateCreated || '').slice(0, 10),
        method: String(p.paymentMethod || p.method || 'Cash'),
        reference: p.referenceNo || p.reference || undefined,
        amount: Math.abs(Number(p.amount || 0)),
        note: p.notes || p.note || undefined,
      }))
    : undefined;

  const schedule = resolveInvoiceSnapshotSchedule({
    invoice,
    checkin: checkinRecord,
    booking: bookingRecord,
    isFoodOnlyInvoice: effectiveFilterKind === 'food_only' || isAlreadyStandaloneFoodInv,
  });
  const effCheckInIso = schedule.checkInDate;
  const effCheckOutIso = schedule.checkOutDate;
  const checkInTime = schedule.checkInTime;
  const checkOutTime = schedule.checkOutTime;
  const durationInfo = schedule.durationInfo;

  const pax =
    Number(checkinRecord?.adults || 0) + Number(checkinRecord?.children || 0) ||
    Number((bookingRecord as any)?.numGuests || 0) +
      Number(bookingRecord?.adults || 0) +
      Number(bookingRecord?.children || 0) ||
    1;

  const isNonGstPrint = Boolean(
    !bill.isGstInvoice ||
      invoice.isWithoutGst === true ||
      (invoice as any).invoiceSeries === 'NON_GST' ||
      String(invoice.invoiceType || '').toLowerCase().trim() === 'bill of supply'
  );
  const rawPrintHotel = hotelToPrintHotel(hotelSettings);
  const effectivePrintHotel = isNonGstPrint
    ? { ...rawPrintHotel, gstNumber: undefined }
    : rawPrintHotel;

  const printData: InvoicePrintData = {
    hotel: effectivePrintHotel,
    invoiceNumber: String(invoice.invoiceNumber || invoice.id || ''),
    invoiceDate: formatDateLabel(
      invoice.dateCreated || (invoice as any).date || new Date().toISOString().slice(0, 10)
    ),
    reservationNo: String(
      (bookingRecord as any)?.bookingNo ||
        invoice.bookingId ||
        checkinRecord?.bookingId ||
        checkinRecord?.id ||
        ''
    ),
    guestName: String(
      invoice.guestName || checkinRecord?.guestName || bookingRecord?.guestName || 'Guest'
    ),
    guestMobile: String(
      invoice.guestMobile ||
        (invoice as any).mobile ||
        checkinRecord?.mobile ||
        bookingRecord?.mobile ||
        ''
    ),
    guestEmail: String(
      (invoice as any).guestEmail ||
        (invoice as any).email ||
        checkinRecord?.emailAddress ||
        (bookingRecord as any)?.emailAddress ||
        (bookingRecord as any)?.guestEmail ||
        (bookingRecord as any)?.email ||
        ''
    ),
    guestAddress: guestAddr,
    guestCity: String(checkinRecord?.city || (bookingRecord as any)?.city || ''),
    guestState: String(checkinRecord?.state || (bookingRecord as any)?.state || ''),
    placeOfSupply: String(
      checkinRecord?.state ||
        (bookingRecord as any)?.state ||
        (hotelSettings as any)?.placeOfSupply ||
        (hotelSettings as any)?.state ||
        ''
    ),
    companyName: String(
      invoice.companyName || checkinRecord?.companyName || (bookingRecord as any)?.companyName || ''
    ),
    companyGstin: isNonGstPrint
      ? ''
      : String(
          invoice.guestGstNumber ||
            invoice.gstNumber ||
            checkinRecord?.gstNumber ||
            bookingRecord?.gstNumber ||
            ''
        ),
    guestNationality: String(
      invoice.nationality || checkinRecord?.nationality || bookingRecord?.nationality || ''
    ).trim() || undefined,
    comingFrom: String(
      invoice.comingFrom || checkinRecord?.comingFrom || bookingRecord?.comingFrom || ''
    ).trim() || undefined,
    goingTo: String(
      invoice.goingTo || checkinRecord?.goingTo || bookingRecord?.goingTo || ''
    ).trim() || undefined,
    tourNo: String(
      invoice.tourNo ||
        checkinRecord?.tourNo ||
        bookingRecord?.tourNo ||
        invoice.voucherNumber ||
        checkinRecord?.voucherNumber ||
        bookingRecord?.voucherNumber ||
        ''
    ).trim() || undefined,
    roomLabel,
    roomNumber: roomBase,
    roomType: roomType || 'Standard Room',
    pax,
    adults: Number(checkinRecord?.adults || bookingRecord?.adults || 1),
    children: Number(checkinRecord?.children || bookingRecord?.children || 0),
    bookingSource: String(
      (invoice as any).bookingSource ||
        checkinRecord?.bookingSource ||
        bookingRecord?.bookingSource ||
        'Walkin'
    ),
    checkIn: [
      formatDateLabel(effCheckInIso),
      checkInTime,
    ]
      .filter(Boolean)
      .join(' '),
    checkOut: [
      formatDateLabel(effCheckOutIso),
      checkOutTime,
    ]
      .filter(Boolean)
      .join(' '),
    nights: durationInfo.billableNights,
    durationLabel: durationInfo.durationLabel,
    isHourlyStay: durationInfo.isExplicitHourly,
    stayHours: schedule.stayHours,
    plannedCheckOutDate: durationInfo.plannedCheckOutDate
      ? formatDateLabel(durationInfo.plannedCheckOutDate)
      : undefined,
    isEarlyCheckOut: durationInfo.isEarlyCheckOut,
    earlyCheckOutNote: durationInfo.policyNote,
    invoiceScope:
      effectiveFilterKind === 'food_only'
        ? 'food_only'
        : effectiveFilterKind === 'room_only'
        ? 'room_only'
        : String((invoice as any).invoiceScope || '') || undefined,
    bill,
    footerNote: invoice.notes || undefined,
    documentTitle: isCreditNoteDoc ? 'CREDIT NOTE / CHECKOUT REVERSAL' : docTitle,
    isCreditNote: isCreditNoteDoc,
    isSuperseded: Boolean(!isCreditNoteDoc && (invoice.isSuperseded === true || invoice.invoiceStatus === 'Superseded')),
    supersededByInvoiceNumber: (invoice as any).supersededByInvoiceNumber || undefined,
    originalInvoiceNumber: originalInvNum || undefined,
    creditNoteReason: isCreditNoteDoc ? (invoice.notes || undefined) : undefined,
    reversedPayments: reversedPayList,
  };

  return renderInvoiceHtml(printData);
}

/**
 * Renders any Guest Check-In / Booking into the exact client GRC PDF HTML replica
 * ("HOTEL RAJ RESIDENCY" Guest Registration Card layout).
 */
export function buildGuestGrcHtml(params: {
  checkin?: GuestCheckIn | Record<string, any> | null;
  booking?: Booking | Record<string, any> | null;
  hotelSettings?: Partial<HotelSettings> | Record<string, any> | null;
  taxSettings?: Record<string, any> | null;
  existingGrcNumbers?: Array<string | undefined>;
  roomRate?: number;
  roomType?: string;
}): string {
  const settings = normalizeBillSettings(params.taxSettings, params.hotelSettings);
  const existingReg = String(
    (params.checkin as any)?.grcNumber || (params.booking as any)?.grcNumber || ''
  ).trim();
  const regNo = existingReg || 'PENDING (Assigned by Server)';
  const rawTerms = Array.isArray((params.hotelSettings as any)?.grcTerms)
    ? ((params.hotelSettings as any).grcTerms as string[]).filter(
        (t) => String(t || '').trim().length > 0
      )
    : undefined;
  const grcData = toGrcPrintData({
    hotel: params.hotelSettings,
    regNo,
    booking: params.booking,
    checkin: params.checkin,
    roomRate: params.roomRate,
    roomType: params.roomType,
    settings,
    terms: rawTerms && rawTerms.length > 0 ? rawTerms : defaultGrcTerms(),
  });
  return renderGrcHtml(grcData);
}

export function downloadHotelInvoicePdf(
  invoice: Invoice,
  hotelSettings?: HotelSettings,
  checkinRecord?: GuestCheckIn,
  bookingRecord?: Booking,
  filterKind: 'all' | 'room_only' | 'food_only' = 'all',
  posOrders?: any[]
) {
  try {
    const html = invoiceRecordToPrintHtml(
      invoice,
      hotelSettings,
      checkinRecord,
      bookingRecord,
      filterKind,
      posOrders
    );
    openPrintWindow(html, true);
  } catch (err) {
    console.error('Failed to open hotel invoice print/PDF view:', err);
    showToast('Could not open invoice print view. Using browser print instead.', 'warning');
    window.print();
  }
}

export function downloadSubscriptionInvoicePdf(
  invoice: SubscriptionInvoice,
  businessName = 'DirectStay SaaS Hub',
  supportPhone = '+91 7978563771',
  supportEmail = 'contact@directstay.online'
) {
  try {
    const pdf = new PdfCanvasBuilder();

    // Header
    pdf.setFillRgb(23, 18, 15);
    pdf.fillRect(36, 36, 523.28, 90);
    pdf.setFillRgb(196, 154, 58);
    pdf.fillRect(36, 36, 523.28, 5);

    pdf.text(businessName.toUpperCase(), 52, 62, 16, true, [255, 255, 255]);
    pdf.text('Official SaaS Subscription Renewal & Cloud License Tax Invoice', 52, 78, 9, false, [224, 189, 107]);
    pdf.text(`GSTIN: 21AABCU9603R1ZM  |  SAC Code: 998315 (Cloud SaaS License)`, 52, 93, 8.5, false, [220, 210, 195]);
    pdf.text(`Support: ${supportPhone}  |  ${supportEmail}`, 52, 107, 8.5, false, [210, 200, 185]);

    pdf.text('SAAS TAX INVOICE', 543, 62, 12, true, [224, 189, 107], 'right');
    pdf.text(`Invoice #: ${invoice.invoiceNumber}`, 543, 79, 10, true, [255, 255, 255], 'right');
    pdf.text(`Date: ${invoice.createdAt}`, 543, 93, 9, false, [220, 210, 195], 'right');
    pdf.text('Status: PAID & VERIFIED', 543, 107, 9, true, [74, 222, 128], 'right');

    // Billed To & Package Validity
    pdf.setFillRgb(250, 251, 253);
    pdf.setStrokeRgb(215, 222, 232);
    pdf.setLineWidth(0.8);
    pdf.fillAndStrokeRect(36, 140, 255, 96);
    pdf.fillAndStrokeRect(304, 140, 255.28, 96);

    pdf.text('BILLED TO (LICENSED HOTEL PROPERTY)', 48, 156, 8, true, [158, 120, 34]);
    pdf.text(invoice.hotelName || 'Hotel Property', 48, 172, 12, true, [23, 18, 15]);
    if (invoice.ownerName) {
      pdf.text(`Owner: ${invoice.ownerName}`, 48, 186, 9, false, [38, 52, 73]);
    }
    pdf.text(`Phone: ${invoice.hotelPhone || 'N/A'}`, 48, 200, 8.5, false, [75, 85, 99]);
    pdf.text(`Customer GSTIN: ${invoice.hotelGst || 'Unregistered / B2C'}`, 48, 214, 8.5, true, [38, 52, 73]);
    pdf.text(`Property ID: ${invoice.hotelId}`, 48, 227, 8, false, [100, 116, 139]);

    pdf.text('SELECTED PACKAGE & LICENSE SCHEDULE', 316, 156, 8, true, [158, 120, 34]);
    pdf.text(`Package: ${invoice.packageName}`, 316, 172, 11, true, [23, 18, 15]);
    pdf.text(`Billing Cycle: ${invoice.subscriptionPlan}`, 316, 186, 9, true, [158, 120, 34]);
    pdf.text(`Valid From: ${invoice.validFrom}  to  ${invoice.validUntil}`, 316, 200, 9, true, [21, 128, 93]);
    pdf.text(`Room Capacity: ${invoice.roomCapacityLabel}`, 316, 214, 8.5, false, [38, 52, 73]);
    pdf.text(`Payment Mode: ${invoice.paymentMethod} (${invoice.transactionReference || 'VERIFIED'})`, 316, 227, 8, false, [75, 85, 99]);

    // Line item table
    let y = 252;
    pdf.setFillRgb(23, 18, 15);
    pdf.fillRect(36, y, 523.28, 24);
    pdf.text('#', 48, y + 15, 9, true, [224, 189, 107]);
    pdf.text('PACKAGE & SUBSCRIPTION DESCRIPTION', 78, y + 15, 9, true, [255, 255, 255]);
    pdf.text('VALIDITY', 350, y + 15, 9, true, [224, 189, 107]);
    pdf.text('BASE TARIFF', 545, y + 15, 9, true, [224, 189, 107], 'right');
    y += 24;

    pdf.setFillRgb(255, 255, 255);
    pdf.setStrokeRgb(215, 222, 232);
    pdf.fillAndStrokeRect(36, y, 523.28, 48);
    pdf.text('01', 48, y + 18, 9, true, [100, 116, 139]);
    pdf.text(`${invoice.packageName} (${invoice.subscriptionPlan} Plan)`, 78, y + 18, 10, true, [23, 18, 15]);
    pdf.text(`Room Limit: ${invoice.roomCapacityLabel}`, 78, y + 33, 8.5, false, [75, 85, 99]);
    pdf.text(`${invoice.validFrom} to ${invoice.validUntil}`, 350, y + 18, 8.5, true, [21, 128, 93]);
    pdf.text(formatInr(invoice.baseAmount), 545, y + 18, 10, true, [23, 18, 15], 'right');
    y += 62;

    // Totals Summary
    const summaryX = 304;
    const summaryW = 255.28;
    const drawRow = (label: string, val: string, bold = false, bg?: [number, number, number], color: [number, number, number] = [38, 52, 73]) => {
      if (bg) {
        pdf.setFillRgb(bg[0], bg[1], bg[2]);
        pdf.setStrokeRgb(215, 222, 232);
        pdf.fillAndStrokeRect(summaryX, y, summaryW, 22);
      } else {
        pdf.setStrokeRgb(226, 232, 240);
        pdf.strokeRect(summaryX, y, summaryW, 22);
      }
      pdf.text(label, summaryX + 12, y + 14, bold ? 9.5 : 9, bold, color);
      pdf.text(val, summaryX + summaryW - 12, y + 14, bold ? 10 : 9, bold, color, 'right');
      y += 22;
    };

    drawRow('Package Base Tariff', formatInr(invoice.baseAmount), true, [248, 250, 252]);
    drawRow(`CGST (${(invoice.gstRate / 2).toFixed(1)}%)`, formatInr(invoice.cgstAmount));
    drawRow(`SGST (${(invoice.gstRate / 2).toFixed(1)}%)`, formatInr(invoice.sgstAmount));
    drawRow('GRAND TOTAL PAID', formatInr(invoice.totalAmount), true, [23, 18, 15], [224, 189, 107]);
    drawRow('PAYMENT STATUS', 'PAID IN FULL (RS. 0 DUE)', true, [236, 253, 245], [21, 128, 93]);

    // Footer
    const footerY = 720;
    pdf.setStrokeRgb(203, 213, 225);
    pdf.line(36, footerY, 559.28, footerY);
    pdf.text(`Approved & Verified By: ${invoice.approvedBy || 'Super Admin'}`, 36, footerY + 18, 8.5, true, [21, 128, 93]);
    pdf.text('Computer Generated SaaS Subscription License Tax Invoice.', 36, footerY + 32, 8, false, [100, 116, 139]);
    pdf.line(410, footerY + 48, 559.28, footerY + 48);
    pdf.text(`For ${businessName}`, 485, footerY + 38, 8.5, true, [38, 52, 73], 'center');
    pdf.text('Digitally Authorized Signatory', 485, footerY + 60, 8, false, [100, 116, 139], 'center');

    const pdfBytes = pdf.buildPdfBytes();
    const safeName = `SaaS-Invoice-${invoice.invoiceNumber || invoice.id}.pdf`.replace(/[^a-zA-Z0-9._-]/g, '_');
    triggerBlobDownload(pdfBytes, safeName);
    showToast(`Downloaded ${safeName} successfully!`, 'success');
  } catch (err) {
    console.error('Failed to generate SaaS invoice PDF:', err);
    window.print();
  }
}
