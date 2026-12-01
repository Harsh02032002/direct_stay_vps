/**
 * Dynamic Per-Hotel Scheduled Daily Sales Report Email Cron Engine & APIs
 *
 * - Runs on a 1-minute scheduler loop inside Express (`server.ts`) and also supports external cron invocation.
 * - Uses strict Asia/Kolkata (IST) wall-clock HH:mm matching (`nowMinutes >= scheduledMinutes`).
 * - Claims an atomic unique MongoDB dispatch lock (`scheduled_email_dispatches`) per (hotelId, YYYY-MM-DD)
 *   so PM2 restarts or multiple workers NEVER double-send a hotel's daily sales report.
 * - Computes all sales/collection/cash figures from the single authoritative `buildAuthoritativeDailyCollectionReport` engine.
 */
import type { Db } from 'mongodb';
import type { DailySalesReportSchedule } from '../types';
import { getDailySalesReportEmail } from '../utils/emailService';
import { r2 } from '../utils/billCalculator';
import { buildAuthoritativeDailyCollectionReport } from './financeReports';
import { commitAuthoritativeStateMutation } from './persistence';
import type { OpHttpResult, ServerCallerCtx, StayOperationDeps } from './stayOperations';

type AnyRec = Record<string, any>;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DISPATCH_COLLECTION = 'scheduled_email_dispatches';

export interface IstClockParts {
  dateYmd: string;
  timeHm: string;
  hour: number;
  minute: number;
  minutesOfDay: number;
}

/** Extracts current date (YYYY-MM-DD) and time (HH:mm) strictly in Asia/Kolkata (or specified valid IANA timezone). */
export function getClockPartsInTimeZone(now: Date = new Date(), timeZone = 'Asia/Kolkata'): IstClockParts {
  let tz = String(timeZone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz }).format(now);
  } catch {
    tz = 'Asia/Kolkata';
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  let hour = Number(get('hour'));
  if (!Number.isFinite(hour) || hour === 24) hour = 0;
  const minute = Number(get('minute')) || 0;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return {
    dateYmd: `${year}-${month}-${day}`,
    timeHm: `${hh}:${mm}`,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
  };
}

