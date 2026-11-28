/**
 * DirectStay Luxury Cloud PMS — Enterprise Email Notification Engine
 * Hostinger SMTP Transport & All 14 Automated HTML Email Templates
 *
 * Covers:
 *  1. SuperAdmin New Hotel Onboarding Alert
 *  2. Hotel Owner Onboarding Welcome
 *  3. Hotel Profile Approved / Activated (with Login Credentials)
 *  4. Free Trial Expiry Warning
 *  5. Subscription Expired Notice
 *  6. Guest Tax Invoice / Bill of Supply Email (Itemized)
 *  7. Guest Booking Confirmation / Update / Cancellation
 *  8. Guest Check-In Welcome & WiFi Access
 *  9. Guest Checkout Thank You & Review Request
 * 10. New Staff Login Credentials
 * 11. Staff Monthly Salary Payslip
 * 12. Daily Night Audit / Shift Closing Summary (Hotel Owner / GM)
 * 13. SaaS Subscription Renewal Payment Receipt / GST Tax Invoice
 * 14. Password Reset 6-Digit Email OTP & Confirmation (Web + Mobile App)
 */

export interface EmailDispatchOptions {
  to: string;
  subject: string;
  text: string;
  html?: string;
  eventType?: string;
  hotelId?: string;
}

const SUPPORT_EMAIL = 'mail@directstay.online';
const SUPPORT_WHATSAPP = '+91 7978563771';

function escHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtInr(n: unknown): string {
  const num = Number(n || 0);
  return `₹${(Number.isFinite(num) ? num : 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function wrapEmailShell(params: {
  brandTitle: string;
  brandSubtitle: string;
  bodyHtml: string;
  footerHtml?: string;
}): string {
  const footer =
    params.footerHtml ||
    `DirectStay Cloud Helpdesk: <a href="mailto:${SUPPORT_EMAIL}" style="color:#8C6D23;text-decoration:none;font-weight:bold;">${SUPPORT_EMAIL}</a> | WhatsApp: <strong>${SUPPORT_WHATSAPP}</strong>`;
  return `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e6ded5;border-radius:16px;overflow:hidden;">
      <div style="background:linear-gradient(135deg,#1C140E 0%,#2B1B11 100%);padding:24px;text-align:center;color:#ffffff;">
        <h1 style="color:#D4AF37;margin:0;font-size:23px;font-family:Georgia,serif;">${escHtml(params.brandTitle)}</h1>
        <p style="margin:5px 0 0;font-size:11px;color:#d0c2b2;text-transform:uppercase;letter-spacing:1.2px;">${escHtml(params.brandSubtitle)}</p>
      </div>
      <div style="padding:26px;color:#2B1B11;line-height:1.6;font-size:13.5px;">
        ${params.bodyHtml}
        <div style="margin-top:24px;padding-top:14px;border-top:1px solid #E6DED5;font-size:11.5px;color:#8C7B6B;text-align:center;">
          ${footer}
        </div>
      </div>
    </div>
  `;
}

// 1. SuperAdmin New Hotel Onboarding Alert (To SuperAdmin)
export function getSuperAdminOnboardingAlertEmail(hotel: {
  name: string;
  ownerName: string;
  phone: string;
  email: string;
  city?: string;
  roomsCount?: number;
  planName?: string;
  superAdminUrl?: string;
}): { subject: string; text: string; html: string } {
  const portalUrl = hotel.superAdminUrl || 'https://directstay.online/superadmin';
  const subject = `🆕 New Hotel Onboarding Request — ${hotel.name} (${hotel.city || 'India'})`;
  const text = `New hotel registration received on DirectStay PMS:\n\nHotel: ${hotel.name}\nOwner/GM: ${hotel.ownerName}\nPhone: ${hotel.phone}\nEmail: ${hotel.email}\nCity: ${hotel.city || 'India'}\nRooms: ${hotel.roomsCount || 10}\nPlan: ${hotel.planName || 'Trial'}\n\nApprove in SuperAdmin Hub: ${portalUrl}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'SuperAdmin Onboarding Alert',
    bodyHtml: `
      <div style="background:#FEF3C7;border:1px solid #F59E0B;border-radius:10px;padding:12px 16px;margin-bottom:18px;color:#92400E;font-weight:bold;font-size:13px;">
        🔔 Action Required: New Hotel Property Pending Verification
      </div>
      <p style="margin-top:0;">A new hotel property has submitted an onboarding request on DirectStay Cloud PMS:</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:18px 0;">
        <table style="width:100%;font-size:13px;border-collapse:collapse;">
          <tr><td style="padding:5px 0;color:#735A38;">Hotel Name:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.name)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Owner / GM:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.ownerName)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Phone:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.phone)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Email:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.email)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">City / Location:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.city || 'India')}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Rooms Count:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.roomsCount || 10)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Selected Plan:</td><td style="font-weight:bold;color:#047857;text-align:right;">${escHtml(hotel.planName || 'Trial')}</td></tr>
        </table>
      </div>
      <div style="text-align:center;margin:22px 0;">
        <a href="${escHtml(portalUrl)}" style="background:#1C140E;color:#D4AF37;padding:12px 26px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:13.5px;display:inline-block;">
          Review &amp; Approve in SuperAdmin →
        </a>
      </div>
    `,
  });
  return { subject, text, html };
}

