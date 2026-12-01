import type { BookingRecord, PosMenuItem, PosOrderRecord } from '../pms-integrated/types';
import { cleanOrderItemBaseName } from '../pms-integrated/utils/posBilling';
import { amountToIndianWords, r2 } from './billCalculator';
import { showToast } from './toast';

export interface PosA4HotelInfo {
  name: string;
  outletName?: string;
  logoUrl?: string;
  address?: string;
  gstin?: string;
  phone?: string;
  email?: string;
  website?: string;
  foodGstRate?: number;
}

export interface PosA4InvoiceOptions {
  linkedBooking?: BookingRecord | null;
  menuItems?: PosMenuItem[];
  configuredFnbGst?: number;
}

export interface ResolvedPosCustomerDetails {
  name: string;
  phone: string;
  address: string;
  companyName: string;
  gstin: string;
  tourNo: string;
  nationality: string;
  roomNumber: string;
  bookingNo: string;
}

function escHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtInr(n: unknown): string {
  const num = r2(Number(n) || 0);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtInrAscii(n: unknown): string {
  const num = r2(Number(n) || 0);
  return `Rs. ${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

const GENERIC_POS_NAMES = new Set([
  'walk-in diner',
  'walk-in guest',
  'takeaway customer',
  'in-house guest',
  'counter guest',
]);

/**
 * Resolves customer details for a POS order, falling back to linked PMS room booking
 * details if the order is room-connected (read-only; never mutates historical records).
 */
export function resolvePosInvoiceCustomerDetails(
  order: PosOrderRecord,
  linkedBooking?: BookingRecord | null
): ResolvedPosCustomerDetails {
  const rawOrderName = String(order.customerName || '').trim();
  const isGenericOrderName = !rawOrderName || GENERIC_POS_NAMES.has(rawOrderName.toLowerCase());
  const bookingGuestName = String(linkedBooking?.customerName || '').trim();

  const name = !isGenericOrderName
    ? rawOrderName
    : bookingGuestName || rawOrderName;

  const phone = String(order.customerPhone || linkedBooking?.mobile || '').trim();
  const address = String(order.customerAddress || linkedBooking?.address || '').trim();
  const companyName = String(order.companyName || linkedBooking?.companyName || '').trim();
  const gstin = String(order.customerGstin || linkedBooking?.companyGst || '').trim().toUpperCase();
  const tourNo = String(
    order.tourNo || linkedBooking?.tourNo || linkedBooking?.voucherNumber || ''
  ).trim();
  const nationality = String(order.nationality || linkedBooking?.nationality || '').trim();
  const roomNumber = String(
    order.roomNumber || linkedBooking?.roomNumbers?.[0] || ''
  ).trim();
  const bookingNo = String(linkedBooking?.bookingNo || '').trim();

  return {
    name,
    phone,
    address,
    companyName,
    gstin,
    tourNo,
    nationality,
    roomNumber,
    bookingNo,
  };
}

export function resolvePosHotelInfo(
  hotelName: string,
  hotelSettings?: Record<string, any> | null,
  outletName?: string
): PosA4HotelInfo {
  return {
    name: String(hotelSettings?.name || hotelSettings?.hotelName || hotelName || 'DirectStay Hotel').trim(),
    outletName: String(outletName || hotelSettings?.posOutletName || '').trim() || undefined,
    logoUrl: String(hotelSettings?.logoUrl || '').trim() || undefined,
    address: String(hotelSettings?.address || '').trim() || undefined,
    gstin: String(hotelSettings?.gstNumber || hotelSettings?.gstin || '').trim().toUpperCase() || undefined,
    phone: String(hotelSettings?.phoneNumber || hotelSettings?.phone || '').trim() || undefined,
    email: String(hotelSettings?.emailAddress || hotelSettings?.email || '').trim() || undefined,
    website: String(hotelSettings?.website || '').trim() || undefined,
    foodGstRate:
      hotelSettings?.foodGstRate !== undefined ? Number(hotelSettings.foodGstRate) : undefined,
  };
}

function resolveItemCategory(
  item: PosOrderRecord['items'][number],
  menuItems?: PosMenuItem[]
): string {
  if (item.category && String(item.category).trim()) {
    return String(item.category).trim();
  }
  if (Array.isArray(menuItems) && menuItems.length > 0) {
    const found = menuItems.find(
      (m) =>
        m.id === item.itemId ||
        String(m.name || '').trim().toLowerCase() ===
          cleanOrderItemBaseName(item.name, item.variant).toLowerCase()
    );
    if (found?.category) return String(found.category).trim();
  }
  return '';
}

function computeDisplayTaxBreakdown(order: PosOrderRecord, fallbackGstRate = 5) {
  const isNoGst = Boolean(order.isWithoutGst || Number(order.taxAmount || 0) <= 0);
  const effectiveGstRate = isNoGst
    ? 0
    : Number(order.gstRate !== undefined ? order.gstRate : fallbackGstRate) || 0;
  const halfGstPct = r2(effectiveGstRate / 2);
  const taxTotal = isNoGst ? 0 : r2(Number(order.taxAmount) || 0);
  const cgst = isNoGst ? 0 : r2(taxTotal / 2);
  const sgst = isNoGst ? 0 : r2(taxTotal - cgst);
  const subtotal = r2(Number(order.subtotal) || 0);
  const discount = r2(Number(order.discount) || 0);
  const packaging = r2(Number(order.packagingCharge) || 0);
  const grandTotal = r2(Number(order.grandTotal) || 0);
  const taxableAmount = isNoGst
    ? grandTotal
    : r2(Math.max(0, grandTotal - taxTotal));
  const advanceApplied = r2(Number(order.advanceDepositApplied) || 0);
  const amountPaid = r2(Number(order.amountPaid) || 0);
  const balanceDue = r2(Number(order.balanceDue) || 0);

  return {
    isNoGst,
    effectiveGstRate,
    halfGstPct,
    taxTotal,
    cgst,
    sgst,
    subtotal,
    discount,
    packaging,
    taxableAmount,
    grandTotal,
    advanceApplied,
    amountPaid,
    balanceDue,
  };
}

/**
 * Generates a complete, self-contained A4 Food Tax Invoice / Bill of Supply HTML document.
 * Uses the exact same invoice number (`order.orderNumber`) and stored GST calculations as thermal receipts.
 */
export function buildPosA4InvoiceHtml(
  order: PosOrderRecord,
  hotel: PosA4HotelInfo,
  options: PosA4InvoiceOptions = {}
): string {
  const cust = resolvePosInvoiceCustomerDetails(order, options.linkedBooking);
  const totals = computeDisplayTaxBreakdown(
    order,
    options.configuredFnbGst ?? hotel.foodGstRate ?? 5
  );

  const docTitle = totals.isNoGst
    ? 'BILL OF SUPPLY (FOOD & BEVERAGE)'
    : cust.gstin
    ? 'B2B TAX INVOICE — FOOD & BEVERAGE'
    : 'TAX INVOICE — FOOD & BEVERAGE';

  const contactBits = [
    hotel.phone ? `Phone: ${escHtml(hotel.phone)}` : '',
    hotel.email ? `Email: ${escHtml(hotel.email)}` : '',
    hotel.website ? `Web: ${escHtml(hotel.website)}` : '',
  ].filter(Boolean);

  // Only include non-empty optional customer detail rows
  const customerDetailRows: Array<{ label: string; value: string; mono?: boolean }> = [];
  if (cust.name) customerDetailRows.push({ label: 'Customer Name', value: cust.name });
  if (cust.phone) customerDetailRows.push({ label: 'Contact / Mobile', value: cust.phone, mono: true });
  if (cust.companyName) customerDetailRows.push({ label: 'Company Name', value: cust.companyName });
  if (cust.gstin && !totals.isNoGst) customerDetailRows.push({ label: 'Customer GSTIN', value: cust.gstin, mono: true });
  if (cust.address) customerDetailRows.push({ label: 'Address', value: cust.address });
  if (cust.tourNo) customerDetailRows.push({ label: 'Tour No.', value: cust.tourNo, mono: true });
  if (cust.nationality) customerDetailRows.push({ label: 'Nationality', value: cust.nationality });

  const orderMetaRows: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: 'Invoice / Bill No.', value: order.orderNumber, mono: true },
    { label: 'Invoice Date & Time', value: order.dateTime || '-', mono: true },
    { label: 'Order Mode', value: order.orderType || 'Dine In' },
  ];
  if (cust.roomNumber) {
    orderMetaRows.push({
      label: 'Room / Booking',
      value: `Room ${cust.roomNumber}${cust.bookingNo ? ` (${cust.bookingNo})` : ''}`,
    });
  } else if (order.tableNumber) {
    orderMetaRows.push({
      label: 'Table No.',
      value: `${order.tableNumber}${order.pax ? ` (${order.pax} Pax)` : ''}`,
    });
  }
  if (order.waiterName) {
    orderMetaRows.push({ label: 'Served By', value: order.waiterName });
  }
  orderMetaRows.push({ label: 'Settlement Status', value: order.paymentStatus || 'Paid' });

  const itemRowsHtml = order.items
    .map((it, idx) => {
      const cleanName = cleanOrderItemBaseName(it.name, it.variant);
      const cat = resolveItemCategory(it, options.menuItems);
      const lineTotal = r2((Number(it.qty) || 0) * (Number(it.price) || 0));
      return `
        <tr>
          <td class="num center">${idx + 1}</td>
          <td>
            <div class="item-name">${escHtml(cleanName)}${
              it.variant ? ` <span class="badge">${escHtml(it.variant)}</span>` : ''
            }</div>
            ${cat ? `<div class="item-meta">Category: ${escHtml(cat)}</div>` : ''}
            ${
              it.addons && it.addons.length > 0
                ? `<div class="item-meta">Add-ons: ${escHtml(it.addons.join(', '))}</div>`
                : ''
            }
          </td>
          <td class="center mono">996331</td>
          <td class="center mono">${it.qty}</td>
          <td class="right mono">${fmtInr(it.price)}</td>
          <td class="right mono bold">${fmtInr(lineTotal)}</td>
        </tr>`;
    })
    .join('');

  const packagingRowHtml =
    totals.packaging > 0
      ? `
        <tr>
          <td class="num center">${order.items.length + 1}</td>
          <td><div class="item-name">Packaging &amp; Container Charges</div></td>
          <td class="center mono">996331</td>
          <td class="center mono">1</td>
          <td class="right mono">${fmtInr(totals.packaging)}</td>
          <td class="right mono bold">${fmtInr(totals.packaging)}</td>
        </tr>`
      : '';

  const paymentsListHtml =
    Array.isArray(order.payments) && order.payments.length > 0
      ? order.payments
          .map(
            (p) => `
              <div class="pay-row">
                <span>${escHtml(p.method)}${p.reference ? ` (Ref: ${escHtml(p.reference)})` : ''}</span>
                <span class="mono bold">${fmtInr(p.amount)}</span>
              </div>`
          )
          .join('')
      : totals.amountPaid > 0
      ? `<div class="pay-row">
           <span>${escHtml(order.paymentMethod || 'Cash')}</span>
           <span class="mono bold">${fmtInr(totals.amountPaid)}</span>
         </div>`
      : `<div class="pay-row">
           <span>${escHtml(order.paymentMethod || 'Pending Settlement')}</span>
           <span class="mono bold" style="color:#b91c1c;">${fmtInr(0)} (Due: ${fmtInr(totals.balanceDue)})</span>
         </div>`;

  const words = amountToIndianWords(totals.grandTotal);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Food Invoice ${escHtml(order.orderNumber)} — ${escHtml(hotel.name)}</title>
  <style>
    @page { size: A4 portrait; margin: 10mm; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #17120F;
      font-family: 'Segoe UI', Arial, Helvetica, sans-serif;
      font-size: 12px;
      line-height: 1.45;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .sheet {
      width: 100%;
      max-width: 190mm;
      margin: 0 auto;
      background: #ffffff;
      border: 1.5px solid #C49A3A;
      border-radius: 6px;
      overflow: hidden;
    }
    .header {
      background: #17120F;
      color: #ffffff;
      padding: 16px 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
    }
    .brand-left {
      display: flex;
      align-items: center;
      gap: 14px;
      min-width: 0;
    }
    .hotel-logo {
      width: 58px;
      height: 58px;
      object-fit: contain;
      background: #ffffff;
      border-radius: 8px;
      padding: 4px;
      border: 1px solid #C49A3A;
      flex-shrink: 0;
    }
    .hotel-name {
      font-family: Georgia, serif;
      font-size: 20px;
      font-weight: 700;
      color: #F5D88A;
      margin: 0;
      line-height: 1.2;
    }
    .outlet-sub {
      font-size: 10.5px;
      color: #E2D5C1;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      margin-top: 2px;
    }
    .hotel-meta {
      font-size: 10.5px;
      color: #D8CBB8;
      margin-top: 4px;
      line-height: 1.4;
    }
    .doc-badge-box {
      text-align: right;
      flex-shrink: 0;
    }
    .doc-title {
      display: inline-block;
      background: #C49A3A;
      color: #17120F;
      font-weight: 800;
      font-size: 10.5px;
      letter-spacing: 0.6px;
      padding: 4px 10px;
      border-radius: 4px;
      text-transform: uppercase;
    }
    .inv-num-hero {
      font-family: 'Courier New', Consolas, monospace;
      font-size: 15px;
      font-weight: 800;
      color: #ffffff;
      margin-top: 6px;
    }
    .gstin-pill {
      font-family: 'Courier New', Consolas, monospace;
      font-size: 10.5px;
      color: #F5D88A;
      margin-top: 3px;
    }
    .body {
      padding: 16px 20px 18px;
    }
    .info-grid {
      display: grid;
      grid-template-columns: ${customerDetailRows.length > 0 ? '1fr 1fr' : '1fr'};
      gap: 14px;
      margin-bottom: 16px;
    }
    .info-card {
      background: #FAF7F2;
      border: 1px solid #E5D9C3;
      border-radius: 6px;
      padding: 10px 12px;
    }
    .info-card h4 {
      margin: 0 0 8px 0;
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: #8B691E;
      border-bottom: 1px solid #E8DEC8;
      padding-bottom: 4px;
    }
    .kv-tbl {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
    }
    .kv-tbl td {
      padding: 2.5px 0;
      vertical-align: top;
    }
    .kv-lbl {
      color: #6B5B47;
      width: 42%;
      padding-right: 8px;
    }
    .kv-val {
      color: #17120F;
      font-weight: 600;
      text-align: right;
      word-break: break-word;
    }
    .items-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14px;
      font-size: 11.5px;
    }
    .items-table thead th {
      background: #261C15;
      color: #F5D88A;
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      padding: 8px 8px;
      text-align: left;
      border: 1px solid #261C15;
    }
    .items-table tbody td {
      padding: 7px 8px;
      border: 1px solid #E2D9CB;
      vertical-align: top;
    }
    .items-table tbody tr:nth-child(even) {
      background: #FCFBF8;
    }
    .item-name {
      font-weight: 700;
      color: #17120F;
    }
    .item-meta {
      font-size: 10px;
      color: #6B5B47;
      margin-top: 2px;
    }
    .badge {
      display: inline-block;
      background: #FEF3C7;
      color: #92400E;
      border: 1px solid #F59E0B;
      border-radius: 3px;
      padding: 0 4px;
      font-size: 9.5px;
      font-weight: 700;
      vertical-align: middle;
    }
    .summary-grid {
      display: grid;
      grid-template-columns: 1.15fr 0.85fr;
      gap: 14px;
      align-items: start;
    }
    .words-box {
      background: #FAF7F2;
      border: 1px solid #E5D9C3;
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 10px;
    }
    .words-label {
      font-size: 9.5px;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: #8B691E;
      font-weight: 700;
      margin-bottom: 3px;
    }
    .words-text {
      font-size: 11px;
      font-weight: 700;
      color: #17120F;
    }
    .pay-box {
      background: #F8FAFC;
      border: 1px solid #E2E8F0;
      border-radius: 6px;
      padding: 10px 12px;
    }
    .pay-row {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      padding: 2px 0;
    }
    .totals-tbl {
      width: 100%;
      border-collapse: collapse;
      border: 1px solid #DFD3BA;
      border-radius: 6px;
      overflow: hidden;
      font-size: 11.5px;
    }
    .totals-tbl td {
      padding: 6px 10px;
      border-bottom: 1px solid #ECE3D3;
    }
    .totals-tbl tr.grand td {
      background: #17120F;
      color: #F5D88A;
      font-weight: 800;
      font-size: 13.5px;
      border-bottom: none;
      padding: 9px 10px;
    }
    .totals-tbl tr.due td {
      background: #FEF2F2;
      color: #B91C1C;
      font-weight: 700;
    }
    .footer {
      margin-top: 20px;
      padding-top: 12px;
      border-top: 1px dashed #D4C5AA;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 16px;
      font-size: 10px;
      color: #6B5B47;
    }
    .sig-box {
      text-align: center;
      min-width: 170px;
    }
    .sig-line {
      border-top: 1px solid #17120F;
      margin-top: 28px;
      padding-top: 4px;
      font-weight: 700;
      color: #17120F;
      font-size: 10.5px;
    }
    .center { text-align: center; }
    .right { text-align: right; }
    .bold { font-weight: 700; }
    .mono { font-family: 'Courier New', Consolas, monospace; }
    .num { width: 32px; color: #6B5B47; font-weight: 700; }
  </style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="brand-left">
        ${
          hotel.logoUrl
            ? `<img class="hotel-logo" src="${escHtml(hotel.logoUrl)}" alt="${escHtml(hotel.name)} Logo" />`
            : ''
        }
        <div>
          <h1 class="hotel-name">${escHtml(hotel.name)}</h1>
          ${
            hotel.outletName && hotel.outletName.toLowerCase() !== hotel.name.toLowerCase()
              ? `<div class="outlet-sub">${escHtml(hotel.outletName)}</div>`
              : ''
          }
          <div class="hotel-meta">
            ${hotel.address ? `<div>${escHtml(hotel.address)}</div>` : ''}
            ${contactBits.length > 0 ? `<div>${contactBits.join(' &nbsp;•&nbsp; ')}</div>` : ''}
          </div>
        </div>
      </div>
      <div class="doc-badge-box">
        <div class="doc-title">${escHtml(docTitle)}</div>
        <div class="inv-num-hero">${escHtml(order.orderNumber)}</div>
        ${hotel.gstin && !totals.isNoGst ? `<div class="gstin-pill">GSTIN: ${escHtml(hotel.gstin)}</div>` : ''}
      </div>
    </div>

    <div class="body">
      <div class="info-grid">
        ${
          customerDetailRows.length > 0
            ? `<div class="info-card">
                <h4>Billed To (Customer Details)</h4>
                <table class="kv-tbl">
                  ${customerDetailRows
                    .map(
                      (r) =>
                        `<tr><td class="kv-lbl">${escHtml(r.label)}</td><td class="kv-val ${
                          r.mono ? 'mono' : ''
                        }">${escHtml(r.value)}</td></tr>`
                    )
                    .join('')}
                </table>
              </div>`
            : ''
        }
        <div class="info-card">
          <h4>Invoice &amp; Order Details</h4>
          <table class="kv-tbl">
            ${orderMetaRows
              .map(
                (r) =>
                  `<tr><td class="kv-lbl">${escHtml(r.label)}</td><td class="kv-val ${
                    r.mono ? 'mono' : ''
                  }">${escHtml(r.value)}</td></tr>`
              )
              .join('')}
          </table>
        </div>
      </div>

      <table class="items-table">
        <thead>
          <tr>
            <th class="center" style="width:36px;">#</th>
            <th>Item Description</th>
            <th class="center" style="width:68px;">SAC</th>
            <th class="center" style="width:48px;">Qty</th>
            <th class="right" style="width:88px;">Rate</th>
            <th class="right" style="width:98px;">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${itemRowsHtml}
          ${packagingRowHtml}
        </tbody>
      </table>

      <div class="summary-grid">
        <div>
          <div class="words-box">
            <div class="words-label">Amount Chargeable (In Words)</div>
            <div class="words-text">${escHtml(words)}</div>
          </div>
          <div class="pay-box">
            <div class="words-label">Payment &amp; Settlement Trail</div>
            ${paymentsListHtml}
          </div>
        </div>

        <table class="totals-tbl">
          <tr>
            <td>Food Subtotal</td>
            <td class="right mono bold">${fmtInr(totals.subtotal)}</td>
          </tr>
          ${
            totals.discount > 0
              ? `<tr>
                  <td>Less Discount${
                    order.discountMeta?.reason ? ` (${escHtml(order.discountMeta.reason)})` : ''
                  }</td>
                  <td class="right mono bold" style="color:#047857;">- ${fmtInr(totals.discount)}</td>
                </tr>`
              : ''
          }
          <tr>
            <td>Taxable Value</td>
            <td class="right mono bold">${fmtInr(totals.taxableAmount)}</td>
          </tr>
          ${
            totals.isNoGst
              ? `<tr>
                  <td>GST (Bill of Supply — 0%)</td>
                  <td class="right mono">₹0.00</td>
                </tr>`
              : `<tr>
                  <td>CGST (${totals.halfGstPct.toFixed(1)}%)</td>
                  <td class="right mono">${fmtInr(totals.cgst)}</td>
                </tr>
                <tr>
                  <td>SGST (${totals.halfGstPct.toFixed(1)}%)</td>
                  <td class="right mono">${fmtInr(totals.sgst)}</td>
                </tr>`
          }
          ${
            totals.advanceApplied > 0
              ? `<tr>
                  <td>Less Advance Deposit</td>
                  <td class="right mono bold" style="color:#047857;">- ${fmtInr(totals.advanceApplied)}</td>
                </tr>`
              : ''
          }
          <tr class="grand">
            <td>GRAND TOTAL</td>
            <td class="right mono">${fmtInr(totals.grandTotal)}</td>
          </tr>
          ${
            totals.balanceDue > 0
              ? `<tr class="due">
                  <td>Balance Due</td>
                  <td class="right mono">${fmtInr(totals.balanceDue)}</td>
                </tr>`
              : ''
          }
        </table>
      </div>

      <div class="footer">
        <div>
          <div class="bold" style="color:#17120F;">Thank you for dining with ${escHtml(hotel.name)}!</div>
          <div>This is a computer-generated Food &amp; Beverage ${
            totals.isNoGst ? 'Bill of Supply' : 'GST Tax Invoice'
          }. E. &amp; O.E.</div>
        </div>
        <div class="sig-box">
          <div>For <strong>${escHtml(hotel.name)}</strong></div>
          <div class="sig-line">Authorised Signatory</div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Prints the A4 Food Invoice inside an isolated offscreen iframe so the POS screen is never printed.
 * Thermal printing remains 100% separate and untouched.
 */
