/**
 * DirectStay — Print templates (pure HTML strings, no DOM / React) shared by Web + Mobile.
 *  - renderInvoiceHtml(): exact replica of "HOTEL M M PRESTIGE" Tax Invoice (ledger layout)
 *  - renderGrcHtml():     exact replica of "HOTEL RAJ RESIDENCY" Guest Registration Card
 */
import { BillResult, formatDateLabel, formatMoney } from './billCalculator';

export interface PrintHotel {
  name: string;
  address?: string;
  phone?: string;
  email?: string;
  website?: string;
  gstNumber?: string;
  panNumber?: string;
  logoUrl?: string;
}

export interface InvoicePrintData {
  hotel: PrintHotel;
  invoiceNumber: string;
  invoiceDate: string; // "05-Nov-2025"
  reservationNo?: string;
  guestName: string;
  guestMobile?: string;
  guestEmail?: string;
  guestAddress?: string;
  guestCity?: string;
  guestState?: string;
  guestNationality?: string;
  placeOfSupply?: string;
  companyName?: string;
  companyGstin?: string;
  comingFrom?: string;
  goingTo?: string;
  tourNo?: string;
  roomLabel: string; // "402 (POD)"
  roomNumber?: string;
  roomType?: string;
  pax?: number | string;
  adults?: number | string;
  children?: number | string;
  bookingSource?: string;
  checkIn?: string; // "04-Nov-2025 01:33 PM"
  checkOut?: string;
  nights?: number;
  durationLabel?: string;
  isHourlyStay?: boolean;
  stayHours?: number | string;
  plannedCheckOutDate?: string;
  isEarlyCheckOut?: boolean;
  earlyCheckOutNote?: string;
  invoiceScope?: string;
  bill: BillResult;
  copyLabel?: string; // ORIGINAL FOR RECIPIENT
  footerNote?: string;
  documentTitle?: string;
  isCreditNote?: boolean;
  isSuperseded?: boolean;
  supersededByInvoiceNumber?: string;
  originalInvoiceNumber?: string;
  creditNoteReason?: string;
  reversedPayments?: Array<{ date: string; method: string; reference?: string; amount: number; note?: string }>;
}

export interface GrcPrintData {
  hotel: PrintHotel;
  regNo: string;
  date: string; // "01-11-2026"
  guestName: string;
  address?: string;
  city?: string;
  state?: string;
  nationality?: string;
  mobile?: string;
  adults?: number | string;
  children?: number | string;
  arrival?: string; // "01-11-2026, 09:11 AM"
  departure?: string;
  roomNo?: string;
  roomType?: string;
  roomCharge?: number | string;
  planName?: string;
  taxMode?: 'Include' | 'Exclude' | string;
  bookingNo?: string;
  company?: string;
  comingFrom?: string;
  goingTo?: string;
  tourNo?: string;
  voucherNo?: string;
  guestIdType?: string;
  guestIdNumber?: string;
  checkInTime?: string; // "12pm noon"
  checkOutTime?: string; // "11am"
  terms?: string[];
}

export const esc = (v: unknown): string =>
  String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const money = (v: number) => (v === 0 ? '0.00' : formatMoney(v));

const BASE_CSS = `
  @page { size: A4 portrait; margin: 8mm 10mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; color: #111; background: #fff; font-size: 13.5px; line-height: 1.45; }
  .sheet { width: 100%; max-width: 190mm; margin: 0 auto; padding: 4mm 2mm; }
  table { border-collapse: collapse; width: 100%; }
  .center { text-align: center; }
  .right { text-align: right; }
  .bold { font-weight: 700; }
  @media screen { body { background: #eef1f5; } .sheet { background: #fff; margin: 12px auto; padding: 8mm; box-shadow: 0 2px 10px rgba(0,0,0,.14); } }
`;