// 2. New Hotel Onboarding Welcome Email (To Hotel Owner)
export function getHotelOnboardingEmail(hotel: {
  name: string;
  ownerName: string;
  phone: string;
  email: string;
  city?: string;
  roomsCount?: number;
  planName?: string;
}): { subject: string; text: string; html: string } {
  const subject = `🏨 Welcome to DirectStay PMS — Onboarding Application Received (${hotel.name})`;
  const text = `Dear ${hotel.ownerName},\n\nThank you for onboarding ${hotel.name} with DirectStay Luxury Cloud PMS.\nYour property profile is currently being initialized by our onboarding desk.\nWe will notify you as soon as your hotel management dashboard is approved and active.\n\nSupport: ${SUPPORT_EMAIL} | WhatsApp: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Luxury Hospitality Cloud Infrastructure',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Namaste ${escHtml(hotel.ownerName)},</h2>
      <p>Thank you for submitting your onboarding details for <strong>${escHtml(hotel.name)}</strong> on DirectStay PMS.</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:18px 0;">
        <h3 style="margin-top:0;font-size:13px;color:#8C6D23;text-transform:uppercase;letter-spacing:0.5px;">Onboarding Property Summary</h3>
        <table style="width:100%;font-size:13px;border-collapse:collapse;">
          <tr><td style="padding:4px 0;color:#735A38;">Hotel Name:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.name)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Owner / GM:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.ownerName)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Registered Phone:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.phone)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Registered Email:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.email)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Location:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.city || 'India')}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Rooms:</td><td style="font-weight:bold;text-align:right;">${escHtml(hotel.roomsCount || 10)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Status:</td><td style="font-weight:bold;color:#D97706;text-align:right;">Pending Activation</td></tr>
        </table>
      </div>
      <p style="font-size:13px;">Our verification desk is validating your property profile and room configuration. You will receive an activation email with your portal access details shortly.</p>
    `,
  });
  return { subject, text, html };
}

// 3. Hotel Profile Approved / Activated Email (To Hotel Owner with Credentials)
export function getHotelProfileActivatedEmail(hotel: {
  name: string;
  ownerName: string;
  loginUrl: string;
  username: string;
  temporaryPasscode?: string;
  planName?: string;
}): { subject: string; text: string; html: string } {
  const passLine = hotel.temporaryPasscode
    ? hotel.temporaryPasscode
    : 'Your registered password (use Forgot Password OTP on login screen anytime)';
  const subject = `🎉 Your DirectStay PMS Portal is Active! — ${hotel.name}`;
  const text = `Dear ${hotel.ownerName},\n\nYour hotel property profile for "${hotel.name}" has been approved and activated!\n\nAdmin Portal URL: ${hotel.loginUrl}\nUsername: ${hotel.username}\nPassword: ${passLine}\nActive Plan: ${hotel.planName || 'DirectStay SaaS Plan'}\n\nSupport: ${SUPPORT_EMAIL} | WhatsApp: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Account Activation Notice',
    bodyHtml: `
      <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:12px;padding:12px 16px;margin-bottom:18px;color:#065F46;font-size:13px;font-weight:bold;">
        ✓ Hotel Property Approved &amp; Subscription Active
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Congratulations ${escHtml(hotel.ownerName)}!</h2>
      <p>We are delighted to confirm that <strong>${escHtml(hotel.name)}</strong> is now live on DirectStay PMS Cloud. Your Front Desk, Billing, POS, Housekeeping &amp; Reports desks are ready.</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:18px;margin:18px 0;">
        <h3 style="margin-top:0;font-size:13px;color:#8C6D23;text-transform:uppercase;letter-spacing:0.5px;">Your Admin Sign-In Details</h3>
        <p style="margin:6px 0;font-size:13px;"><strong>Admin Portal:</strong> <a href="${escHtml(hotel.loginUrl)}" style="color:#8C6D23;word-break:break-all;">${escHtml(hotel.loginUrl)}</a></p>
        <p style="margin:6px 0;font-size:13px;"><strong>Admin Username:</strong> <code style="background:#EDE8DE;padding:2px 6px;border-radius:4px;font-weight:bold;">${escHtml(hotel.username)}</code></p>
        <p style="margin:6px 0;font-size:13px;"><strong>Passcode:</strong> <code style="background:#EDE8DE;padding:2px 6px;border-radius:4px;font-weight:bold;color:#B45309;">${escHtml(passLine)}</code></p>
        <p style="margin:6px 0;font-size:13px;"><strong>Active Plan:</strong> <span style="font-weight:bold;color:#047857;">${escHtml(hotel.planName || 'DirectStay SaaS Plan')}</span></p>
      </div>
      <div style="text-align:center;margin:22px 0;">
        <a href="${escHtml(hotel.loginUrl)}" style="background:#1C140E;color:#D4AF37;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:14px;display:inline-block;">
          Launch Hotel PMS Dashboard →
        </a>
      </div>
    `,
  });
  return { subject, text, html };
}

// 4. Free Trial Expiry Warning Email (To Hotel Owner)
export function getTrialExpiryWarningEmail(hotel: {
  name: string;
  ownerName: string;
  daysRemaining: number;
  renewalUrl: string;
}): { subject: string; text: string; html: string } {
  const days = Math.max(0, Number(hotel.daysRemaining) || 0);
  const subject = `⚠️ Important: Free Trial for ${hotel.name} is Expiring in ${days} Day(s)`;
  const text = `Dear ${hotel.ownerName},\n\nYour free trial for "${hotel.name}" on DirectStay PMS will expire in ${days} day(s).\nTo maintain uninterrupted reservation sync, GST billing, and check-in operations, please renew your plan.\n\nRenew Now: ${hotel.renewalUrl}\nWhatsApp Support: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Subscription Renewal Notice',
    bodyHtml: `
      <div style="background:#FEF3C7;border:1px solid #FCD34D;border-radius:12px;padding:12px 16px;margin-bottom:18px;color:#92400E;font-size:13px;font-weight:bold;">
        ⚠️ Free Trial Expiring in ${days} Day(s)
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Hello ${escHtml(hotel.ownerName)},</h2>
      <p>Your free trial period for <strong>${escHtml(hotel.name)}</strong> will conclude in <strong>${days} day(s)</strong>. All your guest folios, bookings, invoices, and financial logs remain safely preserved.</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:18px 0;">
        <ul style="margin:0;padding-left:20px;font-size:13px;color:#524336;">
          <li><strong>Full PMS:</strong> ₹5,999/yr — Unlimited Rooms &amp; GST Billing</li>
          <li><strong>PMS + Channel Starter:</strong> ₹12,999/yr — Full PMS + OTA sync</li>
          <li><strong>Growth Suite:</strong> ₹14,999/yr — Full PMS + Growth OTA Manager</li>
        </ul>
      </div>
      <div style="text-align:center;margin:22px 0;">
        <a href="${escHtml(hotel.renewalUrl)}" style="background:#D4AF37;color:#1C140E;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:14px;display:inline-block;">
          Renew Subscription Now →
        </a>
      </div>
    `,
  });
  return { subject, text, html };
}

