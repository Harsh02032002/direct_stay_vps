import React, { useState, useEffect } from 'react';
import {
  Building2,
  Building,
  User,
  Smartphone,
  Mail,
  Globe,
  Upload,
  Clock,
  Key,
  Lock,
  Save,
  CheckCircle2,
  AlertCircle,
  Eye,
  ShieldCheck,
  Calendar,
  Layers,
  Plus,
  Trash2,
  Droplets
} from 'lucide-react';
import { DailySalesReportSchedule, Hotel, HotelSettings, UserRole } from '../../types';
import { callAuthoritativeBillingApi, fetchAuthoritativeBillingApi, hasAuthSessionToken } from '../../utils/billingApi';
import { showToast } from '../../utils/toast';
import { syncAllToSupabase, isBackendServerActive } from '../../utils/supabaseClient';

interface MasterSetupViewProps {
  activeHotel: Hotel;
  hotelSettings?: HotelSettings;
  currentRole: UserRole;
  onUpdateGlobalHotels: (updatedHotels: Hotel[], scheduleAlreadySaved?: boolean) => void;
  onUpdateHotelSettings?: (updated: HotelSettings) => void;
  onAddAuditLog?: (action: string, details: string) => void;
}

const SALES_EMAIL_SCHEDULE_API = '/api/reports/daily-sales-email/schedule';
const SALES_EMAIL_TIME_ZONE = 'Asia/Kolkata';
const DELIVERY_TIME = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: SALES_EMAIL_TIME_ZONE,
});

interface SalesScheduleResponse {
  hotelId: string;
  schedule: DailySalesReportSchedule;
  nextRunNote?: string;
  serverClock?: { dateYmd: string };
}

interface SalesSendResponse {
  date: string;
  deliveryStatus: string;
  results: { recipient: string; delivered: boolean; dryRun?: boolean }[];
}

function formatScheduleTime(time: string): string {
  if (!time) return '';
  const [hours, minutes] = time.split(':');
  const hour = Number(hours);
  return `${hour % 12 || 12}:${minutes} ${hour < 12 ? 'AM' : 'PM'} IST`;
}