/** Parses a 24-hour "HH:mm" string into minutes since midnight, or returns null if invalid. */
export function parseSendTimeToMinutes(raw: unknown): number | null {
  const s = String(raw || '').trim();
  const m = HHMM_REGEX.exec(s);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Formats "22:30" into human-readable "10:30 PM" for email/UI display. */
export function formatTime24To12(raw: string): string {
  const mins = parseSendTimeToMinutes(raw);
  if (mins === null) return raw || '10:00 PM';
  const h24 = Math.floor(mins / 60);
  const mm = String(mins % 60).padStart(2, '0');
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${mm} ${suffix}`;
}

/** Splits and validates comma/semicolon-separated recipient email list. */
export function parseRecipientEmails(raw: unknown, fallbackEmail?: string): string[] {
  const source = String(raw ?? '').trim() || String(fallbackEmail ?? '').trim();
  if (!source) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of source.split(/[,;\n]+/)) {
    const clean = token.trim();
    const lower = clean.toLowerCase();
    if (clean && EMAIL_REGEX.test(clean) && !seen.has(lower)) {
      seen.add(lower);
      out.push(clean);
    }
  }
  return out;
}

/** Normalizes a hotel's stored DailySalesReportSchedule with safe defaults. */
export function normalizeDailySalesSchedule(
  raw: Partial<DailySalesReportSchedule> | null | undefined,
  hotel?: AnyRec | null
): DailySalesReportSchedule {
  const sendTime = parseSendTimeToMinutes(raw?.sendTime) !== null ? String(raw!.sendTime).trim() : '22:00';
  const fallbackEmail = String(hotel?.emailAddress || hotel?.email || '').trim();
  return {
    enabled: Boolean(raw?.enabled),
    sendTime,
    recipientEmail: String(raw?.recipientEmail ?? '').trim() || fallbackEmail,
    timeZone: String(raw?.timeZone || hotel?.timeZone || 'Asia/Kolkata').trim() || 'Asia/Kolkata',
    ...(raw?.skipDate ? { skipDate: String(raw.skipDate).slice(0, 10) } : {}),
    ...(raw?.lastSentDate ? { lastSentDate: String(raw.lastSentDate).slice(0, 10) } : {}),
    ...(raw?.lastSentAt ? { lastSentAt: String(raw.lastSentAt) } : {}),
    ...(raw?.lastStatus ? { lastStatus: String(raw.lastStatus) } : {}),
    ...(raw?.updatedAt ? { updatedAt: String(raw.updatedAt) } : {}),
    ...(raw?.updatedBy ? { updatedBy: String(raw.updatedBy) } : {}),
  };
}

/** Pure decision helper: determines whether a hotel's scheduled daily sales email is due at `now`. */
export function isDailySalesReportDue(params: {
  schedule: DailySalesReportSchedule | null | undefined;
  now?: Date;
}): { due: boolean; dateYmd: string; timeHm: string; reason: string } {
  const sched = params.schedule;
  const clock = getClockPartsInTimeZone(params.now || new Date(), sched?.timeZone || 'Asia/Kolkata');
  if (!sched || !sched.enabled) {
    return { due: false, dateYmd: clock.dateYmd, timeHm: clock.timeHm, reason: 'disabled' };
  }
  const targetMins = parseSendTimeToMinutes(sched.sendTime);
  if (targetMins === null) {
    return { due: false, dateYmd: clock.dateYmd, timeHm: clock.timeHm, reason: 'invalid_time' };
  }
  if (sched.lastSentDate === clock.dateYmd) {
    return { due: false, dateYmd: clock.dateYmd, timeHm: clock.timeHm, reason: 'already_sent_today' };
  }
  if (sched.skipDate === clock.dateYmd) {
    return { due: false, dateYmd: clock.dateYmd, timeHm: clock.timeHm, reason: 'skipped_configured_after_cutoff' };
  }
  if (clock.minutesOfDay < targetMins) {
    return { due: false, dateYmd: clock.dateYmd, timeHm: clock.timeHm, reason: 'before_scheduled_time' };
  }
  return { due: true, dateYmd: clock.dateYmd, timeHm: clock.timeHm, reason: 'due' };
}

export interface EmailDispatcherFn {
  (params: {
    hotelId?: string;
    eventType: string;
    recipientEmail: string;
    subject: string;
    textBody: string;
    htmlBody?: string;
    dedupeKey?: string;
    forceResend?: boolean;
  }): Promise<{ delivered: boolean; dryRun?: boolean; status: string; reason?: string; entry?: any }>;
}

/** Builds authoritative sales metrics + email HTML/text payload for a hotel & IST date. */
export async function composeAuthoritativeDailySalesEmail(params: {
  db: Db;
  hotel: AnyRec;
  stateData?: AnyRec;
  dateYmd: string;
  triggerSource: 'scheduled' | 'manual';
  scheduledTimeLabel?: string;
}) {
  const hotelId = String(params.hotel.id);
  const report = await buildAuthoritativeDailyCollectionReport(params.db, {
    hotelId,
    selectedDate: params.dateYmd,
  });

  const stateData =
    params.stateData ||
    ((await params.db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any })) as any)?.data ||
    {};
  const hotelRooms: AnyRec[] = (Array.isArray(stateData.rooms) ? stateData.rooms : []).filter(
    (r: AnyRec) => r && (r.hotelId || 'hotel-1') === hotelId && !r.isDemoData
  );
  const totalRooms = hotelRooms.length;
  const occupiedRooms = hotelRooms.filter((r: AnyRec) => String(r.status || '').toLowerCase() === 'occupied').length;
  const occupancyPct = totalRooms > 0 ? Math.round((occupiedRooms / totalRooms) * 100) : 0;

  const totals = report.totals || ({} as AnyRec);
  const roomRevenue = r2(totals.totalRoom || 0);
  const foodRevenue = r2(totals.totalFoodAmt || totals.food || 0);
  const otherRevenue = r2((totals.waterBottle || 0) + (totals.laundry || 0) + (totals.anyOthers || 0));
  const totalBilling = r2(totals.grandTotal || 0);
  const cashCollected = r2(totals.cash || 0);
  const upiCollected = r2(totals.upi || 0);
  const cardCollected = r2(totals.icici || 0);
  const totalCollected = r2(totals.totalPayment || 0);
  const pendingDues = r2(totals.balanceDue || 0);
  const cashExpensesOut = r2(report.totalExpenseAmt || 0);
  const cashHandovers = r2(report.autoOwnerHandover || 0);
  const openingCash = r2(report.openingBalance || 0);
  const expectedClosingCash = r2(report.expectedClosingCash || 0);

  const email = getDailySalesReportEmail({
    hotelName: String(params.hotel.name || 'DirectStay Partner Hotel'),
    date: params.dateYmd,
    scheduledTimeLabel: params.scheduledTimeLabel,
    triggerSource: params.triggerSource,
    occupancyPct: totalRooms > 0 ? occupancyPct : undefined,
    occupiedRooms,
    totalRooms,
    roomRevenue,
    foodRevenue,
    otherRevenue,
    totalBilling,
    cashCollected,
    upiCollected,
    cardCollected,
    totalCollected,
    pendingDues,
    cashExpensesOut,
    cashHandovers,
    openingCash,
    expectedClosingCash,
  });

  return {
    email,
    summary: {
      date: params.dateYmd,
      occupancyPct,
      occupiedRooms,
      totalRooms,
      roomRevenue,
      foodRevenue,
      otherRevenue,
      totalBilling,
      cashCollected,
      upiCollected,
      cardCollected,
      totalCollected,
      pendingDues,
      cashExpensesOut,
      cashHandovers,
      openingCash,
      expectedClosingCash,
    },
  };
}

/** Saves a hotel's dynamic Daily Sales Report Email schedule durably to MongoDB. */
export async function saveHotelDailySalesSchedule(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload } = params;
  const enabled = Boolean(payload.enabled);
  const sendTime = String(payload.sendTime || '22:00').trim();
  const targetMins = parseSendTimeToMinutes(sendTime);
  if (targetMins === null) {
    return {
      status: 400,
      body: { success: false, error: 'Invalid sendTime format. Use 24-hour HH:mm (e.g. 22:00 or 23:30).' },
    };
  }

  const rawRecipients = String(payload.recipientEmail ?? '').trim();
  const timeZone = String(payload.timeZone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';

  const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
    db: deps.db,
    rawDb: deps.rawDb,
    mongoClient: deps.mongoClient,
    isSandbox: deps.isSandbox,
    withLock: deps.withLock,
    changedKeys: new Set(['hotels', 'auditLogs']),
    syncMemState: deps.syncMemState,
    syncDomains: deps.syncDomains,
    mutate: async (stateData, ctx) => {
      const hotelsList: AnyRec[] = Array.isArray(stateData.hotels) ? stateData.hotels : [];
      const idx = hotelsList.findIndex((h) => h && String(h.id) === hotelId);
      if (idx === -1) {
        return {
          abortPersist: true,
          result: { status: 404, body: { success: false, error: 'Hotel property not found.' } },
        };
      }
      const existingHotel = hotelsList[idx];
      const validRecipients = parseRecipientEmails(rawRecipients, existingHotel.emailAddress || existingHotel.email);
      if (enabled && validRecipients.length === 0) {
        return {
          abortPersist: true,
          result: {
            status: 400,
            body: { success: false, error: 'Please enter at least one valid recipient email address.' },
          },
        };
      }

      const prevSched = existingHotel.dailySalesReportSchedule || {};
      const nowClock = getClockPartsInTimeZone(new Date(), timeZone);
      // If admin enables or changes time to an earlier clock time that already passed today (>5 mins ago),
      // schedule starting tomorrow unless explicitly overridden with sendTodayIfPassed: true.
      const timeChanged = prevSched.sendTime !== sendTime || !prevSched.enabled;
      const alreadyPassedToday = nowClock.minutesOfDay > targetMins + 5;
      const shouldSkipToday =
        enabled &&
        timeChanged &&
        alreadyPassedToday &&
        payload.sendTodayIfPassed !== true &&
        prevSched.lastSentDate !== nowClock.dateYmd;

      const nextSchedule: DailySalesReportSchedule = {
        enabled,
        sendTime,
        recipientEmail: validRecipients.join(', '),
        timeZone,
        ...(shouldSkipToday ? { skipDate: nowClock.dateYmd } : {}),
        ...(prevSched.lastSentDate ? { lastSentDate: String(prevSched.lastSentDate) } : {}),
        ...(prevSched.lastSentAt ? { lastSentAt: String(prevSched.lastSentAt) } : {}),
        ...(prevSched.lastStatus ? { lastStatus: String(prevSched.lastStatus) } : {}),
        updatedAt: ctx.nowIso,
        updatedBy: caller.username || caller.role || 'Admin',
      };

      const updatedHotel = {
        ...existingHotel,
        dailySalesReportSchedule: nextSchedule,
        updatedAt: ctx.nowIso,
      };
      const nextHotels = [...hotelsList];
      nextHotels[idx] = updatedHotel;
      stateData.hotels = nextHotels;

      const auditEntry = {
        id: deps.generateAuditId('AUD-CRON'),
        hotelId,
        timestamp: ctx.nowIso,
        dateTime: ctx.nowIso,
        action: 'Daily Sales Report Schedule Updated',
        performedBy: `${caller.username || caller.role || 'Admin'} (${caller.role || 'Admin'})`,
        details: `${enabled ? 'Enabled' : 'Disabled'} automated daily sales report email at ${formatTime24To12(sendTime)} (${sendTime} ${timeZone}) -> ${nextSchedule.recipientEmail || 'hotel email'}.`,
      };
      stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

      return {
        result: {
          status: 200,
          body: {
            success: true,
            stateRevision: ctx.revision,
            hotelId,
            schedule: nextSchedule,
            nextRunNote: !enabled
              ? 'Automated daily emails are paused.'
              : shouldSkipToday
              ? `Today's ${formatTime24To12(sendTime)} IST window already passed — next automatic email will run tomorrow at ${formatTime24To12(sendTime)} IST (you can click "Send Report Now" for today).`
              : `Scheduled daily at ${formatTime24To12(sendTime)} IST.`,
            hotels: nextHotels.filter((h) => h && String(h.id) === hotelId),
          },
        },
      };
    },
  });

  return committed.result;
}