// 5. Subscription Expired Notice Email (To Hotel Owner)
export function getSubscriptionExpiredEmail(hotel: {
  name: string;
  ownerName: string;
  renewalUrl: string;
}): { subject: string; text: string; html: string } {
  const subject = `🚨 DirectStay PMS Subscription Expired — Action Required for ${hotel.name}`;
  const text = `Dear ${hotel.ownerName},\n\nThe PMS subscription for "${hotel.name}" has expired.\nYour guest records, invoices, and room registry are 100% safely archived. Renew via UPI/Card/Bank to instantly reactivate.\n\nRenew: ${hotel.renewalUrl}\nWhatsApp Support: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Subscription Status: Expired',
    bodyHtml: `
      <div style="background:#FEE2E2;border:1px solid #FCA5A5;border-radius:12px;padding:12px 16px;margin-bottom:18px;color:#991B1B;font-size:13px;font-weight:bold;">
        🚨 Membership Expired — Renewal Required
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Notice for ${escHtml(hotel.ownerName)},</h2>
      <p>The SaaS subscription period for <strong>${escHtml(hotel.name)}</strong> has ended. All your historical bookings, invoices, and guest folios remain completely safe and protected.</p>
      <p>Complete your renewal payment below to instantly reactivate your PMS portal:</p>
      <div style="text-align:center;margin:22px 0;">
        <a href="${escHtml(hotel.renewalUrl)}" style="background:#1C140E;color:#D4AF37;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:14px;display:inline-block;">
          Instant UPI &amp; Subscription Renewal →
        </a>
      </div>
    `,
  });
  return { subject, text, html };
}

// 6. Guest Tax Invoice / Bill of Supply Email (To Guest)
export function getGuestTaxInvoiceEmail(invoice: {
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
  paymentMode: string;
  invoiceTitle?: string;
}): { subject: string; text: string; html: string } {
  const isNoGst = Boolean(invoice.isWithoutGst || (Number(invoice.cgst || 0) <= 0 && Number(invoice.sgst || 0) <= 0));
  const docLabel = invoice.invoiceTitle || (isNoGst ? 'Bill of Supply' : 'Official Tax Invoice');
  const paidAmt = invoice.amountPaid !== undefined ? Number(invoice.amountPaid) : Number(invoice.totalAmount || 0);
  const dueAmt = invoice.balanceDue !== undefined ? Number(invoice.balanceDue) : Math.max(0, Number(invoice.totalAmount || 0) - paidAmt);

  const subject = `🧾 ${docLabel} ${invoice.invoiceNumber} — ${invoice.hotelName}`;
  const text = `Dear ${invoice.guestName},\n\nThank you for staying at ${invoice.hotelName}.\nYour ${docLabel} ${invoice.invoiceNumber} for Room ${invoice.roomNumber} has been generated.\nStay Dates: ${invoice.checkInDate} to ${invoice.checkOutDate}\nRoom & Stay Charges: ${fmtInr(invoice.tariffAmount)}${Number(invoice.foodCharges || 0) > 0 ? `\nFood & Beverage: ${fmtInr(invoice.foodCharges)}` : ''}${Number(invoice.otherCharges || 0) > 0 ? `\nOther Services: ${fmtInr(invoice.otherCharges)}` : ''}${Number(invoice.discount || 0) > 0 ? `\nDiscount: -${fmtInr(invoice.discount)}` : ''}${!isNoGst ? `\nCGST: ${fmtInr(invoice.cgst)} | SGST: ${fmtInr(invoice.sgst)}` : '\nTax: ₹0.00 (Bill of Supply)'}\nGrand Total: ${fmtInr(invoice.totalAmount)}\nAmount Paid: ${fmtInr(paidAmt)}${dueAmt > 0 ? `\nBalance Due: ${fmtInr(dueAmt)}` : '\nStatus: Paid in Full'}\nPayment Mode: ${invoice.paymentMode}\n\nWe look forward to welcoming you again!`;

  const html = wrapEmailShell({
    brandTitle: invoice.hotelName,
    brandSubtitle: docLabel,
    bodyHtml: `
      <table style="width:100%;border-bottom:1px solid #E6DED5;padding-bottom:10px;margin-bottom:16px;border-collapse:collapse;">
        <tr>
          <td>
            <div style="font-size:10.5px;color:#735A38;text-transform:uppercase;">Invoice Number</div>
            <div style="font-size:15px;font-weight:bold;font-family:monospace;">${escHtml(invoice.invoiceNumber)}</div>
          </td>
          <td style="text-align:right;">
            ${
              invoice.hotelGstin && !isNoGst
                ? `<div style="font-size:10.5px;color:#735A38;text-transform:uppercase;">Hotel GSTIN</div><div style="font-size:12px;font-weight:bold;font-family:monospace;">${escHtml(invoice.hotelGstin)}</div>`
                : `<div style="font-size:11px;font-weight:bold;color:#92400E;">${isNoGst ? 'Non-GST Bill of Supply' : ''}</div>`
            }
          </td>
        </tr>
      </table>
      <p style="margin:4px 0;font-size:14px;">Dear <strong>${escHtml(invoice.guestName)}</strong>,</p>
      <p style="margin:4px 0 16px;font-size:12.5px;color:#524336;">Thank you for staying with us. Below is the official summary of your stay invoice:</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:15px;margin-bottom:16px;">
        <table style="width:100%;font-size:12.5px;border-collapse:collapse;">
          <tr><td style="padding:4px 0;color:#735A38;">Allocated Room(s):</td><td style="font-weight:bold;text-align:right;">Room ${escHtml(invoice.roomNumber)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Stay Period:</td><td style="font-weight:bold;text-align:right;">${escHtml(invoice.checkInDate)} → ${escHtml(invoice.checkOutDate)}</td></tr>
          ${Number(invoice.tariffAmount || 0) > 0 ? `<tr><td style="padding:4px 0;color:#735A38;">Room &amp; Stay Charges:</td><td style="font-weight:bold;text-align:right;">${fmtInr(invoice.tariffAmount)}</td></tr>` : ''}
          ${Number(invoice.foodCharges || 0) > 0 ? `<tr><td style="padding:4px 0;color:#735A38;">Food &amp; Restaurant (Pre-Tax):</td><td style="font-weight:bold;text-align:right;">${fmtInr(invoice.foodCharges)}</td></tr>` : ''}
          ${Number(invoice.otherCharges || 0) > 0 ? `<tr><td style="padding:4px 0;color:#735A38;">Other Guest Services:</td><td style="font-weight:bold;text-align:right;">${fmtInr(invoice.otherCharges)}</td></tr>` : ''}
          ${Number(invoice.discount || 0) > 0 ? `<tr><td style="padding:4px 0;color:#047857;">Less Discount:</td><td style="font-weight:bold;color:#047857;text-align:right;">-${fmtInr(invoice.discount)}</td></tr>` : ''}
          ${
            !isNoGst
              ? `<tr><td style="padding:4px 0;color:#735A38;">CGST:</td><td style="font-weight:bold;text-align:right;">${fmtInr(invoice.cgst)}</td></tr>
                 <tr><td style="padding:4px 0;color:#735A38;">SGST:</td><td style="font-weight:bold;text-align:right;">${fmtInr(invoice.sgst)}</td></tr>`
              : `<tr><td style="padding:4px 0;color:#735A38;">Tax (0% Bill of Supply):</td><td style="font-weight:bold;text-align:right;">₹0.00</td></tr>`
          }
          <tr style="border-top:1px solid #D6C9B8;"><td style="padding:8px 0 4px;font-weight:bold;font-size:14px;">Grand Total:</td><td style="padding:8px 0 4px;font-weight:bold;font-size:15px;color:#1C140E;text-align:right;">${fmtInr(invoice.totalAmount)}</td></tr>
          <tr><td style="padding:3px 0;color:#047857;font-weight:bold;">Amount Paid:</td><td style="font-weight:bold;color:#047857;text-align:right;">${fmtInr(paidAmt)}</td></tr>
          ${dueAmt > 0 ? `<tr><td style="padding:3px 0;color:#B91C1C;font-weight:bold;">Balance Due:</td><td style="font-weight:bold;color:#B91C1C;text-align:right;">${fmtInr(dueAmt)}</td></tr>` : ''}
          <tr><td style="padding:4px 0 0;color:#735A38;font-size:11.5px;">Payment Mode:</td><td style="font-size:11.5px;font-weight:bold;text-align:right;">${escHtml(invoice.paymentMode)}</td></tr>
        </table>
      </div>
    `,
    footerHtml: `${escHtml(invoice.hotelAddress || invoice.hotelName)}${invoice.hotelPhone ? ` • Phone: <strong>${escHtml(invoice.hotelPhone)}</strong>` : ''}`,
  });
  return { subject, text, html };
}

// 7. Guest Booking Confirmation / Updated / Cancelled Email (To Guest)
export function getGuestBookingConfirmationEmail(data: {
  hotelName: string;
  hotelPhone?: string;
  hotelAddress?: string;
  eventType: string;
  bookingId: string;
  guestName: string;
  roomNumber?: string;
  roomType?: string;
  checkInDate: string;
  checkOutDate?: string;
  nights?: number;
  totalAmount?: number;
  advanceAmount?: number;
  pendingAmount?: number;
  status?: string;
  cancellationReason?: string;
}): { subject: string; text: string; html: string } {
  const isCancelled = data.eventType === 'booking_cancelled';
  const eventLabel = isCancelled
    ? 'Booking Cancellation'
    : data.eventType === 'booking_updated'
    ? 'Booking Updated'
    : data.eventType === 'checkin_confirmation'
    ? 'Check-In Confirmation'
    : 'Booking Confirmation';

  const subject = `${isCancelled ? '❌' : '✅'} ${data.hotelName} — ${eventLabel} (#${data.bookingId})`;
  const text = [
    `Dear ${data.guestName},`,
    ``,
    `Your reservation details with ${data.hotelName} (${eventLabel}):`,
    `• Booking ID: ${data.bookingId}`,
    `• Room: ${data.roomNumber || 'Assigned at Check-In'}${data.roomType ? ` (${data.roomType})` : ''}`,
    `• Check-In: ${data.checkInDate || 'TBD'}`,
    `• Check-Out: ${data.checkOutDate || 'Open Stay'}${data.nights ? ` (${data.nights} night(s))` : ''}`,
    `• Total Amount: ${fmtInr(data.totalAmount)}`,
    `• Advance / Paid: ${fmtInr(data.advanceAmount)}`,
    `• Pending Balance: ${fmtInr(data.pendingAmount)}`,
    data.status ? `• Status: ${data.status}` : '',
    data.cancellationReason ? `• Cancellation Note: ${data.cancellationReason}` : '',
    ``,
    `Thank you for choosing ${data.hotelName}.`,
  ]
    .filter(Boolean)
    .join('\n');

  const badgeBg = isCancelled ? '#FEE2E2' : '#ECFDF5';
  const badgeColor = isCancelled ? '#991B1B' : '#065F46';

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: eventLabel,
    bodyHtml: `
      <div style="background:${badgeBg};border-radius:10px;padding:10px 14px;margin-bottom:16px;color:${badgeColor};font-weight:bold;font-size:13px;">
        ${isCancelled ? '✕ Reservation Cancelled' : `✓ ${escHtml(eventLabel)} — Ref #${escHtml(data.bookingId)}`}
      </div>
      <p style="margin-top:0;">Dear <strong>${escHtml(data.guestName)}</strong>,</p>
      <p style="color:#524336;">${isCancelled ? 'Your reservation has been cancelled as requested. Details are listed below:' : 'We are pleased to share your reservation summary:'}</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:15px;margin:16px 0;">
        <table style="width:100%;font-size:12.5px;border-collapse:collapse;">
          <tr><td style="padding:4px 0;color:#735A38;">Booking ID:</td><td style="font-weight:bold;font-family:monospace;text-align:right;">#${escHtml(data.bookingId)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Room / Category:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.roomNumber || 'Assigned at Check-In')}${data.roomType ? ` (${escHtml(data.roomType)})` : ''}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Check-In:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.checkInDate || 'TBD')}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Check-Out:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.checkOutDate || 'Open Stay')}${data.nights ? ` (${data.nights}N)` : ''}</td></tr>
          <tr style="border-top:1px solid #E6DED5;"><td style="padding:6px 0 3px;color:#735A38;">Total Estimated Tariff:</td><td style="padding:6px 0 3px;font-weight:bold;text-align:right;">${fmtInr(data.totalAmount)}</td></tr>
          <tr><td style="padding:3px 0;color:#047857;">Advance Paid:</td><td style="font-weight:bold;color:#047857;text-align:right;">${fmtInr(data.advanceAmount)}</td></tr>
          <tr><td style="padding:3px 0;color:#B45309;">Pending Balance:</td><td style="font-weight:bold;color:#B45309;text-align:right;">${fmtInr(data.pendingAmount)}</td></tr>
          ${data.cancellationReason ? `<tr><td style="padding:5px 0;color:#991B1B;">Reason:</td><td style="font-weight:bold;color:#991B1B;text-align:right;">${escHtml(data.cancellationReason)}</td></tr>` : ''}
        </table>
      </div>
      <p style="font-size:12.5px;color:#524336;">We look forward to hosting you at <strong>${escHtml(data.hotelName)}</strong>!</p>
    `,
    footerHtml: `${escHtml(data.hotelAddress || data.hotelName)}${data.hotelPhone ? ` • Front Desk: <strong>${escHtml(data.hotelPhone)}</strong>` : ''}`,
  });
  return { subject, text, html };
}

// 8. Guest Check-In Welcome & WiFi Access Email (To Guest)
export function getGuestCheckInWelcomeEmail(data: {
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
}): { subject: string; text: string; html: string } {
  const subject = `🔑 Welcome to ${data.hotelName} — Room ${data.roomNumber} Check-In & WiFi Details`;
  const text = `Dear ${data.guestName},\n\nWarm welcome to ${data.hotelName}!\nYou have been checked into Room ${data.roomNumber}${data.roomType ? ` (${data.roomType})` : ''}.\nCheck-In: ${data.checkInDate}${data.checkOutDate ? ` | Expected Check-Out: ${data.checkOutDate} (${data.checkOutTime || '11:00 AM'})` : ''}\n${data.wifiName ? `WiFi Network: ${data.wifiName}\nWiFi Password: ${data.wifiPassword || 'Ask Front Desk'}\n` : 'WiFi Password: Available at Reception / Room Directory\n'}Room Service & Front Desk: ${data.hotelPhone || data.roomServiceExt || 'Dial 0 / Reception'}\n\nHave a wonderful and comfortable stay!`;

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: 'Welcome Guest — Check-In Confirmed',
    bodyHtml: `
      <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:10px;padding:12px 16px;margin-bottom:18px;color:#065F46;font-weight:bold;font-size:13px;">
        🔑 Checked-In Successfully — Room ${escHtml(data.roomNumber)}
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Namaste ${escHtml(data.guestName)},</h2>
      <p>We are delighted to welcome you to <strong>${escHtml(data.hotelName)}</strong>! Here are your room &amp; in-house guest service details:</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:16px 0;">
        <table style="width:100%;font-size:13px;border-collapse:collapse;">
          <tr><td style="padding:5px 0;color:#735A38;">Your Room:</td><td style="font-weight:bold;text-align:right;">Room ${escHtml(data.roomNumber)}${data.roomType ? ` (${escHtml(data.roomType)})` : ''}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Check-In Date:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.checkInDate)}</td></tr>
          ${data.checkOutDate ? `<tr><td style="padding:5px 0;color:#735A38;">Check-Out:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.checkOutDate)} (${escHtml(data.checkOutTime || '11:00 AM')})</td></tr>` : ''}
          <tr><td style="padding:5px 0;color:#735A38;">WiFi Network:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.wifiName || `${data.hotelName} Guest WiFi`)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">WiFi Password:</td><td style="font-weight:bold;font-family:monospace;color:#B45309;text-align:right;">${escHtml(data.wifiPassword || 'Available at Front Desk')}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Room Service / Reception:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.roomServiceExt || data.hotelPhone || 'Dial 0 (Reception)')}</td></tr>
        </table>
      </div>
      <p style="font-size:13px;color:#524336;">Need extra towels, mineral water, laundry, or delicious in-room dining? Just reach out to Front Desk anytime. Wishing you a relaxing stay!</p>
    `,
    footerHtml: `${escHtml(data.hotelAddress || data.hotelName)}${data.hotelPhone ? ` • Reception: <strong>${escHtml(data.hotelPhone)}</strong>` : ''}`,
  });
  return { subject, text, html };
}

// 9. Guest Checkout Thank You & Review Request Email (To Guest)
export function getGuestCheckoutThankYouEmail(data: {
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
}): { subject: string; text: string; html: string } {
  const subject = `💛 Thank You for Staying at ${data.hotelName} — We’d Love Your Feedback!`;
  const text = `Dear ${data.guestName},\n\nThank you for choosing ${data.hotelName} (Room ${data.roomNumber}, ${data.checkInDate} to ${data.checkOutDate}).\n${data.invoiceNumber ? `Invoice Ref: ${data.invoiceNumber} | Total: ${fmtInr(data.totalAmount)}\n` : ''}We hope you had a memorable stay! Your feedback helps us serve you even better.${data.reviewUrl ? `\nShare a quick review: ${data.reviewUrl}` : ''}\n\nSafe travels & we look forward to welcoming you again soon!`;

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: 'Thank You & Safe Travels',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:19px;color:#1C140E;">Thank You, ${escHtml(data.guestName)}!</h2>
      <p>It was a pleasure hosting you at <strong>${escHtml(data.hotelName)}</strong>. We hope your stay in <strong>Room ${escHtml(data.roomNumber)}</strong> (${escHtml(data.checkInDate)} → ${escHtml(data.checkOutDate)}) was comfortable and memorable.</p>
      ${
        data.invoiceNumber
          ? `<div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:10px;padding:12px 16px;margin:16px 0;font-size:12.5px;">
              <strong>Stay Reference:</strong> Invoice <code style="font-family:monospace;">${escHtml(data.invoiceNumber)}</code>${data.totalAmount !== undefined ? ` • Total Bill: <strong>${fmtInr(data.totalAmount)}</strong>` : ''}
            </div>`
          : ''
      }
      <p style="color:#524336;">If you enjoyed our hospitality, we would truly appreciate a 30-second rating or review — it means the world to our team!</p>
      ${
        data.reviewUrl
          ? `<div style="text-align:center;margin:22px 0;">
              <a href="${escHtml(data.reviewUrl)}" style="background:#D4AF37;color:#1C140E;padding:12px 26px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:13.5px;display:inline-block;">
                ★★★★★ Share Your Experience
              </a>
            </div>`
          : ''
      }
      <p style="font-size:12.5px;color:#735A38;">Wishing you safe travels ahead. Hope to welcome you back soon!</p>
    `,
    footerHtml: `${escHtml(data.hotelAddress || data.hotelName)}${data.hotelPhone ? ` • Phone: <strong>${escHtml(data.hotelPhone)}</strong>` : ''}`,
  });
  return { subject, text, html };
}