export default function MasterSetupView({
  activeHotel,
  hotelSettings,
  currentRole,
  onUpdateGlobalHotels,
  onUpdateHotelSettings,
  onAddAuditLog,
}: MasterSetupViewProps) {
  const safeHotel: Hotel = activeHotel || {
    id: 'hotel-1',
    name: 'DirectStay Hotel',
    ownerName: 'Property Owner',
    phoneNumber: '+91 9876543210',
    whatsappNumber: '+91 9876543210',
    emailAddress: 'owner@directstay.online',
    address: 'India',
    checkInTime: '12:00 PM',
    checkOutTime: '11:00 AM',
    earlyCheckInEnabled: true,
    allowBackDatedCheckIn: false,
    earlyCheckInType: 'hourly',
    earlyCheckInHourlyRate: 0,
    earlyCheckInFixedRate: 0,
    currency: 'INR',
    timeZone: 'Asia/Kolkata',
    dateFormat: 'DD/MM/YYYY',
    username: 'admin',
  } as unknown as Hotel;

  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const recipientInputRef = React.useRef<HTMLInputElement>(null);
  const hotelId = safeHotel.id;
  const savedHotelSchedule = activeHotel?.dailySalesReportSchedule ?? hotelSettings?.dailySalesReportSchedule;
  const propertyEmail = activeHotel?.emailAddress || hotelSettings?.emailAddress || '';
  const canManageSalesEmail = ['Admin', 'Owner', 'Manager', 'SuperAdmin'].includes(currentRole);
  const [loadedSchedule, setLoadedSchedule] = useState<SalesScheduleResponse | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<DailySalesReportSchedule>(() => ({
    enabled: savedHotelSchedule?.enabled ?? false,
    sendTime: savedHotelSchedule?.sendTime || '22:00',
    recipientEmail: savedHotelSchedule?.recipientEmail || propertyEmail,
  }));
  const [scheduleAction, setScheduleAction] = useState<'loading' | 'saving' | 'sending' | null>(null);
  const currentSchedule = loadedSchedule?.schedule ?? savedHotelSchedule;
  const nextRunNote = loadedSchedule?.nextRunNote ?? (
    currentSchedule?.enabled
      ? currentSchedule.skipDate && currentSchedule.skipDate === loadedSchedule?.serverClock?.dateYmd
        ? `Today's window has passed. Next automatic email is tomorrow at ${formatScheduleTime(currentSchedule.sendTime)}.`
        : `Scheduled daily at ${formatScheduleTime(currentSchedule.sendTime)}.`
      : 'Automated daily emails are paused.'
  );
  const lastSentAt = currentSchedule?.lastSentAt ? new Date(currentSchedule.lastSentAt) : null;

  useEffect(() => {
    if (!canManageSalesEmail || !hasAuthSessionToken()) return;
    let active = true;
    setScheduleAction('loading');
    fetchAuthoritativeBillingApi<SalesScheduleResponse>(
      `${SALES_EMAIL_SCHEDULE_API}?hotelId=${encodeURIComponent(hotelId)}`
    ).then((result) => {
      if (!active || result.hotelId !== hotelId) return;
      setLoadedSchedule(result);
      setScheduleDraft(result.schedule);
    }).catch(() => {
      // The property record remains available when the schedule endpoint cannot be reached.
    }).finally(() => {
      if (active) setScheduleAction(null);
    });
    return () => { active = false; };
  }, [canManageSalesEmail, hotelId]);

  const handleSaveSalesSchedule = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (scheduleAction || isSaving || !canManageSalesEmail) return;
    setScheduleAction('saving');
    try {
      const result = await callAuthoritativeBillingApi<SalesScheduleResponse>(SALES_EMAIL_SCHEDULE_API, {
        hotelId,
        enabled: scheduleDraft.enabled,
        sendTime: scheduleDraft.sendTime,
        recipientEmail: scheduleDraft.recipientEmail?.trim(),
        timeZone: SALES_EMAIL_TIME_ZONE,
      });
      setLoadedSchedule(result);
      setScheduleDraft(result.schedule);
      onUpdateGlobalHotels([{ ...safeHotel, dailySalesReportSchedule: result.schedule }], true);
      showToast(result.nextRunNote || 'Daily sales email schedule saved.', 'success', 'Schedule Saved');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not save the schedule.', 'error', 'Schedule Save Failed');
    } finally {
      setScheduleAction(null);
    }
  };

  const handleSendSalesReport = async () => {
    if (scheduleAction || isSaving || !canManageSalesEmail || !recipientInputRef.current?.reportValidity()) return;
    setScheduleAction('sending');
    try {
      const result = await callAuthoritativeBillingApi<SalesSendResponse>('/api/reports/daily-sales-email/send-now', {
        hotelId,
        recipientEmail: scheduleDraft.recipientEmail?.trim() || propertyEmail,
      });
      const delivered = result.results.filter((recipient) => recipient.delivered).length;
      const testCount = result.results.filter((recipient) => recipient.dryRun).length;
      if (delivered === result.results.length && delivered > 0) {
        showToast(`Sales report for ${result.date} sent to ${delivered} recipient(s).`, 'success', 'Report Sent');
      } else if (delivered > 0 || testCount > 0) {
        showToast(`${delivered} delivered, ${testCount} test run(s), ${result.results.length - delivered - testCount} undelivered.`, 'warning', 'Report Delivery Status');
      } else {
        showToast(result.deliveryStatus, 'error', 'Report Undelivered');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not send the sales report.', 'error', 'Send Failed');
    } finally {
      setScheduleAction(null);
    }
  };

  // Identity Form States
  const [hotelName, setHotelName] = useState('');
  const [hotelOwnerName, setHotelOwnerName] = useState('');
  const [hotelPhone, setHotelPhone] = useState('');
  const [hotelWhatsAppNumber, setHotelWhatsAppNumber] = useState('');
  const [hotelEmail, setHotelEmail] = useState('');
  const [hotelWebsite, setHotelWebsite] = useState('');
  const [hotelLogoUrl, setHotelLogoUrl] = useState('');
  const [hotelAddress, setHotelAddress] = useState('');

  // Operational Timings & Policies
  const [hotelCheckInTime, setHotelCheckInTime] = useState('12:00 PM');
  const [hotelCheckOutTime, setHotelCheckOutTime] = useState('11:00 AM');
  const [hotelEarlyCheckInEnabled, setHotelEarlyCheckInEnabled] = useState<boolean>(true);
  const [hotelAllowBackDatedCheckIn, setHotelAllowBackDatedCheckIn] = useState<boolean>(false);
  const [hotelWaterBottleEnabled, setHotelWaterBottleEnabled] = useState<boolean>(false);
  const [hotelEarlyCheckInType, setHotelEarlyCheckInType] = useState<'hourly' | 'fixed'>('hourly');
  const [hotelEarlyCheckInHourlyRate, setHotelEarlyCheckInHourlyRate] = useState<number>(0);
  const [hotelEarlyCheckInFixedRate, setHotelEarlyCheckInFixedRate] = useState<number>(0);
  const [hotelCurrency, setHotelCurrency] = useState('INR');
  const [hotelTimeZone, setHotelTimeZone] = useState('Asia/Kolkata');
  const [hotelDateFormat, setHotelDateFormat] = useState('DD/MM/YYYY');

  // Custom Floors Configuration (persisted in DB on Hotel & HotelSettings)
  const DEFAULT_FLOOR_PRESETS = ['Ground Floor', '1st Floor', '2nd Floor', '3rd Floor', '4th Floor', '5th Floor'];
  const [customFloors, setCustomFloors] = useState<string[]>(DEFAULT_FLOOR_PRESETS);
  const [newFloorInput, setNewFloorInput] = useState('');

  // Credentials & Passcode
  const [hotelUsername, setHotelUsername] = useState('admin');
  const [currentPasscode, setCurrentPasscode] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscodes, setShowPasscodes] = useState(false);

  useEffect(() => {
    const target = activeHotel || safeHotel;
    if (!target) return;
    setHotelName(target.name || '');
    setHotelOwnerName(target.ownerName || '');
    setHotelPhone(target.phoneNumber || '');
    setHotelWhatsAppNumber(target.whatsappNumber || target.phoneNumber || '');
    setHotelEmail(target.emailAddress || '');
    setHotelWebsite(target.website || '');
    setHotelLogoUrl(target.logoUrl || '');
    setHotelAddress(target.address || '');

    setHotelCheckInTime(target.checkInTime || '12:00 PM');
    setHotelCheckOutTime(target.checkOutTime || '11:00 AM');
    setHotelEarlyCheckInEnabled(target.earlyCheckInEnabled ?? true);
    setHotelAllowBackDatedCheckIn(target.allowBackDatedCheckIn ?? false);
    setHotelWaterBottleEnabled(
      target.waterBottleEnabled ?? hotelSettings?.waterBottleEnabled ?? false
    );
    setHotelEarlyCheckInType(target.earlyCheckInType || 'hourly');
    setHotelEarlyCheckInHourlyRate(
      target.earlyCheckInHourlyRate !== undefined ? Number(target.earlyCheckInHourlyRate) : 0
    );
    setHotelEarlyCheckInFixedRate(
      target.earlyCheckInFixedRate !== undefined ? Number(target.earlyCheckInFixedRate) : 0
    );
    setHotelCurrency(target.currency || 'INR');
    setHotelTimeZone(target.timeZone || 'Asia/Kolkata');
    setHotelDateFormat(target.dateFormat || 'DD/MM/YYYY');
    const savedFloors = Array.isArray(target.customFloors) && target.customFloors.length > 0
      ? target.customFloors
      : Array.isArray(hotelSettings?.customFloors) && hotelSettings.customFloors.length > 0
      ? hotelSettings.customFloors
      : DEFAULT_FLOOR_PRESETS;
    setCustomFloors(savedFloors);

    setHotelUsername(target.username || 'admin');
  }, [activeHotel, hotelSettings?.customFloors, hotelSettings?.waterBottleEnabled]);

  const handleAddCustomFloor = () => {
    const clean = newFloorInput.trim();
    if (!clean) {
      showToast('Enter a floor name (e.g., Basement, Mezzanine, 6th Floor, Terrace).', 'warning');
      return;
    }
    if (customFloors.some((f) => f.toLowerCase() === clean.toLowerCase())) {
      showToast(`Floor "${clean}" already exists.`, 'warning');
      return;
    }
    setCustomFloors((prev) => [...prev, clean]);
    setNewFloorInput('');
  };

  const handleRemoveCustomFloor = (floorName: string) => {
    if (customFloors.length <= 1) {
      showToast('At least one floor must remain configured.', 'warning');
      return;
    }
    setCustomFloors((prev) => prev.filter((f) => f !== floorName));
  };

  const handleSaveMaster = async (e: React.FormEvent) => {
    e.preventDefault();
    setSuccessMsg(null);
    setErrorMsg(null);

    // Validate passcode change if entered
    let updatedPassword: string | undefined = undefined;
    const isPasswordChanged = Boolean(newPasscode.trim() || confirmPasscode.trim());
    if (isPasswordChanged) {
      if (safeHotel.password && currentPasscode !== safeHotel.password) {
        const msg = 'Incorrect current hotel admin password.';
        setErrorMsg(msg);
        showToast(msg, 'error', 5000, 'Password Mismatch');
        return;
      }
      if (!newPasscode.trim()) {
        const msg = 'New passcode cannot be empty.';
        setErrorMsg(msg);
        showToast(msg, 'warning', 5000, 'Password Required');
        return;
      }
      if (newPasscode !== confirmPasscode) {
        const msg = 'New passcodes do not match.';
        setErrorMsg(msg);
        showToast(msg, 'error', 5000, 'Password Mismatch');
        return;
      }
      updatedPassword = newPasscode;
    }

    setIsSaving(true);

    try {
      const updatedHotel: Hotel = {
        ...safeHotel,
        ...(currentSchedule ? { dailySalesReportSchedule: currentSchedule } : {}),
        name: hotelName.trim(),
        ownerName: hotelOwnerName.trim(),
        phoneNumber: hotelPhone.trim(),
        whatsappNumber: hotelWhatsAppNumber.trim(),
        emailAddress: hotelEmail.trim(),
        website: hotelWebsite.trim(),
        logoUrl: hotelLogoUrl.trim() || safeHotel.logoUrl,
        address: hotelAddress.trim(),
        checkInTime: hotelCheckInTime.trim(),
        checkOutTime: hotelCheckOutTime.trim(),
        earlyCheckInEnabled: hotelEarlyCheckInEnabled,
        allowBackDatedCheckIn: hotelAllowBackDatedCheckIn,
        waterBottleEnabled: hotelWaterBottleEnabled,
        earlyCheckInType: hotelEarlyCheckInType,
        earlyCheckInHourlyRate: Math.max(0, Number(hotelEarlyCheckInHourlyRate) || 0),
        earlyCheckInFixedRate: Math.max(0, Number(hotelEarlyCheckInFixedRate) || 0),
        currency: hotelCurrency.trim(),
        timeZone: hotelTimeZone.trim(),
        dateFormat: hotelDateFormat,
        customFloors: customFloors.length > 0 ? customFloors : DEFAULT_FLOOR_PRESETS,
        username: hotelUsername.trim() || 'admin',
        ...(isPasswordChanged && updatedPassword ? { password: updatedPassword } : {}),
      };

      onUpdateGlobalHotels([updatedHotel]);

      if (onUpdateHotelSettings) {
        onUpdateHotelSettings({
          ...(hotelSettings || {
            logoUrl: hotelLogoUrl.trim() || safeHotel.logoUrl || '',
            name: hotelName.trim(),
            address: hotelAddress.trim(),
            gstNumber: safeHotel.gstNumber || '',
            phoneNumber: hotelPhone.trim(),
            emailAddress: hotelEmail.trim(),
            website: hotelWebsite.trim(),
          }),
          id: safeHotel.id,
          ...(currentSchedule ? { dailySalesReportSchedule: currentSchedule } : {}),
          name: hotelName.trim(),
          address: hotelAddress.trim(),
          phoneNumber: hotelPhone.trim(),
          emailAddress: hotelEmail.trim(),
          website: hotelWebsite.trim(),
          logoUrl: hotelLogoUrl.trim() || safeHotel.logoUrl || '',
          checkInTime: hotelCheckInTime.trim(),
          checkOutTime: hotelCheckOutTime.trim(),
          earlyCheckInEnabled: hotelEarlyCheckInEnabled,
          allowBackDatedCheckIn: hotelAllowBackDatedCheckIn,
          waterBottleEnabled: hotelWaterBottleEnabled,
          earlyCheckInType: hotelEarlyCheckInType,
          earlyCheckInHourlyRate: Math.max(0, Number(hotelEarlyCheckInHourlyRate) || 0),
          earlyCheckInFixedRate: Math.max(0, Number(hotelEarlyCheckInFixedRate) || 0),
          timeZone: hotelTimeZone.trim(),
          dateFormat: hotelDateFormat,
          customFloors: customFloors.length > 0 ? customFloors : DEFAULT_FLOOR_PRESETS,
        });
      }

      onAddAuditLog?.(
        'Master Setup Updated',
        `Updated core property details for "${hotelName.trim()}" (Phone: ${hotelPhone.trim()}, Check-In: ${hotelCheckInTime}, Back-Date Check-In: ${
          hotelAllowBackDatedCheckIn ? 'ON' : 'OFF'
        }${isPasswordChanged ? ', Password Rotated' : ''}).`
      );

      if (isBackendServerActive()) {
        await syncAllToSupabase({ hotels: [updatedHotel] });
      }

      const msg = `Master Property Setup saved successfully! (${hotelName.trim()})`;
      setSuccessMsg(msg);
      showToast(msg, 'success', 5000, 'Master Setup Saved');

      if (isPasswordChanged) {
        setCurrentPasscode('');
        setNewPasscode('');
        setConfirmPasscode('');
      }
    } catch (err: any) {
      const eMsg = err?.message || 'Failed to save master settings.';
      setErrorMsg(eMsg);
      showToast(eMsg, 'error', 5000, 'Save Failed');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Sub-module Header Card */}
      <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-luxury-gold-500/10 text-luxury-gold-700 border border-luxury-gold-500/20 text-[10px] font-mono uppercase tracking-wider font-bold mb-2">
              <Building2 className="w-3.5 h-3.5 text-luxury-gold-600" /> Core Property Profile
            </div>
            <h2 className="text-xl font-serif font-bold text-luxury-brown-950 flex items-center gap-2">
              Master Property Setup
            </h2>
            <p className="text-xs text-luxury-brown-500 mt-1">
              Configure core hotel identity, address, logo, default check-in/out hours, back-dated check-in activation, and administrator credentials.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-luxury-beige-50 border border-luxury-brown-100 text-luxury-brown-800 text-xs font-mono font-bold">
              Property ID: {safeHotel.id}
            </span>
          </div>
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

      <form onSubmit={handleSaveMaster} className="space-y-6">
        {/* Section 1: Property Contact & Identity Cards */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-4">
          <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2 pb-2 border-b border-luxury-brown-50">
            <Building className="w-4 h-4 text-luxury-gold-600" />
            1. Property Contact &amp; Identity Details
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Hotel Property Name *</label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-luxury-brown-400">
                  <Building className="w-3.5 h-3.5" />
                </span>
                <input
                  type="text"
                  required
                  value={hotelName}
                  onChange={(e) => setHotelName(e.target.value)}
                  className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl pl-9 pr-4 py-2.5 font-medium"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Property Owner Name *</label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-luxury-brown-400">
                  <User className="w-3.5 h-3.5" />
                </span>
                <input
                  type="text"
                  required
                  value={hotelOwnerName}
                  onChange={(e) => setHotelOwnerName(e.target.value)}
                  className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl pl-9 pr-4 py-2.5 font-medium"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Primary Contact Phone *</label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-luxury-brown-400">
                  <Smartphone className="w-3.5 h-3.5" />
                </span>
                <input
                  type="text"
                  required
                  value={hotelPhone}
                  onChange={(e) => setHotelPhone(e.target.value)}
                  className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl pl-9 pr-4 py-2.5 font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">WhatsApp Notification Number</label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-luxury-brown-400">
                  <Smartphone className="w-3.5 h-3.5" />
                </span>
                <input
                  type="text"
                  value={hotelWhatsAppNumber}
                  onChange={(e) => setHotelWhatsAppNumber(e.target.value)}
                  className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl pl-9 pr-4 py-2.5 font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Registered Email Address *</label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-luxury-brown-400">
                  <Mail className="w-3.5 h-3.5" />
                </span>
                <input
                  type="email"
                  required
                  value={hotelEmail}
                  onChange={(e) => setHotelEmail(e.target.value)}
                  className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl pl-9 pr-4 py-2.5 font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Brand Web Portal Address</label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-luxury-brown-400">
                  <Globe className="w-3.5 h-3.5" />
                </span>
                <input
                  type="text"
                  value={hotelWebsite}
                  onChange={(e) => setHotelWebsite(e.target.value)}
                  className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl pl-9 pr-4 py-2.5 font-mono"
                />
              </div>
            </div>
          </div>

          <div className="space-y-1 pt-2">
            <label className="text-xs font-bold text-luxury-brown-800">Brand Logo URL</label>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="https://... or /api/media/..."
                value={hotelLogoUrl}
                onChange={(e) => setHotelLogoUrl(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2.5 font-mono"
              />
              {hotelLogoUrl && (
                <div className="w-10 h-10 rounded-xl border border-luxury-brown-200 overflow-hidden bg-luxury-beige-50 shrink-0 flex items-center justify-center">
                  <img src={hotelLogoUrl} alt="Logo" className="w-full h-full object-contain" />
                </div>
              )}
            </div>
          </div>

          <div className="space-y-1 pt-2">
            <label className="text-xs font-bold text-luxury-brown-800">Physical Property Address *</label>
            <textarea
              required
              rows={2}
              value={hotelAddress}
              onChange={(e) => setHotelAddress(e.target.value)}
              className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl p-3"
            />
          </div>
        </div>

        {/* Section 2: Operational Localization & Policies */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-4">
          <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2 pb-2 border-b border-luxury-brown-50">
            <Clock className="w-4 h-4 text-luxury-gold-600" />
            2. Operational Timings, Back-Date &amp; Check-In Policies
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Standard Check-In Time</label>
              <input
                type="text"
                value={hotelCheckInTime}
                onChange={(e) => setHotelCheckInTime(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2 font-mono"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Standard Check-Out Time</label>
              <input
                type="text"
                value={hotelCheckOutTime}
                onChange={(e) => setHotelCheckOutTime(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-4 py-2 font-mono"
              />
            </div>
          </div>

          {/* Back-Dated Check-In Policy Card */}
          <div className="p-4 rounded-2xl bg-amber-50/50 border border-amber-200/60 space-y-2">
            <div className="flex items-start justify-between gap-4">
              <div>
                <label className="text-xs font-bold text-luxury-brown-950 flex items-center gap-1.5">
                  <Calendar className="w-4 h-4 text-amber-700" />
                  Allow Back-Dated &amp; Past-Time Check-In
                </label>
                <p className="text-[11px] text-luxury-brown-600 mt-0.5">
                  When enabled, Front Desk staff can select past arrival dates and past check-in times in check-in forms and advance reservation modals for late entries and manual book syncing.
                </p>
              </div>
              <input
                type="checkbox"
                checked={hotelAllowBackDatedCheckIn}
                onChange={(e) => setHotelAllowBackDatedCheckIn(e.target.checked)}
                className="w-5 h-5 mt-1 text-amber-600 rounded border-luxury-brown-300 focus:ring-amber-500 cursor-pointer"
              />
            </div>
          </div>

          {/* Water Bottle Tracking ON/OFF Policy Card */}
          <div className="p-4 rounded-2xl bg-sky-50/50 border border-sky-200/70 space-y-2">
            <div className="flex items-start justify-between gap-4">
              <div>
                <label className="text-xs font-bold text-luxury-brown-950 flex items-center gap-1.5">
                  <Droplets className="w-4 h-4 text-sky-600" />
                  Enable Water Bottle Tracking &amp; Billing (Check-In / Front Desk / Checkout)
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
                  Turn OFF if your property does not track complimentary/chargeable mineral water bottles at check-in, front desk, or checkout. Historical water records on past invoices remain preserved.
                </p>
              </div>
              <input
                type="checkbox"
                checked={hotelWaterBottleEnabled}
                onChange={(e) => setHotelWaterBottleEnabled(e.target.checked)}
                className="w-5 h-5 mt-1 text-sky-600 rounded border-luxury-brown-300 focus:ring-sky-500 cursor-pointer"
              />
            </div>
          </div>

          {/* Early Check-In Policy */}
          <div className="p-4 rounded-2xl bg-luxury-beige-50/60 border border-luxury-brown-100 space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div>
                <label className="text-xs font-bold text-luxury-brown-950">
                  Allow Early Check-In Billing
                </label>
                <p className="text-[11px] text-luxury-brown-600">
                  Charge guests an additional rate if arriving prior to standard check-in hour.
                </p>
              </div>
              <input
                type="checkbox"
                checked={hotelEarlyCheckInEnabled}
                onChange={(e) => setHotelEarlyCheckInEnabled(e.target.checked)}
                className="w-5 h-5 text-luxury-gold-600 rounded border-luxury-brown-300 focus:ring-luxury-gold-500 cursor-pointer"
              />
            </div>

            {hotelEarlyCheckInEnabled && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-luxury-brown-100">
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-luxury-brown-800">Early Check-In Type</label>
                  <select
                    value={hotelEarlyCheckInType}
                    onChange={(e) => setHotelEarlyCheckInType(e.target.value as any)}
                    className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-1.5"
                  >
                    <option value="hourly">Hourly Surcharge (₹ / hr)</option>
                    <option value="fixed">Fixed Single Flat Fee (₹)</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-luxury-brown-800">
                    {hotelEarlyCheckInType === 'hourly' ? 'Hourly Surcharge Rate (₹)' : 'Fixed Flat Fee (₹)'}
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={hotelEarlyCheckInType === 'hourly' ? hotelEarlyCheckInHourlyRate : hotelEarlyCheckInFixedRate}
                    onChange={(e) =>
                      hotelEarlyCheckInType === 'hourly'
                        ? setHotelEarlyCheckInHourlyRate(Number(e.target.value))
                        : setHotelEarlyCheckInFixedRate(Number(e.target.value))
                    }
                    className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-1.5 font-mono"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Section 2B: Custom Floor Configuration */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-luxury-brown-50">
            <div>
              <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2">
                <Layers className="w-4 h-4 text-luxury-gold-600" />
                Property Floor Configuration (Custom Floors)
              </h3>
              <p className="text-[11px] text-luxury-brown-500 mt-0.5">
                Define unlimited floors (Ground, 1st–10th+, Basement, Mezzanine, Terrace, Executive Wing). Available across Room Creation, Bulk Builder, Room Editing &amp; Filters.
              </p>
            </div>
            <span className="px-2.5 py-1 rounded-full bg-luxury-beige-100 text-luxury-brown-800 text-[10px] font-mono font-bold">
              {customFloors.length} Floors Configured
            </span>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={newFloorInput}
              onChange={(e) => setNewFloorInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddCustomFloor();
                }
              }}
              placeholder="e.g. Basement, Mezzanine, 6th Floor, 7th Floor, Terrace, Penthouse..."
              className="flex-1 text-xs bg-white border border-luxury-brown-200 rounded-xl px-4 py-2 font-medium focus:outline-none focus:border-luxury-gold-500"
            />
            <button
              type="button"
              onClick={handleAddCustomFloor}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-luxury-gold-600 hover:bg-luxury-gold-700 text-white font-bold text-xs cursor-pointer shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" /> Add Floor
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {['Basement', 'Ground Floor', 'Mezzanine', '6th Floor', '7th Floor', '8th Floor', 'Terrace', 'Penthouse']
              .filter((preset) => !customFloors.some((f) => f.toLowerCase() === preset.toLowerCase()))
              .map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setCustomFloors((prev) => [...prev, preset])}
                  className="px-2.5 py-1 rounded-lg bg-luxury-beige-50 hover:bg-luxury-beige-100 border border-dashed border-luxury-brown-200 text-luxury-brown-700 text-[10.5px] font-bold cursor-pointer"
                >
                  + {preset}
                </button>
              ))}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 pt-1">
            {customFloors.map((fl, idx) => (
              <div
                key={fl}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-luxury-beige-50/70 border border-luxury-brown-200/70 text-xs"
              >
                <span className="font-bold text-luxury-brown-900 truncate">
                  <span className="text-[10px] font-mono text-luxury-brown-400 mr-1.5">#{idx + 1}</span>
                  {fl}
                </span>
                <button
                  type="button"
                  onClick={() => handleRemoveCustomFloor(fl)}
                  className="p-1 rounded-lg text-rose-500 hover:bg-rose-50 hover:text-rose-700 cursor-pointer shrink-0"
                  title={`Remove ${fl}`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <p className="text-[10.5px] text-luxury-brown-500 italic">
            Click &ldquo;Save Master Property Setup&rdquo; below to persist floor changes to the database.
          </p>
        </div>

        {/* Section 3: Credentials & Passcode */}
        <div className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-4">
          <h3 className="text-sm font-serif font-bold text-luxury-brown-950 flex items-center gap-2 pb-2 border-b border-luxury-brown-50">
            <Key className="w-4 h-4 text-luxury-gold-600" />
            3. Hotel Admin Username &amp; Passcode Key
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-bold text-luxury-brown-800">Hotel Admin Username</label>
              <input
                type="text"
                disabled
                value={hotelUsername}
                className="w-full text-xs bg-luxury-beige-50/50 border border-luxury-brown-100 rounded-xl px-4 py-2 font-mono text-luxury-brown-500 cursor-not-allowed"
              />
            </div>
          </div>

          <div className="pt-2 border-t border-luxury-brown-50 space-y-3">
            <h4 className="text-xs font-bold text-luxury-brown-800">Rotate Hotel Admin Passcode (Optional)</h4>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <input
                type={showPasscodes ? 'text' : 'password'}
                placeholder="Current Passcode"
                value={currentPasscode}
                onChange={(e) => setCurrentPasscode(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-2 font-mono"
              />
              <input
                type={showPasscodes ? 'text' : 'password'}
                placeholder="New Passcode"
                value={newPasscode}
                onChange={(e) => setNewPasscode(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-2 font-mono"
              />
              <input
                type={showPasscodes ? 'text' : 'password'}
                placeholder="Confirm New Passcode"
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                className="w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-2 font-mono"
              />
            </div>
            <button
              type="button"
              onClick={() => setShowPasscodes(!showPasscodes)}
              className="text-[11px] text-luxury-brown-500 hover:text-luxury-brown-800 font-mono underline cursor-pointer"
            >
              {showPasscodes ? 'Hide characters' : 'Show character keys'}
            </button>
          </div>
        </div>

        {/* Submit */}
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="submit"
            disabled={isSaving || scheduleAction === 'saving'}
            className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-luxury-brown-950 hover:bg-luxury-brown-900 text-white font-bold text-xs shadow-md transition-all cursor-pointer disabled:opacity-50"
          >
            <Save className="w-4 h-4 text-luxury-gold-400" />
            {isSaving ? 'Saving Master Setup...' : 'Save Master Property Setup'}
          </button>
        </div>
      </form>

      {canManageSalesEmail && (
        <form id="daily-sales-email-form" onSubmit={handleSaveSalesSchedule} className="bg-white border border-luxury-brown-100 rounded-3xl p-6 shadow-sm space-y-4">
          <h3 className="text-sm font-serif font-bold text-luxury-brown-950 pb-2 border-b border-luxury-brown-50">
            Daily Automated Sales Report Email
          </h3>
          <fieldset disabled={Boolean(scheduleAction) || isSaving} className="space-y-4 disabled:opacity-60">
            <label className="flex items-center gap-2 text-xs font-bold text-luxury-brown-800">
              <input
                type="checkbox"
                role="switch"
                checked={scheduleDraft.enabled}
                onChange={(event) => setScheduleDraft({ ...scheduleDraft, enabled: event.target.checked })}
                className="accent-luxury-gold-600"
              />
              Enable daily sales report email
            </label>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <label className="space-y-1 text-xs font-bold text-luxury-brown-800">
                <span>Send time (IST)</span>
                <input
                  type="time"
                  required
                  value={scheduleDraft.sendTime}
                  onChange={(event) => setScheduleDraft({ ...scheduleDraft, sendTime: event.target.value })}
                  className="block w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-2"
                />
                <span className="block font-normal text-luxury-brown-500">{formatScheduleTime(scheduleDraft.sendTime)}</span>
              </label>
              <label className="space-y-1 text-xs font-bold text-luxury-brown-800">
                <span>Recipient Email(s)</span>
                <input
                  type="email"
                  name="recipientEmail"
                  ref={recipientInputRef}
                  multiple
                  value={scheduleDraft.recipientEmail || ''}
                  onChange={(event) => setScheduleDraft({ ...scheduleDraft, recipientEmail: event.target.value })}
                  placeholder={propertyEmail || 'reports@example.com'}
                  className="block w-full text-xs bg-white border border-luxury-brown-100 rounded-xl px-3 py-2"
                />
                <span className="block font-normal text-luxury-brown-500">Separate addresses with commas. Leave blank to use the property email.</span>
              </label>
            </div>
            <div className="flex flex-wrap gap-3">
              <button type="submit" className="px-4 py-2 rounded-xl bg-luxury-brown-950 text-white font-bold text-xs">
                {scheduleAction === 'saving' ? 'Saving Schedule…' : 'Save Schedule'}
              </button>
              <button type="button" onClick={handleSendSalesReport} className="px-4 py-2 rounded-xl border border-luxury-brown-100 text-luxury-brown-950 font-bold text-xs">
                {scheduleAction === 'sending' ? 'Sending Report…' : 'Send Report Now'}
              </button>
            </div>
          </fieldset>
          <div className="space-y-1 text-xs text-luxury-brown-500" role="status">
            <p>{scheduleAction === 'loading' ? 'Loading schedule…' : nextRunNote}</p>
            {(currentSchedule?.lastSentDate || currentSchedule?.lastSentAt || currentSchedule?.lastStatus) && (
              <p>
                {[
                  currentSchedule.lastSentDate && `Report date ${currentSchedule.lastSentDate}`,
                  lastSentAt && !Number.isNaN(lastSentAt.getTime()) && `Dispatched ${DELIVERY_TIME.format(lastSentAt)} IST`,
                  currentSchedule.lastStatus,
                ].filter(Boolean).join(' · ')}
              </p>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