export function printPosA4Invoice(
  order: PosOrderRecord,
  hotel: PosA4HotelInfo,
  options: PosA4InvoiceOptions = {}
): void {
  const html = buildPosA4InvoiceHtml(order, hotel, options);
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.setAttribute('aria-hidden', 'true');
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document;
  if (!doc || !iframe.contentWindow) {
    document.body.removeChild(iframe);
    const w = window.open('', '_blank', 'width=900,height=1100');
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
      setTimeout(() => {
        try {
          w.focus();
          w.print();
        } catch {
          // ignore
        }
      }, 300);
    }
    return;
  }

  doc.open();
  doc.write(html);
  doc.close();

  const triggerPrint = () => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      } catch {
        // ignore
      }
    }, 1500);
  };

  setTimeout(triggerPrint, 300);
}

// ---------------------------------------------------------------------------
// Native Zero-Dependency Vector A4 PDF Generator (595.28 x 841.89 pt)
// Uses exact Adobe Base-14 Helvetica / Helvetica-Bold AFM glyph metrics,
// width-accurate multi-line text wrapping, explicit per-shape color state,
// and optional JPEG XObject hotel logo embedding to match the A4 Print layout.
// ---------------------------------------------------------------------------

// Official Adobe AFM character widths (1/1000 em) for ASCII 32..126
const HELVETICA_WIDTHS: readonly number[] = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const HELVETICA_BOLD_WIDTHS: readonly number[] = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