/** Dispatches a hotel's Daily Sales Report immediately (manual trigger or scheduled cron). */
export async function dispatchDailySalesReportForHotel(params: {
  deps: StayOperationDeps;
  dispatchEmail: EmailDispatcherFn;
  hotel: AnyRec;
  stateData?: AnyRec;
  dateYmd?: string;
  recipientEmailOverride?: string;
  triggerSource: 'scheduled' | 'manual';
  dryRun?: boolean;
}) {
  const hotelId = String(params.hotel.id);
  const schedule = normalizeDailySalesSchedule(params.hotel.dailySalesReportSchedule, params.hotel);
  const clock = getClockPartsInTimeZone(new Date(), schedule.timeZone || 'Asia/Kolkata');
  const targetDate = String(params.dateYmd || clock.dateYmd).slice(0, 10);
  const recipients = parseRecipientEmails(
    params.recipientEmailOverride || schedule.recipientEmail,
    params.hotel.emailAddress || params.hotel.email
  );

  if (recipients.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'No valid recipient email configured for this hotel.',
      recipients: [],
    };
  }

  const lockId = `daily_sales:${hotelId}:${targetDate}`;
  let claimedLock = false;
  if (params.triggerSource === 'scheduled') {
    try {
      const targetDb = !params.deps.isSandbox && params.deps.rawDb ? params.deps.rawDb : params.deps.db;
      await targetDb.collection(DISPATCH_COLLECTION).insertOne({
        _id: lockId as any,
        hotelId,
        dateYmd: targetDate,
        sendTime: schedule.sendTime,
        status: 'sending',
        createdAt: new Date().toISOString(),
      });
      claimedLock = true;
    } catch (err: any) {
      if (err?.code === 11000) {
        return { ok: true, skipped: true, reason: 'already_claimed_in_db', recipients };
      }
      throw err;
    }
  }

  try {
    const composed = await composeAuthoritativeDailySalesEmail({
      db: params.deps.db,
      hotel: params.hotel,
      stateData: params.stateData,
      dateYmd: targetDate,
      triggerSource: params.triggerSource,
      scheduledTimeLabel: formatTime24To12(schedule.sendTime),
    });

    const results = [];
    for (const emailAddr of recipients) {
      const res = await params.dispatchEmail({
        hotelId,
        eventType: params.triggerSource === 'scheduled' ? 'daily_sales_report_auto' : 'daily_sales_report_manual',
        recipientEmail: emailAddr,
        subject: composed.email.subject,
        textBody: composed.email.text,
        htmlBody: composed.email.html,
        dedupeKey:
          params.triggerSource === 'scheduled'
            ? `daily-sales-auto:${hotelId}:${targetDate}:${emailAddr.toLowerCase()}`
            : `daily-sales-manual:${hotelId}:${targetDate}:${emailAddr.toLowerCase()}:${Date.now()}`,
        forceResend: params.triggerSource === 'manual',
      });
      results.push({ recipient: emailAddr, ...res });
    }

    const anyDelivered = results.some((r) => r.delivered || r.dryRun);
    const statusLabel = anyDelivered
      ? results.every((r) => r.dryRun)
        ? 'Dry-Run (Test Email)'
        : 'Sent'
      : results[0]?.status || 'Skipped (SMTP Unconfigured)';
    const nowIso = new Date().toISOString();

    if (claimedLock) {
      const targetDb = !params.deps.isSandbox && params.deps.rawDb ? params.deps.rawDb : params.deps.db;
      if (anyDelivered || results.every((r) => r.status === 'skipped_unconfigured')) {
        await targetDb.collection(DISPATCH_COLLECTION).updateOne(
          { _id: lockId as any },
          { $set: { status: statusLabel, recipients, completedAt: nowIso, results } }
        );
      } else {
        // Release lock on transient SMTP transport error so the next 1-minute tick can retry cleanly
        await targetDb.collection(DISPATCH_COLLECTION).deleteOne({ _id: lockId as any }).catch(() => {});
      }
    }

    // Record lastSent metadata on hotel schedule durably when sent (or scheduled tick completed)
    if (anyDelivered && params.triggerSource === 'scheduled') {
      await commitAuthoritativeStateMutation({
        db: params.deps.db,
        rawDb: params.deps.rawDb,
        mongoClient: params.deps.mongoClient,
        isSandbox: params.deps.isSandbox,
        withLock: params.deps.withLock,
        changedKeys: new Set(['hotels']),
        syncMemState: params.deps.syncMemState,
        syncDomains: params.deps.syncDomains,
        mutate: async (stateData) => {
          const hotelsList: AnyRec[] = Array.isArray(stateData.hotels) ? stateData.hotels : [];
          const idx = hotelsList.findIndex((h) => h && String(h.id) === hotelId);
          if (idx === -1) return { abortPersist: true, result: null };
          const h = hotelsList[idx];
          const cur = normalizeDailySalesSchedule(h.dailySalesReportSchedule, h);
          const nextHotels = [...hotelsList];
          nextHotels[idx] = {
            ...h,
            dailySalesReportSchedule: {
              ...cur,
              lastSentDate: targetDate,
              lastSentAt: nowIso,
              lastStatus: statusLabel,
            },
            updatedAt: nowIso,
          };
          stateData.hotels = nextHotels;
          return { result: true };
        },
      }).catch((err) => {
        console.warn('[Daily Sales Cron] Warning updating lastSentDate:', err?.message || err);
      });
    }

    return {
      ok: true,
      status: 200,
      date: targetDate,
      recipients,
      delivered: anyDelivered,
      deliveryStatus: statusLabel,
      results,
      summary: composed.summary,
    };
  } catch (err) {
    if (claimedLock) {
      const targetDb = !params.deps.isSandbox && params.deps.rawDb ? params.deps.rawDb : params.deps.db;
      await targetDb.collection(DISPATCH_COLLECTION).deleteOne({ _id: lockId as any }).catch(() => {});
    }
    throw err;
  }
}

