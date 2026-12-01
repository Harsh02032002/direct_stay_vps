import React, { useState, useEffect } from 'react';
import {
  Receipt,
  FileCheck,
  Save,
  CheckCircle2,
  AlertCircle,
  HelpCircle,
  Calculator,
  Percent,
  FileText,
  ShieldCheck,
  Droplets
} from 'lucide-react';
import { Hotel, HotelSettings, UserRole } from '../../types';
import { getHotelTaxSettings, saveHotelTaxSettings } from '../../pms-integrated/utils/taxSettings';
import { formatGrcNumber, r2 } from '../../utils/billCalculator';
import { defaultGrcTerms } from '../../utils/printTemplates';
import { showToast } from '../../utils/toast';
import {
  InvoiceNumberingSettings,
  MAX_STATUTORY_INVOICE_NUMBER_LENGTH,
  normalizeInvoiceNumberingSettings,
  resolveDynamicFinancialYear,
  sanitizeInvoicePrefix,
  validateInvoiceNumberingSettings,
} from '../../utils/invoiceNumbering';

interface TaxSetupViewProps {
  activeHotel: Hotel;
  hotels?: Hotel[];
  hotelSettings?: HotelSettings;
  currentRole?: UserRole;
  onUpdateGlobalHotels: (updatedHotels: Hotel[]) => void;
  onUpdateHotelSettings?: (updated: HotelSettings) => void;
  onAddAuditLog?: (action: string, details: string) => void;
}