// 10. New Staff Login Credentials Email (To New Staff Member)
export function getStaffLoginCredentialsEmail(data: {
  hotelName: string;
  staffName: string;
  role: string;
  department?: string;
  shift?: string;
  joiningDate?: string;
  loginUrl?: string;
  username: string;
  password: string;
}): { subject: string; text: string; html: string } {
  const portalUrl = data.loginUrl || 'https://directstay.online/admin';
  const subject = `👤 Welcome to ${data.hotelName} Team — Your PMS Staff Login Credentials`;
  const text = `Hello ${data.staffName},\n\nWelcome to ${data.hotelName}! Your Hotel PMS Staff account has been created.\n\nRole: ${data.role}${data.department ? ` (${data.department})` : ''}\nShift: ${data.shift || 'Assigned by Manager'}\nPortal URL: ${portalUrl}\nUsername: ${data.username}\nPassword: ${data.password}\n\nPlease keep your login details confidential.`;

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: 'Staff Onboarding & Portal Access',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Welcome aboard, ${escHtml(data.staffName)}!</h2>
      <p>Your staff portal access for <strong>${escHtml(data.hotelName)}</strong> on DirectStay PMS is now active.</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:18px 0;">
        <table style="width:100%;font-size:13px;border-collapse:collapse;">
          <tr><td style="padding:5px 0;color:#735A38;">Role / Department:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.role)}${data.department ? ` (${escHtml(data.department)})` : ''}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Assigned Shift:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.shift || 'Morning Shift')}</td></tr>
          ${data.joiningDate ? `<tr><td style="padding:5px 0;color:#735A38;">Joining Date:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.joiningDate)}</td></tr>` : ''}
          <tr><td style="padding:5px 0;color:#735A38;">Username:</td><td style="font-weight:bold;font-family:monospace;text-align:right;">${escHtml(data.username)}</td></tr>
          <tr><td style="padding:5px 0;color:#735A38;">Password:</td><td style="font-weight:bold;font-family:monospace;color:#B45309;text-align:right;">${escHtml(data.password)}</td></tr>
        </table>
      </div>
      <div style="text-align:center;margin:20px 0;">
        <a href="${escHtml(portalUrl)}" style="background:#1C140E;color:#D4AF37;padding:12px 26px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:13.5px;display:inline-block;">
          Open Staff PMS Portal →
        </a>
      </div>
    `,
  });
  return { subject, text, html };
}

// 11. Monthly Salary Payslip Email (To Staff Member)
export function getStaffSalaryPayslipEmail(data: {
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
}): { subject: string; text: string; html: string } {
  const subject = `💵 Monthly Salary Payslip (${data.month}) — ${data.hotelName}`;
  const text = `Dear ${data.staffName},\n\nYour salary for ${data.month} has been disbursed by ${data.hotelName}.\n\nRole: ${data.role}\n${data.baseSalary !== undefined ? `Base Pay: ${fmtInr(data.baseSalary)}\n` : ''}${Number(data.allowances || 0) > 0 ? `Bonus / Allowances: +${fmtInr(data.allowances)}\n` : ''}${Number(data.deductions || 0) > 0 ? `Deductions: -${fmtInr(data.deductions)}\n` : ''}Net Salary Paid: ${fmtInr(data.netAmount)}\nPayment Mode: ${data.paymentMethod}\nPaid On: ${data.paidDate || new Date().toISOString().slice(0, 10)}\n\nThank you for your hard work!`;

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: `Official Salary Payslip — ${data.month}`,
    bodyHtml: `
      <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:10px;padding:11px 15px;margin-bottom:16px;color:#065F46;font-weight:bold;font-size:13px;">
        ✓ Salary Disbursed for ${escHtml(data.month)}
      </div>
      <p style="margin-top:0;">Dear <strong>${escHtml(data.staffName)}</strong> (${escHtml(data.role)}),</p>
      <p style="color:#524336;">Your monthly salary has been processed. Below is your payslip summary:</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:16px 0;">
        <table style="width:100%;font-size:13px;border-collapse:collapse;">
          <tr><td style="padding:4px 0;color:#735A38;">Pay Period:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.month)}</td></tr>
          ${data.baseSalary !== undefined ? `<tr><td style="padding:4px 0;color:#735A38;">Base Salary:</td><td style="font-weight:bold;text-align:right;">${fmtInr(data.baseSalary)}</td></tr>` : ''}
          ${Number(data.allowances || 0) > 0 ? `<tr><td style="padding:4px 0;color:#047857;">Allowances / Bonus:</td><td style="font-weight:bold;color:#047857;text-align:right;">+${fmtInr(data.allowances)}</td></tr>` : ''}
          ${Number(data.deductions || 0) > 0 ? `<tr><td style="padding:4px 0;color:#B91C1C;">Deductions / Advances:</td><td style="font-weight:bold;color:#B91C1C;text-align:right;">-${fmtInr(data.deductions)}</td></tr>` : ''}
          <tr style="border-top:1px solid #D6C9B8;"><td style="padding:8px 0 4px;font-weight:bold;font-size:14px;">Net Salary Paid:</td><td style="padding:8px 0 4px;font-weight:bold;font-size:15px;color:#047857;text-align:right;">${fmtInr(data.netAmount)}</td></tr>
          <tr><td style="padding:3px 0;color:#735A38;">Payment Mode:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.paymentMethod)}</td></tr>
          <tr><td style="padding:3px 0;color:#735A38;">Date:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.paidDate || new Date().toISOString().slice(0, 10))}</td></tr>
        </table>
      </div>
    `,
  });
  return { subject, text, html };
}

// 12. Daily Night Audit / Shift Closing Summary Email (To Hotel Owner / GM)
export function getDailyNightAuditSummaryEmail(data: {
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
}): { subject: string; text: string; html: string } {
  const isBalanced = Number(data.discrepancy || 0) === 0;
  const subject = `📊 Daily Night Audit & Shift Closing (${data.date}) — ${data.hotelName}`;
  const text = `Daily Shift / Night Audit Summary for ${data.hotelName} (${data.date}):\nClosed By: ${data.closedBy}\nStatus: ${data.status}\n${data.occupancyPct !== undefined ? `Occupancy: ${data.occupancyPct}% (${data.occupiedRooms || 0}/${data.totalRooms || 0} rooms)\n` : ''}Opening Cash: ${fmtInr(data.openingCash)}\nRoom Cash In: ${fmtInr(data.roomCashIn)}\nPOS Cash In: ${fmtInr(data.posCashIn)}\nCash Expenses Out: ${fmtInr(data.cashExpensesOut)}\nExpected Closing Cash: ${fmtInr(data.expectedClosing)}\nPhysical Cash Counted: ${fmtInr(data.physicalCounted)}\nCash Variance: ${fmtInr(data.discrepancy)}\n${data.upiCollected !== undefined ? `UPI / Online: ${fmtInr(data.upiCollected)}\n` : ''}${data.cardCollected !== undefined ? `Card Swipe: ${fmtInr(data.cardCollected)}\n` : ''}${data.pendingDues !== undefined ? `Open Folio Pending Dues: ${fmtInr(data.pendingDues)}\n` : ''}`;

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: `Daily Night Audit & Shift Closing — ${data.date}`,
    bodyHtml: `
      <div style="background:${isBalanced ? '#ECFDF5' : '#FEF3C7'};border:1px solid ${isBalanced ? '#A7F3D0' : '#F59E0B'};border-radius:10px;padding:11px 15px;margin-bottom:16px;color:${isBalanced ? '#065F46' : '#92400E'};font-weight:bold;font-size:13px;">
        ${isBalanced ? '✓ Shift Cash Balanced' : `⚠️ Cash Discrepancy Logged (${fmtInr(data.discrepancy)})`} — Closed by ${escHtml(data.closedBy)}
      </div>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:14px 0;">
        <table style="width:100%;font-size:12.5px;border-collapse:collapse;">
          ${data.occupancyPct !== undefined ? `<tr><td style="padding:5px 0;color:#735A38;">Occupancy:</td><td style="font-weight:bold;text-align:right;">${data.occupancyPct}% (${data.occupiedRooms || 0}/${data.totalRooms || 0} Rooms)</td></tr>` : ''}
          <tr><td style="padding:5px 0;color:#735A38;">Opening Cash Float:</td><td style="font-weight:bold;text-align:right;">${fmtInr(data.openingCash)}</td></tr>
          <tr><td style="padding:5px 0;color:#047857;">Room Cash Collected:</td><td style="font-weight:bold;color:#047857;text-align:right;">+${fmtInr(data.roomCashIn)}</td></tr>
          <tr><td style="padding:5px 0;color:#047857;">POS / Food Cash Collected:</td><td style="font-weight:bold;color:#047857;text-align:right;">+${fmtInr(data.posCashIn)}</td></tr>
          <tr><td style="padding:5px 0;color:#B91C1C;">Cash Expenses / Outflows:</td><td style="font-weight:bold;color:#B91C1C;text-align:right;">-${fmtInr(data.cashExpensesOut)}</td></tr>
          <tr style="border-top:1px solid #D6C9B8;"><td style="padding:7px 0 4px;font-weight:bold;">Expected Closing Cash:</td><td style="padding:7px 0 4px;font-weight:bold;text-align:right;">${fmtInr(data.expectedClosing)}</td></tr>
          <tr><td style="padding:4px 0;font-weight:bold;">Physical Cash Counted:</td><td style="font-weight:bold;color:#1C140E;text-align:right;">${fmtInr(data.physicalCounted)}</td></tr>
          <tr><td style="padding:4px 0;font-weight:bold;color:${isBalanced ? '#047857' : '#B91C1C'};">Variance / Discrepancy:</td><td style="font-weight:bold;color:${isBalanced ? '#047857' : '#B91C1C'};text-align:right;">${fmtInr(data.discrepancy)}</td></tr>
          ${Number(data.upiCollected || 0) > 0 ? `<tr><td style="padding:5px 0;color:#735A38;">UPI / Online Collections:</td><td style="font-weight:bold;text-align:right;">${fmtInr(data.upiCollected)}</td></tr>` : ''}
          ${Number(data.cardCollected || 0) > 0 ? `<tr><td style="padding:5px 0;color:#735A38;">Card Collections:</td><td style="font-weight:bold;text-align:right;">${fmtInr(data.cardCollected)}</td></tr>` : ''}
          ${Number(data.pendingDues || 0) > 0 ? `<tr><td style="padding:5px 0;color:#B45309;">Pending Guest Folio Dues:</td><td style="font-weight:bold;color:#B45309;text-align:right;">${fmtInr(data.pendingDues)}</td></tr>` : ''}
        </table>
      </div>
    `,
  });
  return { subject, text, html };
}

// 13. SaaS Renewal Payment Receipt & Tax Invoice Email (To Hotel Owner)
export function getSaaSRenewalReceiptEmail(data: {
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
}): { subject: string; text: string; html: string } {
  const subject = `🧾 DirectStay SaaS Renewal Receipt ${data.invoiceNumber} — ${data.hotelName}`;
  const text = `Dear ${data.ownerName},\n\nThank you! Your DirectStay PMS subscription renewal payment for "${data.hotelName}" has been approved.\n\nReceipt / Invoice #: ${data.invoiceNumber}\nPlan: ${data.packageName}\nValidity: ${data.validFrom} to ${data.validUntil}\nBase Plan Amount: ${fmtInr(data.baseAmount)}\nCGST: ${fmtInr(data.cgstAmount)} | SGST: ${fmtInr(data.sgstAmount)}\nTotal Paid: ${fmtInr(data.totalAmount)}\nPayment Mode: ${data.paymentMethod} (Ref: ${data.transactionReference})\n\nYour property portal is active without interruption.`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Official SaaS Subscription Payment Receipt',
    bodyHtml: `
      <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:10px;padding:12px 16px;margin-bottom:18px;color:#065F46;font-weight:bold;font-size:13px;">
        ✓ Subscription Renewed &amp; Verified — Active till ${escHtml(data.validUntil)}
      </div>
      <p style="margin-top:0;">Dear <strong>${escHtml(data.ownerName)}</strong>,</p>
      <p style="color:#524336;">Thank you for renewing <strong>${escHtml(data.hotelName)}</strong> on DirectStay Cloud PMS. Below is your official payment receipt:</p>
      <div style="background:#FAF7F2;border:1px solid #E6DED5;border-radius:12px;padding:16px;margin:16px 0;">
        <table style="width:100%;font-size:12.5px;border-collapse:collapse;">
          <tr><td style="padding:4px 0;color:#735A38;">Invoice Number:</td><td style="font-weight:bold;font-family:monospace;text-align:right;">${escHtml(data.invoiceNumber)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Subscription Plan:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.packageName)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Validity Period:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.validFrom)} → ${escHtml(data.validUntil)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">Base Amount:</td><td style="font-weight:bold;text-align:right;">${fmtInr(data.baseAmount)}</td></tr>
          <tr><td style="padding:4px 0;color:#735A38;">CGST + SGST:</td><td style="font-weight:bold;text-align:right;">${fmtInr(Number(data.cgstAmount || 0) + Number(data.sgstAmount || 0))}</td></tr>
          <tr style="border-top:1px solid #D6C9B8;"><td style="padding:8px 0 4px;font-weight:bold;font-size:14px;">Total Paid:</td><td style="padding:8px 0 4px;font-weight:bold;font-size:15px;color:#047857;text-align:right;">${fmtInr(data.totalAmount)}</td></tr>
          <tr><td style="padding:3px 0;color:#735A38;">Payment Mode:</td><td style="font-weight:bold;text-align:right;">${escHtml(data.paymentMethod)}</td></tr>
          <tr><td style="padding:3px 0;color:#735A38;">Reference / UTR:</td><td style="font-weight:bold;font-family:monospace;text-align:right;">${escHtml(data.transactionReference)}</td></tr>
        </table>
      </div>
    `,
  });
  return { subject, text, html };
}

