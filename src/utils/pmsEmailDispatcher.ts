/**
 * DirectStay PMS — Unified Client Email & Forgot-Password OTP Dispatcher
 * Connects Web UI workflows (/admin, /hotelowner, /superadmin, /login) to server.ts SMTP routes.
 */

import { isValidEmailAddress } from './bookingEmailService';

export interface EmailDispatchResponse {
  success: boolean;
  delivered: boolean;
  status?: string;
  reason?: string;
  error?: string;
}

function getAuthHeaders(hotelId?: string): Record<string, string> {
  const token =
    typeof window !== 'undefined'
      ? sessionStorage.getItem('pms_session_token') ||
        sessionStorage.getItem('pms_auth_token') ||
        localStorage.getItem('pms_session_token') ||
        localStorage.getItem('pms_auth_token') ||
        ''
      : '';
  const role =
    typeof window !== 'undefined'
      ? sessionStorage.getItem('pms_role') || localStorage.getItem('pms_role') || 'Admin'
      : 'Admin';
  const user =
    typeof window !== 'undefined'
      ? sessionStorage.getItem('pms_user') || localStorage.getItem('pms_user') || 'Front Desk'
      : 'Front Desk';
  const hid =
    hotelId ||
    (typeof window !== 'undefined'
      ? sessionStorage.getItem('pms_selected_hotel_id') ||
        localStorage.getItem('pms_selected_hotel_id') ||
        'hotel-1'
      : 'hotel-1');

  return {
    'Content-Type': 'application/json',
    'x-session-token': token,
    'x-user-role': role,
    'x-hotel-id': hid,
    'x-target-hotel-id': hid,
    'x-user-name': user,
  };
}

async function postEmailApi(
  endpoint: string,
  payload: Record<string, any>,
  hotelId?: string
): Promise<EmailDispatchResponse> {
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: getAuthHeaders(hotelId),
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    const result = data?.result || data;
    if (!resp.ok || data?.success === false) {
      return {
        success: false,
        delivered: false,
        status: result?.status || 'failed',
        error: data?.error || result?.reason || `Email API HTTP ${resp.status}`,
        reason: result?.reason || data?.error,
      };
    }
    const delivered = Boolean(data?.delivered ?? result?.delivered);
    const status = String(result?.status || (delivered ? 'delivered' : 'logged'));
    return {
      success: status !== 'failed' && status !== 'skipped_unconfigured',
      delivered,
      status,
      reason: result?.reason,
      error: status === 'failed' || status === 'skipped_unconfigured' ? result?.reason : undefined,
    };
  } catch (err: any) {
    return {
      success: false,
      delivered: false,
      status: 'network_error',
      error: err?.message || 'Unable to reach email service',
    };
  }
}

// #3 Hotel Approved / Activated
export async function sendHotelActivatedEmail(payload: {
  name: string;
  ownerName?: string;
  loginUrl?: string;
  username: string;
  temporaryPasscode?: string;
  planName?: string;
  recipientEmail: string;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Invalid hotel email' };
  }
  return postEmailApi('/api/email/activate-hotel', payload);
}

// #4 Free Trial Expiry Warning
export async function sendTrialWarningEmail(payload: {
  name: string;
  ownerName?: string;
  daysRemaining: number;
  renewalUrl?: string;
  recipientEmail: string;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Invalid hotel email' };
  }
  return postEmailApi('/api/email/trial-warning', payload);
}

// #5 Subscription Expired Notice
export async function sendSubscriptionExpiredEmail(payload: {
  name: string;
  ownerName?: string;
  renewalUrl?: string;
  recipientEmail: string;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Invalid hotel email' };
  }
  return postEmailApi('/api/email/subscription-expired', payload);
}

// #6 Guest Tax Invoice / Bill of Supply
export async function sendGuestInvoiceEmail(payload: {
  hotelId?: string;
  hotelName: string;
  hotelGstin?: string;
  hotelAddress?: string;
  hotelPhone?: string;
  guestName: string;
  invoiceNumber: string;
  roomNumber: string;
  checkInDate: string;
  checkOutDate: string;
  tariffAmount: number;
  foodCharges?: number;
  otherCharges?: number;
  discount?: number;
  cgst: number;
  sgst: number;
  totalAmount: number;
  amountPaid?: number;
  balanceDue?: number;
  isWithoutGst?: boolean;
  invoiceTitle?: string;
  paymentMode: string;
  recipientEmail: string;
  forceResend?: boolean;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid guest email required' };
  }
  return postEmailApi('/api/email/dispatch-invoice', payload, payload.hotelId);
}

