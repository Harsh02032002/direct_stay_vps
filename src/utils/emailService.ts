/**
 * DirectStay Luxury Cloud PMS — Enterprise Email Notification Engine
 * Hostinger SMTP Transport & All 14 Automated HTML Email Templates
 *
 * Calm, Light, Boutique-Luxury Hospitality Design:
 *  - Soft Alabaster Mist canvas (#F4F6F9) + pure Crisp Paper card (#FFFFFF)
 *  - Light Ivory-Pearl header with refined Warm Champagne hairline accent (#C6A15B)
 *  - Calm Coastal Slate CTAs (#2C5263) & Soft Champagne highlights (#B99142)
 *  - Balanced pastel status badges, breathable mobile-responsive spacing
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

interface EmailDetailRow {
  label: string;
  value: string;
  labelColor?: string;
  valueColor?: string;
  mono?: boolean;
  boldLabel?: boolean;
  topBorder?: boolean;
  large?: boolean;
  small?: boolean;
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

function renderSummaryTable(rows: EmailDetailRow[]): string {
  const trHtml = rows
    .map((row, idx) => {
      const labelColor = row.labelColor || '#64748B';
      const valueColor = row.valueColor || '#1E293B';
      const topBorderStyle = row.topBorder
        ? 'border-top:1px solid #CBD5E1;'
        : idx > 0
        ? 'border-top:1px solid #EEF2F6;'
        : '';
      const padTop = row.topBorder ? '11px' : '8px';
      const padBottom = '8px';
      const labelFontSize = row.large ? '14px' : row.small ? '12px' : '13px';
      const valFontSize = row.large ? '15.5px' : row.small ? '12px' : '13.5px';
      const labelWeight = row.boldLabel || row.large ? 'font-weight:600;' : 'font-weight:500;';
      const monoFont = row.mono ? 'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;' : '';
      return `
        <tr style="${topBorderStyle}">
          <td class="ds-kv-label" style="width:44%;vertical-align:top;padding:${padTop} 10px ${padBottom} 0;color:${labelColor};font-size:${labelFontSize};${labelWeight}text-align:left;line-height:1.45;word-break:break-word;overflow-wrap:break-word;">${escHtml(row.label)}</td>
          <td class="ds-kv-val" style="width:56%;vertical-align:top;padding:${padTop} 0 ${padBottom} 10px;color:${valueColor};font-size:${valFontSize};font-weight:600;${monoFont}text-align:right;line-height:1.45;word-break:break-word;overflow-wrap:anywhere;">${escHtml(row.value)}</td>
        </tr>`;
    })
    .join('');

  return `
    <table role="presentation" class="ds-kv-table" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;table-layout:fixed;border-collapse:collapse;font-size:13px;">
      <tbody>${trHtml}</tbody>
    </table>`;
}

function wrapEmailShell(params: {
  brandTitle: string;
  brandSubtitle: string;
  bodyHtml: string;
  footerHtml?: string;
}): string {
  const footer =
    params.footerHtml ||
    `DirectStay Cloud Support: <a href="mailto:${SUPPORT_EMAIL}" style="color:#2C5263;text-decoration:none;font-weight:600;word-break:break-word;">${SUPPORT_EMAIL}</a> &nbsp;•&nbsp; WhatsApp Desk: <strong style="color:#334155;white-space:nowrap;">${SUPPORT_WHATSAPP}</strong>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="x-apple-disable-message-reformatting" />
  <meta name="color-scheme" content="light" />
  <meta name="supported-color-schemes" content="light" />
  <style type="text/css">
    body, table, td, p, a, div {
      -webkit-text-size-adjust: 100%;
      -ms-text-size-adjust: 100%;
      box-sizing: border-box;
    }
    table, td {
      mso-table-lspace: 0pt;
      mso-table-rspace: 0pt;
    }
    @media only screen and (max-width: 600px) {
      .ds-outer-pad { padding: 12px 8px !important; }
      .ds-card { width: 100% !important; max-width: 100% !important; border-radius: 14px !important; }
      .ds-header { padding: 20px 16px !important; }
      .ds-header h1 { font-size: 20px !important; }
      .ds-body { padding: 20px 16px !important; font-size: 14px !important; }
      .ds-box { padding: 14px !important; border-radius: 10px !important; }
      .ds-footer { padding: 14px 16px !important; }
      .ds-kv-table, .ds-kv-table tbody, .ds-kv-table tr {
        display: block !important;
        width: 100% !important;
      }
      .ds-kv-table tr {
        padding: 8px 0 !important;
        border-top: 1px solid #EEF2F6 !important;
      }
      .ds-kv-table tr:first-child {
        border-top: none !important;
        padding-top: 2px !important;
      }
      .ds-kv-label {
        display: block !important;
        width: 100% !important;
        padding: 0 0 2px 0 !important;
        font-size: 11px !important;
        text-align: left !important;
        text-transform: uppercase !important;
        letter-spacing: 0.4px !important;
      }
      .ds-kv-val {
        display: block !important;
        width: 100% !important;
        padding: 0 !important;
        font-size: 14px !important;
        text-align: left !important;
        word-break: break-word !important;
        overflow-wrap: anywhere !important;
      }
      .ds-split-cell {
        display: block !important;
        width: 100% !important;
        text-align: left !important;
        padding: 3px 0 !important;
      }
      .ds-cta {
        display: block !important;
        width: 100% !important;
        text-align: center !important;
        padding: 13px 16px !important;
      }
      .ds-otp {
        font-size: 26px !important;
        letter-spacing: 6px !important;
      }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#F4F6F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#334155;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;background-color:#F4F6F9;">
    <tr>
      <td class="ds-outer-pad" align="center" style="padding:26px 12px;">
        <table role="presentation" class="ds-card" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-top:3px solid #C6A15B;border-radius:16px;border-collapse:separate;box-shadow:0 4px 20px rgba(15,23,42,0.04);">
          <tr>
            <td class="ds-header" style="background:#FAFBFD;background-image:linear-gradient(180deg,#FFFFFF 0%,#F5F7FA 100%);padding:26px 24px 22px;text-align:center;border-bottom:1px solid #EAEFF5;border-radius:13px 13px 0 0;">
              <div style="display:inline-block;background:#F9F5EB;border:1px solid #E8DCC0;color:#8E6B29;font-size:10px;font-weight:700;letter-spacing:1.3px;text-transform:uppercase;padding:4px 12px;border-radius:999px;margin-bottom:10px;line-height:1.3;">${escHtml(params.brandSubtitle)}</div>
              <h1 style="color:#1E293B;margin:0;font-size:23px;font-family:Georgia,'Times New Roman',serif;font-weight:600;line-height:1.25;letter-spacing:-0.2px;word-break:break-word;">${escHtml(params.brandTitle)}</h1>
            </td>
          </tr>
          <tr>
            <td class="ds-body" style="padding:26px 26px 22px;color:#334155;line-height:1.65;font-size:14px;word-break:break-word;overflow-wrap:break-word;">
              ${params.bodyHtml}
            </td>
          </tr>
          <tr>
            <td class="ds-footer" style="background:#FAFBFD;padding:16px 24px;border-top:1px solid #EAEFF5;border-radius:0 0 15px 15px;font-size:12px;color:#64748B;text-align:center;line-height:1.6;word-break:break-word;">
              <div>${footer}</div>
              <div style="margin-top:4px;font-size:11px;color:#94A3B8;">DirectStay. Cloud Hospitality Suite</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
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
  const subject = `New Hotel Onboarding Request — ${hotel.name} (${hotel.city || 'India'})`;
  const text = `New hotel registration received on DirectStay PMS:\n\nHotel: ${hotel.name}\nOwner/GM: ${hotel.ownerName}\nPhone: ${hotel.phone}\nEmail: ${hotel.email}\nCity: ${hotel.city || 'India'}\nRooms: ${hotel.roomsCount || 10}\nPlan: ${hotel.planName || 'Trial'}\n\nApprove in SuperAdmin Hub: ${portalUrl}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'SuperAdmin Onboarding Alert',
    bodyHtml: `
      <div style="background:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;padding:12px 15px;margin-bottom:18px;color:#92400E;font-weight:600;font-size:13px;line-height:1.45;">
        Action Required: New hotel property application is awaiting verification.
      </div>
      <p style="margin-top:0;color:#475569;">A new hospitality property has submitted an onboarding application on DirectStay Cloud PMS:</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        ${renderSummaryTable([
          { label: 'Hotel Name', value: hotel.name },
          { label: 'Owner / GM', value: hotel.ownerName },
          { label: 'Phone', value: hotel.phone },
          { label: 'Email', value: hotel.email },
          { label: 'City / Location', value: hotel.city || 'India' },
          { label: 'Rooms Count', value: String(hotel.roomsCount || 10) },
          { label: 'Selected Plan', value: hotel.planName || 'Trial', valueColor: '#15803D' },
        ])}
      </div>
      <div style="text-align:center;margin:22px 0 8px;">
        <a class="ds-cta" href="${escHtml(portalUrl)}" style="background:#2C5263;background-image:linear-gradient(135deg,#346377 0%,#264857 100%);color:#FFFFFF;padding:12px 26px;border-radius:9px;text-decoration:none;font-weight:600;font-size:13.5px;display:inline-block;letter-spacing:0.2px;">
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
  const subject = `Welcome to DirectStay PMS — Onboarding Received (${hotel.name})`;
  const text = `Hello ${hotel.ownerName},\n\nThank you for onboarding ${hotel.name} with DirectStay Luxury Cloud PMS.\nYour property profile is currently being initialized by our onboarding desk.\nWe will notify you as soon as your hotel management dashboard is approved and active.\n\nSupport: ${SUPPORT_EMAIL} | WhatsApp: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Cloud Hospitality Partner Onboarding',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Dear ${escHtml(hotel.ownerName)},</h2>
      <p style="color:#475569;">Thank you for partnering with DirectStay. Your property onboarding details for <strong style="color:#1E293B;">${escHtml(hotel.name)}</strong> have been received safely.</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:18px 0;">
        <div style="margin:0 0 10px 0;font-size:11px;color:#8E6B29;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;">Property Summary</div>
        ${renderSummaryTable([
          { label: 'Hotel Name', value: hotel.name },
          { label: 'Owner / GM', value: hotel.ownerName },
          { label: 'Registered Phone', value: hotel.phone },
          { label: 'Registered Email', value: hotel.email },
          { label: 'Location', value: hotel.city || 'India' },
          { label: 'Room Inventory', value: `${String(hotel.roomsCount || 10)} Rooms` },
          { label: 'Application Status', value: 'Pending Verification', valueColor: '#B45309' },
        ])}
      </div>
      <p style="font-size:13.5px;color:#475569;margin-bottom:4px;">Our onboarding specialists are configuring your workspace. You will receive your portal credentials shortly once activation is complete.</p>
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
  const subject = `Your DirectStay PMS Portal is Live — ${hotel.name}`;
  const text = `Hello ${hotel.ownerName},\n\nYour hotel property profile for "${hotel.name}" has been approved and activated!\n\nAdmin Portal URL: ${hotel.loginUrl}\nUsername: ${hotel.username}\nPassword: ${passLine}\nActive Plan: ${hotel.planName || 'DirectStay SaaS Plan'}\n\nSupport: ${SUPPORT_EMAIL} | WhatsApp: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Property Workspace Activated',
    bodyHtml: `
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:10px;padding:12px 15px;margin-bottom:18px;color:#166534;font-size:13px;font-weight:600;">
        ✓ &nbsp;Property Profile Verified &amp; Cloud PMS Active
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Welcome to DirectStay, ${escHtml(hotel.ownerName)}!</h2>
      <p style="color:#475569;">We are pleased to share that <strong style="color:#1E293B;">${escHtml(hotel.name)}</strong> is now active. Your Front Desk, GST Billing, POS, Housekeeping, and Financial Analytics modules are ready to use.</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:18px 0;">
        <div style="margin:0 0 10px 0;font-size:11px;color:#8E6B29;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;">Admin Portal Credentials</div>
        <p style="margin:7px 0;font-size:13.5px;color:#475569;word-break:break-word;overflow-wrap:anywhere;">
          <strong style="color:#1E293B;">Portal URL:</strong> &nbsp;<a href="${escHtml(hotel.loginUrl)}" style="color:#2C5263;font-weight:600;word-break:break-all;">${escHtml(hotel.loginUrl)}</a>
        </p>
        <p style="margin:7px 0;font-size:13.5px;color:#475569;word-break:break-word;overflow-wrap:anywhere;">
          <strong style="color:#1E293B;">Username:</strong> &nbsp;<code style="background:#EEF2F6;border:1px solid #DCE3EC;padding:3px 8px;border-radius:6px;font-weight:600;color:#0F172A;word-break:break-all;">${escHtml(hotel.username)}</code>
        </p>
        <p style="margin:7px 0;font-size:13.5px;color:#475569;word-break:break-word;overflow-wrap:anywhere;">
          <strong style="color:#1E293B;">Passcode:</strong> &nbsp;<code style="background:#FFFBEB;border:1px solid #FDE68A;padding:3px 8px;border-radius:6px;font-weight:600;color:#92400E;word-break:break-all;">${escHtml(passLine)}</code>
        </p>
        <p style="margin:7px 0 0;font-size:13.5px;color:#475569;">
          <strong style="color:#1E293B;">Active Plan:</strong> &nbsp;<span style="font-weight:600;color:#15803D;">${escHtml(hotel.planName || 'DirectStay SaaS Plan')}</span>
        </p>
      </div>
      <div style="text-align:center;margin:22px 0 6px;">
        <a class="ds-cta" href="${escHtml(hotel.loginUrl)}" style="background:#2C5263;background-image:linear-gradient(135deg,#346377 0%,#264857 100%);color:#FFFFFF;padding:12px 28px;border-radius:9px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;letter-spacing:0.2px;">
          Open Hotel PMS Dashboard →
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
  const subject = `Renewal Reminder: Free Trial for ${hotel.name} Ends in ${days} Day(s)`;
  const text = `Hello ${hotel.ownerName},\n\nYour free trial for "${hotel.name}" on DirectStay PMS will expire in ${days} day(s).\nTo maintain uninterrupted reservation sync, GST billing, and check-in operations, please renew your plan.\n\nRenew Now: ${hotel.renewalUrl}\nWhatsApp Support: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Subscription Renewal Notice',
    bodyHtml: `
      <div style="background:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;padding:12px 15px;margin-bottom:18px;color:#92400E;font-size:13px;font-weight:600;">
        Subscription Reminder: Your trial concludes in ${days} day(s).
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Dear ${escHtml(hotel.ownerName)},</h2>
      <p style="color:#475569;">Your complimentary trial for <strong style="color:#1E293B;">${escHtml(hotel.name)}</strong> is ending in <strong style="color:#1E293B;">${days} day(s)</strong>. All guest folios, bookings, GST invoices, and financial ledgers remain safely preserved.</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        <div style="margin:0 0 8px 0;font-size:11px;color:#8E6B29;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;">Available Annual Plans</div>
        <ul style="margin:0;padding-left:18px;font-size:13.5px;color:#475569;line-height:1.75;">
          <li><strong style="color:#1E293B;">Full PMS:</strong> ₹5,999/yr — Unlimited Rooms &amp; GST Billing</li>
          <li><strong style="color:#1E293B;">PMS + Channel Starter:</strong> ₹12,999/yr — Full PMS + OTA Sync</li>
          <li><strong style="color:#1E293B;">Growth Suite:</strong> ₹14,999/yr — Full PMS + Complete OTA Suite</li>
        </ul>
      </div>
      <div style="text-align:center;margin:22px 0 6px;">
        <a class="ds-cta" href="${escHtml(hotel.renewalUrl)}" style="background:#B99142;background-image:linear-gradient(135deg,#C6A15B 0%,#A98236 100%);color:#FFFFFF;padding:12px 28px;border-radius:9px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;">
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
  const subject = `DirectStay PMS Subscription Ended — Renewal Required (${hotel.name})`;
  const text = `Hello ${hotel.ownerName},\n\nThe PMS subscription for "${hotel.name}" has expired.\nYour guest records, invoices, and room registry are 100% safely archived. Renew via UPI/Card/Bank to instantly reactivate.\n\nRenew: ${hotel.renewalUrl}\nWhatsApp Support: ${SUPPORT_WHATSAPP}`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Subscription Status Notice',
    bodyHtml: `
      <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:12px 15px;margin-bottom:18px;color:#991B1B;font-size:13px;font-weight:600;">
        Membership Expired — Instant Reactivation Available
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Dear ${escHtml(hotel.ownerName)},</h2>
      <p style="color:#475569;">The subscription period for <strong style="color:#1E293B;">${escHtml(hotel.name)}</strong> has ended. All historical bookings, invoices, and guest folios remain completely safe in cloud storage.</p>
      <p style="color:#475569;">Complete your renewal below to restore immediate desk access for your team:</p>
      <div style="text-align:center;margin:22px 0 6px;">
        <a class="ds-cta" href="${escHtml(hotel.renewalUrl)}" style="background:#2C5263;background-image:linear-gradient(135deg,#346377 0%,#264857 100%);color:#FFFFFF;padding:12px 28px;border-radius:9px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block;">
          Reactivate via UPI / Card / Bank →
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

  const subject = `${docLabel} ${invoice.invoiceNumber} — ${invoice.hotelName}`;
  const text = `Hello ${invoice.guestName},\n\nThank you for staying at ${invoice.hotelName}.\nYour ${docLabel} ${invoice.invoiceNumber} for Room ${invoice.roomNumber} has been generated.\nStay Dates: ${invoice.checkInDate} to ${invoice.checkOutDate}\nRoom & Stay Charges: ${fmtInr(invoice.tariffAmount)}${Number(invoice.foodCharges || 0) > 0 ? `\nFood & Beverage: ${fmtInr(invoice.foodCharges)}` : ''}${Number(invoice.otherCharges || 0) > 0 ? `\nOther Services: ${fmtInr(invoice.otherCharges)}` : ''}${Number(invoice.discount || 0) > 0 ? `\nDiscount: -${fmtInr(invoice.discount)}` : ''}${!isNoGst ? `\nCGST: ${fmtInr(invoice.cgst)} | SGST: ${fmtInr(invoice.sgst)}` : '\nTax: ₹0.00 (Bill of Supply)'}\nGrand Total: ${fmtInr(invoice.totalAmount)}\nAmount Paid: ${fmtInr(paidAmt)}${dueAmt > 0 ? `\nBalance Due: ${fmtInr(dueAmt)}` : '\nStatus: Paid in Full'}\nPayment Mode: ${invoice.paymentMode}\n\nWe look forward to welcoming you again!`;

  const rows: EmailDetailRow[] = [
    { label: 'Allocated Room(s)', value: `Room ${invoice.roomNumber}` },
    { label: 'Stay Period', value: `${invoice.checkInDate} → ${invoice.checkOutDate}` },
  ];
  if (Number(invoice.tariffAmount || 0) > 0) {
    rows.push({ label: 'Room & Stay Charges', value: fmtInr(invoice.tariffAmount) });
  }
  if (Number(invoice.foodCharges || 0) > 0) {
    rows.push({ label: 'Food & Restaurant (Pre-Tax)', value: fmtInr(invoice.foodCharges) });
  }
  if (Number(invoice.otherCharges || 0) > 0) {
    rows.push({ label: 'Other Guest Services', value: fmtInr(invoice.otherCharges) });
  }
  if (Number(invoice.discount || 0) > 0) {
    rows.push({
      label: 'Less Discount',
      value: `-${fmtInr(invoice.discount)}`,
      labelColor: '#15803D',
      valueColor: '#15803D',
    });
  }
  if (!isNoGst) {
    rows.push({ label: 'CGST', value: fmtInr(invoice.cgst) });
    rows.push({ label: 'SGST', value: fmtInr(invoice.sgst) });
  } else {
    rows.push({ label: 'Tax (0% Bill of Supply)', value: '₹0.00' });
  }
  rows.push({
    label: 'Grand Total',
    value: fmtInr(invoice.totalAmount),
    labelColor: '#0F172A',
    valueColor: '#0F172A',
    boldLabel: true,
    large: true,
    topBorder: true,
  });
  rows.push({
    label: 'Amount Paid',
    value: fmtInr(paidAmt),
    labelColor: '#15803D',
    valueColor: '#15803D',
    boldLabel: true,
  });
  if (dueAmt > 0) {
    rows.push({
      label: 'Balance Due',
      value: fmtInr(dueAmt),
      labelColor: '#B91C1C',
      valueColor: '#B91C1C',
      boldLabel: true,
    });
  }
  rows.push({ label: 'Payment Mode', value: invoice.paymentMode, small: true });

  const html = wrapEmailShell({
    brandTitle: invoice.hotelName,
    brandSubtitle: docLabel,
    bodyHtml: `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;table-layout:fixed;background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:12px 15px;margin-bottom:18px;border-collapse:separate;">
        <tr>
          <td class="ds-split-cell" style="width:55%;vertical-align:top;word-break:break-word;">
            <div style="font-size:10.5px;color:#64748B;text-transform:uppercase;letter-spacing:0.6px;font-weight:600;">Invoice Number</div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin-top:2px;word-break:break-all;">${escHtml(invoice.invoiceNumber)}</div>
          </td>
          <td class="ds-split-cell" style="width:45%;vertical-align:top;text-align:right;word-break:break-word;">
            ${
              invoice.hotelGstin && !isNoGst
                ? `<div style="font-size:10.5px;color:#64748B;text-transform:uppercase;letter-spacing:0.6px;font-weight:600;">Hotel GSTIN</div><div style="font-size:12.5px;font-weight:700;color:#1E293B;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin-top:2px;word-break:break-all;">${escHtml(invoice.hotelGstin)}</div>`
                : `<div style="font-size:11px;font-weight:600;color:#8E6B29;margin-top:4px;">${isNoGst ? 'Non-GST Bill of Supply' : ''}</div>`
            }
          </td>
        </tr>
      </table>
      <p style="margin:0 0 6px;font-size:15px;color:#1E293B;">Dear <strong>${escHtml(invoice.guestName)}</strong>,</p>
      <p style="margin:0 0 16px;font-size:13.5px;color:#475569;">Thank you for choosing <strong style="color:#1E293B;">${escHtml(invoice.hotelName)}</strong>. Please find your official stay invoice summary below:</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin-bottom:8px;">
        ${renderSummaryTable(rows)}
      </div>
    `,
    footerHtml: `${escHtml(invoice.hotelAddress || invoice.hotelName)}${invoice.hotelPhone ? ` &nbsp;•&nbsp; Front Desk: <strong style="color:#334155;">${escHtml(invoice.hotelPhone)}</strong>` : ''}`,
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

  const subject = `${data.hotelName} — ${eventLabel} (#${data.bookingId})`;
  const text = [
    `Hello ${data.guestName},`,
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

  const badgeBg = isCancelled ? '#FEF2F2' : '#F0FDF4';
  const badgeBorder = isCancelled ? '#FECACA' : '#BBF7D0';
  const badgeColor = isCancelled ? '#991B1B' : '#166534';

  const rows: EmailDetailRow[] = [
    { label: 'Booking ID', value: `#${data.bookingId}`, mono: true },
    {
      label: 'Room / Category',
      value: `${data.roomNumber || 'Assigned at Check-In'}${data.roomType ? ` (${data.roomType})` : ''}`,
    },
    { label: 'Check-In', value: data.checkInDate || 'TBD' },
    {
      label: 'Check-Out',
      value: `${data.checkOutDate || 'Open Stay'}${data.nights ? ` (${data.nights}N)` : ''}`,
    },
    { label: 'Estimated Stay Total', value: fmtInr(data.totalAmount), topBorder: true },
    {
      label: 'Advance Paid',
      value: fmtInr(data.advanceAmount),
      labelColor: '#15803D',
      valueColor: '#15803D',
    },
    {
      label: 'Balance at Property',
      value: fmtInr(data.pendingAmount),
      labelColor: '#B45309',
      valueColor: '#B45309',
    },
  ];
  if (data.cancellationReason) {
    rows.push({
      label: 'Cancellation Note',
      value: data.cancellationReason,
      labelColor: '#991B1B',
      valueColor: '#991B1B',
    });
  }

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: eventLabel,
    bodyHtml: `
      <div style="background:${badgeBg};border:1px solid ${badgeBorder};border-radius:10px;padding:11px 15px;margin-bottom:18px;color:${badgeColor};font-weight:600;font-size:13px;word-break:break-word;">
        ${isCancelled ? '✕ &nbsp;Reservation Cancelled' : `✓ &nbsp;${escHtml(eventLabel)} — Ref #${escHtml(data.bookingId)}`}
      </div>
      <p style="margin-top:0;font-size:15px;color:#1E293B;">Dear <strong>${escHtml(data.guestName)}</strong>,</p>
      <p style="color:#475569;">${isCancelled ? 'As requested, your reservation has been cancelled. Details are recorded below for your reference:' : 'We are delighted to confirm your upcoming stay reservation details below:'}</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        ${renderSummaryTable(rows)}
      </div>
      <p style="font-size:13.5px;color:#64748B;margin-bottom:4px;">We look forward to welcoming you warmly at <strong style="color:#1E293B;">${escHtml(data.hotelName)}</strong>.</p>
    `,
    footerHtml: `${escHtml(data.hotelAddress || data.hotelName)}${data.hotelPhone ? ` &nbsp;•&nbsp; Front Desk: <strong style="color:#334155;">${escHtml(data.hotelPhone)}</strong>` : ''}`,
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
  const subject = `Welcome to ${data.hotelName} — Room ${data.roomNumber} Check-In & WiFi Details`;
  const text = `Hello ${data.guestName},\n\nWarm welcome to ${data.hotelName}!\nYou have been checked into Room ${data.roomNumber}${data.roomType ? ` (${data.roomType})` : ''}.\nCheck-In: ${data.checkInDate}${data.checkOutDate ? ` | Expected Check-Out: ${data.checkOutDate} (${data.checkOutTime || '11:00 AM'})` : ''}\n${data.wifiName ? `WiFi Network: ${data.wifiName}\nWiFi Password: ${data.wifiPassword || 'Ask Front Desk'}\n` : 'WiFi Password: Available at Reception / Room Directory\n'}Room Service & Front Desk: ${data.hotelPhone || data.roomServiceExt || 'Dial 0 / Reception'}\n\nHave a wonderful and comfortable stay!`;

  const rows: EmailDetailRow[] = [
    {
      label: 'Allocated Room',
      value: `Room ${data.roomNumber}${data.roomType ? ` (${data.roomType})` : ''}`,
    },
    { label: 'Check-In Date', value: data.checkInDate },
  ];
  if (data.checkOutDate) {
    rows.push({
      label: 'Check-Out',
      value: `${data.checkOutDate} (${data.checkOutTime || '11:00 AM'})`,
    });
  }
  rows.push({
    label: 'WiFi Network',
    value: data.wifiName || `${data.hotelName} Guest WiFi`,
  });
  rows.push({
    label: 'WiFi Passkey',
    value: data.wifiPassword || 'Available at Front Desk',
    mono: true,
    valueColor: '#8E6B29',
  });
  rows.push({
    label: 'Front Desk / In-Room Dining',
    value: data.roomServiceExt || data.hotelPhone || 'Dial 0 (Reception)',
  });

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: 'Guest Welcome & Stay Concierge',
    bodyHtml: `
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:10px;padding:11px 15px;margin-bottom:18px;color:#166534;font-weight:600;font-size:13px;">
        ✓ &nbsp;Checked In Comfortably — Room ${escHtml(data.roomNumber)}
      </div>
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Warm Welcome, ${escHtml(data.guestName)}!</h2>
      <p style="color:#475569;">We are delighted to host you at <strong style="color:#1E293B;">${escHtml(data.hotelName)}</strong>. Here are your room access and guest convenience details:</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        ${renderSummaryTable(rows)}
      </div>
      <p style="font-size:13.5px;color:#64748B;margin-bottom:4px;">Should you need room dining, laundry assistance, or travel support, our Front Desk is at your service around the clock.</p>
    `,
    footerHtml: `${escHtml(data.hotelAddress || data.hotelName)}${data.hotelPhone ? ` &nbsp;•&nbsp; Reception: <strong style="color:#334155;">${escHtml(data.hotelPhone)}</strong>` : ''}`,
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
  const subject = `Thank You for Staying at ${data.hotelName} — Safe Travels`;
  const text = `Hello ${data.guestName},\n\nThank you for choosing ${data.hotelName} (Room ${data.roomNumber}, ${data.checkInDate} to ${data.checkOutDate}).\n${data.invoiceNumber ? `Invoice Ref: ${data.invoiceNumber} | Total: ${fmtInr(data.totalAmount)}\n` : ''}We hope you had a memorable stay! Your feedback helps us serve you even better.${data.reviewUrl ? `\nShare a quick review: ${data.reviewUrl}` : ''}\n\nSafe travels & we look forward to welcoming you again soon!`;

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: 'Thank You & Safe Travels',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:19px;color:#1E293B;font-weight:600;line-height:1.35;">Thank You, ${escHtml(data.guestName)}</h2>
      <p style="color:#475569;">It was a pleasure hosting you at <strong style="color:#1E293B;">${escHtml(data.hotelName)}</strong>. We hope your stay in <strong style="color:#1E293B;">Room ${escHtml(data.roomNumber)}</strong> (${escHtml(data.checkInDate)} → ${escHtml(data.checkOutDate)}) was peaceful and memorable.</p>
      ${
        data.invoiceNumber
          ? `<div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:13px 16px;margin:16px 0;font-size:13px;color:#475569;word-break:break-word;">
              <strong style="color:#1E293B;">Stay Reference:</strong> Invoice <code style="background:#EEF2F6;padding:2px 6px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#0F172A;word-break:break-all;">${escHtml(data.invoiceNumber)}</code>${data.totalAmount !== undefined ? ` &nbsp;•&nbsp; Settled Total: <strong style="color:#1E293B;">${fmtInr(data.totalAmount)}</strong>` : ''}
            </div>`
          : ''
      }
      <p style="color:#475569;">Your feedback helps our hospitality team continue delivering calm, thoughtful care.</p>
      ${
        data.reviewUrl
          ? `<div style="text-align:center;margin:22px 0 12px;">
              <a class="ds-cta" href="${escHtml(data.reviewUrl)}" style="background:#B99142;background-image:linear-gradient(135deg,#C6A15B 0%,#A98236 100%);color:#FFFFFF;padding:12px 26px;border-radius:9px;text-decoration:none;font-weight:600;font-size:13.5px;display:inline-block;">
                ★ &nbsp;Share Your Stay Experience
              </a>
            </div>`
          : ''
      }
      <p style="font-size:13px;color:#64748B;margin-bottom:4px;">Wishing you smooth, pleasant travels ahead. We look forward to welcoming you again.</p>
    `,
    footerHtml: `${escHtml(data.hotelAddress || data.hotelName)}${data.hotelPhone ? ` &nbsp;•&nbsp; Front Desk: <strong style="color:#334155;">${escHtml(data.hotelPhone)}</strong>` : ''}`,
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
  const subject = `Welcome to ${data.hotelName} Team — Staff Portal Access`;
  const text = `Hello ${data.staffName},\n\nWelcome to ${data.hotelName}! Your Hotel PMS Staff account has been created.\n\nRole: ${data.role}${data.department ? ` (${data.department})` : ''}\nShift: ${data.shift || 'Assigned by Manager'}\nPortal URL: ${portalUrl}\nUsername: ${data.username}\nPassword: ${data.password}\n\nPlease keep your login details confidential.`;

  const rows: EmailDetailRow[] = [
    {
      label: 'Role / Department',
      value: `${data.role}${data.department ? ` (${data.department})` : ''}`,
    },
    { label: 'Assigned Shift', value: data.shift || 'Morning Shift' },
  ];
  if (data.joiningDate) {
    rows.push({ label: 'Joining Date', value: data.joiningDate });
  }
  rows.push({ label: 'Username', value: data.username, mono: true });
  rows.push({ label: 'Temporary Password', value: data.password, mono: true, valueColor: '#8E6B29' });

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: 'Team Onboarding & Portal Access',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Welcome aboard, ${escHtml(data.staffName)}</h2>
      <p style="color:#475569;">Your staff workspace for <strong style="color:#1E293B;">${escHtml(data.hotelName)}</strong> on DirectStay Cloud PMS has been provisioned.</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        ${renderSummaryTable(rows)}
      </div>
      <div style="text-align:center;margin:22px 0 6px;">
        <a class="ds-cta" href="${escHtml(portalUrl)}" style="background:#2C5263;background-image:linear-gradient(135deg,#346377 0%,#264857 100%);color:#FFFFFF;padding:12px 26px;border-radius:9px;text-decoration:none;font-weight:600;font-size:13.5px;display:inline-block;">
          Sign In to Staff Portal →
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
  const subject = `Monthly Salary Statement (${data.month}) — ${data.hotelName}`;
  const text = `Hello ${data.staffName},\n\nYour salary for ${data.month} has been disbursed by ${data.hotelName}.\n\nRole: ${data.role}\n${data.baseSalary !== undefined ? `Base Pay: ${fmtInr(data.baseSalary)}\n` : ''}${Number(data.allowances || 0) > 0 ? `Bonus / Allowances: +${fmtInr(data.allowances)}\n` : ''}${Number(data.deductions || 0) > 0 ? `Deductions: -${fmtInr(data.deductions)}\n` : ''}Net Salary Paid: ${fmtInr(data.netAmount)}\nPayment Mode: ${data.paymentMethod}\nPaid On: ${data.paidDate || new Date().toISOString().slice(0, 10)}\n\nThank you for your hard work!`;

  const rows: EmailDetailRow[] = [{ label: 'Pay Period', value: data.month }];
  if (data.baseSalary !== undefined) {
    rows.push({ label: 'Base Salary', value: fmtInr(data.baseSalary) });
  }
  if (Number(data.allowances || 0) > 0) {
    rows.push({
      label: 'Allowances / Bonus',
      value: `+${fmtInr(data.allowances)}`,
      labelColor: '#15803D',
      valueColor: '#15803D',
    });
  }
  if (Number(data.deductions || 0) > 0) {
    rows.push({
      label: 'Deductions / Advances',
      value: `-${fmtInr(data.deductions)}`,
      labelColor: '#B91C1C',
      valueColor: '#B91C1C',
    });
  }
  rows.push({
    label: 'Net Salary Disbursed',
    value: fmtInr(data.netAmount),
    labelColor: '#0F172A',
    valueColor: '#15803D',
    boldLabel: true,
    large: true,
    topBorder: true,
  });
  rows.push({ label: 'Payment Mode', value: data.paymentMethod });
  rows.push({ label: 'Disbursement Date', value: data.paidDate || new Date().toISOString().slice(0, 10) });

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: `Official Salary Statement — ${data.month}`,
    bodyHtml: `
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:10px;padding:11px 15px;margin-bottom:16px;color:#166534;font-weight:600;font-size:13px;">
        ✓ &nbsp;Salary Disbursed for ${escHtml(data.month)}
      </div>
      <p style="margin-top:0;color:#1E293B;">Dear <strong>${escHtml(data.staffName)}</strong> <span style="color:#64748B;">(${escHtml(data.role)})</span>,</p>
      <p style="color:#475569;">Your monthly compensation statement has been processed. Below is the breakdown for your records:</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        ${renderSummaryTable(rows)}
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
  const subject = `Daily Night Audit & Shift Summary (${data.date}) — ${data.hotelName}`;
  const text = `Daily Shift / Night Audit Summary for ${data.hotelName} (${data.date}):\nClosed By: ${data.closedBy}\nStatus: ${data.status}\n${data.occupancyPct !== undefined ? `Occupancy: ${data.occupancyPct}% (${data.occupiedRooms || 0}/${data.totalRooms || 0} rooms)\n` : ''}Opening Cash: ${fmtInr(data.openingCash)}\nRoom Cash In: ${fmtInr(data.roomCashIn)}\nPOS Cash In: ${fmtInr(data.posCashIn)}\nCash Expenses Out: ${fmtInr(data.cashExpensesOut)}\nExpected Closing Cash: ${fmtInr(data.expectedClosing)}\nPhysical Cash Counted: ${fmtInr(data.physicalCounted)}\nCash Variance: ${fmtInr(data.discrepancy)}\n${data.upiCollected !== undefined ? `UPI / Online: ${fmtInr(data.upiCollected)}\n` : ''}${data.cardCollected !== undefined ? `Card Swipe: ${fmtInr(data.cardCollected)}\n` : ''}${data.pendingDues !== undefined ? `Open Folio Pending Dues: ${fmtInr(data.pendingDues)}\n` : ''}`;

  const rows: EmailDetailRow[] = [];
  if (data.occupancyPct !== undefined) {
    rows.push({
      label: 'Occupancy',
      value: `${data.occupancyPct}% (${data.occupiedRooms || 0}/${data.totalRooms || 0} Rooms)`,
    });
  }
  rows.push({ label: 'Opening Cash Float', value: fmtInr(data.openingCash) });
  rows.push({
    label: 'Room Cash Collected',
    value: `+${fmtInr(data.roomCashIn)}`,
    labelColor: '#15803D',
    valueColor: '#15803D',
  });
  rows.push({
    label: 'POS / Food Cash Collected',
    value: `+${fmtInr(data.posCashIn)}`,
    labelColor: '#15803D',
    valueColor: '#15803D',
  });
  rows.push({
    label: 'Cash Expenses / Outflows',
    value: `-${fmtInr(data.cashExpensesOut)}`,
    labelColor: '#B91C1C',
    valueColor: '#B91C1C',
  });
  rows.push({
    label: 'Expected Closing Cash',
    value: fmtInr(data.expectedClosing),
    labelColor: '#0F172A',
    boldLabel: true,
    topBorder: true,
  });
  rows.push({
    label: 'Physical Cash Counted',
    value: fmtInr(data.physicalCounted),
    labelColor: '#0F172A',
    boldLabel: true,
  });
  rows.push({
    label: 'Variance / Discrepancy',
    value: fmtInr(data.discrepancy),
    labelColor: isBalanced ? '#15803D' : '#B91C1C',
    valueColor: isBalanced ? '#15803D' : '#B91C1C',
    boldLabel: true,
  });
  if (Number(data.upiCollected || 0) > 0) {
    rows.push({ label: 'UPI / Online Collections', value: fmtInr(data.upiCollected) });
  }
  if (Number(data.cardCollected || 0) > 0) {
    rows.push({ label: 'Card Collections', value: fmtInr(data.cardCollected) });
  }
  if (Number(data.pendingDues || 0) > 0) {
    rows.push({
      label: 'Open Guest Folio Dues',
      value: fmtInr(data.pendingDues),
      labelColor: '#B45309',
      valueColor: '#B45309',
    });
  }

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: `Daily Night Audit — ${data.date}`,
    bodyHtml: `
      <div style="background:${isBalanced ? '#F0FDF4' : '#FFFBEB'};border:1px solid ${isBalanced ? '#BBF7D0' : '#FDE68A'};border-radius:10px;padding:11px 15px;margin-bottom:16px;color:${isBalanced ? '#166534' : '#92400E'};font-weight:600;font-size:13px;">
        ${isBalanced ? '✓ &nbsp;Shift Cash Balanced' : `Cash Discrepancy Noted (${fmtInr(data.discrepancy)})`} &nbsp;•&nbsp; Closed by ${escHtml(data.closedBy)}
      </div>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:14px 0;">
        ${renderSummaryTable(rows)}
      </div>
    `,
  });
  return { subject, text, html };
}

// 12B. Scheduled Daily Sales Report Email (Authoritative Backend Summary To Hotel Admin / Owner)
export function getDailySalesReportEmail(data: {
  hotelName: string;
  date: string;
  scheduledTimeLabel?: string;
  triggerSource?: 'scheduled' | 'manual';
  occupancyPct?: number;
  occupiedRooms?: number;
  totalRooms?: number;
  roomRevenue: number;
  foodRevenue: number;
  otherRevenue: number;
  totalBilling: number;
  cashCollected: number;
  upiCollected: number;
  cardCollected: number;
  totalCollected: number;
  pendingDues: number;
  cashExpensesOut: number;
  cashHandovers: number;
  openingCash: number;
  expectedClosingCash: number;
  activeStaysCount?: number;
}): { subject: string; text: string; html: string } {
  const scheduleTag = data.scheduledTimeLabel ? ` (${data.scheduledTimeLabel} IST)` : '';
  const subject = `Daily Sales Report (${data.date}) — ${data.hotelName}`;
  const text = [
    `Daily Sales Report — ${data.hotelName} (${data.date})${scheduleTag}`,
    data.occupancyPct !== undefined
      ? `Occupancy: ${data.occupancyPct}% (${data.occupiedRooms || 0}/${data.totalRooms || 0} rooms)`
      : null,
    `Room Revenue: ${fmtInr(data.roomRevenue)}`,
    `Food / POS Revenue: ${fmtInr(data.foodRevenue)}`,
    `Other Services Revenue: ${fmtInr(data.otherRevenue)}`,
    `Total Day Billing: ${fmtInr(data.totalBilling)}`,
    `--- Collections ---`,
    `Cash Collected: ${fmtInr(data.cashCollected)}`,
    `UPI / Online Collected: ${fmtInr(data.upiCollected)}`,
    `Card / Bank Collected: ${fmtInr(data.cardCollected)}`,
    `Total Payment Received: ${fmtInr(data.totalCollected)}`,
    `Pending Balance Due: ${fmtInr(data.pendingDues)}`,
    `--- Cash Drawer ---`,
    `Opening Cash: ${fmtInr(data.openingCash)}`,
    `Cash Expenses Out: ${fmtInr(data.cashExpensesOut)}`,
    `Cash Handovers: ${fmtInr(data.cashHandovers)}`,
    `Expected Closing Cash: ${fmtInr(data.expectedClosingCash)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const salesRows: EmailDetailRow[] = [];
  if (data.occupancyPct !== undefined) {
    salesRows.push({
      label: 'Property Occupancy',
      value: `${data.occupancyPct}% (${data.occupiedRooms || 0} / ${data.totalRooms || 0} Rooms)`,
    });
  }
  salesRows.push({ label: 'Room Sales / Tariff', value: fmtInr(data.roomRevenue) });
  salesRows.push({ label: 'Food & Restaurant POS Sales', value: fmtInr(data.foodRevenue) });
  if (Number(data.otherRevenue || 0) > 0) {
    salesRows.push({ label: 'Other Services (Water / Laundry / Misc)', value: fmtInr(data.otherRevenue) });
  }
  salesRows.push({
    label: 'Total Day Sales / Billing',
    value: fmtInr(data.totalBilling),
    labelColor: '#0F172A',
    valueColor: '#2C5263',
    boldLabel: true,
    topBorder: true,
  });

  const collectionRows: EmailDetailRow[] = [
    {
      label: 'Cash Received',
      value: fmtInr(data.cashCollected),
      valueColor: '#15803D',
    },
    {
      label: 'UPI / Digital Received',
      value: fmtInr(data.upiCollected),
      valueColor: '#15803D',
    },
    {
      label: 'Card / Bank Received',
      value: fmtInr(data.cardCollected),
      valueColor: '#15803D',
    },
    {
      label: 'Total Payment Collected',
      value: fmtInr(data.totalCollected),
      labelColor: '#0F172A',
      valueColor: '#15803D',
      boldLabel: true,
      topBorder: true,
    },
    {
      label: 'Pending Balance Due',
      value: fmtInr(data.pendingDues),
      labelColor: data.pendingDues > 0 ? '#B45309' : '#475569',
      valueColor: data.pendingDues > 0 ? '#B45309' : '#475569',
      boldLabel: data.pendingDues > 0,
    },
  ];

  const cashDrawerRows: EmailDetailRow[] = [
    { label: 'Opening Cash Balance', value: fmtInr(data.openingCash) },
    { label: 'Cash Collections (+)', value: `+${fmtInr(data.cashCollected)}`, valueColor: '#15803D' },
    { label: 'Cash Expenses (-)', value: `-${fmtInr(data.cashExpensesOut)}`, valueColor: '#B91C1C' },
    ...(Number(data.cashHandovers || 0) > 0
      ? [{ label: 'Cash Handovers (-)', value: `-${fmtInr(data.cashHandovers)}`, valueColor: '#B91C1C' }]
      : []),
    {
      label: 'Expected Closing Cash',
      value: fmtInr(data.expectedClosingCash),
      labelColor: '#0F172A',
      valueColor: '#0F172A',
      boldLabel: true,
      topBorder: true,
    },
  ];

  const html = wrapEmailShell({
    brandTitle: data.hotelName,
    brandSubtitle: `Daily Sales Report — ${data.date}`,
    bodyHtml: `
      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-left:4px solid #C6A15B;border-radius:10px;padding:12px 16px;margin-bottom:16px;color:#334155;font-size:13px;">
        <strong style="color:#0F172A;">${data.triggerSource === 'manual' ? 'Manual Sales Report Dispatch' : 'Automated Daily Sales Report'}</strong>
        &nbsp;•&nbsp; Business Date: <strong>${escHtml(data.date)}</strong>${data.scheduledTimeLabel ? ` &nbsp;•&nbsp; Scheduled: <strong>${escHtml(data.scheduledTimeLabel)} IST</strong>` : ''}
      </div>

      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px 0;">
        <tr>
          <td width="50%" style="padding-right:6px;">
            <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:14px 16px;">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.6px;color:#64748B;font-weight:600;">Total Day Sales</div>
              <div style="font-size:22px;font-weight:700;color:#2C5263;margin-top:4px;">${fmtInr(data.totalBilling)}</div>
            </div>
          </td>
          <td width="50%" style="padding-left:6px;">
            <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:12px;padding:14px 16px;">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.6px;color:#166534;font-weight:600;">Total Collected</div>
              <div style="font-size:22px;font-weight:700;color:#15803D;margin-top:4px;">${fmtInr(data.totalCollected)}</div>
            </div>
          </td>
        </tr>
      </table>

      <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.7px;color:#64748B;font-weight:700;margin:14px 0 6px 2px;">Sales &amp; Occupancy Breakdown</div>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:14px 18px;margin-bottom:14px;">
        ${renderSummaryTable(salesRows)}
      </div>

      <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.7px;color:#64748B;font-weight:700;margin:14px 0 6px 2px;">Payment Collections &amp; Receivables</div>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:14px 18px;margin-bottom:14px;">
        ${renderSummaryTable(collectionRows)}
      </div>

      <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.7px;color:#64748B;font-weight:700;margin:14px 0 6px 2px;">Front Desk Cash Drawer</div>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:14px 18px;margin-bottom:14px;">
        ${renderSummaryTable(cashDrawerRows)}
      </div>

      <p style="font-size:12px;color:#64748B;margin:14px 0 0 0;line-height:1.5;">
        You can update the daily delivery time or recipient email anytime from <strong>Configuration &rarr; Master Property Setup</strong> in DirectStay PMS.
      </p>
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
  const subject = `DirectStay SaaS Renewal Receipt ${data.invoiceNumber} — ${data.hotelName}`;
  const text = `Hello ${data.ownerName},\n\nThank you! Your DirectStay PMS subscription renewal payment for "${data.hotelName}" has been approved.\n\nReceipt / Invoice #: ${data.invoiceNumber}\nPlan: ${data.packageName}\nValidity: ${data.validFrom} to ${data.validUntil}\nBase Plan Amount: ${fmtInr(data.baseAmount)}\nCGST: ${fmtInr(data.cgstAmount)} | SGST: ${fmtInr(data.sgstAmount)}\nTotal Paid: ${fmtInr(data.totalAmount)}\nPayment Mode: ${data.paymentMethod} (Ref: ${data.transactionReference})\n\nYour property portal is active without interruption.`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Official SaaS Payment Receipt',
    bodyHtml: `
      <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:10px;padding:12px 15px;margin-bottom:18px;color:#166534;font-weight:600;font-size:13px;">
        ✓ &nbsp;Subscription Renewed — Active through ${escHtml(data.validUntil)}
      </div>
      <p style="margin-top:0;font-size:15px;color:#1E293B;">Dear <strong>${escHtml(data.ownerName)}</strong>,</p>
      <p style="color:#475569;">Thank you for continuing with DirectStay Cloud PMS for <strong style="color:#1E293B;">${escHtml(data.hotelName)}</strong>. Here is your official renewal receipt:</p>
      <div class="ds-box" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;margin:16px 0;">
        ${renderSummaryTable([
          { label: 'Receipt / Invoice #', value: data.invoiceNumber, mono: true },
          { label: 'Subscription Plan', value: data.packageName },
          { label: 'Validity Period', value: `${data.validFrom} → ${data.validUntil}` },
          { label: 'Base Plan Amount', value: fmtInr(data.baseAmount) },
          { label: 'CGST + SGST', value: fmtInr(Number(data.cgstAmount || 0) + Number(data.sgstAmount || 0)) },
          {
            label: 'Total Settled',
            value: fmtInr(data.totalAmount),
            labelColor: '#0F172A',
            valueColor: '#15803D',
            boldLabel: true,
            large: true,
            topBorder: true,
          },
          { label: 'Payment Mode', value: data.paymentMethod },
          { label: 'Reference / UTR', value: data.transactionReference, mono: true },
        ])}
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
  const subject = `DirectStay PMS Password Verification Code: ${data.otp}`;
  const text = `Hello ${data.displayName},\n\nWe received a request to reset the password for your DirectStay PMS account (${data.username}).\n\nYour 6-Digit Verification OTP: ${data.otp}\nValid for: ${mins} minutes\n\nIf you did not request a password reset, please ignore this email — your account remains secure.`;

  const html = wrapEmailShell({
    brandTitle: 'DirectStay. PMS',
    brandSubtitle: 'Account Security Verification',
    bodyHtml: `
      <h2 style="margin-top:0;font-size:18px;color:#1E293B;font-weight:600;line-height:1.35;">Hello ${escHtml(data.displayName)},</h2>
      <p style="color:#475569;">We received a password reset request for your DirectStay account (<strong style="color:#1E293B;word-break:break-all;">${escHtml(data.username)}</strong>${data.portalLabel ? ` — ${escHtml(data.portalLabel)}` : ''}).</p>
      <div class="ds-box" style="background:#F8FAFC;border:1.5px dashed #C6A15B;border-radius:14px;padding:22px 16px;margin:20px 0;text-align:center;">
        <div style="font-size:11px;color:#64748B;text-transform:uppercase;letter-spacing:1.3px;font-weight:600;margin-bottom:8px;">One-Time Verification Code</div>
        <div class="ds-otp" style="font-size:32px;font-weight:800;letter-spacing:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#0F172A;word-break:break-all;">${escHtml(data.otp)}</div>
        <div style="font-size:12px;color:#8E6B29;margin-top:10px;font-weight:600;">Expires in ${mins} minutes &nbsp;•&nbsp; Never share this code with anyone</div>
      </div>
      <p style="font-size:13px;color:#64748B;margin-bottom:4px;">Enter this code on the DirectStay Web Portal or Admin App to set a new password. If you didn’t request this change, you can safely ignore this message.</p>
    `,
  });
  return { subject, text, html };
}
