import assert from 'node:assert/strict';
import dns from 'node:dns';
import dotenv from 'dotenv';
import { MongoClient } from 'mongodb';
import {
  DEFAULT_INVOICE_NUMBERING_SETTINGS,
  InvoiceNumberingSettings,
  MAX_STATUTORY_INVOICE_NUMBER_LENGTH,
  STANDARD_EXEMPTION_REASONS,
  allocateDynamicInvoiceNumberLocal,
  formatDynamicInvoiceNumber,
  normalizeInvoiceNumberingSettings,
  resolveDynamicFinancialYear,
  resolveLegalInvoiceSeries,
  validateInvoiceNumberingSettings,
} from '../src/utils/invoiceNumbering';
import { allocateInvoiceNumber, toInvoicePrintData } from '../src/utils/stayBilling';
import { calculateBill, DEFAULT_BILL_SETTINGS, normalizeBillSettings, r2 } from '../src/utils/billCalculator';
import { invoiceRecordToPrintHtml } from '../src/utils/pdfDownload';
import { renderInvoiceHtml } from '../src/utils/printTemplates';
import { buildPosA4InvoiceHtml } from '../src/utils/posA4Invoice';
import { computeFinanceHubBillingSummary } from '../src/utils/financeHubBilling';
import { computeHotelFinancialSummary } from '../src/utils/financeEngine';

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
dotenv.config({ path: 'D:/hotel-property-management-system (11)/.env' });