// #8 Guest Check-In Welcome & WiFi
export async function sendCheckInWelcomeEmail(payload: {
  hotelId?: string;
  bookingId?: string;
  hotelName: string;
  hotelPhone?: string;
  hotelAddress?: string;
  guestName: string;
  roomNumber: string;
  roomType?: string;
  checkInDate: string;
  checkOutDate?: string;
  checkOutTime?: string;
  wifiName?: string;
  wifiPassword?: string;
  roomServiceExt?: string;
  recipientEmail: string;
  forceResend?: boolean;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid guest email required' };
  }
  return postEmailApi('/api/email/checkin-welcome', payload, payload.hotelId);
}

// #9 Guest Checkout Thank You & Review Request
export async function sendCheckoutThankYouEmail(payload: {
  hotelId?: string;
  bookingId?: string;
  hotelName: string;
  hotelPhone?: string;
  hotelAddress?: string;
  guestName: string;
  roomNumber: string;
  checkInDate: string;
  checkOutDate: string;
  invoiceNumber?: string;
  totalAmount?: number;
  reviewUrl?: string;
  recipientEmail: string;
  forceResend?: boolean;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid guest email required' };
  }
  return postEmailApi('/api/email/checkout-thankyou', payload, payload.hotelId);
}

// #10 New Staff Login Credentials
export async function sendStaffCredentialsEmail(payload: {
  hotelId?: string;
  hotelName: string;
  staffName: string;
  role: string;
  department?: string;
  shift?: string;
  joiningDate?: string;
  loginUrl?: string;
  username: string;
  password: string;
  recipientEmail: string;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid staff email required' };
  }
  return postEmailApi('/api/email/staff-credentials', payload, payload.hotelId);
}

// #11 Monthly Salary Payslip
export async function sendSalaryPayslipEmail(payload: {
  hotelId?: string;
  hotelName: string;
  staffName: string;
  role: string;
  month: string;
  baseSalary?: number;
  allowances?: number;
  deductions?: number;
  netAmount: number;
  paymentMethod: string;
  paidDate?: string;
  recipientEmail: string;
  forceResend?: boolean;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid staff email required' };
  }
  return postEmailApi('/api/email/salary-payslip', payload, payload.hotelId);
}

// #12 Daily Night Audit / Shift Closing Summary
export async function sendNightAuditSummaryEmail(payload: {
  hotelId?: string;
  hotelName: string;
  date: string;
  closedBy: string;
  occupancyPct?: number;
  occupiedRooms?: number;
  totalRooms?: number;
  openingCash: number;
  roomCashIn: number;
  posCashIn: number;
  cashExpensesOut: number;
  expectedClosing: number;
  physicalCounted: number;
  discrepancy: number;
  upiCollected?: number;
  cardCollected?: number;
  pendingDues?: number;
  status: string;
  recipientEmail: string;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid owner email required' };
  }
  return postEmailApi('/api/email/night-audit', payload, payload.hotelId);
}

// #13 SaaS Renewal Payment Receipt
export async function sendRenewalReceiptEmail(payload: {
  hotelId?: string;
  hotelName: string;
  ownerName: string;
  invoiceNumber: string;
  packageName: string;
  validFrom: string;
  validUntil: string;
  baseAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  totalAmount: number;
  paymentMethod: string;
  transactionReference: string;
  recipientEmail: string;
}): Promise<EmailDispatchResponse> {
  if (!isValidEmailAddress(payload.recipientEmail)) {
    return { success: false, delivered: false, status: 'skipped_invalid_email', error: 'Valid owner email required' };
  }
  return postEmailApi('/api/email/renewal-receipt', payload, payload.hotelId);
}

// #14 Forgot Password — Request 6-Digit Email OTP
export async function requestForgotPasswordOtp(params: {
  identifier: string;
  portalMode?: string;
}): Promise<{ success: boolean; maskedEmail?: string; expiresInMinutes?: number; message?: string; error?: string }> {
  try {
    const resp = await fetch('/api/auth/forgot-password/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.success) {
      return { success: false, error: data?.error || `Request failed (${resp.status})` };
    }
    return {
      success: true,
      maskedEmail: data.maskedEmail,
      expiresInMinutes: data.expiresInMinutes,
      message: data.message,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Unable to connect to server.' };
  }
}

// #14 Forgot Password — Verify 6-Digit OTP & Reset Password
export async function verifyForgotPasswordOtpAndReset(params: {
  identifier: string;
  otp: string;
  newPassword: string;
}): Promise<{ success: boolean; message?: string; error?: string }> {
  try {
    const resp = await fetch('/api/auth/forgot-password/verify-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.success) {
      return { success: false, error: data?.error || `Verification failed (${resp.status})` };
    }
    return { success: true, message: data.message };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Unable to connect to server.' };
  }
}