export default function TaxSetupView({
  activeHotel,
  hotels,
  hotelSettings,
  currentRole = 'Admin',
  onUpdateGlobalHotels,
  onUpdateHotelSettings,
  onAddAuditLog,
}: TaxSetupViewProps) {
  const safeHotel: Hotel = activeHotel || {
    id: 'hotel-1',
    name: 'DirectStay Hotel',
    gstNumber: hotelSettings?.gstNumber || '',
  } as unknown as Hotel;

  const isAuthorizedAdmin =
    currentRole === 'Admin' ||
    (currentRole as string) === 'Owner' ||
    currentRole === 'SuperAdmin';

  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Tax States
  const [hotelGst, setHotelGst] = useState('');
  const [hotelPan, setHotelPan] = useState('');
  const [hotelPlaceOfSupply, setHotelPlaceOfSupply] = useState('');
  const [hotelIsGstEnabled, setHotelIsGstEnabled] = useState<boolean>(true);
  const [hotelDefaultGstRate, setHotelDefaultGstRate] = useState<number>(5);
  const [hotelFoodGstRate, setHotelFoodGstRate] = useState<number>(5);
  const [hotelRoomRateIncludesGst, setHotelRoomRateIncludesGst] = useState<boolean>(false);
  const [hotelTaxOnAncillary, setHotelTaxOnAncillary] = useState<boolean>(true);
  const [hotelWaterBottleEnabled, setHotelWaterBottleEnabled] = useState<boolean>(false);
  const [hotelWaterBottleRate, setHotelWaterBottleRate] = useState<number>(20);
  const [hotelGrcPrefix, setHotelGrcPrefix] = useState('GRC');
  const [hotelNextGrcSequence, setHotelNextGrcSequence] = useState<number>(1);
  const [hotelGrcTermsText, setHotelGrcTermsText] = useState<string>(() => defaultGrcTerms().join('\n'));

  // Dynamic GST vs Non-GST (Bill of Supply) Invoice Numbering Settings (hotel-specific, admin-only)
  const [invNumSettings, setInvNumSettings] = useState<InvoiceNumberingSettings>(() =>
    normalizeInvoiceNumberingSettings(activeHotel?.invoiceNumberingSettings ? activeHotel : hotelSettings)
  );
  const [invNumMeta, setInvNumMeta] = useState<{
    maxExistingGstSeq: number;
    maxExistingNonGstSeq: number;
    currentFinancialYear: string;
  }>({
    maxExistingGstSeq: 0,
    maxExistingNonGstSeq: 0,
    currentFinancialYear: resolveDynamicFinancialYear().fyLabel,
  });
  const [invNumError, setInvNumError] = useState<string>('');

  // Sample Calculator test tariff
  const [sampleTariff, setSampleTariff] = useState<number>(2000);

  const buildAuthHeaders = (hotelId: string, includeJson = false): Record<string, string> => {
    const headers: Record<string, string> = includeJson ? { 'Content-Type': 'application/json' } : {};
    try {
      const token =
        window.sessionStorage?.getItem('pms_session_token') ||
        window.sessionStorage?.getItem('pms_auth_token') ||
        window.localStorage?.getItem('pms_session_token') ||
        window.localStorage?.getItem('pms_auth_token');
      const role = window.sessionStorage?.getItem('pms_role') || String(currentRole || '');
      if (token) {
        headers.Authorization = `Bearer ${token}`;
        headers['x-session-token'] = token;
      }
      if (role) headers['x-user-role'] = role;
      headers['x-hotel-id'] = String(hotelId);
      headers['x-target-hotel-id'] = String(hotelId);
    } catch {
      // ignore storage errors
    }
    return headers;
  };

  useEffect(() => {
    const target = activeHotel || safeHotel;
    if (!target) return;
    setHotelGst(activeHotel.gstNumber || hotelSettings?.gstNumber || '');
    setHotelPan(activeHotel.panNumber || hotelSettings?.panNumber || '');
    setHotelPlaceOfSupply(activeHotel.placeOfSupply || hotelSettings?.placeOfSupply || '');
    setHotelIsGstEnabled(activeHotel.isGstEnabled ?? hotelSettings?.isGstEnabled ?? true);

    const savedTax = getHotelTaxSettings();
    const rTotal =
      activeHotel.defaultGstRate ??
      hotelSettings?.defaultGstRate ??
      +(savedTax.roomCgst + savedTax.roomSgst).toFixed(2);
    const fTotal =
      activeHotel.foodGstRate ??
      hotelSettings?.foodGstRate ??
      +(savedTax.fnbCgst + savedTax.fnbSgst).toFixed(2);
    setHotelDefaultGstRate(Number(rTotal) || 5);
    setHotelFoodGstRate(Number(fTotal) || 5);

    setHotelRoomRateIncludesGst(
      Boolean(activeHotel.roomRateIncludesGst ?? hotelSettings?.roomRateIncludesGst ?? false)
    );
    setHotelTaxOnAncillary(
      activeHotel.taxOnAncillary !== undefined
        ? Boolean(activeHotel.taxOnAncillary)
        : hotelSettings?.taxOnAncillary !== undefined
        ? Boolean(hotelSettings.taxOnAncillary)
        : true
    );
    setHotelWaterBottleEnabled(
      activeHotel.waterBottleEnabled ?? hotelSettings?.waterBottleEnabled ?? false
    );
    setHotelWaterBottleRate(
      activeHotel.waterBottleRate !== undefined
        ? Number(activeHotel.waterBottleRate)
        : hotelSettings?.waterBottleRate !== undefined
        ? Number(hotelSettings.waterBottleRate)
        : 20
    );
    setInvNumSettings(
      normalizeInvoiceNumberingSettings(
        activeHotel.invoiceNumberingSettings
          ? activeHotel
          : hotelSettings?.invoiceNumberingSettings
          ? hotelSettings
          : activeHotel
      )
    );
    setHotelGrcPrefix(
      (activeHotel.grcPrefix || hotelSettings?.grcPrefix || 'GRC').replace(/[-/\s]+$/, '') || 'GRC'
    );
    setHotelNextGrcSequence(
      activeHotel.nextGrcSequence
        ? Number(activeHotel.nextGrcSequence)
        : hotelSettings?.nextGrcSequence
        ? Number(hotelSettings.nextGrcSequence)
        : 1
    );
    const loadedTerms =
      Array.isArray(activeHotel.grcTerms) && activeHotel.grcTerms.length > 0
        ? activeHotel.grcTerms
        : Array.isArray(hotelSettings?.grcTerms) && hotelSettings!.grcTerms!.length > 0
        ? hotelSettings!.grcTerms!
        : defaultGrcTerms();
    setHotelGrcTermsText(loadedTerms.join('\n'));
  }, [activeHotel, hotelSettings]);

  // Fetch authoritative hotel-specific invoice numbering settings & issued sequence watermarks from backend
  useEffect(() => {
    const hId = safeHotel?.id;
    if (!hId || !isAuthorizedAdmin) return;
    let cancelled = false;
    fetch(`/api/hotels/${encodeURIComponent(hId)}/invoice-numbering-settings`, {
      credentials: 'include',
      headers: buildAuthHeaders(hId),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (cancelled || !json?.success) return;
        if (json.settings) {
          setInvNumSettings(normalizeInvoiceNumberingSettings(json.settings));
        }
        setInvNumMeta({
          maxExistingGstSeq: Number(json.maxExistingGstSeq || 0),
          maxExistingNonGstSeq: Number(json.maxExistingNonGstSeq || 0),
          currentFinancialYear: String(
            json.currentFinancialYear || resolveDynamicFinancialYear().fyLabel
          ),
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [safeHotel?.id, isAuthorizedAdmin, currentRole]);

  const handleSaveTax = async (e: React.FormEvent) => {
    e.preventDefault();
    setSuccessMsg(null);
    setErrorMsg(null);
    setInvNumError('');
    setIsSaving(true);

    try {
      const cleanRoomGst = hotelIsGstEnabled ? Math.max(0, r2(Number(hotelDefaultGstRate) || 0)) : 0;
      const cleanFoodGst = hotelIsGstEnabled ? Math.max(0, r2(Number(hotelFoodGstRate) || 0)) : 0;
      const cleanWaterRate = Math.max(0, r2(Number(hotelWaterBottleRate ?? 20)));
      const cleanGrcPrefix = hotelGrcPrefix.trim().replace(/[-/\s]+$/, '') || 'GRC';
      const cleanNextGrcSeq = Math.max(1, Math.floor(Number(hotelNextGrcSequence) || 1));
      const cleanPan = hotelPan.trim().toUpperCase();
      const cleanPlaceOfSupply = hotelPlaceOfSupply.trim();
      const parsedTerms = hotelGrcTermsText
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*\d+\s*[.)]\s*/, '').trim())
        .filter(Boolean);
      const cleanGrcTerms = parsedTerms.length > 0 ? parsedTerms : defaultGrcTerms();

      // Validate & persist Dynamic GST & Non-GST (Bill of Supply) Invoice Numbering Settings (admin-only)
      let persistedNumbering: InvoiceNumberingSettings = normalizeInvoiceNumberingSettings(
        activeHotel.invoiceNumberingSettings || hotelSettings?.invoiceNumberingSettings || invNumSettings
      );
      if (isAuthorizedAdmin) {
        const normalizedNum = normalizeInvoiceNumberingSettings(invNumSettings);
        const localCheck = validateInvoiceNumberingSettings(normalizedNum, {
          maxExistingGstSeq: invNumMeta.maxExistingGstSeq,
          maxExistingNonGstSeq: invNumMeta.maxExistingNonGstSeq,
        });
        if (!localCheck.valid) {
          const msg = localCheck.errors.join(' ');
          setInvNumError(msg);
          setErrorMsg(msg);
          showToast(msg, 'error', 5000, 'Invalid Invoice Numbering');
          setIsSaving(false);
          return;
        }

        if (safeHotel.id) {
          const res = await fetch(
            `/api/hotels/${encodeURIComponent(safeHotel.id)}/invoice-numbering-settings`,
            {
              method: 'PUT',
              credentials: 'include',
              headers: buildAuthHeaders(safeHotel.id, true),
              body: JSON.stringify(normalizedNum),
            }
          );
          const json = await res.json().catch(() => null);
          if (!res.ok) {
            const errMsg = json?.error || 'Failed to validate invoice numbering settings on server.';
            setInvNumError(errMsg);
            setErrorMsg(errMsg);
            showToast(errMsg, 'error', 5000, 'Save Failed');
            setIsSaving(false);
            return;
          }
          if (json?.settings) {
            persistedNumbering = normalizeInvoiceNumberingSettings(json.settings);
            setInvNumSettings(persistedNumbering);
            setInvNumMeta({
              maxExistingGstSeq: Number(json.maxExistingGstSeq ?? invNumMeta.maxExistingGstSeq),
              maxExistingNonGstSeq: Number(json.maxExistingNonGstSeq ?? invNumMeta.maxExistingNonGstSeq),
              currentFinancialYear: String(json.currentFinancialYear || invNumMeta.currentFinancialYear),
            });
          } else {
            persistedNumbering = normalizedNum;
          }
        } else {
          persistedNumbering = normalizedNum;
        }
      }

      const cleanPrefix = persistedNumbering.gstPrefix || 'GST';
      const cleanNextInvSeq = persistedNumbering.gstStartingNumber || 1;
      const savedPreview = validateInvoiceNumberingSettings(persistedNumbering);

      saveHotelTaxSettings(
        {
          roomCgst: r2(cleanRoomGst / 2),
          roomSgst: r2(cleanRoomGst - r2(cleanRoomGst / 2)),
          fnbCgst: r2(cleanFoodGst / 2),
          fnbSgst: r2(cleanFoodGst - r2(cleanFoodGst / 2)),
          invoicePrefix: cleanPrefix,
        },
        safeHotel.id
      );

      const updatedHotel: Hotel = {
        ...safeHotel,
        gstNumber: hotelGst.trim().toUpperCase(),
        panNumber: cleanPan,
        placeOfSupply: cleanPlaceOfSupply,
        isGstEnabled: hotelIsGstEnabled,
        defaultGstRate: cleanRoomGst,
        foodGstRate: cleanFoodGst,
        roomRateIncludesGst: hotelRoomRateIncludesGst,
        taxOnAncillary: hotelTaxOnAncillary,
        waterBottleEnabled: hotelWaterBottleEnabled,
        waterBottleRate: cleanWaterRate,
        invoicePrefix: cleanPrefix,
        nextInvoiceSequence: cleanNextInvSeq,
        invoiceNumberingSettings: persistedNumbering,
        grcPrefix: cleanGrcPrefix,
        nextGrcSequence: cleanNextGrcSeq,
        grcTerms: cleanGrcTerms,
      };

      const nextHotels =
        Array.isArray(hotels) && hotels.length > 0
          ? hotels.map((h) => (h.id === updatedHotel.id ? updatedHotel : h))
          : [updatedHotel];
      onUpdateGlobalHotels(nextHotels);

      if (onUpdateHotelSettings) {
        onUpdateHotelSettings({
          ...(hotelSettings || {
            logoUrl: safeHotel.logoUrl || '',
            name: safeHotel.name || '',
            address: safeHotel.address || '',
            gstNumber: hotelGst.trim().toUpperCase(),
            phoneNumber: safeHotel.phoneNumber || '',
            emailAddress: safeHotel.emailAddress || '',
            website: safeHotel.website || '',
          }),
          id: safeHotel.id,
          gstNumber: hotelGst.trim().toUpperCase(),
          panNumber: cleanPan,
          placeOfSupply: cleanPlaceOfSupply,
          isGstEnabled: hotelIsGstEnabled,
          defaultGstRate: cleanRoomGst,
          foodGstRate: cleanFoodGst,
          roomRateIncludesGst: hotelRoomRateIncludesGst,
          taxOnAncillary: hotelTaxOnAncillary,
          waterBottleEnabled: hotelWaterBottleEnabled,
          waterBottleRate: cleanWaterRate,
          invoicePrefix: cleanPrefix,
          nextInvoiceSequence: cleanNextInvSeq,
          invoiceNumberingSettings: persistedNumbering,
          grcPrefix: cleanGrcPrefix,
          nextGrcSequence: cleanNextGrcSeq,
          grcTerms: cleanGrcTerms,
        });
      }

      onAddAuditLog?.(
        'Tax & GST Settings Updated',
        `GSTIN: ${hotelGst.toUpperCase() || 'None'}, Room GST: ${cleanRoomGst}%, Food GST: ${cleanFoodGst}%, Mode: ${
          hotelRoomRateIncludesGst ? 'Single Bill Inclusive' : 'Standard Exclusive'
        }, GST Series: ${savedPreview.sampleGstNumber}, Non-GST Series: ${savedPreview.sampleNonGstNumber}.`
      );

      const msg = `Tax & GST settings saved! GST Preview: ${savedPreview.sampleGstNumber} • Non-GST Preview: ${savedPreview.sampleNonGstNumber} • GRC: ${formatGrcNumber(cleanGrcPrefix, cleanNextGrcSeq)}`;
      setSuccessMsg(msg);
      showToast(msg, 'success', 5000, 'Tax Setup Saved');
    } catch (err: any) {
      const eMsg = err?.message || 'Failed to save Tax settings.';
      setErrorMsg(eMsg);
      showToast(eMsg, 'error', 5000, 'Save Failed');
    } finally {
      setIsSaving(false);
    }
  };

  // Compute live sample calculation
  const sampleCalc = () => {
    const rate = hotelIsGstEnabled ? Number(hotelDefaultGstRate) || 0 : 0;
    if (hotelRoomRateIncludesGst) {
      const base = r2(sampleTariff / (1 + rate / 100));
      const gst = r2(sampleTariff - base);
      return { base, cgst: r2(gst / 2), sgst: r2(gst - r2(gst / 2)), total: sampleTariff, mode: 'Inclusive (Single Bill)' };
    } else {
      const gst = r2((sampleTariff * rate) / 100);
      return { base: sampleTariff, cgst: r2(gst / 2), sgst: r2(gst - r2(gst / 2)), total: r2(sampleTariff + gst), mode: 'Exclusive (Added to bill)' };
    }
  };
  const calc = sampleCalc();
  const liveNumValidation = validateInvoiceNumberingSettings(invNumSettings, {
    maxExistingGstSeq: invNumMeta.maxExistingGstSeq,
    maxExistingNonGstSeq: invNumMeta.maxExistingNonGstSeq,
  });
  const liveFy = resolveDynamicFinancialYear(
    new Date(),
    invNumSettings.financialYearStartMonth,
    invNumSettings.financialYearLabel
  );

  return (
    <div className="space-y-6">
      {/* Sub-module Header Card */}
      <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-luxury-gold-500/10 text-luxury-gold-700 border border-luxury-gold-500/20 text-[10px] font-mono uppercase tracking-wider font-bold mb-2">
              <Receipt className="w-3.5 h-3.5 text-luxury-gold-600" /> Compliance &amp; Taxation
            </div>
            <h2 className="text-xl font-serif font-bold text-luxury-brown-950 flex items-center gap-2">
              Tax Setup &amp; GST Compliance
            </h2>
            <p className="text-xs text-luxury-brown-500 mt-1">
              Configure Hotel GSTIN, PAN, tax slabs, Single-Bill inclusive/exclusive calculations, dynamic GST &amp; Non-GST invoice numbering, and GRC policies.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="px-3 py-2 rounded-xl bg-luxury-beige-50 border border-luxury-brown-100 text-right">
              <p className="text-[10px] font-mono uppercase text-luxury-brown-400 font-bold">Current Invoicing Mode</p>
              <p className="text-xs font-bold text-luxury-brown-900">
                {hotelIsGstEnabled ? (hotelRoomRateIncludesGst ? 'Single Bill (Inclusive GST)' : 'Standard (Exclusive GST)') : 'GST Exempt / Inactive'}
              </p>
            </div>
          </div>
        </div>

        {/* Live Preview Pill Strip */}
        <div className="mt-4 pt-4 border-t border-luxury-brown-50 flex flex-wrap items-center gap-2.5 text-xs">
          <span className="text-[11px] font-mono font-bold text-luxury-brown-400 uppercase">Live Format Previews:</span>
          <span className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-900 font-mono text-[11px] font-semibold border border-emerald-200">
            GST Invoice: <strong>{liveNumValidation.sampleGstNumber}</strong> ({liveNumValidation.sampleGstNumber.length}/{MAX_STATUTORY_INVOICE_NUMBER_LENGTH})
          </span>
          <span className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-900 font-mono text-[11px] font-semibold border border-amber-200">
            Non-GST / BOS: <strong>{liveNumValidation.sampleNonGstNumber}</strong> ({liveNumValidation.sampleNonGstNumber.length}/{MAX_STATUTORY_INVOICE_NUMBER_LENGTH})
          </span>
          <span className="px-2.5 py-1 rounded-lg bg-luxury-brown-50 text-luxury-brown-800 font-mono text-[11px] font-semibold border border-luxury-brown-100">
            GRC: <strong className="text-luxury-gold-700">{formatGrcNumber(hotelGrcPrefix, hotelNextGrcSequence)}</strong>
          </span>
          <span className="px-2.5 py-1 rounded-lg bg-luxury-brown-50 text-luxury-brown-800 font-mono text-[11px] font-semibold border border-luxury-brown-100">
            Room GST: <strong className="text-emerald-700">{hotelIsGstEnabled ? `${hotelDefaultGstRate}%` : '0%'}</strong>
          </span>
          <span className="px-2.5 py-1 rounded-lg bg-luxury-brown-50 text-luxury-brown-800 font-mono text-[11px] font-semibold border border-luxury-brown-100">
            F&amp;B GST: <strong className="text-emerald-700">{hotelIsGstEnabled ? `${hotelFoodGstRate}%` : '0%'}</strong>
          </span>
        </div>
      </div>

      {/* Status Messages */}
      {successMsg && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-2xl p-4 flex items-start gap-3 text-xs">
          <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Settings Saved</p>
            <p>{successMsg}</p>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-2xl p-4 flex items-start gap-3 text-xs">
          <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Save Failed</p>
            <p>{errorMsg}</p>
          </div>
        </div>
      )}

      <form onSubmit={handleSaveTax} className="space-y-6">
        {/* Section 1: GSTIN, PAN & Place of Supply */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-5">
          <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2 pb-2 border-b border-luxury-brown-50">
            <ShieldCheck className="w-4 h-4 text-luxury-gold-600" />
            1. Hotel Tax Identifiers &amp; Jurisdiction
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800 flex items-center gap-1">
                Hotel GSTIN Number
                <span className="text-[10px] font-normal text-luxury-brown-400 font-mono">(15 Characters)</span>
              </label>
              <input
                type="text"
                placeholder="e.g. 03ABCDE1234F1Z5"
                value={hotelGst}
                maxLength={15}
                onChange={(e) => setHotelGst(e.target.value.toUpperCase())}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 focus:ring-1 focus:ring-luxury-gold-500 focus:outline-none focus:border-luxury-gold-500 text-luxury-brown-950 font-mono uppercase"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800 flex items-center gap-1">
                PAN Number
                <span className="text-[10px] font-normal text-luxury-brown-400 font-mono">(10 Characters)</span>
              </label>
              <input
                type="text"
                placeholder="e.g. ABCDE1234F"
                value={hotelPan}
                maxLength={10}
                onChange={(e) => setHotelPan(e.target.value.toUpperCase())}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 focus:ring-1 focus:ring-luxury-gold-500 focus:outline-none focus:border-luxury-gold-500 text-luxury-brown-950 font-mono uppercase"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">
                Place of Supply (State / City)
              </label>
              <input
                type="text"
                placeholder="e.g. Chandigarh (04) / Punjab"
                value={hotelPlaceOfSupply}
                onChange={(e) => setHotelPlaceOfSupply(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 focus:ring-1 focus:ring-luxury-gold-500 focus:outline-none focus:border-luxury-gold-500 text-luxury-brown-950"
              />
            </div>
          </div>
        </div>

        {/* Section 2: GST Rates & Calculation Logic */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-5">
          <div className="flex items-center justify-between pb-2 border-b border-luxury-brown-50">
            <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2">
              <Percent className="w-4 h-4 text-luxury-gold-600" />
              2. GST Slabs &amp; Single-Bill Calculation
            </h3>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={hotelIsGstEnabled}
                onChange={(e) => setHotelIsGstEnabled(e.target.checked)}
                className="w-4 h-4 text-luxury-gold-600 rounded border-luxury-brown-300 focus:ring-luxury-gold-500"
              />
              <span className="text-xs font-bold text-luxury-brown-900">Enable GST Billing</span>
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">
                Default Room Tariff GST Slab (%)
              </label>
              <select
                disabled={!hotelIsGstEnabled}
                value={hotelDefaultGstRate}
                onChange={(e) => setHotelDefaultGstRate(Number(e.target.value))}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 focus:ring-1 focus:ring-luxury-gold-500 focus:outline-none focus:border-luxury-gold-500 text-luxury-brown-950 disabled:bg-luxury-beige-50 disabled:cursor-not-allowed"
              >
                <option value={0}>0% (Tax Exempt)</option>
                <option value={5}>5% (Standard Budget / DirectStay Default)</option>
                <option value={12}>12% (Rooms ₹1,000 to ₹7,500)</option>
                <option value={18}>18% (Luxury Rooms ₹7,500+)</option>
                <option value={28}>28% (Super Luxury Suites)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">
                Food / Restaurant / POS GST Slab (%)
              </label>
              <select
                disabled={!hotelIsGstEnabled}
                value={hotelFoodGstRate}
                onChange={(e) => setHotelFoodGstRate(Number(e.target.value))}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 focus:ring-1 focus:ring-luxury-gold-500 focus:outline-none focus:border-luxury-gold-500 text-luxury-brown-950 disabled:bg-luxury-beige-50 disabled:cursor-not-allowed"
              >
                <option value={0}>0% (Tax Exempt)</option>
                <option value={5}>5% (Standard Restaurant / Room Service)</option>
                <option value={12}>12% (Composite Food &amp; Beverage)</option>
                <option value={18}>18% (Air Conditioned Dining / Banquets)</option>
              </select>
            </div>
          </div>

          {/* Inclusive vs Exclusive Switch */}
          <div className="p-4 rounded-2xl bg-luxury-beige-50/60 border border-luxury-brown-100 space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div>
                <label className="text-xs font-bold text-luxury-brown-950 flex items-center gap-1.5">
                  Single-Bill / Room Rate Includes GST (Inclusive Pricing)
                </label>
                <p className="text-[11px] text-luxury-brown-600 mt-0.5">
                  When enabled, the room tariff shown to guests already contains GST. Check-in and checkout invoices automatically reverse-calculate the base price + CGST/SGST without adding extra charges on top.
                </p>
              </div>
              <input
                type="checkbox"
                checked={hotelRoomRateIncludesGst}
                onChange={(e) => setHotelRoomRateIncludesGst(e.target.checked)}
                className="w-5 h-5 mt-1 text-luxury-gold-600 rounded border-luxury-brown-300 focus:ring-luxury-gold-500 cursor-pointer"
              />
            </div>

            <div className="flex items-center justify-between gap-4 pt-2 border-t border-luxury-brown-100/70">
              <div>
                <label className="text-xs font-bold text-luxury-brown-950">
                  Tax on Ancillary Services (Extra Person, Late Checkout, Laundry)
                </label>
                <p className="text-[11px] text-luxury-brown-600">
                  Apply room GST rate to additional guest charges and services.
                </p>
              </div>
              <input
                type="checkbox"
                checked={hotelTaxOnAncillary}
                onChange={(e) => setHotelTaxOnAncillary(e.target.checked)}
                className="w-5 h-5 text-luxury-gold-600 rounded border-luxury-brown-300 focus:ring-luxury-gold-500 cursor-pointer"
              />
            </div>
          </div>

          {/* Interactive Calculator Box */}
          <div className="p-4 rounded-2xl bg-luxury-brown-950 text-white space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-mono font-bold uppercase text-luxury-gold-400 flex items-center gap-1.5">
                <Calculator className="w-4 h-4" /> Live Tax Breakdown Preview
              </span>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-luxury-brown-300 font-mono">Test Tariff: ₹</span>
                <input
                  type="number"
                  value={sampleTariff}
                  onChange={(e) => setSampleTariff(Number(e.target.value) || 0)}
                  className="w-20 px-2 py-1 rounded bg-luxury-brown-900 border border-luxury-gold-500/30 text-white text-xs font-mono text-right"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center text-xs">
              <div className="bg-luxury-brown-900/60 p-2.5 rounded-xl border border-luxury-brown-800">
                <p className="text-[10px] text-luxury-brown-400 uppercase font-mono">Mode</p>
                <p className="text-xs font-bold text-luxury-gold-300 truncate">{calc.mode}</p>
              </div>
              <div className="bg-luxury-brown-900/60 p-2.5 rounded-xl border border-luxury-brown-800">
                <p className="text-[10px] text-luxury-brown-400 uppercase font-mono">Base Tariff</p>
                <p className="text-xs font-bold font-mono text-white">₹{calc.base.toFixed(2)}</p>
              </div>
              <div className="bg-luxury-brown-900/60 p-2.5 rounded-xl border border-luxury-brown-800">
                <p className="text-[10px] text-luxury-brown-400 uppercase font-mono">CGST ({(hotelDefaultGstRate/2).toFixed(1)}%)</p>
                <p className="text-xs font-bold font-mono text-emerald-400">₹{calc.cgst.toFixed(2)}</p>
              </div>
              <div className="bg-luxury-brown-900/60 p-2.5 rounded-xl border border-luxury-brown-800">
                <p className="text-[10px] text-luxury-brown-400 uppercase font-mono">SGST ({(hotelDefaultGstRate/2).toFixed(1)}%)</p>
                <p className="text-xs font-bold font-mono text-emerald-400">₹{calc.sgst.toFixed(2)}</p>
              </div>
              <div className="bg-luxury-gold-500/20 p-2.5 rounded-xl border border-luxury-gold-500/40">
                <p className="text-[10px] text-luxury-gold-400 uppercase font-mono font-bold">Total Bill</p>
                <p className="text-sm font-bold font-mono text-luxury-gold-300">₹{calc.total.toFixed(2)}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Section 3: Dynamic GST & Non-GST Invoice Numbering, GRC Sequences & Minibar */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-luxury-brown-50">
            <div>
              <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2">
                <FileText className="w-4 h-4 text-luxury-gold-600" />
                3. Dynamic GST &amp; Non-GST Invoice Numbering &amp; Document Sequences
              </h3>
              <p className="text-[11px] text-luxury-brown-500 mt-0.5">
                Independent hotel-specific series for GST Tax Invoices and Non-GST Bills of Supply (max {MAX_STATUTORY_INVOICE_NUMBER_LENGTH} chars per GST Rule 46). Historical invoices are never renumbered.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
              <span className="px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 font-bold">
                GST: {liveNumValidation.sampleGstNumber} ({liveNumValidation.sampleGstNumber.length}/{MAX_STATUTORY_INVOICE_NUMBER_LENGTH})
              </span>
              <span className="px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 font-bold">
                Non-GST: {liveNumValidation.sampleNonGstNumber} ({liveNumValidation.sampleNonGstNumber.length}/{MAX_STATUTORY_INVOICE_NUMBER_LENGTH})
              </span>
            </div>
          </div>

          {!isAuthorizedAdmin && (
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold">
              Only Hotel Admin / Owner / Super Admin can modify dynamic GST &amp; Non-GST invoice numbering sequences.
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 bg-luxury-beige-50/40 border border-luxury-brown-100 rounded-2xl p-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">GST Invoice Prefix *</label>
              <input
                type="text"
                maxLength={10}
                disabled={!isAuthorizedAdmin}
                placeholder="GST"
                value={invNumSettings.gstPrefix}
                onChange={(e) =>
                  setInvNumSettings((prev) => ({
                    ...prev,
                    gstPrefix: sanitizeInvoicePrefix(e.target.value, ''),
                  }))
                }
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono font-bold uppercase disabled:bg-slate-100 disabled:cursor-not-allowed"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">GST Starting Number *</label>
              <input
                type="number"
                disabled={!isAuthorizedAdmin}
                min={Math.max(1, invNumMeta.maxExistingGstSeq + 1)}
                value={invNumSettings.gstStartingNumber}
                onChange={(e) =>
                  setInvNumSettings((prev) => ({
                    ...prev,
                    gstStartingNumber: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                  }))
                }
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono font-bold disabled:bg-slate-100 disabled:cursor-not-allowed"
              />
              {invNumMeta.maxExistingGstSeq > 0 && (
                <p className="text-[10px] text-luxury-brown-500">
                  Last issued GST seq: #{invNumMeta.maxExistingGstSeq} (min {invNumMeta.maxExistingGstSeq + 1})
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">Non-GST / BOS Prefix *</label>
              <input
                type="text"
                maxLength={10}
                disabled={!isAuthorizedAdmin}
                placeholder="BOS"
                value={invNumSettings.nonGstPrefix}
                onChange={(e) =>
                  setInvNumSettings((prev) => ({
                    ...prev,
                    nonGstPrefix: sanitizeInvoicePrefix(e.target.value, ''),
                  }))
                }
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono font-bold uppercase disabled:bg-slate-100 disabled:cursor-not-allowed"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">Non-GST Starting Number *</label>
              <input
                type="number"
                disabled={!isAuthorizedAdmin}
                min={Math.max(1, invNumMeta.maxExistingNonGstSeq + 1)}
                value={invNumSettings.nonGstStartingNumber}
                onChange={(e) =>
                  setInvNumSettings((prev) => ({
                    ...prev,
                    nonGstStartingNumber: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                  }))
                }
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono font-bold disabled:bg-slate-100 disabled:cursor-not-allowed"
              />
              {invNumMeta.maxExistingNonGstSeq > 0 && (
                <p className="text-[10px] text-luxury-brown-500">
                  Last issued Non-GST seq: #{invNumMeta.maxExistingNonGstSeq} (min {invNumMeta.maxExistingNonGstSeq + 1})
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">Number Padding</label>
              <select
                disabled={!isAuthorizedAdmin}
                value={invNumSettings.numberPadding}
                onChange={(e) =>
                  setInvNumSettings((prev) => ({
                    ...prev,
                    numberPadding: Math.max(1, Math.min(8, Number(e.target.value) || 4)),
                  }))
                }
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3.5 py-2.5 font-mono font-bold disabled:bg-slate-100"
              >
                <option value={3}>3 Digits (001)</option>
                <option value={4}>4 Digits (0001)</option>
                <option value={5}>5 Digits (00001)</option>
                <option value={6}>6 Digits (000001)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">Financial Year Start</label>
              <select
                disabled={!isAuthorizedAdmin}
                value={invNumSettings.financialYearStartMonth}
                onChange={(e) =>
                  setInvNumSettings((prev) => ({
                    ...prev,
                    financialYearStartMonth: Math.max(1, Math.min(12, Number(e.target.value) || 4)),
                  }))
                }
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3.5 py-2.5 font-mono font-bold disabled:bg-slate-100"
              >
                <option value={4}>April (Indian FY • {liveFy.fyLabel})</option>
                <option value={1}>January (Calendar Year)</option>
                <option value={7}>July (Jul–Jun)</option>
                <option value={10}>October (Oct–Sep)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">Separator &amp; FY Tag</label>
              <div className="flex items-center gap-2">
                <select
                  disabled={!isAuthorizedAdmin}
                  value={invNumSettings.separator}
                  onChange={(e) =>
                    setInvNumSettings((prev) => ({
                      ...prev,
                      separator: e.target.value === '/' ? '/' : '-',
                    }))
                  }
                  className="w-20 text-xs bg-white border border-luxury-brown-100 rounded-xl px-2.5 py-2.5 font-mono font-bold disabled:bg-slate-100"
                >
                  <option value="-">(-)</option>
                  <option value="/">(/)</option>
                </select>
                <label className="inline-flex items-center gap-1.5 text-[11px] font-bold text-luxury-brown-800 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!isAuthorizedAdmin}
                    checked={invNumSettings.includeFinancialYearInNumber}
                    onChange={(e) =>
                      setInvNumSettings((prev) => ({
                        ...prev,
                        includeFinancialYearInNumber: e.target.checked,
                      }))
                    }
                    className="w-4 h-4 text-luxury-gold-600 rounded border-luxury-brown-300"
                  />
                  <span>Include FY ({liveFy.compactFy})</span>
                </label>
              </div>
            </div>

            <div className="space-y-1.5 flex flex-col justify-end">
              <label className="flex items-center gap-2 px-3 py-2.5 bg-white border border-luxury-brown-100 rounded-xl cursor-pointer text-xs font-bold text-luxury-brown-900">
                <input
                  type="checkbox"
                  disabled={!isAuthorizedAdmin}
                  checked={invNumSettings.autoResetOnFinancialYear}
                  onChange={(e) =>
                    setInvNumSettings((prev) => ({
                      ...prev,
                      autoResetOnFinancialYear: e.target.checked,
                    }))
                  }
                  className="w-4 h-4 text-emerald-600 rounded border-luxury-brown-300"
                />
                <span>Auto Reset on New FY</span>
              </label>
            </div>
          </div>

          {(invNumError || !liveNumValidation.valid) && (
            <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800">
              ⚠️ {invNumError || liveNumValidation.errors.join(' ')}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">GRC Prefix</label>
              <input
                type="text"
                placeholder="GRC"
                value={hotelGrcPrefix}
                onChange={(e) => setHotelGrcPrefix(e.target.value.toUpperCase())}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono uppercase"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-luxury-brown-800">Next GRC #</label>
              <input
                type="number"
                min={1}
                value={hotelNextGrcSequence}
                onChange={(e) => setHotelNextGrcSequence(Number(e.target.value))}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono"
              />
            </div>
          </div>

          <div className="pt-2 space-y-3">
            <div className="p-3.5 rounded-2xl bg-sky-50/60 border border-sky-200/80 flex items-start justify-between gap-4">
              <div>
                <label className="text-xs font-bold text-luxury-brown-950 flex items-center gap-1.5">
                  <Droplets className="w-3.5 h-3.5 text-sky-600" />
                  Enable Water Bottle Tracking &amp; Billing
                  <span
                    className={`ml-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase ${
                      hotelWaterBottleEnabled
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                        : 'bg-slate-100 text-slate-600 border border-slate-300'
                    }`}
                  >
                    {hotelWaterBottleEnabled ? 'ON' : 'OFF'}
                  </span>
                </label>
                <p className="text-[11px] text-luxury-brown-600 mt-0.5">
                  Switch OFF to hide Water Bottle allocation &amp; billing options from Check-In, Front Desk, and Checkout screens for this hotel.
                </p>
              </div>
              <input
                type="checkbox"
                checked={hotelWaterBottleEnabled}
                onChange={(e) => setHotelWaterBottleEnabled(e.target.checked)}
                className="w-5 h-5 mt-0.5 text-sky-600 rounded border-luxury-brown-300 focus:ring-sky-500 cursor-pointer"
              />
            </div>

            {hotelWaterBottleEnabled && (
              <div>
                <label className="text-xs font-bold text-luxury-brown-800 flex items-center gap-1.5">
                  <Droplets className="w-3.5 h-3.5 text-blue-600" />
                  Standard Water Bottle / Minibar Rate (₹ per bottle)
                </label>
                <input
                  type="number"
                  min={0}
                  value={hotelWaterBottleRate}
                  onChange={(e) => setHotelWaterBottleRate(Number(e.target.value))}
                  className="w-full md:w-60 text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono mt-1"
                />
              </div>
            )}
          </div>
        </div>

        {/* Section 4: Guest Registration Card (GRC) Terms */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-3">
          <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2 pb-2 border-b border-luxury-brown-50">
            <FileCheck className="w-4 h-4 text-luxury-gold-600" />
            4. Guest Registration Card (GRC) Legal Terms &amp; Conditions
          </h3>
          <p className="text-[11px] text-luxury-brown-500">
            These terms print automatically at the footer of official Guest Registration Cards and Check-in Folios. Enter each clause on a new line.
          </p>
          <textarea
            rows={5}
            value={hotelGrcTermsText}
            onChange={(e) => setHotelGrcTermsText(e.target.value)}
            className="w-full text-xs bg-white border border-luxury-brown-100 rounded-2xl p-4 font-mono leading-relaxed focus:ring-1 focus:ring-luxury-gold-500 focus:outline-none"
          />
        </div>

        {/* Action Button */}
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="submit"
            disabled={isSaving}
            className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-luxury-brown-950 hover:bg-luxury-brown-900 text-white font-bold text-xs shadow-md transition-all cursor-pointer disabled:opacity-50"
          >
            <Save className="w-4 h-4 text-luxury-gold-400" />
            {isSaving ? 'Saving Tax Settings...' : 'Save Tax & GST Configuration'}
          </button>
        </div>
      </form>
    </div>
  );
}