async function runTests() {
  const d2026 = new Date('2026-11-30T10:00:00Z'); // FY 2026-27

  // =========================================================================
  // SCENARIO 1: GST Invoice Generation (GST-0001, GST-0002, GST-0003)
  // =========================================================================
  const hotelA = 'TEST-HTL-A';
  const settingsDefault = normalizeInvoiceNumberingSettings({});
  const billSettingsDefault = normalizeBillSettings({ invoiceNumberingSettings: settingsDefault });

  const issuedInvs: any[] = [];
  for (let i = 1; i <= 3; i++) {
    const legal = resolveLegalInvoiceSeries({
      gstEnabled: true,
      totalTax: 925,
      taxableAmount: 18500,
      hotelGstNumber: '04AABCH1234F1Z5',
      hotelIsGstEnabled: true,
    });
    assert.equal(legal.series, 'GST');
    assert.equal(legal.invoiceType, 'Tax Invoice');
    assert.equal(legal.complianceError, undefined);

    const alloc = allocateInvoiceNumber(issuedInvs, billSettingsDefault, d2026, {
      series: legal.series,
      gstEnabled: true,
      hotelId: hotelA,
    });
    assert.equal(alloc.invoiceNumber, `GST-${String(i).padStart(4, '0')}`);
    assert.ok(alloc.invoiceNumber.length <= MAX_STATUTORY_INVOICE_NUMBER_LENGTH);
    issuedInvs.push({
      id: `INV-GST-${i}`,
      hotelId: hotelA,
      invoiceNumber: alloc.invoiceNumber,
      invoiceSeries: alloc.series,
      financialYear: alloc.financialYear,
      isWithoutGst: false,
      invoiceType: 'Tax Invoice',
      invoiceStatus: 'Finalized',
      dateCreated: '2026-11-30',
    });
  }

  // =========================================================================
  // SCENARIO 2: Non-GST / Bill of Supply for Eligible Exempt Transactions
  //   - Blocks GST bypass when GST-registered hotel gives NO exemption reason
  //   - Generates BOS-0001, BOS-0002, BOS-0003 with valid exemption reason
  // =========================================================================
  const bypassAttempt = resolveLegalInvoiceSeries({
    gstEnabled: false,
    isWithoutGst: true,
    totalTax: 0,
    taxableAmount: 5000,
    hotelGstNumber: '04AABCH1234F1Z5',
    hotelIsGstEnabled: true,
    exemptionReason: '',
  });
  assert.ok(
    Boolean(bypassAttempt.complianceError),
    'GST-registered hotel MUST require an exemption reason for Non-GST taxable transaction'
  );

  for (let i = 1; i <= 3; i++) {
    const legalNonGst = resolveLegalInvoiceSeries({
      gstEnabled: false,
      isWithoutGst: true,
      totalTax: 0,
      taxableAmount: 2500,
      hotelGstNumber: '04AABCH1234F1Z5',
      hotelIsGstEnabled: true,
      exemptionReason: STANDARD_EXEMPTION_REASONS[0],
      isExemptTransaction: true,
    });
    assert.equal(legalNonGst.series, 'NON_GST');
    assert.equal(legalNonGst.invoiceType, 'Bill of Supply');
    assert.equal(legalNonGst.complianceError, undefined);

    const alloc = allocateInvoiceNumber(issuedInvs, billSettingsDefault, d2026, {
      series: legalNonGst.series,
      gstEnabled: false,
      isWithoutGst: true,
      hotelId: hotelA,
    });
    assert.equal(alloc.invoiceNumber, `BOS-${String(i).padStart(4, '0')}`);
    assert.ok(alloc.invoiceNumber.length <= MAX_STATUTORY_INVOICE_NUMBER_LENGTH);
    issuedInvs.push({
      id: `INV-BOS-${i}`,
      hotelId: hotelA,
      invoiceNumber: alloc.invoiceNumber,
      invoiceSeries: alloc.series,
      financialYear: alloc.financialYear,
      isWithoutGst: true,
      invoiceType: 'Bill of Supply',
      exemptionReason: legalNonGst.exemptionReason,
      invoiceStatus: 'Finalized',
      dateCreated: '2026-11-30',
    });
  }

  // =========================================================================
  // SCENARIO 3: Independent Sequential Numbering
  //   - After 3 GST (GST-0001..0003) and 3 Non-GST (BOS-0001..0003):
  //     Next GST MUST be GST-0004 (NOT GST-0007!), next Non-GST MUST be BOS-0004!
  // =========================================================================
  const nextGst = allocateInvoiceNumber(issuedInvs, billSettingsDefault, d2026, {
    series: 'GST',
    hotelId: hotelA,
  });
  assert.equal(nextGst.invoiceNumber, 'GST-0004', 'Non-GST bills MUST NOT increment GST counter');

  const nextBos = allocateInvoiceNumber(
    [...issuedInvs, { id: 'INV-GST-4', hotelId: hotelA, invoiceNumber: nextGst.invoiceNumber, invoiceSeries: 'GST', financialYear: '2026-27' }],
    billSettingsDefault,
    d2026,
    { series: 'NON_GST', hotelId: hotelA }
  );
  assert.equal(nextBos.invoiceNumber, 'BOS-0004', 'GST bills MUST NOT increment Non-GST counter');

  // =========================================================================
  // SCENARIO 4: Multiple Hotels with Different Prefixes, Padding, Start Numbers & Validation
  // =========================================================================
  const hotelBSettings: InvoiceNumberingSettings = normalizeInvoiceNumberingSettings({
    gstPrefix: 'HTB',
    gstStartingNumber: 101,
    nonGstPrefix: 'NGB',
    nonGstStartingNumber: 50,
    numberPadding: 5,
    separator: '/',
    financialYearStartMonth: 4,
    includeFinancialYearInNumber: false,
    autoResetOnFinancialYear: true,
  });
  const hotelCSettings: InvoiceNumberingSettings = normalizeInvoiceNumberingSettings({
    gstPrefix: 'PLZ',
    gstStartingNumber: 1,
    nonGstPrefix: 'EXM',
    nonGstStartingNumber: 10,
    numberPadding: 3,
    separator: '-',
    financialYearStartMonth: 4,
    includeFinancialYearInNumber: true,
    autoResetOnFinancialYear: true,
  });

  const valB = validateInvoiceNumberingSettings(hotelBSettings);
  assert.equal(valB.valid, true);
  assert.equal(valB.sampleGstNumber, 'HTB/00101');
  assert.equal(valB.sampleNonGstNumber, 'NGB/00050');

  const valC = validateInvoiceNumberingSettings(hotelCSettings, { date: d2026 });
  assert.equal(valC.valid, true);
  assert.equal(valC.sampleGstNumber, 'PLZ-2627-001');
  assert.equal(valC.sampleNonGstNumber, 'EXM-2627-010');
  assert.ok(valC.sampleGstNumber.length <= MAX_STATUTORY_INVOICE_NUMBER_LENGTH);

  // Validation guards: duplicate start number, identical prefixes, >16 chars
  const dupStartCheck = validateInvoiceNumberingSettings(
    { ...DEFAULT_INVOICE_NUMBERING_SETTINGS, gstStartingNumber: 2 },
    { maxExistingGstSeq: 3 }
  );
  assert.equal(dupStartCheck.valid, false, 'Lowering GST start <= maxExistingGstSeq MUST be blocked');

  const samePrefixCheck = validateInvoiceNumberingSettings({
    ...DEFAULT_INVOICE_NUMBERING_SETTINGS,
    gstPrefix: 'INV',
    nonGstPrefix: 'INV',
  });
  assert.equal(samePrefixCheck.valid, false, 'Identical GST and Non-GST prefixes MUST be blocked');

  const tooLongCheck = validateInvoiceNumberingSettings({
    ...DEFAULT_INVOICE_NUMBERING_SETTINGS,
    gstPrefix: 'VERYLONGPREFIX12',
    numberPadding: 6,
  });
  assert.equal(tooLongCheck.valid, false, 'Invoice number > 16 chars MUST be rejected by statutory validator');

  // Ensure Hotel B & Hotel C allocate cleanly without interfering with Hotel A
  const bGst1 = allocateDynamicInvoiceNumberLocal({
    existingInvoices: issuedInvs,
    series: 'GST',
    settings: hotelBSettings,
    hotelId: 'TEST-HTL-B',
    date: d2026,
  });
  const bBos1 = allocateDynamicInvoiceNumberLocal({
    existingInvoices: issuedInvs,
    series: 'NON_GST',
    settings: hotelBSettings,
    hotelId: 'TEST-HTL-B',
    date: d2026,
  });
  assert.equal(bGst1.invoiceNumber, 'HTB/00101');
  assert.equal(bBos1.invoiceNumber, 'NGB/00050');

  // =========================================================================
  // SCENARIO 6: Invoice Cancellation (Never Reused) & Reprinting (Preserved)
  // =========================================================================
  const withCancelled = issuedInvs.map((inv) =>
    inv.invoiceNumber === 'GST-0002' ? { ...inv, invoiceStatus: 'Cancelled', paymentStatus: 'Cancelled' } : inv
  );
  const afterCancelAlloc = allocateDynamicInvoiceNumberLocal({
    existingInvoices: withCancelled,
    series: 'GST',
    settings: settingsDefault,
    hotelId: hotelA,
    date: d2026,
  });
  assert.equal(afterCancelAlloc.invoiceNumber, 'GST-0004', 'Cancelled GST-0002 MUST NEVER be reused');

  // =========================================================================
  // SCENARIO 7: Existing Historical Compatibility & Revenue Reports Inclusion
  //   - Historical INV/1/2026-27, INV/2/2026-27, INV/2/2026-27-F, CN/INV/2/2026-27 untouched
  //   - Both GST & Non-GST invoices appear in Finance Hub & financeEngine revenue reports!
  // =========================================================================
  const historicalInvs = [
    { id: 'INV-STAY-GP-BKG-491033', hotelId: 'hotel-1', invoiceNumber: 'INV/1/2026-27', invoiceStatus: 'Superseded', isSuperseded: true, isWithoutGst: false },
    { id: 'INV-2', hotelId: 'hotel-1', invoiceNumber: 'INV/2/2026-27', invoiceStatus: 'Superseded', isSuperseded: true, isWithoutGst: false },
    { id: 'INV-FOOD-1', hotelId: 'hotel-1', invoiceNumber: 'INV/2/2026-27-F', invoiceStatus: 'Finalized', isSeparateInvoice: true, isWithoutGst: false },
    { id: 'CN-1', hotelId: 'hotel-1', invoiceNumber: 'CN/INV/2/2026-27', isCreditNote: true, invoiceType: 'Credit Note' },
  ];
  const firstNewGstOnLegacyHotel = allocateDynamicInvoiceNumberLocal({
    existingInvoices: historicalInvs,
    series: 'GST',
    settings: settingsDefault,
    hotelId: 'hotel-1',
    date: d2026,
  });
  const firstNewBosOnLegacyHotel = allocateDynamicInvoiceNumberLocal({
    existingInvoices: historicalInvs,
    series: 'NON_GST',
    settings: settingsDefault,
    hotelId: 'hotel-1',
    date: d2026,
  });
  assert.equal(firstNewGstOnLegacyHotel.invoiceNumber, 'GST-0001');
  assert.equal(firstNewBosOnLegacyHotel.invoiceNumber, 'BOS-0001');

  // Verify BOTH GST (₹10,500 = ₹10,000 + ₹500 GST) AND Non-GST (₹3,000 = ₹3,000 + ₹0 GST) show in Revenue Reports!
  const mixedHubSummary = computeFinanceHubBillingSummary({
    bookings: [
      { id: 'BK-GST-1', bookingNo: 'BK-GST-1', customerName: 'Gst Guest', checkInDate: '2026-11-30', status: 'Checked Out', roomNumbers: ['101'] } as any,
      { id: 'BK-BOS-1', bookingNo: 'BK-BOS-1', customerName: 'Exempt Guest', checkInDate: '2026-11-30', status: 'Checked Out', roomNumbers: ['102'] } as any,
    ],
    invoices: [
      {
        id: 'INV-M1',
        invoiceNumber: 'GST-0001',
        invoiceSeries: 'GST',
        bookingId: 'BK-GST-1',
        bookingNo: 'BK-GST-1',
        customerName: 'Gst Guest',
        roomNumbers: ['101'],
        roomCharges: 10000,
        discount: 0,
        subtotal: 10000,
        taxableAmount: 10000,
        cgst: 250,
        sgst: 250,
        totalTax: 500,
        gstRate: 5,
        isWithoutGst: false,
        invoiceStatus: 'Finalized',
        invoiceType: 'Tax Invoice',
        grandTotal: 10500,
        amountPaid: 10500,
        balanceDue: 0,
        paymentStatus: 'Paid',
        createdAt: '2026-11-30',
      } as any,
      {
        id: 'INV-M2',
        invoiceNumber: 'BOS-0001',
        invoiceSeries: 'NON_GST',
        exemptionReason: STANDARD_EXEMPTION_REASONS[0],
        bookingId: 'BK-BOS-1',
        bookingNo: 'BK-BOS-1',
        customerName: 'Exempt Guest',
        roomNumbers: ['102'],
        roomCharges: 3000,
        discount: 0,
        subtotal: 3000,
        taxableAmount: 0,
        cgst: 0,
        sgst: 0,
        totalTax: 0,
        gstRate: 0,
        isWithoutGst: true,
        invoiceStatus: 'Finalized',
        invoiceType: 'Bill of Supply',
        grandTotal: 3000,
        amountPaid: 3000,
        balanceDue: 0,
        paymentStatus: 'Paid',
        createdAt: '2026-11-30',
      } as any,
    ],
    inSelectedRange: (d) => String(d || '').slice(0, 10) === '2026-11-30',
  });
  assert.equal(mixedHubSummary.totalOperatingRevenue, 13000, 'Revenue report MUST include both GST (₹10,000) and Non-GST (₹3,000) pre-tax revenue');
  assert.equal(mixedHubSummary.gstBreakdown.totalOutputGst, 500, 'GST report MUST include only GST invoice tax (₹500), ₹0 on Non-GST');
  assert.equal(mixedHubSummary.totalBillingGross, 13500, 'Total gross billing MUST include both GST and Non-GST (₹13,500)');

  const mixedFinSummary = computeHotelFinancialSummary({
    hotelId: 'hotel-mix',
    invoices: [
      {
        id: 'INV-M1',
        hotelId: 'hotel-mix',
        invoiceNumber: 'GST-0001',
        bookingId: 'BK-GST-1',
        guestName: 'Gst Guest',
        roomNumber: '101',
        roomCharges: 10000,
        foodCharges: 0,
        waterCharges: 0,
        otherCharges: 0,
        discount: 0,
        subtotal: 10000,
        taxableAmount: 10000,
        gstRate: 5,
        gst: 500,
        cgst: 250,
        sgst: 250,
        finalAmount: 10500,
        amountPaid: 10500,
        isPaid: true,
        paymentStatus: 'Paid',
        invoiceStatus: 'Finalized',
        dateCreated: '2026-11-30',
        checkInDate: '2026-11-30',
        checkOutDate: '2026-11-30',
      } as any,
      {
        id: 'INV-M2',
        hotelId: 'hotel-mix',
        invoiceNumber: 'BOS-0001',
        bookingId: 'BK-BOS-1',
        guestName: 'Exempt Guest',
        roomNumber: '102',
        roomCharges: 3000,
        foodCharges: 0,
        waterCharges: 0,
        otherCharges: 0,
        discount: 0,
        subtotal: 3000,
        taxableAmount: 0,
        gstRate: 0,
        gst: 0,
        cgst: 0,
        sgst: 0,
        isWithoutGst: true,
        invoiceType: 'Bill of Supply',
        finalAmount: 3000,
        amountPaid: 3000,
        isPaid: true,
        paymentStatus: 'Paid',
        invoiceStatus: 'Finalized',
        dateCreated: '2026-11-30',
        checkInDate: '2026-11-30',
        checkOutDate: '2026-11-30',
      } as any,
    ],
  });
  assert.equal(r2(mixedFinSummary.revenue.totalRecognizedRevenue), 13000, 'financeEngine MUST include both GST and Non-GST revenue (₹13,000)');
  assert.equal(r2(mixedFinSummary.taxes.totalOutputGst), 500, 'financeEngine Output GST MUST be ₹500');

  // 7C. Non-GST Invoice MUST NEVER display Hotel GSTIN (or Customer GSTIN) across Room Print/PDF, Preview & POS A4;
  //     GST Invoice MUST continue displaying Hotel GSTIN normally.
  const testHotelGstin = '04AABCH9999K1Z5';
  const hotelWithGstin: any = {
    id: 'hotel-gst-vis',
    name: 'Grand Test Hotel',
    address: 'Sector 37, Chandigarh',
    phoneNumber: '+919464165010',
    emailAddress: 'test@hotel.com',
    gstNumber: testHotelGstin,
    roomGstRate: 5,
    foodGstRate: 5,
  };
  const nonGstRoomInv: any = {
    id: 'INV-NONGST-VIS',
    invoiceNumber: 'BOS-0001',
    invoiceSeries: 'NON_GST',
    invoiceType: 'Bill of Supply',
    isWithoutGst: true,
    bookingId: 'BK-NONGST-1',
    guestName: 'Amit Kumar',
    roomNumber: '101',
    checkInDate: '2026-11-30',
    checkOutDate: '2026-12-01',
    nights: 1,
    roomCharges: 3000,
    subtotal: 3000,
    discount: 0,
    taxableAmount: 0,
    gstRate: 0,
    gst: 0,
    cgst: 0,
    sgst: 0,
    finalAmount: 3000,
    paidAmount: 3000,
    isPaid: true,
    paymentStatus: 'Paid',
    invoiceStatus: 'Finalized',
    guestGstNumber: '07AABCC1111F1Z1',
    dateCreated: '2026-11-30',
  };
  const gstRoomInv: any = {
    ...nonGstRoomInv,
    id: 'INV-GST-VIS',
    invoiceNumber: 'GST-0001',
    invoiceSeries: 'GST',
    invoiceType: 'Tax Invoice',
    isWithoutGst: false,
    taxableAmount: 3000,
    gstRate: 5,
    gst: 150,
    cgst: 75,
    sgst: 75,
    finalAmount: 3150,
    paidAmount: 3150,
  };

  const nonGstPrintHtml = invoiceRecordToPrintHtml(nonGstRoomInv, hotelWithGstin);
  assert.ok(!nonGstPrintHtml.includes(testHotelGstin), 'Non-GST Room Bill Print/PDF MUST NOT show Hotel GSTIN');
  assert.ok(!nonGstPrintHtml.includes('GSTIN:'), 'Non-GST Room Bill Print/PDF MUST NOT contain any GSTIN label');

  const gstPrintHtml = invoiceRecordToPrintHtml(gstRoomInv, hotelWithGstin);
  assert.ok(gstPrintHtml.includes(testHotelGstin), 'GST Tax Invoice Print/PDF MUST still show Hotel GSTIN');

  const nonGstPreviewBill = calculateBill({
    charges: [{ id: 'r1', kind: 'room', description: 'Room Charges', amount: 3000 }],
    payments: [{ id: 'p1', amount: 3000, method: 'Cash' }],
    gstEnabled: false,
    settings: DEFAULT_BILL_SETTINGS,
  });
  const nonGstPreviewHtml = renderInvoiceHtml(
    toInvoicePrintData({
      hotel: hotelWithGstin,
      invoiceNumber: 'BOS-0001',
      invoiceDate: '2026-11-30',
      invoice: nonGstRoomInv,
      folio: { charges: [], payments: [], gstEnabled: false, discount: 0, roomNumbers: ['101'], nights: 1, checkInDate: '2026-11-30', checkOutDate: '2026-12-01', stayIds: ['BK-NONGST-1'] },
      bill: nonGstPreviewBill,
    })
  );
  assert.ok(!nonGstPreviewHtml.includes(testHotelGstin), 'Non-GST Invoice Preview MUST NOT show Hotel GSTIN');
  assert.ok(!nonGstPreviewHtml.includes('GSTIN:'), 'Non-GST Invoice Preview MUST NOT contain any GSTIN label');

  const nonGstPosA4Html = buildPosA4InvoiceHtml(
    {
      id: 'pos-ng-1',
      orderNumber: 'POS-NG-001',
      orderType: 'Takeaway',
      customerName: 'Ananya Roy',
      customerGstin: '07AABCC1111F1Z1',
      items: [{ itemId: 'i1', name: 'Tea', qty: 2, price: 50, total: 100 }],
      subtotal: 100,
      discount: 0,
      taxAmount: 0,
      gstRate: 0,
      isWithoutGst: true,
      grandTotal: 100,
      paymentMethod: 'Cash',
      paymentStatus: 'Paid',
      status: 'Served',
      dateTime: '2026-11-30 10:00',
    } as any,
    { name: 'Grand Test Hotel', gstin: testHotelGstin, address: 'Sector 37, Chandigarh' }
  );
  assert.ok(!nonGstPosA4Html.includes(testHotelGstin), 'Non-GST POS A4 Bill of Supply MUST NOT show Hotel GSTIN');
  assert.ok(!nonGstPosA4Html.includes('Customer GSTIN'), 'Non-GST POS A4 Bill of Supply MUST NOT show Customer GSTIN');

  // =========================================================================
  // SCENARIO 8: Financial Year Rollover (2026-27 -> 2027-28)
  // =========================================================================
  const fyEnd = new Date('2027-03-31T12:00:00Z');
  const fyNext = new Date('2027-04-01T12:00:00Z');
  assert.equal(resolveDynamicFinancialYear(fyEnd, 4).fyLabel, '2026-27');
  assert.equal(resolveDynamicFinancialYear(fyNext, 4).fyLabel, '2027-28');

  const fyResetSettings: InvoiceNumberingSettings = normalizeInvoiceNumberingSettings({
    gstPrefix: 'GST',
    gstStartingNumber: 1,
    nonGstPrefix: 'BOS',
    nonGstStartingNumber: 1,
    numberPadding: 4,
    separator: '-',
    financialYearStartMonth: 4,
    includeFinancialYearInNumber: true,
    autoResetOnFinancialYear: true,
  });
  const fy26Gst1 = allocateDynamicInvoiceNumberLocal({ existingInvoices: [], series: 'GST', settings: fyResetSettings, hotelId: 'HTL-FY', date: fyEnd });
  const fy26Gst2 = allocateDynamicInvoiceNumberLocal({
    existingInvoices: [{ hotelId: 'HTL-FY', invoiceNumber: fy26Gst1.invoiceNumber, invoiceSeries: 'GST', financialYear: '2026-27' }],
    series: 'GST',
    settings: fyResetSettings,
    hotelId: 'HTL-FY',
    date: fyEnd,
  });
  assert.equal(fy26Gst1.invoiceNumber, 'GST-2627-0001');
  assert.equal(fy26Gst2.invoiceNumber, 'GST-2627-0002');

  const fy27Gst1 = allocateDynamicInvoiceNumberLocal({
    existingInvoices: [
      { hotelId: 'HTL-FY', invoiceNumber: fy26Gst1.invoiceNumber, invoiceSeries: 'GST', financialYear: '2026-27' },
      { hotelId: 'HTL-FY', invoiceNumber: fy26Gst2.invoiceNumber, invoiceSeries: 'GST', financialYear: '2026-27' },
    ],
    series: 'GST',
    settings: fyResetSettings,
    hotelId: 'HTL-FY',
    date: fyNext,
  });
  assert.equal(fy27Gst1.invoiceNumber, 'GST-2728-0001', 'Auto FY reset MUST restart at 0001 in FY 2027-28');

  const noResetSettings: InvoiceNumberingSettings = { ...fyResetSettings, autoResetOnFinancialYear: false, includeFinancialYearInNumber: false };
  const contNext = allocateDynamicInvoiceNumberLocal({
    existingInvoices: [
      { hotelId: 'HTL-FY', invoiceNumber: 'GST-0001', invoiceSeries: 'GST', financialYear: '2026-27' },
      { hotelId: 'HTL-FY', invoiceNumber: 'GST-0002', invoiceSeries: 'GST', financialYear: '2026-27' },
    ],
    series: 'GST',
    settings: noResetSettings,
    hotelId: 'HTL-FY',
    date: fyNext,
  });
  assert.equal(contNext.invoiceNumber, 'GST-0003', 'When autoResetOnFinancialYear=false, sequence MUST continue across FY');

  // =========================================================================
  // SCENARIO 5 & 9 (LIVE): Simultaneous Concurrent Allocation + Live API RBAC & Reprint Idempotency
  //   Runs against local server http://localhost:3031 & isolated hotel_local DB using
  //   an isolated synthetic test hotel ID (cleaned up completely at end of test!).
  // =========================================================================
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || '';
  const dbName = process.env.MONGODB_DB_NAME || process.env.MONGO_DB_NAME || 'hotel_local';
  if (dbName === 'hotel') {
    throw new Error('SAFETY BLOCK: Refusing to run test against production DB "hotel"!');
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const db = client.db(dbName);
  const testHotelId = `TEST-INVNUM-${Date.now()}`;
  let superToken = '';
  let harshToken = '';

  try {
    const nowIso = new Date().toISOString();
    await db.collection('hotels').insertOne({
      id: testHotelId,
      name: 'Test Concurrency Hotel',
      gstNumber: '04AABCT9999K1Z5',
      isGstEnabled: true,
      invoiceNumberingSettings: DEFAULT_INVOICE_NUMBERING_SETTINGS,
      createdAt: nowIso,
    });

    const baseUrl = 'http://localhost:3031';

    // Authenticate via real /api/auth/login endpoint (SuperAdmin + Harsh hotel admin)
    const superLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'superadmin', password: 'admin123', portalMode: 'superadmin', recordAuditLog: false }),
    }).then((r) => r.json());
    assert.equal(superLogin.success, true, `SuperAdmin login failed: ${JSON.stringify(superLogin)}`);
    superToken = String(superLogin.token || superLogin.sessionToken || '');
    assert.ok(superToken, 'SuperAdmin session token must be returned');

    const harshLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Harsh', password: '123456', recordAuditLog: false }),
    }).then((r) => r.json());
    assert.equal(harshLogin.success, true, `Harsh login failed: ${JSON.stringify(harshLogin)}`);
    harshToken = String(harshLogin.token || harshLogin.sessionToken || '');
    assert.ok(harshToken, 'Harsh session token must be returned');

    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${superToken}`,
      'x-session-token': superToken,
      'x-user-role': 'SuperAdmin',
      'x-hotel-id': testHotelId,
    };
    const otherHotelHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${harshToken}`,
      'x-session-token': harshToken,
      'x-user-role': 'Admin',
    };

    // 9A. Security & Multi-Hotel Isolation: Unauthenticated (401) + Cross-Hotel Admin (403) MUST be blocked!
    const unauthPut = await fetch(`${baseUrl}/api/hotels/${testHotelId}/invoice-numbering-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gstPrefix: 'HACK', gstStartingNumber: 1, nonGstPrefix: 'BOS', nonGstStartingNumber: 1, numberPadding: 4 }),
    });
    assert.equal(unauthPut.status, 401, 'Unauthenticated request MUST receive 401');

    const crossHotelPut = await fetch(`${baseUrl}/api/hotels/${testHotelId}/invoice-numbering-settings`, {
      method: 'PUT',
      headers: otherHotelHeaders,
      body: JSON.stringify({ gstPrefix: 'HACK', gstStartingNumber: 1, nonGstPrefix: 'BOS', nonGstStartingNumber: 1, numberPadding: 4 }),
    });
    assert.equal(crossHotelPut.status, 403, 'Cross-hotel admin MUST receive 403 Forbidden on another hotel numbering settings');

    // 9B. Admin updates settings dynamically (custom prefix & start number)
    const adminPut = await fetch(`${baseUrl}/api/hotels/${testHotelId}/invoice-numbering-settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        gstPrefix: 'GST',
        gstStartingNumber: 1,
        nonGstPrefix: 'BOS',
        nonGstStartingNumber: 1,
        numberPadding: 4,
        separator: '-',
        financialYearStartMonth: 4,
        includeFinancialYearInNumber: false,
        autoResetOnFinancialYear: true,
      }),
    });
    assert.equal(adminPut.status, 200, 'Admin MUST be allowed to configure dynamic invoice numbering');

    // 9C. Draft block check (isFinalizing=false must NOT consume sequence number)
    const draftRes = await fetch(`${baseUrl}/api/invoices/allocate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ hotelId: testHotelId, series: 'GST', isFinalizing: false }),
    });
    assert.equal(draftRes.status, 400, 'Draft invoice MUST NOT consume sequence number');

    // 9D. Non-GST compliance check: missing exemption reason on GST-registered hotel MUST return 400
    const nonGstNoReason = await fetch(`${baseUrl}/api/invoices/allocate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        hotelId: testHotelId,
        series: 'NON_GST',
        taxableAmount: 2000,
        isFinalizing: true,
      }),
    });
    assert.equal(nonGstNoReason.status, 400, 'Non-GST allocation without exemption reason on GST-registered hotel MUST return 400');

    // 5. Simultaneous multi-staff allocation: 10 parallel GST + 10 parallel Non-GST requests!
    const concurrentReqs = [
      ...Array.from({ length: 10 }, (_, idx) =>
        fetch(`${baseUrl}/api/invoices/allocate`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            hotelId: testHotelId,
            series: 'GST',
            invoiceId: `CONC-GST-${idx + 1}`,
            bookingId: `BK-G-${idx + 1}`,
            totalTax: 100,
            isFinalizing: true,
          }),
        }).then((r) => r.json())
      ),
      ...Array.from({ length: 10 }, (_, idx) =>
        fetch(`${baseUrl}/api/invoices/allocate`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            hotelId: testHotelId,
            series: 'NON_GST',
            invoiceId: `CONC-BOS-${idx + 1}`,
            bookingId: `BK-B-${idx + 1}`,
            taxableAmount: 1000,
            exemptionReason: STANDARD_EXEMPTION_REASONS[0],
            isExemptTransaction: true,
            isFinalizing: true,
          }),
        }).then((r) => r.json())
      ),
    ];

    const concurrentResults = await Promise.all(concurrentReqs);
    const gstResults = concurrentResults.slice(0, 10);
    const bosResults = concurrentResults.slice(10, 20);

    gstResults.forEach((r) => assert.equal(r.success, true, `GST alloc failed: ${JSON.stringify(r)}`));
    bosResults.forEach((r) => assert.equal(r.success, true, `BOS alloc failed: ${JSON.stringify(r)}`));

    const gstNums = gstResults.map((r) => r.invoiceNumber).sort();
    const bosNums = bosResults.map((r) => r.invoiceNumber).sort();
    assert.equal(new Set(gstNums).size, 10, '10 simultaneous GST requests MUST yield 10 unique numbers (zero duplicates!)');
    assert.equal(new Set(bosNums).size, 10, '10 simultaneous Non-GST requests MUST yield 10 unique numbers (zero duplicates!)');
    assert.deepEqual(
      gstNums,
      Array.from({ length: 10 }, (_, i) => `GST-${String(i + 1).padStart(4, '0')}`),
      'Simultaneous GST series MUST be exact GST-0001..GST-0010'
    );
    assert.deepEqual(
      bosNums,
      Array.from({ length: 10 }, (_, i) => `BOS-${String(i + 1).padStart(4, '0')}`),
      'Simultaneous Non-GST series MUST be exact BOS-0001..BOS-0010'
    );

    // 6B. Reprint / Idempotency check: re-allocating for CONC-GST-1 MUST return its exact original number!
    const reprintRes = await fetch(`${baseUrl}/api/invoices/allocate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        hotelId: testHotelId,
        series: 'GST',
        invoiceId: 'CONC-GST-1',
        totalTax: 100,
        isFinalizing: true,
      }),
    }).then((r) => r.json());
    assert.equal(reprintRes.success, true);
    assert.equal(reprintRes.alreadyAssigned, true, 'Reprint/existing invoice MUST return alreadyAssigned=true');
    assert.equal(reprintRes.invoiceNumber, gstResults[0].invoiceNumber, 'Reprint MUST preserve exact original invoice number');

    // 4B. Server-side Duplicate-Start-Number Guard: Admin trying to reset gstStartingNumber=5 after GST-0010 MUST get 400!
    const lowerStartRes = await fetch(`${baseUrl}/api/hotels/${testHotelId}/invoice-numbering-settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        gstPrefix: 'GST',
        gstStartingNumber: 5,
        nonGstPrefix: 'BOS',
        nonGstStartingNumber: 11,
        numberPadding: 4,
      }),
    });
    assert.equal(lowerStartRes.status, 400, 'Server MUST reject starting number <= highest issued sequence (10)');

    // 7B. Confirm existing hotel_local historical invoices remain 100% intact and untouched
    const stateDoc: any = await db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const liveInvs: any[] = stateDoc?.data?.invoices || [];
    assert.ok(liveInvs.some((i) => i.invoiceNumber === 'INV/1/2026-27'), 'Historical INV/1/2026-27 MUST remain intact');
    assert.ok(liveInvs.some((i) => i.invoiceNumber === 'INV/2/2026-27'), 'Historical INV/2/2026-27 MUST remain intact');
    assert.ok(liveInvs.some((i) => i.invoiceNumber === 'INV/2/2026-27-F'), 'Historical INV/2/2026-27-F MUST remain intact');
    assert.ok(liveInvs.some((i) => i.invoiceNumber === 'CN/INV/2/2026-27'), 'Historical CN/INV/2/2026-27 MUST remain intact');

    console.log('✅ ALL 9 DYNAMIC INVOICE NUMBERING SCENARIOS PASSED (including 20x simultaneous live MongoDB allocations, RBAC 403 guard, duplicate-start 400 guard, FY rollover, reprint idempotency, cancellation non-reuse, revenue report inclusion & historical invoice compatibility)!');
  } finally {
    // Clean up ALL synthetic test records so hotel_local stays 100% spotless!
    const tokensToClean = [superToken, harshToken].filter(Boolean);
    if (tokensToClean.length > 0) {
      await db.collection('pms_sessions').deleteMany({ token: { $in: tokensToClean } });
    }
    await db.collection('hotels').deleteMany({ id: testHotelId });
    await db.collection('invoice_counters').deleteMany({ hotelId: testHotelId });
    await db.collection('invoice_registry').deleteMany({ hotelId: testHotelId });
    await db.collection('audit_logs').deleteMany({ hotelId: testHotelId });
    await client.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