let dailySalesCronRunning = false;

/** Cron tick: evaluates all active hotels and dispatches due Daily Sales Reports exactly once per day. */
export async function runScheduledDailySalesEmailTick(params: {
  deps: StayOperationDeps;
  dispatchEmail: EmailDispatcherFn;
  now?: Date;
  onlyHotelId?: string;
}): Promise<{ checked: number; due: number; sent: number; skipped: number; errors: number; details: AnyRec[] }> {
  if (dailySalesCronRunning) {
    return { checked: 0, due: 0, sent: 0, skipped: 0, errors: 0, details: [{ skipped: 'tick_in_progress' }] };
  }
  dailySalesCronRunning = true;
  const stats = { checked: 0, due: 0, sent: 0, skipped: 0, errors: 0, details: [] as AnyRec[] };
  try {
    const stateDoc: any = await params.deps.db.collection('pms_app_state').findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const stateData: AnyRec = stateDoc?.data || {};
    const hotelsList: AnyRec[] = Array.isArray(stateData.hotels) ? stateData.hotels : [];
    const now = params.now || new Date();

    for (const hotel of hotelsList) {
      if (!hotel || !hotel.id) continue;
      if (params.onlyHotelId && String(hotel.id) !== String(params.onlyHotelId)) continue;
      if (String(hotel.status || '').toLowerCase() === 'suspended' || String(hotel.status || '').toLowerCase() === 'rejected') {
        continue;
      }
      stats.checked++;
      const schedule = normalizeDailySalesSchedule(hotel.dailySalesReportSchedule, hotel);
      const decision = isDailySalesReportDue({ schedule, now });
      if (!decision.due) {
        stats.skipped++;
        continue;
      }
      stats.due++;
      try {
        const res = await dispatchDailySalesReportForHotel({
          deps: params.deps,
          dispatchEmail: params.dispatchEmail,
          hotel,
          stateData,
          dateYmd: decision.dateYmd,
          triggerSource: 'scheduled',
        });
        if ((res as any).skipped) {
          stats.skipped++;
        } else if (res.ok) {
          stats.sent++;
        } else {
          stats.errors++;
        }
        stats.details.push({ hotelId: hotel.id, date: decision.dateYmd, sendTime: schedule.sendTime, ...res });
      } catch (err: any) {
        stats.errors++;
        stats.details.push({ hotelId: hotel.id, error: err?.message || String(err) });
      }
    }
  } finally {
    dailySalesCronRunning = false;
  }
  return stats;
}