function toPdfAscii(input: unknown): string {
  return String(input ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/→/g, 'to')
    .replace(/[•·]/g, '|')
    .replace(/[—–−]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
}

function escapePdfLiteral(ascii: string): string {
  return ascii
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function measurePdfTextWidth(ascii: string, size: number, bold: boolean): number {
  const table = bold ? HELVETICA_BOLD_WIDTHS : HELVETICA_WIDTHS;
  let units = 0;
  for (let i = 0; i < ascii.length; i++) {
    const code = ascii.charCodeAt(i);
    const idx = code - 32;
    units += idx >= 0 && idx < table.length ? table[idx] : 556;
  }
  return (units * size) / 1000;
}

function wrapPdfTextByWidth(
  input: unknown,
  maxWidthPt: number,
  size: number,
  bold: boolean
): string[] {
  const clean = toPdfAscii(input);
  if (!clean) return [];
  const safeMax = Math.max(20, maxWidthPt);
  const words = clean.split(' ');
  const lines: string[] = [];
  let cur = '';

  const pushLongToken = (token: string) => {
    let chunk = '';
    for (let i = 0; i < token.length; i++) {
      const next = chunk + token[i];
      if (chunk && measurePdfTextWidth(next, size, bold) > safeMax) {
        lines.push(chunk);
        chunk = token[i];
      } else {
        chunk = next;
      }
    }
    if (chunk) cur = chunk;
  };

  for (const w of words) {
    if (!w) continue;
    if (!cur) {
      if (measurePdfTextWidth(w, size, bold) <= safeMax) {
        cur = w;
      } else {
        pushLongToken(w);
      }
    } else {
      const candidate = `${cur} ${w}`;
      if (measurePdfTextWidth(candidate, size, bold) <= safeMax) {
        cur = candidate;
      } else {
        lines.push(cur);
        cur = '';
        if (measurePdfTextWidth(w, size, bold) <= safeMax) {
          cur = w;
        } else {
          pushLongToken(w);
        }
      }
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export interface EmbeddedPdfJpeg {
  bytes: Uint8Array;
  width: number;
  height: number;
}

class A4PdfWriter {
  private pages: string[][] = [[]];
  private pageIndex = 0;
  private images: Array<{ name: string; jpeg: EmbeddedPdfJpeg }> = [];

  private ops(): string[] {
    return this.pages[this.pageIndex];
  }

  addPage() {
    this.pages.push([]);
    this.pageIndex = this.pages.length - 1;
  }

  registerJpeg(jpeg: EmbeddedPdfJpeg): string {
    const name = `Im${this.images.length + 1}`;
    this.images.push({ name, jpeg });
    return name;
  }

  drawImage(name: string, x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops().push(
      `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /${name} Do Q`
    );
  }

  setFill(r: number, g: number, b: number) {
    this.ops().push(`${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} rg`);
  }

  setStroke(r: number, g: number, b: number) {
    this.ops().push(`${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} RG`);
  }

  setLineWidth(w: number) {
    this.ops().push(`${w.toFixed(2)} w`);
  }

  setDash(on = 0, off = 0) {
    if (on > 0 && off > 0) {
      this.ops().push(`[${on.toFixed(1)} ${off.toFixed(1)}] 0 d`);
    } else {
      this.ops().push('[] 0 d');
    }
  }

  fillRect(x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops().push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }

  strokeRect(x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops().push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
  }

  fillAndStrokeRect(x: number, yTop: number, w: number, h: number) {
    const y = 841.89 - yTop - h;
    this.ops().push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re B`);
  }

  line(x1: number, yTop1: number, x2: number, yTop2: number) {
    this.ops().push(
      `${x1.toFixed(2)} ${(841.89 - yTop1).toFixed(2)} m ${x2.toFixed(2)} ${(841.89 - yTop2).toFixed(2)} l S`
    );
  }

  text(
    str: unknown,
    x: number,
    yTop: number,
    size = 9,
    bold = false,
    rgb: [number, number, number] = [23, 18, 15],
    align: 'left' | 'right' | 'center' = 'left'
  ) {
    const ascii = toPdfAscii(str);
    if (!ascii) return;
    const widthPt = measurePdfTextWidth(ascii, size, bold);
    let drawX = x;
    if (align === 'right') drawX = x - widthPt;
    else if (align === 'center') drawX = x - widthPt / 2;
    const y = 841.89 - yTop;
    const escaped = escapePdfLiteral(ascii);
    this.setFill(rgb[0], rgb[1], rgb[2]);
    this.ops().push(
      `BT /${bold ? 'F2' : 'F1'} ${size.toFixed(1)} Tf ${drawX.toFixed(2)} ${y.toFixed(2)} Td (${escaped}) Tj ET`
    );
  }

  buildBytes(): Uint8Array {
    // Object layout:
    // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold
    // 5..4+images.length: Image XObjects (JPEG)
    // Remaining pairs: contentObj, pageObj
    const enc = new TextEncoder();
    const objectBodies: Uint8Array[] = [];
    const setObjStr = (num: number, str: string) => {
      objectBodies[num] = enc.encode(str);
    };

    setObjStr(1, '<< /Type /Catalog /Pages 2 0 R >>');
    setObjStr(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    setObjStr(
      4,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
    );

    const xObjectEntries: string[] = [];
    let nextObj = 5;
    for (const img of this.images) {
      const imgObjNum = nextObj++;
      xObjectEntries.push(`/${img.name} ${imgObjNum} 0 R`);
      const header = enc.encode(
        `<< /Type /XObject /Subtype /Image /Width ${img.jpeg.width} /Height ${img.jpeg.height} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.jpeg.bytes.length} >>\nstream\n`
      );
      const footer = enc.encode('\nendstream');
      const combined = new Uint8Array(header.length + img.jpeg.bytes.length + footer.length);
      combined.set(header, 0);
      combined.set(img.jpeg.bytes, header.length);
      combined.set(footer, header.length + img.jpeg.bytes.length);
      objectBodies[imgObjNum] = combined;
    }

    const xObjResource =
      xObjectEntries.length > 0 ? ` /XObject << ${xObjectEntries.join(' ')} >>` : '';

    const pageObjNums: number[] = [];
    this.pages.forEach((pageOps) => {
      const contentNum = nextObj++;
      const pageNum = nextObj++;
      pageObjNums.push(pageNum);
      const streamBytes = enc.encode(pageOps.join('\n'));
      const header = enc.encode(`<< /Length ${streamBytes.length} >>\nstream\n`);
      const footer = enc.encode('\nendstream');
      const combined = new Uint8Array(header.length + streamBytes.length + footer.length);
      combined.set(header, 0);
      combined.set(streamBytes, header.length);
      combined.set(footer, header.length + streamBytes.length);
      objectBodies[contentNum] = combined;

      setObjStr(
        pageNum,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] ` +
          `/Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xObjResource} >> /Contents ${contentNum} 0 R >>`
      );
    });

    setObjStr(
      2,
      `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`
    );

    const chunks: Uint8Array[] = [];
    let byteOffset = 0;
    const pushBytes = (b: Uint8Array) => {
      chunks.push(b);
      byteOffset += b.length;
    };
    const pushStr = (s: string) => pushBytes(enc.encode(s));

    // Binary comment marker signals binary streams to PDF readers
    pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const offsets: number[] = [0];
    const totalObjs = nextObj;
    for (let i = 1; i < totalObjs; i++) {
      offsets[i] = byteOffset;
      pushStr(`${i} 0 obj\n`);
      pushBytes(objectBodies[i]);
      pushStr('\nendobj\n');
    }

    const xrefPos = byteOffset;
    pushStr(`xref\n0 ${totalObjs}\n0000000000 65535 f \n`);
    for (let i = 1; i < totalObjs; i++) {
      pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    }
    pushStr(`trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);

    const out = new Uint8Array(byteOffset);
    let cursor = 0;
    for (const c of chunks) {
      out.set(c, cursor);
      cursor += c.length;
    }
    return out;
  }
}

/**
 * Loads a hotel logo URL / DataURL in the browser and rasterizes it into a clean
 * white-backed JPEG so it embeds directly into the vector PDF header.
 * Returns null safely if unavailable, offline, or blocked by third-party CORS.
 */
async function loadLogoAsPdfJpeg(logoUrl?: string): Promise<EmbeddedPdfJpeg | null> {
  const url = String(logoUrl || '').trim();
  if (!url || typeof window === 'undefined' || typeof document === 'undefined') return null;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: EmbeddedPdfJpeg | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const timer = window.setTimeout(() => finish(null), 1800);
    const img = new Image();
    if (!url.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      window.clearTimeout(timer);
      try {
        const size = 160;
        const pad = 10;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);

        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, size, size);

        const natW = img.naturalWidth || img.width || size;
        const natH = img.naturalHeight || img.height || size;
        const maxDraw = size - pad * 2;
        const scale = Math.min(maxDraw / natW, maxDraw / natH);
        const drawW = natW * scale;
        const drawH = natH * scale;
        const dx = (size - drawW) / 2;
        const dy = (size - drawH) / 2;
        ctx.drawImage(img, dx, dy, drawW, drawH);

        const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx < 0) return finish(null);
        const binStr = atob(dataUrl.slice(commaIdx + 1));
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }
        finish({ bytes, width: size, height: size });
      } catch {
        finish(null);
      }
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };
    img.src = url;
  });
}

export interface PosA4PdfBuildOptions extends PosA4InvoiceOptions {
  logoJpeg?: EmbeddedPdfJpeg | null;
}

/**
 * Generates raw A4 PDF bytes for a POS food order using the exact stored invoice number & totals.
 */
export function buildPosA4InvoicePdfBytes(
  order: PosOrderRecord,
  hotel: PosA4HotelInfo,
  options: PosA4PdfBuildOptions = {}
): Uint8Array {
  const cust = resolvePosInvoiceCustomerDetails(order, options.linkedBooking);
  const totals = computeDisplayTaxBreakdown(
    order,
    options.configuredFnbGst ?? hotel.foodGstRate ?? 5
  );

  const pdf = new A4PdfWriter();
  const sheetLeft = 28;
  const sheetTop = 28;
  const sheetW = 539.28;
  const sheetRight = sheetLeft + sheetW;

  const padX = 16;
  const innerLeft = sheetLeft + padX;
  const innerW = sheetW - padX * 2;
  const innerRight = innerLeft + innerW;

  // --- 1. Header Band (Dynamic height, optional embedded logo, full wrapped address & contacts) ---
  const logoImgName = options.logoJpeg ? pdf.registerJpeg(options.logoJpeg) : null;
  const logoBoxSize = 44;
  const brandTextX = logoImgName ? innerLeft + logoBoxSize + 12 : innerLeft;

  const badgeText = totals.isNoGst
    ? 'BILL OF SUPPLY - FOOD & BEVERAGE'
    : cust.gstin
    ? 'B2B TAX INVOICE - FOOD & BEVERAGE'
    : 'TAX INVOICE - FOOD & BEVERAGE';
  const badgeFontSize = 7.5;
  const badgeTextW = measurePdfTextWidth(badgeText, badgeFontSize, true);
  const badgeW = Math.min(200, Math.max(138, badgeTextW + 18));
  const badgeX = innerRight - badgeW;

  const leftBrandMaxW = Math.max(160, badgeX - brandTextX - 14);
  const showOutlet = Boolean(
    hotel.outletName && hotel.outletName.toLowerCase() !== hotel.name.toLowerCase()
  );
  const hotelAddressLines = hotel.address
    ? wrapPdfTextByWidth(hotel.address, leftBrandMaxW, 8, false)
    : [];
  const contactParts = [
    hotel.phone ? `Phone: ${hotel.phone}` : '',
    hotel.email ? `Email: ${hotel.email}` : '',
    hotel.website ? `Web: ${hotel.website}` : '',
  ].filter(Boolean);
  const contactLines =
    contactParts.length > 0
      ? wrapPdfTextByWidth(contactParts.join(' | '), leftBrandMaxW, 7.8, false)
      : [];

  let leftContentH = 22; // Hotel name line
  if (showOutlet) leftContentH += 12;
  if (hotelAddressLines.length > 0) leftContentH += 3 + hotelAddressLines.length * 10.5;
  if (contactLines.length > 0) leftContentH += 2 + contactLines.length * 10.5;

  const rightContentH = hotel.gstin && !totals.isNoGst ? 56 : 44;
  const headerH = Math.max(76, Math.max(leftContentH, rightContentH, logoImgName ? logoBoxSize : 0) + 24);

  pdf.setFill(23, 18, 15);
  pdf.fillRect(sheetLeft, sheetTop, sheetW, headerH);
  pdf.setStroke(196, 154, 58);
  pdf.setLineWidth(1.2);
  pdf.line(sheetLeft, sheetTop + headerH, sheetRight, sheetTop + headerH);

  if (logoImgName) {
    const logoY = sheetTop + (headerH - logoBoxSize) / 2;
    pdf.setFill(255, 255, 255);
    pdf.setStroke(196, 154, 58);
    pdf.setLineWidth(0.9);
    pdf.fillAndStrokeRect(innerLeft, logoY, logoBoxSize, logoBoxSize);
    pdf.drawImage(logoImgName, innerLeft + 2, logoY + 2, logoBoxSize - 4, logoBoxSize - 4);
  }

  let hy = sheetTop + 26;
  pdf.text(hotel.name, brandTextX, hy, 15.5, true, [245, 216, 138]);
  hy += 13;
  if (showOutlet && hotel.outletName) {
    pdf.text(hotel.outletName.toUpperCase(), brandTextX, hy, 7.8, true, [226, 213, 193]);
    hy += 11.5;
  }
  if (hotelAddressLines.length > 0) {
    hy += 1;
    hotelAddressLines.forEach((ln) => {
      pdf.text(ln, brandTextX, hy, 8, false, [216, 203, 184]);
      hy += 10.5;
    });
  }
  if (contactLines.length > 0) {
    hy += 1.5;
    contactLines.forEach((ln) => {
      pdf.text(ln, brandTextX, hy, 7.8, false, [216, 203, 184]);
      hy += 10.5;
    });
  }

  const badgeY = sheetTop + 16;
  pdf.setFill(196, 154, 58);
  pdf.fillRect(badgeX, badgeY, badgeW, 17);
  pdf.text(badgeText, badgeX + badgeW / 2, badgeY + 11.3, badgeFontSize, true, [23, 18, 15], 'center');
  pdf.text(order.orderNumber, innerRight, badgeY + 34, 12.5, true, [255, 255, 255], 'right');
  if (hotel.gstin && !totals.isNoGst) {
    pdf.text(`GSTIN: ${hotel.gstin}`, innerRight, badgeY + 48, 8.2, true, [245, 216, 138], 'right');
  }

  // --- 2. Two-Column Info Cards (Explicit per-card cream fill, exact wrapped right-aligned values) ---
  const customerRows: Array<[string, string]> = [];
  if (cust.name) customerRows.push(['Customer Name', cust.name]);
  if (cust.phone) customerRows.push(['Contact / Mobile', cust.phone]);
  if (cust.companyName) customerRows.push(['Company Name', cust.companyName]);
  if (cust.gstin && !totals.isNoGst) customerRows.push(['Customer GSTIN', cust.gstin]);
  if (cust.address) customerRows.push(['Address', cust.address]);
  if (cust.tourNo) customerRows.push(['Tour No.', cust.tourNo]);
  if (cust.nationality) customerRows.push(['Nationality', cust.nationality]);

  const metaRows: Array<[string, string]> = [
    ['Invoice / Bill No.', order.orderNumber],
    ['Invoice Date & Time', order.dateTime || '-'],
    ['Order Mode', order.orderType || 'Dine In'],
  ];
  if (cust.roomNumber) {
    metaRows.push([
      'Room / Booking',
      `Room ${cust.roomNumber}${cust.bookingNo ? ` (${cust.bookingNo})` : ''}`,
    ]);
  } else if (order.tableNumber) {
    metaRows.push([
      'Table No.',
      `${order.tableNumber}${order.pax ? ` (${order.pax} Pax)` : ''}`,
    ]);
  }
  if (order.waiterName) metaRows.push(['Served By', order.waiterName]);
  metaRows.push(['Settlement Status', order.paymentStatus || 'Paid']);

  const infoTop = sheetTop + headerH + 14;
  const colGap = 12;
  const hasCustomerBox = customerRows.length > 0;
  const colW = hasCustomerBox ? (innerW - colGap) / 2 : innerW;
  const cardPadX = 10;
  const kvLineH = 10.8;
  const kvRowGap = 3.2;

  interface WrappedKvRow {
    label: string;
    valueLines: string[];
  }

  const prepareCardRows = (rows: Array<[string, string]>, cardWidth: number): {
    wrapped: WrappedKvRow[];
    height: number;
  } => {
    const labelColW = Math.min(92, cardWidth * 0.4);
    const valMaxW = Math.max(70, cardWidth - cardPadX * 2 - labelColW - 8);
    const wrapped = rows.map(([label, value]) => ({
      label,
      valueLines: wrapPdfTextByWidth(value, valMaxW, 8.2, true),
    }));
    const rowsHeight = wrapped.reduce(
      (sum, r) => sum + Math.max(1, r.valueLines.length) * kvLineH + kvRowGap,
      0
    );
    return { wrapped, height: 28 + rowsHeight + 6 };
  };

  const leftPrepared = hasCustomerBox ? prepareCardRows(customerRows, colW) : null;
  const metaW = hasCustomerBox ? colW : innerW;
  const rightPrepared = prepareCardRows(metaRows, metaW);
  const infoBoxH = Math.max(leftPrepared ? leftPrepared.height : 0, rightPrepared.height, 74);

  const drawInfoCard = (
    x: number,
    w: number,
    title: string,
    rows: WrappedKvRow[]
  ) => {
    // Always reset fill & stroke explicitly before EVERY card (prevents dark text fill leaking!)
    pdf.setFill(250, 247, 242);
    pdf.setStroke(229, 217, 195);
    pdf.setLineWidth(0.75);
    pdf.fillAndStrokeRect(x, infoTop, w, infoBoxH);

    pdf.text(title, x + cardPadX, infoTop + 14.5, 7.6, true, [139, 105, 30]);
    pdf.setStroke(232, 222, 200);
    pdf.setLineWidth(0.6);
    pdf.line(x + cardPadX, infoTop + 19.5, x + w - cardPadX, infoTop + 19.5);

    let ry = infoTop + 31;
    rows.forEach((row) => {
      pdf.text(row.label, x + cardPadX, ry, 8, false, [107, 91, 71]);
      const lines = row.valueLines.length > 0 ? row.valueLines : ['-'];
      lines.forEach((ln, idx) => {
        pdf.text(ln, x + w - cardPadX, ry + idx * kvLineH, 8.2, true, [23, 18, 15], 'right');
      });
      ry += lines.length * kvLineH + kvRowGap;
    });
  };

  if (hasCustomerBox && leftPrepared) {
    drawInfoCard(innerLeft, colW, 'BILLED TO (CUSTOMER DETAILS)', leftPrepared.wrapped);
  }
  const metaX = hasCustomerBox ? innerLeft + colW + colGap : innerLeft;
  drawInfoCard(metaX, metaW, 'INVOICE & ORDER DETAILS', rightPrepared.wrapped);

  // --- 3. Items Table ---
  let y = infoTop + infoBoxH + 14;
  let multiPage = false;

  const colNumX = innerLeft;
  const colDescX = innerLeft + 28;
  const colSacCenter = innerLeft + 306;
  const colQtyCenter = innerLeft + 354;
  const colRateRight = innerLeft + 432;
  const colAmtRight = innerRight - 8;
  const descMaxW = 248;

  const drawTableHeader = (yPos: number) => {
    pdf.setFill(38, 28, 21);
    pdf.fillRect(innerLeft, yPos, innerW, 22);
    pdf.text('#', colNumX + 14, yPos + 14, 8, true, [245, 216, 138], 'center');
    pdf.text('ITEM DESCRIPTION', colDescX + 6, yPos + 14, 8, true, [245, 216, 138]);
    pdf.text('SAC', colSacCenter, yPos + 14, 8, true, [245, 216, 138], 'center');
    pdf.text('QTY', colQtyCenter, yPos + 14, 8, true, [245, 216, 138], 'center');
    pdf.text('RATE', colRateRight, yPos + 14, 8, true, [245, 216, 138], 'right');
    pdf.text('AMOUNT', colAmtRight, yPos + 14, 8, true, [245, 216, 138], 'right');
    return yPos + 22;
  };

  y = drawTableHeader(y);

  const allLines: Array<{
    idx: number;
    title: string;
    sub: string;
    qty: number;
    rate: number;
    amount: number;
  }> = order.items.map((it, idx) => {
    const cleanName = cleanOrderItemBaseName(it.name, it.variant);
    const cat = resolveItemCategory(it, options.menuItems);
    const subParts: string[] = [];
    if (cat) subParts.push(`Category: ${cat}`);
    if (it.addons && it.addons.length > 0) subParts.push(`Add-ons: ${it.addons.join(', ')}`);
    return {
      idx: idx + 1,
      title: `${cleanName}${it.variant ? ` (${it.variant})` : ''}`,
      sub: subParts.join(' | '),
      qty: it.qty,
      rate: r2(it.price),
      amount: r2((Number(it.qty) || 0) * (Number(it.price) || 0)),
    };
  });
  if (totals.packaging > 0) {
    allLines.push({
      idx: allLines.length + 1,
      title: 'Packaging & Container Charges',
      sub: '',
      qty: 1,
      rate: totals.packaging,
      amount: totals.packaging,
    });
  }

  allLines.forEach((line, i) => {
    const titleLines = wrapPdfTextByWidth(line.title, descMaxW, 8.5, true);
    const subLines = line.sub ? wrapPdfTextByWidth(line.sub, descMaxW, 7.5, false) : [];
    const rowH = Math.max(
      22,
      10 + titleLines.length * 10.5 + (subLines.length > 0 ? 2 + subLines.length * 9.5 : 0) + 4
    );

    if (y + rowH > 730) {
      multiPage = true;
      pdf.addPage();
      y = drawTableHeader(38);
    }

    pdf.setFill(i % 2 === 1 ? 252 : 255, i % 2 === 1 ? 251 : 255, i % 2 === 1 ? 248 : 255);
    pdf.setStroke(226, 217, 203);
    pdf.setLineWidth(0.5);
    pdf.fillAndStrokeRect(innerLeft, y, innerW, rowH);

    // Subtle column separators matching Print Preview table grid
    pdf.setStroke(236, 229, 218);
    pdf.setLineWidth(0.45);
    pdf.line(colDescX, y, colDescX, y + rowH);
    pdf.line(colSacCenter - 26, y, colSacCenter - 26, y + rowH);
    pdf.line(colQtyCenter - 22, y, colQtyCenter - 22, y + rowH);
    pdf.line(colQtyCenter + 22, y, colQtyCenter + 22, y + rowH);
    pdf.line(colRateRight + 8, y, colRateRight + 8, y + rowH);

    const firstBaseline = y + 13.5;
    pdf.text(String(line.idx), colNumX + 14, firstBaseline, 8.2, true, [107, 91, 71], 'center');
    let descY = firstBaseline;
    titleLines.forEach((tl) => {
      pdf.text(tl, colDescX + 6, descY, 8.5, true, [23, 18, 15]);
      descY += 10.5;
    });
    if (subLines.length > 0) {
      descY += 1;
      subLines.forEach((sl) => {
        pdf.text(sl, colDescX + 6, descY, 7.4, false, [107, 91, 71]);
        descY += 9.5;
      });
    }
    pdf.text('996331', colSacCenter, firstBaseline, 8, false, [75, 85, 99], 'center');
    pdf.text(String(line.qty), colQtyCenter, firstBaseline, 8.5, true, [23, 18, 15], 'center');
    pdf.text(fmtInrAscii(line.rate), colRateRight, firstBaseline, 8.3, false, [23, 18, 15], 'right');
    pdf.text(fmtInrAscii(line.amount), colAmtRight, firstBaseline, 8.5, true, [23, 18, 15], 'right');
    y += rowH;
  });

  // --- 4. Summary Section (Amount in Words + Payment Trail | Totals Breakdown) ---
  const leftSummaryW = 266;
  const wordsLines = wrapPdfTextByWidth(amountToIndianWords(totals.grandTotal), leftSummaryW - 20, 8.5, true);
  const wordsH = 24 + Math.max(1, wordsLines.length) * 11 + 4;

  const payItems =
    Array.isArray(order.payments) && order.payments.length > 0
      ? order.payments.map((p) => ({
          label: `${p.method}${p.reference ? ` (Ref: ${p.reference})` : ''}`,
          amt: fmtInrAscii(p.amount),
        }))
      : [
          {
            label:
              totals.amountPaid > 0
                ? order.paymentMethod || 'Cash'
                : `${order.paymentMethod || 'Payment Pending'} (Unpaid)`,
            amt: fmtInrAscii(totals.amountPaid),
          },
        ];
  const payBoxH = 24 + payItems.length * 13 + 4;

  const totalRowCount =
    3 + // Food Subtotal, Taxable Value, GRAND TOTAL
    (totals.discount > 0 ? 1 : 0) +
    (totals.isNoGst ? 1 : 2) +
    (totals.advanceApplied > 0 ? 1 : 0) +
    (totals.balanceDue > 0 ? 1 : 0);
  const estTotalsH = totalRowCount * 21 + 6;
  const estSummaryAndFooterH = Math.max(wordsH + 10 + payBoxH, estTotalsH) + 84;

  if (y + 14 + estSummaryAndFooterH > 805) {
    multiPage = true;
    pdf.addPage();
    y = 38;
  } else {
    y += 14;
  }

  // Left Box 1: Amount Chargeable (In Words)
  pdf.setFill(250, 247, 242);
  pdf.setStroke(229, 217, 195);
  pdf.setLineWidth(0.75);
  pdf.fillAndStrokeRect(innerLeft, y, leftSummaryW, wordsH);
  pdf.text('AMOUNT CHARGEABLE (IN WORDS)', innerLeft + 10, y + 14, 7.4, true, [139, 105, 30]);
  wordsLines.forEach((wl, idx) => {
    pdf.text(wl, innerLeft + 10, y + 27 + idx * 11, 8.5, true, [23, 18, 15]);
  });

  // Left Box 2: Payment & Settlement Trail
  const payBoxTop = y + wordsH + 10;
  pdf.setFill(248, 250, 252);
  pdf.setStroke(226, 232, 240);
  pdf.setLineWidth(0.75);
  pdf.fillAndStrokeRect(innerLeft, payBoxTop, leftSummaryW, payBoxH);
  pdf.text('PAYMENT & SETTLEMENT TRAIL', innerLeft + 10, payBoxTop + 14, 7.4, true, [139, 105, 30]);
  payItems.forEach((pi, idx) => {
    const py = payBoxTop + 28 + idx * 13;
    const amtW = measurePdfTextWidth(pi.amt, 8.2, true);
    const lblLines = wrapPdfTextByWidth(pi.label, leftSummaryW - 28 - amtW, 8.2, false);
    pdf.text(lblLines[0] || pi.label, innerLeft + 10, py, 8.2, false, [38, 52, 73]);
    pdf.text(pi.amt, innerLeft + leftSummaryW - 10, py, 8.2, true, [23, 18, 15], 'right');
  });

  // Right Box: Totals Breakdown Table
  const sumX = innerLeft + leftSummaryW + 14;
  const sumW = innerW - leftSummaryW - 14;
  let sy = y;
  const drawTotalRow = (
    label: string,
    val: string,
    opts: {
      bold?: boolean;
      bg?: [number, number, number];
      fg?: [number, number, number];
      valFg?: [number, number, number];
      tall?: boolean;
    } = {}
  ) => {
    const { bold = false, bg, fg = [23, 18, 15], valFg = fg, tall = false } = opts;
    const rh = tall ? 25 : 20.5;
    if (bg) {
      pdf.setFill(bg[0], bg[1], bg[2]);
    } else {
      pdf.setFill(255, 255, 255);
    }
    pdf.setStroke(bg && bg[0] === 23 ? 23 : 223, bg && bg[0] === 23 ? 18 : 211, bg && bg[0] === 23 ? 15 : 186);
    pdf.setLineWidth(0.6);
    pdf.fillAndStrokeRect(sumX, sy, sumW, rh);
    const baseline = sy + (tall ? 15.8 : 13.3);
    pdf.text(label, sumX + 10, baseline, tall ? 9.5 : 8.5, bold, fg);
    pdf.text(val, sumX + sumW - 10, baseline, tall ? 10 : 8.5, bold, valFg, 'right');
    sy += rh;
  };

  drawTotalRow('Food Subtotal', fmtInrAscii(totals.subtotal), { bold: false });
  if (totals.discount > 0) {
    drawTotalRow('Less Discount', `- ${fmtInrAscii(totals.discount)}`, {
      bold: true,
      valFg: [4, 120, 87],
    });
  }
  drawTotalRow('Taxable Value', fmtInrAscii(totals.taxableAmount), {
    bold: true,
    bg: [250, 247, 242],
  });
  if (totals.isNoGst) {
    drawTotalRow('GST (Bill of Supply - 0%)', 'Rs. 0.00');
  } else {
    drawTotalRow(`CGST (${totals.halfGstPct.toFixed(1)}%)`, fmtInrAscii(totals.cgst));
    drawTotalRow(`SGST (${totals.halfGstPct.toFixed(1)}%)`, fmtInrAscii(totals.sgst));
  }
  if (totals.advanceApplied > 0) {
    drawTotalRow('Less Advance Deposit', `- ${fmtInrAscii(totals.advanceApplied)}`, {
      bold: true,
      valFg: [4, 120, 87],
    });
  }
  drawTotalRow('GRAND TOTAL', fmtInrAscii(totals.grandTotal), {
    bold: true,
    bg: [23, 18, 15],
    fg: [245, 216, 138],
    tall: true,
  });
  if (totals.balanceDue > 0) {
    drawTotalRow('Balance Due', fmtInrAscii(totals.balanceDue), {
      bold: true,
      bg: [254, 242, 242],
      fg: [185, 28, 28],
    });
  }

  // --- 5. Footer (Cleanly positioned inside the invoice sheet right below Summary) ---
  const footerY = Math.max(payBoxTop + payBoxH, sy) + 22;
  pdf.setStroke(212, 197, 170);
  pdf.setLineWidth(0.75);
  pdf.setDash(3, 2);
  pdf.line(innerLeft, footerY, innerRight, footerY);
  pdf.setDash(0, 0);

  const sigCenterX = innerRight - 72;
  pdf.text(`For ${hotel.name}`, sigCenterX, footerY + 15, 8.2, true, [23, 18, 15], 'center');

  pdf.text(`Thank you for dining with ${hotel.name}!`, innerLeft, footerY + 38, 8.5, true, [23, 18, 15]);
  pdf.text(
    `This is a computer-generated Food & Beverage ${
      totals.isNoGst ? 'Bill of Supply' : 'GST Tax Invoice'
    }. E. & O.E.`,
    innerLeft,
    footerY + 49,
    7.5,
    false,
    [107, 91, 71]
  );

  pdf.setStroke(23, 18, 15);
  pdf.setLineWidth(0.8);
  pdf.line(innerRight - 144, footerY + 38, innerRight, footerY + 38);
  pdf.text('Authorised Signatory', sigCenterX, footerY + 49, 8, true, [23, 18, 15], 'center');

  const sheetBottom = footerY + 66;

  // Outer gold frame around the full invoice sheet on single-page invoices (matches Print Preview)
  if (!multiPage) {
    pdf.setStroke(196, 154, 58);
    pdf.setLineWidth(1.2);
    pdf.strokeRect(sheetLeft, sheetTop, sheetW, sheetBottom - sheetTop);
  }

  return pdf.buildBytes();
}

/**
 * Downloads the A4 Food Invoice directly as a real `.pdf` file (embedding the hotel logo if available).
 */
export async function downloadPosA4InvoicePdf(
  order: PosOrderRecord,
  hotel: PosA4HotelInfo,
  options: PosA4InvoiceOptions = {}
): Promise<void> {
  try {
    const logoJpeg = await loadLogoAsPdfJpeg(hotel.logoUrl);
    const bytes = buildPosA4InvoicePdfBytes(order, hotel, {
      ...options,
      logoJpeg,
    });
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeName = `Food-Invoice-${order.orderNumber || order.id}.pdf`.replace(/[^a-zA-Z0-9._-]/g, '_');
    a.href = url;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast(`Downloaded ${safeName}`, 'success');
  } catch (err) {
    console.error('POS A4 PDF download failed, falling back to print:', err);
    printPosA4Invoice(order, hotel, options);
  }
}