// 14. Password Reset 6-Digit Email OTP (Web Login + Mobile Admin App)
export function getPasswordResetOtpEmail(data: {
  displayName: string;
  username: string;
  otp: string;
  expiresInMinutes?: number;
  portalLabel?: string;
}): { subject: string; text: string; html: string } {
  const mins = data.expiresInMinutes || 10;
  const subject = `🔐 Your DirectStay PMS Password Reset OTP: ${data.otp}`;
  const text = `Hello ${data.displayName},\n\nWe received a request to reset the password for your DirectStay PMS account (${data.username}).\n\nYour 6-Digit Verification OTP: ${data.otp}\nValid for: ${mins} minutes\n\nIf you did not request a password reset, please ignore this email — your account remains secure.`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Secure Password Recovery',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:18px;color:#1C140E;">Hello ${escHtml(data.displayName)},</h2>
      <p>We received a request to reset the login password for your DirectStay account (<strong>${escHtml(data.username)}</strong>${data.portalLabel ? ` — ${escHtml(data.portalLabel)}` : ''}).</p>
      <div style="background:#FAF7F2;border:2px dashed #C49A3A;border-radius:14px;padding:20px;margin:20px 0;text-align:center;">
        <div style="font-size:11px;color:#735A38;text-transform:uppercase;letter-spacing:1.2px;margin-bottom:8px;">One-Time Verification Code</div>
        <div style="font-size:34px;font-weight:900;letter-spacing:10px;font-family:monospace;color:#1C140E;">${escHtml(data.otp)}</div>
        <div style="font-size:11.5px;color:#92400E;margin-top:8px;font-weight:bold;">Valid for ${mins} minutes • Do not share with anyone</div>
      </div>
      <p style="font-size:12.5px;color:#524336;">Enter this 6-digit code in the DirectStay Web Portal or Admin Mobile App to set your new password. If you didn’t request this, you can safely ignore this email.</p>
    `,
  });
  return { subject, text, html };
}