// ---------------------------------------------------------------------------
// TAX INVOICE / CHECK-OUT BILL (Exact "HOTEL M M PRESTIGE" Classic Ledger Box Layout)
// Preserves 100% of GST/Non-GST rules, multi-slab GST, Credit Notes, Superseded markers,
// Separate Food Bills (itemized dishes + Unit Rate), and POS Food Bill # summaries.
// ---------------------------------------------------------------------------
export function renderInvoiceHtml(d: InvoicePrintData): string {
  const b = d.bill;
  const isCreditNote = Boolean(
    d.isCreditNote ||
      String(d.invoiceNumber || '').toUpperCase().startsWith('CN/') ||
      String(d.documentTitle || '').toUpperCase().includes('CREDIT NOTE')
  );
  const isTax = Boolean(
    (b.isGstInvoice && Math.abs(Number(b.totalTax || 0)) > 0) ||
      (isCreditNote && Math.abs(Number(b.totalTax || 0)) > 0)
  );
  const h = d.hotel;

  const fmtRs = (v: number, withDot = false) => {
    const n = Number(v) || 0;
    const prefix = withDot ? 'Rs.' : 'Rs';
    if (Math.abs(n) < 0.005) return `${prefix} 0.00`;
    return n < 0 ? `-${prefix} ${money(Math.abs(n))}` : `${prefix} ${money(n)}`;
  };
  const fmtPlain = (v: number) => {
    const n = Number(v) || 0;
    if (Math.abs(n) < 0.005) return '0.00';
    return n < 0 ? `-${money(Math.abs(n))}` : money(n);
  };

  const origInvoiceRef =
    d.originalInvoiceNumber ||
    (isCreditNote && String(d.invoiceNumber || '').toUpperCase().startsWith('CN/')
      ? String(d.invoiceNumber).slice(3)
      : '');

  const addressLinesHtml = String(h.address || '')
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => `<div>${esc(l)}</div>`)
    .join('');

  const hotelGstin = String(h.gstNumber || (h as { gstin?: string }).gstin || '').trim();
  const derivedPan =
    h.panNumber ||
    (isTax && hotelGstin.length >= 12
      ? hotelGstin.slice(2, 12).toUpperCase()
      : '');

  const guestAddrParts = String(d.guestAddress || '')
    .split(/\n|,(?=\s*[A-Za-z])/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (guestAddrParts.length === 0) {
    const cityState = [d.guestCity, d.guestState].filter(Boolean).join(', ');
    if (cityState) guestAddrParts.push(cityState);
  }
  const placeOfSupply =
    d.placeOfSupply ||
    d.guestCity ||
    d.guestState ||
    (String(h.address || '').split(/,|\n/).map((s) => s.trim()).filter(Boolean).slice(-1)[0] || '');

  const extractDateToken = (s?: string) => {
    const m = String(s || '').trim().match(/^(\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{4}|\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : String(s || '').trim().slice(0, 11);
  };
  const sameDateCheckInOut = Boolean(
    d.checkIn && d.checkOut && extractDateToken(d.checkIn) === extractDateToken(d.checkOut)
  );
  const billableNightsCount = Math.max(1, Number(d.nights) || 1);
  const nightsDisplay =
    d.durationLabel ||
    (d.isHourlyStay && !d.isEarlyCheckOut && billableNightsCount <= 1
      ? d.stayHours
        ? `${d.stayHours} Hours`
        : '1'
      : sameDateCheckInOut && billableNightsCount > 1
      ? `Same-Day Early Check-Out • ${billableNightsCount} Nights`
      : String(billableNightsCount));

  const paxDisplay =
    d.pax !== undefined && d.pax !== null && String(d.pax).trim() !== ''
      ? String(d.pax)
      : d.adults !== undefined || d.children !== undefined
      ? String(Math.max(1, Number(d.adults || 1) + Number(d.children || 0)))
      : '1';

  const primaryRoomShort = String(d.roomNumber || d.roomLabel || '').replace(/\s*\(.*\)$/, '').trim();

  // Detect Separate Food Invoice (strictly keeps dish-wise columns + Unit Rate for Separate Food Bills)
  const chargeLines = b.lines.filter((l) => l.type === 'charge');
  const allChargeLinesAreFood =
    chargeLines.length > 0 &&
    chargeLines.every(
      (l) =>
        l.kind === 'food' ||
        /Food & Beverage|Food & Restaurant|POS Room Charge|Food Bill|Order #POS/i.test(String(l.description || ''))
    );
  const scopeLower = String(d.invoiceScope || '').toLowerCase();
  const isExplicitCombinedInv = Boolean(
    scopeLower === 'all' ||
      scopeLower === 'booking + other services' ||
      String(d.invoiceNumber || '').includes(' + ') ||
      Number(b.legacy?.roomCharges || 0) > 0
  );
  const isSeparateFoodInvoice = Boolean(
    !isExplicitCombinedInv &&
      (/RESTAURANT\s*&\s*FOOD/i.test(String(d.documentTitle || '')) ||
        String(d.invoiceNumber || '').toUpperCase().endsWith('-F') ||
        scopeLower === 'food_only' ||
        (allChargeLinesAreFood && Number(b.legacy?.roomCharges || 0) <= 0 && Number(b.legacy?.foodCharges || 0) > 0))
  );

  // Title in center of title bar (exact HOTEL M M PRESTIGE: TAX INVOICE / BILL OF SUPPLY)
  const resolvedDocTitle = isCreditNote
    ? 'CREDIT NOTE / CHECKOUT REVERSAL'
    : isSeparateFoodInvoice
    ? d.documentTitle || (isTax ? 'RESTAURANT & FOOD TAX INVOICE' : 'RESTAURANT & FOOD BILL OF SUPPLY')
    : d.documentTitle && /ROOM TARIFF/i.test(d.documentTitle)
    ? d.documentTitle
    : isTax
    ? 'TAX INVOICE'
    : 'BILL OF SUPPLY';

  const isSupersededInv = Boolean(!isCreditNote && d.isSuperseded);

  // Parses actual POS dish name, quantity, unit rate, and order reference for Separate Food Invoices
  const parseFoodLine = (l: (typeof chargeLines)[number]) => {
    const raw = String(l.description || '').trim();
    const orderMatch = raw.match(/\[Order\s*#([^\]]+)\]/i) || raw.match(/Order\s*#([A-Za-z0-9_-]+)/i);
    const orderRef = String(l.orderNo || (orderMatch ? orderMatch[1].trim() : '') || '').trim();
    const withoutOrder = raw.replace(/\s*\[Order\s*#[^\]]+\]/i, '').trim();
    const qtyRateMatch = withoutOrder.match(/\((\d+)\s*[×x]\s*(?:₹|Rs\.?\s*)?([0-9,]+(?:\.\d+)?)\)\s*$/i);
    const qtyOnlyMatch = !qtyRateMatch ? withoutOrder.match(/\((\d+)\s*[×x]/i) : null;

    const qty = Math.max(
      1,
      Number(l.qty) > 0
        ? Number(l.qty)
        : qtyRateMatch
        ? Number(qtyRateMatch[1])
        : qtyOnlyMatch
        ? Number(qtyOnlyMatch[1])
        : 1
    );
    const lineAmt = Math.abs(Number(l.charges || 0));
    const parsedRate = qtyRateMatch ? Number(qtyRateMatch[2].replace(/,/g, '')) : NaN;
    const unitRate =
      l.unitRate !== undefined && Number.isFinite(Number(l.unitRate))
        ? Number(l.unitRate)
        : Number.isFinite(parsedRate) && parsedRate > 0
        ? parsedRate
        : qty > 0
        ? Math.round((lineAmt / qty) * 100) / 100
        : lineAmt;

    const dishName =
      String(l.itemName || '').trim() ||
      (qtyRateMatch ? withoutOrder.slice(0, qtyRateMatch.index).trim() : withoutOrder) ||
      'Food Item';

    return { dishName, qty, unitRate, orderRef };
  };

  // Left & Right Meta Rows (EXACT HOTEL M M PRESTIGE field order & bold emphasis!)
  const leftMetaRows: Array<{ k: string; v: string; bold?: boolean; rawHtml?: boolean }> = [
    { k: isCreditNote ? 'Credit Note No.:' : 'Invoice No.:', v: d.invoiceNumber || '—' },
  ];
  if (isCreditNote && origInvoiceRef) {
    leftMetaRows.push({ k: 'Original Invoice:', v: origInvoiceRef });
  }
  if (d.reservationNo) {
    leftMetaRows.push({ k: 'Reservation No.:', v: d.reservationNo });
  }
  leftMetaRows.push({ k: 'Guest Name:', v: d.guestName || '—', bold: true });
  if (d.guestMobile) {
    leftMetaRows.push({ k: 'Guest Mobile:', v: d.guestMobile, bold: true });
  }
  if (guestAddrParts.length > 0) {
    leftMetaRows.push({
      k: 'Address:',
      v: guestAddrParts.map((p) => esc(p)).join('<br/>'),
      rawHtml: true,
    });
  }
  if (d.companyName) {
    leftMetaRows.push({ k: 'Company:', v: d.companyName });
  }
  if (d.companyGstin && isTax) {
    leftMetaRows.push({ k: 'Guest GSTIN:', v: d.companyGstin });
  }
  if (placeOfSupply) {
    leftMetaRows.push({ k: 'Place of Supply:', v: placeOfSupply });
  }

  const rightMetaRows: Array<{ k: string; v: string }> = [
    { k: 'Date:', v: d.invoiceDate || '—' },
    { k: 'Room No:', v: d.roomLabel || d.roomNumber || '—' },
    { k: 'Pax:', v: paxDisplay },
    { k: 'Check In:', v: d.checkIn || '—' },
    { k: 'Check Out:', v: d.checkOut || '—' },
  ];
  if (d.plannedCheckOutDate) {
    rightMetaRows.push({ k: 'Planned Out:', v: d.plannedCheckOutDate });
  }
  rightMetaRows.push({ k: 'No. of Night(s):', v: nightsDisplay });
  if (d.comingFrom) rightMetaRows.push({ k: 'Coming From:', v: d.comingFrom });
  if (d.goingTo) rightMetaRows.push({ k: 'Going To:', v: d.goingTo });
  if (d.tourNo) rightMetaRows.push({ k: 'Tour No.:', v: d.tourNo });

  const renderMetaTable = (
    rows: Array<{ k: string; v: string; bold?: boolean; rawHtml?: boolean }>,
    labelWidth: string
  ) =>
    rows
      .map(
        (r) =>
          `<tr>
            <td style="width:${labelWidth};padding:2.5px 8px 2.5px 0;vertical-align:top;white-space:nowrap;font-weight:${r.bold ? '700' : '400'};color:#111;">${esc(r.k)}</td>
            <td style="padding:2.5px 0;vertical-align:top;font-weight:${r.bold ? '700' : '400'};color:#111;">${r.rawHtml ? r.v : esc(r.v)}</td>
          </tr>`
      )
      .join('');

  // Multi-slab tax rows (NEVER average 12% + 5% into 8.50%!)
  const positiveTaxRows = (b.taxRows || []).filter((r) => Math.abs(Number(r?.rate || 0)) > 0);
  const absGrossSubtotal = Math.abs(Number(b.subtotal || 0));
  const absDiscount = Math.abs(Number(b.discount || 0));
  const absNetSubtotal = Math.abs(Number(b.netSubtotal ?? Math.max(0, absGrossSubtotal - absDiscount)));
  const absTaxableBase = Math.abs(Number(b.taxableAmount || 0));
  const absNonTaxable = isTax ? Math.max(0, Math.round((absNetSubtotal - absTaxableBase) * 100) / 100) : 0;

  const displayTaxTotal = isCreditNote ? -Math.abs(Number(b.totalTax || 0)) : Number(b.totalTax || 0);
  const displayGrandTotal = isCreditNote ? -Math.abs(Number(b.grandTotal || 0)) : Number(b.grandTotal || 0);
  const displayReceipts = isCreditNote ? 0 : Number(b.receipts || 0);
  const balanceLabel = isCreditNote ? 'Balance' : b.refundDue > 0 ? 'Refund Due' : 'Balance';
  const balanceValue = isCreditNote ? 0 : b.refundDue > 0 ? b.refundDue : Number(b.balance || 0);

  // Build Ledger Rows (EXACT HOTEL M M PRESTIGE ledger: Charges -> Discount -> Italic CGST/SGST -> Receipts)
  const ledgerRowsHtmlParts: string[] = [];

  if (isSeparateFoodInvoice) {
    // Separate Food Bill keeps dish-wise columns (Date | Room | Item / Dish Description | Qty | Unit Rate | Charges | Receipts)
    const rowsSource = chargeLines.length > 0 ? chargeLines : [];
    if (rowsSource.length > 0) {
      for (const l of rowsSource) {
        const parsed = parseFoodLine(l);
        const lineAmt = isCreditNote ? -Math.abs(Number(l.charges || 0)) : Number(l.charges || 0);
        const rm = esc(l.roomNumber || primaryRoomShort);
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:5px 6px;vertical-align:top;white-space:nowrap;">${esc(l.dateLabel || d.invoiceDate)}</td>
          <td style="padding:5px 6px;vertical-align:top;">${rm}</td>
          <td style="padding:5px 6px;vertical-align:top;">${esc(parsed.dishName)}${parsed.orderRef ? `<div style="font-size:10.5px;color:#444;">Order #${esc(parsed.orderRef)}</div>` : ''}</td>
          <td style="padding:5px 6px;vertical-align:top;text-align:center;">${parsed.qty}</td>
          <td style="padding:5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">Rs. ${money(parsed.unitRate)}</td>
          <td style="padding:5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">${fmtPlain(lineAmt)}</td>
          <td style="padding:5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">0.00</td>
        </tr>`);
      }
    } else {
      const amt = isCreditNote ? -Math.abs(b.taxableAmount || b.grandTotal) : (b.taxableAmount || b.grandTotal);
      ledgerRowsHtmlParts.push(`<tr>
        <td style="padding:5px 6px;vertical-align:top;">${esc(d.invoiceDate)}</td>
        <td style="padding:5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
        <td style="padding:5px 6px;vertical-align:top;">Restaurant &amp; Food Charges</td>
        <td style="padding:5px 6px;vertical-align:top;text-align:center;">1</td>
        <td style="padding:5px 6px;vertical-align:top;text-align:right;">Rs. ${money(Math.abs(amt))}</td>
        <td style="padding:5px 6px;vertical-align:top;text-align:right;">${fmtPlain(amt)}</td>
        <td style="padding:5px 6px;vertical-align:top;text-align:right;">0.00</td>
      </tr>`);
    }
    if (!isCreditNote && absDiscount > 0) {
      ledgerRowsHtmlParts.push(`<tr>
        <td style="padding:4px 6px;"></td>
        <td style="padding:4px 6px;">${esc(primaryRoomShort)}</td>
        <td style="padding:4px 6px;">Less: Discount</td>
        <td style="padding:4px 6px;"></td>
        <td style="padding:4px 6px;"></td>
        <td style="padding:4px 6px;text-align:right;">-${money(absDiscount)}</td>
        <td style="padding:4px 6px;text-align:right;">0.00</td>
      </tr>`);
    }
    if (isTax) {
      const taxSlabs =
        positiveTaxRows.length > 0
          ? positiveTaxRows
          : [{ rate: Math.abs(Number(b.headlineGstRate || 5)), taxable: absTaxableBase, cgst: Math.abs(b.cgst), sgst: Math.abs(b.sgst), tax: Math.abs(b.totalTax) }];
      for (const slab of taxSlabs) {
        const halfRate = Number((Math.abs(Number(slab.rate)) / 2).toFixed(2));
        const cgstAmt = isCreditNote ? -Math.abs(Number(slab.cgst || 0)) : Number(slab.cgst || 0);
        const sgstAmt = isCreditNote ? -Math.abs(Number(slab.sgst || 0)) : Number(slab.sgst || 0);
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;">${esc(primaryRoomShort)}</td>
          <td style="padding:3px 6px;font-style:italic;">CGST @ ${halfRate}%</td>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;text-align:right;">${fmtPlain(cgstAmt)}</td>
          <td style="padding:3px 6px;text-align:right;">0.00</td>
        </tr>`);
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;">${esc(primaryRoomShort)}</td>
          <td style="padding:3px 6px;font-style:italic;">SGST @ ${halfRate}%</td>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;text-align:right;">${fmtPlain(sgstAmt)}</td>
          <td style="padding:3px 6px;text-align:right;">0.00</td>
        </tr>`);
      }
    }
    const payItemsFood = Array.isArray(b.paymentItems) ? b.paymentItems : [];
    if (!isCreditNote && payItemsFood.length > 0) {
      for (const p of payItemsFood) {
        const dtLbl = formatDateLabel(p.date) || esc(p.date || d.invoiceDate);
        const modeLine = [p.method || 'Cash', p.reference ? `Ref: ${p.reference}` : ''].filter(Boolean).join(' • ');
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:5px 6px;vertical-align:top;white-space:nowrap;">${esc(dtLbl)}</td>
          <td style="padding:5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
          <td style="padding:5px 6px;vertical-align:top;">Receipt<div style="font-style:italic;font-size:11px;color:#222;">${esc(modeLine)}</div></td>
          <td style="padding:5px 6px;"></td>
          <td style="padding:5px 6px;"></td>
          <td style="padding:5px 6px;text-align:right;vertical-align:top;">0.00</td>
          <td style="padding:5px 6px;text-align:right;vertical-align:top;">${fmtPlain(p.amount)}</td>
        </tr>`);
      }
    } else if (!isCreditNote && b.receipts > 0) {
      ledgerRowsHtmlParts.push(`<tr>
        <td style="padding:5px 6px;vertical-align:top;">${esc(d.invoiceDate)}</td>
        <td style="padding:5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
        <td style="padding:5px 6px;vertical-align:top;">Receipt<div style="font-style:italic;font-size:11px;color:#222;">Cash / Desk</div></td>
        <td style="padding:5px 6px;"></td>
        <td style="padding:5px 6px;"></td>
        <td style="padding:5px 6px;text-align:right;vertical-align:top;">0.00</td>
        <td style="padding:5px 6px;text-align:right;vertical-align:top;">${fmtPlain(b.receipts)}</td>
      </tr>`);
    }
  } else {
    // EXACT HOTEL M M PRESTIGE 7-column ledger: [Date/Stay | Room | Description | HSN/SAC | Charges | Receipts | Balance]
    if (chargeLines.length > 0) {
      for (const l of chargeLines) {
        const rm = esc(l.roomNumber || primaryRoomShort);
        const rawDateLabel = String(l.dateLabel || '').trim();
        const formattedDateLabel = /^\d{4}-\d{2}-\d{2}/.test(rawDateLabel)
          ? formatDateLabel(rawDateLabel) || rawDateLabel
          : rawDateLabel;
        const dateOrNight = esc(
          formattedDateLabel || (l.kind === 'room' ? `${billableNightsCount} Night${billableNightsCount > 1 ? 's' : ''}` : '')
        );
        const desc = esc(String(l.description || '')).replace(/\n/g, '<br/>');
        const sac = esc(l.sac || (l.kind === 'food' ? '996331' : l.kind === 'fine' ? '' : '996311'));
        const lineAmt = isCreditNote ? -Math.abs(Number(l.charges || 0)) : Number(l.charges || 0);
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:4.5px 6px;vertical-align:top;white-space:nowrap;">${dateOrNight}</td>
          <td style="padding:4.5px 6px;vertical-align:top;">${rm}</td>
          <td style="padding:4.5px 6px;vertical-align:top;">${desc}</td>
          <td style="padding:4.5px 6px;vertical-align:top;">${sac}</td>
          <td style="padding:4.5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">${fmtPlain(lineAmt)}</td>
          <td style="padding:4.5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">0.00</td>
          <td style="padding:4.5px 6px;vertical-align:top;text-align:right;"></td>
        </tr>`);
      }
    } else {
      const amt = isCreditNote
        ? -Math.abs(b.netSubtotal ?? b.subtotal ?? b.grandTotal)
        : (b.taxableAmount || b.grandTotal);
      ledgerRowsHtmlParts.push(`<tr>
        <td style="padding:4.5px 6px;vertical-align:top;white-space:nowrap;">${billableNightsCount} Night${billableNightsCount > 1 ? 's' : ''}</td>
        <td style="padding:4.5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
        <td style="padding:4.5px 6px;vertical-align:top;">Room Charges @ ${money(Math.abs(amt) / billableNightsCount)}</td>
        <td style="padding:4.5px 6px;vertical-align:top;">996311</td>
        <td style="padding:4.5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">${fmtPlain(amt)}</td>
        <td style="padding:4.5px 6px;vertical-align:top;text-align:right;white-space:nowrap;">0.00</td>
        <td style="padding:4.5px 6px;vertical-align:top;text-align:right;"></td>
      </tr>`);
    }

    if (!isCreditNote && absDiscount > 0) {
      ledgerRowsHtmlParts.push(`<tr>
        <td style="padding:3.5px 6px;"></td>
        <td style="padding:3.5px 6px;">${esc(primaryRoomShort)}</td>
        <td style="padding:3.5px 6px;">Less: Discount</td>
        <td style="padding:3.5px 6px;"></td>
        <td style="padding:3.5px 6px;text-align:right;white-space:nowrap;">-${money(absDiscount)}</td>
        <td style="padding:3.5px 6px;text-align:right;white-space:nowrap;">0.00</td>
        <td style="padding:3.5px 6px;"></td>
      </tr>`);
    }

    if (isTax) {
      const taxSlabs =
        positiveTaxRows.length > 0
          ? positiveTaxRows
          : [{ rate: Math.abs(Number(b.headlineGstRate || 5)), taxable: absTaxableBase, cgst: Math.abs(b.cgst), sgst: Math.abs(b.sgst), tax: Math.abs(b.totalTax) }];
      for (const slab of taxSlabs) {
        const halfRate = Number((Math.abs(Number(slab.rate)) / 2).toFixed(2));
        const cgstAmt = isCreditNote ? -Math.abs(Number(slab.cgst || 0)) : Number(slab.cgst || 0);
        const sgstAmt = isCreditNote ? -Math.abs(Number(slab.sgst || 0)) : Number(slab.sgst || 0);
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;">${esc(primaryRoomShort)}</td>
          <td style="padding:3px 6px;font-style:italic;">CGST @ ${halfRate}%</td>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;text-align:right;white-space:nowrap;">${fmtPlain(cgstAmt)}</td>
          <td style="padding:3px 6px;text-align:right;white-space:nowrap;">0.00</td>
          <td style="padding:3px 6px;"></td>
        </tr>`);
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;">${esc(primaryRoomShort)}</td>
          <td style="padding:3px 6px;font-style:italic;">SGST @ ${halfRate}%</td>
          <td style="padding:3px 6px;"></td>
          <td style="padding:3px 6px;text-align:right;white-space:nowrap;">${fmtPlain(sgstAmt)}</td>
          <td style="padding:3px 6px;text-align:right;white-space:nowrap;">0.00</td>
          <td style="padding:3px 6px;"></td>
        </tr>`);
      }
    }

    const payItems = Array.isArray(b.paymentItems) ? b.paymentItems : [];
    const revPayItems = Array.isArray(d.reversedPayments) ? d.reversedPayments : [];
    if (isCreditNote) {
      if (revPayItems.length > 0) {
        for (const p of revPayItems) {
          const dtLbl = formatDateLabel(p.date) || esc(p.date || d.invoiceDate);
          const modeLine = `${p.method || 'Cash'} (Reversed)${p.reference ? ` • ${p.reference}` : ''}`;
          ledgerRowsHtmlParts.push(`<tr>
            <td style="padding:4.5px 6px;vertical-align:top;white-space:nowrap;">${esc(dtLbl)}</td>
            <td style="padding:4.5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
            <td style="padding:4.5px 6px;vertical-align:top;color:#991B1B;">Reversed Receipt<div style="font-style:italic;font-size:11px;">${esc(modeLine)}</div></td>
            <td style="padding:4.5px 6px;"></td>
            <td style="padding:4.5px 6px;text-align:right;vertical-align:top;">0.00</td>
            <td style="padding:4.5px 6px;text-align:right;vertical-align:top;color:#991B1B;">-${money(Math.abs(Number(p.amount || 0)))}</td>
            <td style="padding:4.5px 6px;"></td>
          </tr>`);
        }
      }
    } else if (payItems.length > 0) {
      for (const p of payItems) {
        const dtLbl = formatDateLabel(p.date) || esc(p.date || d.invoiceDate);
        const modeLine = [p.method || 'Cash', p.reference ? `Ref: ${p.reference}` : ''].filter(Boolean).join(' • ');
        ledgerRowsHtmlParts.push(`<tr>
          <td style="padding:4.5px 6px;vertical-align:top;white-space:nowrap;">${esc(dtLbl)}</td>
          <td style="padding:4.5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
          <td style="padding:4.5px 6px;vertical-align:top;">Receipt<div style="font-style:italic;font-size:11px;color:#222;">${esc(modeLine)}</div></td>
          <td style="padding:4.5px 6px;"></td>
          <td style="padding:4.5px 6px;text-align:right;vertical-align:top;">0.00</td>
          <td style="padding:4.5px 6px;text-align:right;vertical-align:top;white-space:nowrap;">${fmtPlain(p.amount)}</td>
          <td style="padding:4.5px 6px;"></td>
        </tr>`);
      }
    } else if (b.receipts > 0) {
      ledgerRowsHtmlParts.push(`<tr>
        <td style="padding:4.5px 6px;vertical-align:top;white-space:nowrap;">${esc(d.invoiceDate)}</td>
        <td style="padding:4.5px 6px;vertical-align:top;">${esc(primaryRoomShort)}</td>
        <td style="padding:4.5px 6px;vertical-align:top;">Receipt<div style="font-style:italic;font-size:11px;color:#222;">Cash / Desk</div></td>
        <td style="padding:4.5px 6px;"></td>
        <td style="padding:4.5px 6px;text-align:right;vertical-align:top;">0.00</td>
        <td style="padding:4.5px 6px;text-align:right;vertical-align:top;white-space:nowrap;">${fmtPlain(b.receipts)}</td>
        <td style="padding:4.5px 6px;"></td>
      </tr>`);
    }
  }

  // Left Tax Summary Table (EXACT HOTEL M M PRESTIGE: Taxable Amount | Tax % | Tax Amount)
  const taxSummaryRowsHtml = isTax
    ? (() => {
        const slabs =
          positiveTaxRows.length > 0
            ? positiveTaxRows
            : [{ rate: Math.abs(Number(b.headlineGstRate || 5)), taxable: absTaxableBase, cgst: Math.abs(b.cgst), sgst: Math.abs(b.sgst), tax: Math.abs(b.totalTax) }];
        const rows = slabs.map(
          (t, idx) =>
            `<tr>
              <td style="padding:5px 8px;text-align:center;${idx > 0 ? 'border-top:1px solid #e4e4e7;' : ''}">${fmtRs(isCreditNote ? -Math.abs(t.taxable) : t.taxable)}</td>
              <td style="padding:5px 8px;text-align:center;${idx > 0 ? 'border-top:1px solid #e4e4e7;' : ''}">${Math.abs(Number(t.rate))}%</td>
              <td style="padding:5px 8px;text-align:center;${idx > 0 ? 'border-top:1px solid #e4e4e7;' : ''}">${fmtRs(isCreditNote ? -Math.abs(t.tax) : t.tax)}</td>
            </tr>`
        );
        if (absNonTaxable >= 0.01) {
          rows.push(
            `<tr>
              <td style="padding:4px 8px;text-align:center;border-top:1px solid #e4e4e7;">${fmtRs(isCreditNote ? -absNonTaxable : absNonTaxable)}</td>
              <td style="padding:4px 8px;text-align:center;border-top:1px solid #e4e4e7;">0% (Exempt)</td>
              <td style="padding:4px 8px;text-align:center;border-top:1px solid #e4e4e7;">Rs 0.00</td>
            </tr>`
          );
        }
        const totalTaxableShown = slabs.reduce((s, t) => s + Math.abs(Number(t.taxable || 0)), 0);
        rows.push(
          `<tr>
            <td style="padding:5px 8px;text-align:center;font-weight:700;border-top:1.5px solid #000;">${fmtRs(isCreditNote ? -totalTaxableShown : totalTaxableShown)}</td>
            <td style="padding:5px 8px;border-top:1.5px solid #000;"></td>
            <td style="padding:5px 8px;text-align:center;font-weight:700;border-top:1.5px solid #000;">${fmtRs(displayTaxTotal)}</td>
          </tr>`
        );
        return rows.join('');
      })()
    : `<tr>
        <td style="padding:5px 8px;text-align:center;">${fmtRs(isCreditNote ? -absNetSubtotal : absNetSubtotal)}</td>
        <td style="padding:5px 8px;text-align:center;">0%</td>
        <td style="padding:5px 8px;text-align:center;">Rs 0.00</td>
      </tr>
      <tr>
        <td style="padding:5px 8px;text-align:center;font-weight:700;border-top:1.5px solid #000;">${fmtRs(isCreditNote ? -absNetSubtotal : absNetSubtotal)}</td>
        <td style="padding:5px 8px;border-top:1.5px solid #000;"></td>
        <td style="padding:5px 8px;text-align:center;font-weight:700;border-top:1.5px solid #000;">Rs 0.00</td>
      </tr>`;

  const hotelDisplayName = h.name || 'Hotel';
  const footerThankYou =
    d.footerNote || `Thank you for choosing "${hotelDisplayName}" as your home away from home.`;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8"/>
<title>${esc(resolvedDocTitle)} ${esc(d.invoiceNumber)}</title>
<style>
${BASE_CSS}
  @page {
    size: A4 portrait;
    margin: 10mm 10mm;
  }
  body {
    background: #fff;
    color: #000;
    font-family: Arial, Helvetica, sans-serif;
    font-size: 12.5px;
    line-height: 1.4;
    margin: 0;
    padding: 0;
  }
  .mm-outer {
    position: relative;
    width: 100%;
    max-width: 190mm;
    margin: 0 auto;
    border: 1.8px solid #000;
    background: #fff;
  }
  .mm-header {
    display: flex;
    align-items: center;
    padding: 14px 14px 8px 14px;
    gap: 10px;
  }
  .mm-logo {
    width: 130px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: flex-start;
  }
  .mm-logo img {
    max-width: 125px;
    max-height: 68px;
    object-fit: contain;
  }
  .mm-hotel-center {
    flex: 1;
    text-align: center;
    font-size: 13px;
    line-height: 1.5;
    color: #000;
  }
  .mm-hotel-name {
    font-size: 14.5px;
    font-weight: 600;
    letter-spacing: 0.4px;
    margin-bottom: 3px;
  }
  .mm-logo-spacer {
    width: 130px;
    flex-shrink: 0;
  }
  .mm-title-bar {
    width: 100%;
    border-collapse: collapse;
    border-bottom: 3px double #000;
  }
  .mm-title-bar td {
    padding: 4px 12px 6px 12px;
    vertical-align: bottom;
    font-size: 12.5px;
  }
  .mm-meta-wrap {
    border-bottom: 3px double #000;
    padding: 8px 12px 10px 12px;
  }
  .mm-meta-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .mm-ledger-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .mm-ledger-table thead tr {
    background: #EFEFEF;
    border-bottom: 1.5px solid #000;
  }
  .mm-ledger-table th {
    padding: 6px 6px;
    font-weight: 700;
    text-align: left;
    color: #000;
    font-size: 12.5px;
  }
  .mm-ledger-table th.right {
    text-align: right;
  }
  .mm-ledger-table th.center {
    text-align: center;
  }
  .mm-summary-table {
    width: 100%;
    border-collapse: collapse;
    border-top: 1.5px solid #000;
    border-bottom: 1.5px solid #000;
    font-size: 12.5px;
  }
  .mm-summary-left {
    width: 54%;
    vertical-align: top;
    padding: 0;
    border-right: 1.8px solid #000;
  }
  .mm-summary-right {
    width: 46%;
    vertical-align: top;
    padding: 0;
  }
  .mm-tax-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .mm-tax-table th {
    padding: 5px 8px;
    font-weight: 700;
    text-align: center;
    border-bottom: 1.5px solid #000;
  }
  .mm-totals-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  .mm-totals-table td {
    padding: 4px 10px;
  }
  .mm-totals-table td.lbl {
    text-align: right;
    width: 54%;
    padding-right: 12px;
  }
  .mm-totals-table td.val {
    text-align: right;
    width: 46%;
    white-space: nowrap;
  }
  .mm-words-bar {
    padding: 6px 8px;
    border-bottom: 3px double #000;
    font-size: 12.5px;
    font-weight: 700;
    color: #000;
  }
  .mm-footer-thanks {
    text-align: center;
    font-weight: 700;
    font-size: 12.5px;
    color: #000;
    padding: 36px 12px 6px 12px;
  }
  .superseded-watermark {
    position: absolute;
    top: 38%;
    left: 50%;
    transform: translate(-50%, -50%) rotate(-30deg);
    font-size: 52px;
    font-weight: 900;
    letter-spacing: 6px;
    color: rgba(220, 38, 38, 0.14);
    border: 5px solid rgba(220, 38, 38, 0.18);
    padding: 8px 24px;
    border-radius: 10px;
    pointer-events: none;
    white-space: nowrap;
    z-index: 10;
    text-transform: uppercase;
  }
  @media screen {
    body { background: #eef1f5; padding: 14px 8px; }
    .mm-outer { box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12); }
  }
  @media print {
    body { background: #fff; padding: 0; }
    .mm-outer { max-width: 100%; box-shadow: none; }
  }
</style>
</head>
<body>
<div class="mm-outer">
  ${isSupersededInv ? `<div class="superseded-watermark">SUPERSEDED</div>` : ''}

  ${isSupersededInv ? `
  <div style="padding:7px 12px;background:#FEF2F2;border-bottom:1.5px solid #DC2626;color:#991B1B;font-size:11.5px;font-weight:700;">
    SUPERSEDED — REVERSED${d.supersededByInvoiceNumber ? ` BY ${esc(d.supersededByInvoiceNumber)}` : ''} | Historical audit record only.
  </div>` : ''}

  <!-- HOTEL HEADER -->
  <div class="mm-header">
    <div class="mm-logo">
      ${h.logoUrl ? `<img src="${esc(h.logoUrl)}" alt="${esc(hotelDisplayName)}"/>` : ''}
    </div>
    <div class="mm-hotel-center">
      <div class="mm-hotel-name">${esc(String(hotelDisplayName).toUpperCase())}</div>
      ${addressLinesHtml}
      ${h.phone ? `<div>Phone: ${esc(h.phone)}</div>` : ''}
      ${h.email ? `<div>Email: ${esc(h.email)}</div>` : ''}
      ${h.website ? `<div>Website: ${esc(h.website)}</div>` : ''}
    </div>
    <div class="mm-logo-spacer"></div>
  </div>

  <!-- GST / PAN | TAX INVOICE | ORIGINAL FOR RECIPIENT -->
  <table class="mm-title-bar">
    <tr>
      <td style="width:36%;line-height:1.55;">
        ${isTax && hotelGstin ? `<div>GST : ${esc(hotelGstin)}</div>` : ''}
        ${derivedPan ? `<div>PAN : ${esc(derivedPan)}</div>` : ''}
      </td>
      <td style="width:28%;text-align:center;font-weight:700;font-size:13.5px;letter-spacing:0.3px;color:${isCreditNote ? '#991B1B' : '#000'};">
        ${esc(resolvedDocTitle)}
      </td>
      <td style="width:36%;text-align:right;font-size:12px;">
        ${esc(d.copyLabel || 'ORIGINAL FOR RECIPIENT')}
      </td>
    </tr>
  </table>

  <!-- INVOICE & GUEST META -->
  <div class="mm-meta-wrap">
    <table class="mm-meta-table">
      <tr>
        <td style="width:57%;vertical-align:top;padding-right:16px;">
          <table style="width:100%;border-collapse:collapse;">
            ${renderMetaTable(leftMetaRows, '118px')}
          </table>
        </td>
        <td style="width:43%;vertical-align:top;padding-left:10px;">
          <table style="width:100%;border-collapse:collapse;">
            ${renderMetaTable(rightMetaRows, '106px')}
          </table>
        </td>
      </tr>
    </table>
  </div>

  <!-- MAIN LEDGER TABLE -->
  <table class="mm-ledger-table">
    <thead>
      ${isSeparateFoodInvoice ? `
      <tr>
        <th style="width:14%;">Date</th>
        <th style="width:8%;">Room</th>
        <th style="width:34%;">Item / Dish Description</th>
        <th class="center" style="width:7%;">Qty</th>
        <th class="right" style="width:13%;">Unit Rate</th>
        <th class="right" style="width:12%;">Charges</th>
        <th class="right" style="width:12%;">Receipts</th>
      </tr>` : `
      <tr>
        <th style="width:15%;"></th>
        <th style="width:8%;">Room</th>
        <th style="width:36%;">Description</th>
        <th style="width:11%;">HSN/SAC</th>
        <th class="right" style="width:11%;">Charges</th>
        <th class="right" style="width:11%;">Receipts</th>
        <th class="right" style="width:8%;">Balance</th>
      </tr>`}
    </thead>
    <tbody>
      ${ledgerRowsHtmlParts.join('')}
    </tbody>
  </table>

  <!-- BOTTOM TAX SUMMARY (LEFT) & TOTALS (RIGHT) -->
  <table class="mm-summary-table">
    <tr>
      <td class="mm-summary-left">
        <table class="mm-tax-table">
          <thead>
            <tr>
              <th>Taxable Amount</th>
              <th>Tax %</th>
              <th>Tax Amount</th>
            </tr>
          </thead>
          <tbody>
            ${taxSummaryRowsHtml}
          </tbody>
        </table>
      </td>
      <td class="mm-summary-right">
        <table class="mm-totals-table">
          <tr>
            <td class="lbl" style="padding-top:7px;">${isCreditNote ? 'Credit Note Amount' : 'Invoice Amount'}</td>
            <td class="val" style="padding-top:7px;">${fmtRs(displayGrandTotal)}</td>
          </tr>
          <tr>
            <td class="lbl">Less Receipts</td>
            <td class="val">${fmtRs(displayReceipts)}</td>
          </tr>
          <tr>
            <td class="lbl" style="padding-top:5px;padding-bottom:7px;font-weight:700;font-size:14px;">${esc(balanceLabel)}</td>
            <td class="val" style="padding-top:5px;padding-bottom:7px;font-weight:700;font-size:14px;">${fmtRs(balanceValue)}</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>

  <!-- AMOUNT IN WORDS -->
  <div class="mm-words-bar">
    Invoice Amount In Words: ${esc(b.amountInWords)}
  </div>

  <!-- THANK YOU FOOTER -->
  <div class="mm-footer-thanks">
    ${esc(footerThankYou)}
  </div>
</div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// GUEST REGISTRATION CARD (HOTEL RAJ RESIDENCY layout)
// ---------------------------------------------------------------------------
export function defaultGrcTerms(checkInTime = '12pm noon', checkOutTime = '11am'): string[] {
  return [
    `Check-in and Check-out time:- 'Check - in' time is ${checkInTime}. 'Check - out' time is ${checkOutTime}. Early check-in and late check-out are subject to availability and may incur additional charges.`,
    `Luggage Storage:- Luggage can be stored at the guest's sole risk.`,
    `Valuables:- Hotel guests are requested not to leave any valuables open. Any valuables left in the room will be at the guest's own risk and the hotel will not be responsible for any such losses.`,
    `Pets:- Pets are not allowed unless specifically permitted in writing at the time of booking.`,
    `Government Rules & Regulations:- Guests are requested to observe the government rules in force for registrations. Fire arms, alcoholic drinks etc.`,
    `Right of Admission:- Management reserves the right of admission and may ask any guest to vacate their room at any time without any notice or reason. Non-compliance may result in the guest's belongings being removed and the room being secured.`,
    `Use of Hotel Facilities:- The guest should abide by and follow the rules laid by the management. In case of the damage to the hotel property by the guest, they will be liable to compensate the hotel for the same.`,
    `I agree that my liability for the bill is not waived and agree to be held personally liable in the event that the indicated person, company or association fails to pay part or full amount of the charges on the bill.`,
    `Occupancy Policy:- Maximum two adults are allowed in the room. Children under the age of 6 stay free when sharing existing beds with parents. Extra beds are available on request at an additional charge. Unregistered guests are not allowed in the rooms.`,
    `Wifi:- Internet access is provided via the hotel's Wi-Fi. Guests are solely responsible for their use of the network.`,
  ];
}

export function renderGrcHtml(d: GrcPrintData): string {
  const h = d.hotel;
  const terms = d.terms && d.terms.length ? d.terms : defaultGrcTerms(d.checkInTime, d.checkOutTime);
  const row = (label: string, value: unknown, extraLabel?: string, extraValue?: unknown) => `
    <tr>
      <td style="width:190px;padding:3px 4px">${esc(label)}</td>
      <td style="padding:3px 4px">:&nbsp; ${esc(value)}</td>
      ${extraLabel !== undefined ? `<td class="right" style="padding:3px 4px;white-space:nowrap">${esc(extraLabel)}</td><td style="padding:3px 4px;width:120px">${esc(extraValue)}</td>` : '<td></td><td></td>'}
    </tr>`;
  const office = (l1: string, v1: unknown, l2: string, v2: unknown) => `
    <tr>
      <td style="width:150px;padding:3px 4px">${esc(l1)}</td><td style="padding:3px 4px">: ${esc(v1)}</td>
      <td style="width:150px;padding:3px 4px">${esc(l2)}</td><td style="padding:3px 4px">: ${esc(v2)}</td>
    </tr>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><title>GRC ${esc(d.regNo)}</title>
<style>${BASE_CSS}
  .grc-box { border: 1px solid #000; }
  .terms { font-size: 10.5px; line-height: 1.4; }
</style></head><body><div class="sheet">
  <div style="display:flex;align-items:center;gap:10px">
    <div style="width:70px">${h.logoUrl ? `<img src="${esc(h.logoUrl)}" alt="" style="max-width:70px;max-height:70px;object-fit:contain"/>` : ''}</div>
    <div class="center" style="flex:1;line-height:1.5">
      <div style="font-size:20px;font-weight:700">${esc(String(h.name || '').toUpperCase())}</div>
      ${h.address ? `<div>${esc(h.address)}</div>` : ''}
      ${h.phone ? `<div>Phone No. :- &nbsp;${esc(h.phone)}</div>` : ''}
      ${h.gstNumber ? `<div>GST No.:- &nbsp;${esc(h.gstNumber)}</div>` : ''}
    </div>
    <div style="width:70px"></div>
  </div>

  <div class="center bold" style="font-size:15px;margin:14px 0 8px;text-decoration:underline">GUEST REGISTRATION CARD</div>

  <table><tr>
    <td class="bold">REG No. - ${esc(d.regNo)}</td>
    <td class="right bold">Date :- ${esc(d.date)}</td>
  </tr></table>

  <table class="grc-box" style="margin-top:6px">
    ${row('Guest Name', String(d.guestName || '').toUpperCase())}
    ${row('Address', String(d.address || '').toUpperCase())}
    ${row('City/State', `${d.city || ''} / ${d.state || ''}`, 'Nationality :', d.nationality || 'India')}
    ${row('Mobile/Tel. No.', d.mobile || '')}
    ${row('No. of Person', `Adults : ${d.adults ?? ''}/ Child: ${d.children ?? ''}`)}
    ${row('Arrival Date', d.arrival || '')}
    ${row('Exp. Departure', d.departure || '')}
    ${d.comingFrom || d.goingTo ? row('Coming From', d.comingFrom || '—', 'Going To :', d.goingTo || '—') : ''}
  </table>

  <div class="bold" style="margin-top:8px">FOR OFFICE USE ONLY</div>
  <table class="grc-box">
    ${office('Room No.', d.roomNo || '—', 'Room Type', d.roomType || 'Standard')}
    ${office('Room Charge', (d.roomCharge !== '' && d.roomCharge !== undefined && d.roomCharge !== null) ? (typeof d.roomCharge === 'number' || !isNaN(Number(d.roomCharge)) ? `₹${Number(d.roomCharge).toLocaleString('en-IN')}` : String(d.roomCharge)) : '—', 'Plan Name', d.planName || 'EP')}
    ${office('Tax', d.taxMode || '—', 'Booking No.', d.bookingNo || '—')}
    ${office('Company', d.company || 'Walk-in', d.tourNo ? 'Tour No.' : 'Voucher No.', d.tourNo || d.voucherNo || '—')}
    ${office('Guest ID', String(d.guestIdType || 'Government ID').toUpperCase(), 'ID Number', d.guestIdNumber || '—')}
  </table>

  <div class="terms" style="margin-top:18px">
    <div style="margin-bottom:4px">The following are the terms and conditions of the Agreement Under which rooms are permitted to be used by the guests and are binding on them :-</div>
    ${terms.map((t, i) => `<div>${i + 1}. ${esc(t)}</div>`).join('')}
  </div>

  <table style="margin-top:60px"><tr>
    <td class="center" style="width:33%"><div style="border-top:1px solid #000;margin:0 16px;padding-top:4px">Front Office Manager</div></td>
    <td class="center" style="width:34%"><div style="border-top:1px solid #000;margin:0 16px;padding-top:4px">FOA</div></td>
    <td class="center" style="width:33%"><div style="border-top:1px solid #000;margin:0 16px;padding-top:4px">Guest Signature</div></td>
  </tr></table>
</div></body></html>`;
}
