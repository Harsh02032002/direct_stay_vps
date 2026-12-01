import 'dotenv/config';
import dns from 'node:dns';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BSON, MongoClient, type Db, type Document } from 'mongodb';
import { buildAuthoritativeHubSummary } from '../src/server/financeReports';
import { r2 } from '../src/utils/billCalculator';
import { collectCanonicalStayPayments, normalizePaymentDateYmd } from '../src/utils/canonicalPayments';
import { computeDailyCollectionSheet } from '../src/utils/dailyCollectionEngine';
import { isActiveFinanceHubInvoice, isFoodOnlyFinanceHubInvoice } from '../src/utils/financeHubBilling';

dns.setDefaultResultOrder('ipv4first');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const HOTEL_ID = 'hotel-1793886802242';
const DB_NAME = 'hotel';
const STATE_ID = 'FULL_PMS_BACKUP';
const DOMAINS = ['bookings', 'checkins', 'invoices'] as const;
type Domain = typeof DOMAINS[number];
type Row = Document;
type DomainRows = Record<Domain, Row[]>;
const isTarget = (row: Row) => row?.hotelId === HOTEL_ID;
const args = process.argv.slice(2);
const apply = args.includes('--apply');
if (args.length > 1 || args.some((arg) => !['--apply', '--dry-run'].includes(arg))) {
  throw new Error('Usage: tsx scripts/repair-hotel-raj-backdated-data.ts [--dry-run | --apply]');
}

function fixDate(raw: unknown): unknown {
  return typeof raw === 'string'
    ? raw.replace(/^(2026-11-)0(1[0-9]|2[0-9]|30)(?=$|[T ,])/, '$1$2')
    : raw;
}

function normalizeDates(row: Row): Row {
  const next = { ...row };
  for (const key of ['bookingDate', 'checkInDate', 'checkOutDate', 'checkedOutDateTime', 'dateCreated', 'date', 'invoiceDate']) {
    if (key in next) next[key] = fixDate(next[key]);
  }
  for (const key of ['payments', 'paymentHistory']) {
    if (Array.isArray(next[key])) {
      next[key] = next[key].map((p: Row) => {
        if (!p) return p;
        const patched: Row = { ...p };
        if ('date' in patched) patched.date = fixDate(patched.date);
        if ('dateTime' in patched) patched.dateTime = fixDate(patched.dateTime);
        return patched;
      });
    }
  }
  return next;
}

function backdatedWindow(stay: Row, checkin?: Row) {
  const start = normalizePaymentDateYmd(checkin?.checkInDate || stay.checkInDate);
  const end = normalizePaymentDateYmd(checkin?.checkOutDate || stay.checkOutDate);
  const historical = (stay.isBackDated === true || checkin?.isBackDated === true) &&
    start >= '2026-10-01' && end <= '2026-11-30' && end >= start;
  return {
    start,
    end,
    misStamped(value: unknown) {
      const day = normalizePaymentDateYmd(value);
      return historical && day >= '2026-11-26' && day <= '2026-12-01' && day > end;
    },
  };
}

function repair(rows: DomainRows): DomainRows {
  const bookings = rows.bookings.map(normalizeDates);
  const checkins = rows.checkins.map(normalizeDates);
  const invoices = rows.invoices.map(normalizeDates);
  const bookingByKey = new Map<string, Row>();
  const checkinByKey = new Map<string, Row>();
  for (const b of bookings) {
    for (const key of [b.id, b.bookingNo].filter(Boolean)) bookingByKey.set(String(key), b);
  }
  for (const c of checkins) {
    for (const key of [c.id, c.bookingId, c.bookingNo].filter(Boolean)) checkinByKey.set(String(key), c);
  }
  const patchPayments = (row: Row, window: ReturnType<typeof backdatedWindow>, key: 'payments' | 'paymentHistory') => {
    if (!Array.isArray(row[key])) return;
    row[key] = row[key].map((p: Row) => {
      if (!p) return p;
      const rawDate = p.date || p.dateTime;
      if (!window.misStamped(rawDate)) return p;
      const id = String(p.id || '');
      const notes = String(p.notes || '').toLowerCase();
      let targetDay: string | null = null;
      if (/^PAY-.+-checkin(?:-sp-\d+)?$/i.test(id) || notes.includes('check-in')) {
        targetDay = window.start;
      } else if (/^PAY-CO-/i.test(id) || notes.includes('checkout') || notes.includes('final')) {
        targetDay = window.end;
      }
      if (!targetDay) return p;
      const updated: Row = { ...p, date: targetDay };
      if ('dateTime' in updated && updated.dateTime) {
        updated.dateTime = `${targetDay}T12:00:00`;
      }
      return updated;
    });
  };
  for (const b of bookings) {
    const c = checkinByKey.get(String(b.id)) || checkinByKey.get(String(b.bookingNo));
    if (b.checkedOutDateTime || c?.checkedOutDateTime) {
      b.status = 'CheckedOut';
      b.isCheckedOut = true;
    }
    const window = backdatedWindow(b, c);
    if (window.misStamped(b.bookingDate)) b.bookingDate = window.start;
    patchPayments(b, window, 'payments');
  }
  for (const c of checkins) {
    const b = bookingByKey.get(String(c.bookingId || c.id)) || bookingByKey.get(String(c.bookingNo));
    const window = backdatedWindow(b || c, c);
    if (window.misStamped(c.bookingDate)) c.bookingDate = window.start;
    if (window.misStamped(c.checkedOutDateTime)) c.checkedOutDateTime = `${window.end}T12:00:00`;
    patchPayments(c, window, 'payments');
  }
  const groups = new Map<string, { booking?: Row; checkin?: Row; invoices: Row[] }>();
  for (const inv of invoices) {
    if (!isActiveFinanceHubInvoice(inv)) continue;
    const keys = [inv.bookingId, inv.checkInId, inv.checkinId, inv.bookingNo].filter(Boolean).map(String);
    const checkin = keys.map((key) => checkinByKey.get(key)).find(Boolean);
    const booking = [...keys, String(checkin?.bookingId || '')].map((key) => bookingByKey.get(key)).find(Boolean);
    if (!booking && !checkin) continue;
    const window = backdatedWindow(booking || checkin!, checkin);
    if (!inv.revisedAt && window.misStamped(inv.dateCreated || inv.date)) {
      inv.dateCreated = window.end;
      inv.date = window.end;
    }
    patchPayments(inv, window, 'paymentHistory');
    const key = String(booking?.id || checkin?.id);
    if (!groups.has(key)) groups.set(key, { booking, checkin, invoices: [] });
    groups.get(key)!.invoices.push(inv);
  }
  for (const group of groups.values()) {
    const canonical = collectCanonicalStayPayments({ booking: group.booking, checkin: group.checkin });
    if (!canonical.length) continue;
    const assigned = new Set<string>();
    const paidByInvoice = new Map<Row, number>();
    for (const inv of group.invoices) {
      const ids = new Set((Array.isArray(inv.paymentHistory) ? inv.paymentHistory : []).map((p: Row) => String(p?.id || '')));
      const matches = canonical.filter((p) => ids.has(p.id) && !assigned.has(p.id));
      matches.forEach((p) => assigned.add(p.id));
      paidByInvoice.set(inv, r2(matches.reduce((sum, p) => sum + p.amount, 0)));
    }
    const unmatched = canonical.filter((p) => !assigned.has(p.id));
    const primary = group.invoices.filter((inv) => !isFoodOnlyFinanceHubInvoice(inv));
    if (unmatched.length && primary.length !== 1) continue;
    if (primary.length === 1) {
      paidByInvoice.set(primary[0], r2((paidByInvoice.get(primary[0]) || 0) + unmatched.reduce((sum, p) => sum + p.amount, 0)));
    }
    for (const [inv, rawPaid] of paidByInvoice) {
      if (isFoodOnlyFinanceHubInvoice(inv) && rawPaid === 0) continue;
      const paid = Math.max(0, rawPaid);
      const total = r2(Number(inv.finalAmount ?? inv.totalAmount ?? inv.grandTotal) || 0);
      const pending = Math.max(0, r2(total - paid));
      Object.assign(inv, {
        paidAmount: paid, amountPaid: paid, pendingAmount: pending, outstandingAmount: pending,
        paymentStatus: pending === 0 ? 'Paid' : paid > 0 ? 'Partially Paid' : 'Unpaid',
        isPaid: pending === 0,
      });
    }
  }
  return { bookings, checkins, invoices };
}

function selectSnapshot(state: Row): DomainRows {
  return Object.fromEntries(DOMAINS.map((key) => [key, (state[key] || []).filter(isTarget)])) as DomainRows;
}

function mergeSnapshot(state: Row, repaired: DomainRows): Row {
  const next = { ...state };
  for (const key of DOMAINS) {
    let index = 0;
    next[key] = (state[key] || []).map((row: Row) => isTarget(row) ? repaired[key][index++] : row);
  }
  return next;
}

async function preview(db: Db, state: Row) {
  // Use the production calculator with an in-memory snapshot and read-only closing records.
  const previewDb = {
    collection(name: string) {
      if (name === 'pms_app_state') return { findOne: async () => ({ data: state }) };
      if (name === 'daily_closings') return db.collection(name);
      throw new Error(`Unexpected preview collection: ${name}`);
    },
  } as unknown as Db;
  const result: Record<string, unknown> = {};
  const ranges: Array<[string, string | undefined, string | undefined]> = [
    ['2026-12-01', '2026-12-01', '2026-12-01'],
    ['2026-12-02', '2026-12-02', '2026-12-02'],
    ['Oct 2026', '2026-10-01', '2026-10-31'],
    ['Nov 2026', '2026-11-01', '2026-11-30'],
    ['All Dates', undefined, undefined],
  ];
  for (const [label, fromDate, toDate] of ranges) {
    const report = await buildAuthoritativeHubSummary(previewDb, {
      hotelId: HOTEL_ID,
      date: label === '2026-12-01' ? '2026-12-01' : '2026-12-02',
      ...(fromDate ? { fromDate, toDate } : {}),
    });
    const billing = report.billingSummary;
    result[label] = {
      billing: billing?.totalBillingGross,
      preTax: billing?.totalOperatingRevenue,
      gst: billing?.gstBreakdown?.totalOutputGst,
      received: r2(report.financialSummary?.profitability.totalOperatingCashInflow || 0),
      receivedByMethod: Object.fromEntries(Object.entries(report.financialSummary?.cashAndBank.byMethod || {})
        .map(([method, totals]) => [method, r2((totals as { inflow: number }).inflow || 0)])),
      pending: billing?.totalPendingBalanceDue,
      pendingCount: billing?.pendingDueItems?.length,
      receivedInRangeForRangeBills: billing?.receivedInRangeForRangeBills,
      priorPeriodPaymentsApplied: billing?.priorPeriodPaymentsApplied,
      otherPeriodBillsSettledInRange: billing?.otherPeriodBillsSettledInRange,
      excessPaymentsOnRangeBills: billing?.excessPaymentsOnRangeBills,
      allDatesPending: billing?.allDatesPendingBalanceDue,
      allDatesPendingCount: billing?.allDatesPendingCount,
      inHousePending: billing?.activeInHousePendingDue,
      inHousePendingCount: billing?.activeInHousePendingCount,
    };
  }
  const hotel = (state.hotels || []).find((h: Row) => h?.id === HOTEL_ID);
  const dcsDec1 = computeDailyCollectionSheet({
    selectedDate: '2026-12-01',
    todayYmdOverride: '2026-12-02',
    rooms: (state.rooms || []).filter(isTarget),
    bookings: (state.bookings || []).filter(isTarget),
    checkins: (state.checkins || []).filter(isTarget),
    invoices: (state.invoices || []).filter(isTarget),
    expenses: (state.expenses || []).filter(isTarget),
    posOrders: (state.posOrders || []).filter(isTarget),
    hotelSettings: hotel,
  });
  result['DCS 2026-12-01'] = {
    rows: dcsDec1.reportRows.length,
    totalPayment: dcsDec1.totals.totalPayment,
    cash: dcsDec1.totals.cash,
    upi: dcsDec1.totals.upi,
    card: dcsDec1.totals.icici,
  };
  return result;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  if (!process.env.MONGODB_URI && !process.env.MONGO_URI) {
    throw new Error('Set MONGODB_URI (or MONGO_URI) for the authorized database connection.');
  }
  const client = new MongoClient(process.env.MONGODB_URI || process.env.MONGO_URI!, { serverSelectionTimeoutMS: 8000 });
  try {
    const db = client.db(DB_NAME);
    const stateCollection = db.collection<Row>('pms_app_state');
    const idFilter = { _id: STATE_ID as unknown as import('mongodb').ObjectId };
    const document = await stateCollection.findOne(idFilter);
    if (!document?.data?.hotels?.some((h: Row) => h.id === HOTEL_ID)) throw new Error('Target hotel missing from snapshot.');
    const snapshotRows = selectSnapshot(document.data);
    const repairedSnapshot = repair(snapshotRows);
    const merged: Row = {
      ...mergeSnapshot(document.data, repairedSnapshot),
      // The Finance Hub caches by revision. Keep the simulated after-state distinct.
      _stateRevision: Number(document.data._stateRevision || 0) + 1,
    };
    const mirrorRows = Object.fromEntries(await Promise.all(DOMAINS.map(async (key) =>
      [key, await db.collection(key).find({ hotelId: HOTEL_ID }).toArray()]
    ))) as DomainRows;
    // Link against the complete snapshot where a domain mirror has missing companion records.
    const mirrorInputs = Object.fromEntries(DOMAINS.map((key) => {
      const rowsById = new Map(snapshotRows[key].map((row) => [String(row.id), row]));
      for (const row of mirrorRows[key]) rowsById.set(String(row.id), row);
      return [key, [...rowsById.values()]];
    })) as DomainRows;
    const repairedMirrors = repair(mirrorInputs);
    const changes = DOMAINS.flatMap((key) => {
      const updatedById = new Map(repairedMirrors[key].map((row) => [String(row.id), row]));
      return mirrorRows[key].flatMap((before) => {
        const after = updatedById.get(String(before.id));
        return after && !same(before, after) ? [{ key, before, after }] : [];
      });
    });
    const snapshotChanges = Object.fromEntries(DOMAINS.map((key) => [
      key, snapshotRows[key].filter((row, index) => !same(row, repairedSnapshot[key][index])).length,
    ]));
    console.log(JSON.stringify({
      mode: apply ? 'apply' : 'dry-run', database: DB_NAME, hotelId: HOTEL_ID,
      snapshotChanges, mirrorChanges: Object.fromEntries(DOMAINS.map((key) => [key, changes.filter((c) => c.key === key).length])),
      before: await preview(db, document.data), after: await preview(db, merged),
    }, null, 2));
    if (!apply || (!Object.values(snapshotChanges).some(Boolean) && !changes.length)) return;

    const backupDir = resolve('backups');
    await mkdir(backupDir, { recursive: true });
    const backup = resolve(backupDir, `raj-backdated-repair-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    await writeFile(backup, BSON.EJSON.stringify({
      database: DB_NAME, hotelId: HOTEL_ID, snapshotId: STATE_ID, updatedAt: document.updatedAt,
      revision: document.data._stateRevision, snapshot: snapshotRows, domainCollections: mirrorRows,
    }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(`Backup written to ${backup}`);

    await client.withSession((session) => session.withTransaction(async () => {
      const current = await stateCollection.findOne(idFilter, {
        session,
        projection: { 'data._stateRevision': 1 },
      });
      if (!current || Number(current.data?._stateRevision || 0) !== Number(document.data?._stateRevision || 0)) {
        throw new Error('Snapshot revision changed since preview. Review a fresh dry-run.');
      }
      for (const key of DOMAINS) {
        const domainChanges = changes.filter((c) => c.key === key);
        if (!domainChanges.length) continue;
        const collection = db.collection(key);
        const ops = domainChanges.map(({ before, after }) => {
          const { _id: _omitId, ...replacementBody } = after;
          return {
            replaceOne: {
              filter: { _id: before._id, hotelId: HOTEL_ID },
              replacement: replacementBody,
            },
          };
        });
        const res = await collection.bulkWrite(ops, { session, ordered: true });
        if (res.matchedCount !== domainChanges.length) {
          throw new Error(`Domain bulkWrite mismatch for ${key}: matched ${res.matchedCount}/${domainChanges.length}`);
        }
      }
      if (Object.values(snapshotChanges).some(Boolean)) {
        const now = new Date().toISOString();
        await stateCollection.updateOne(idFilter, {
          $set: {
            'data.bookings': merged.bookings, 'data.checkins': merged.checkins, 'data.invoices': merged.invoices,
            'data._stateRevision': Number(document.data._stateRevision || 0) + 1,
            'data._stateUpdatedAt': now, updatedAt: now,
          },
        }, { session });
      }
    }));
    console.log('Repair transaction committed.');
  } finally {
    await client.close();
  }
}

main().catch((error: any) => {
  // Driver failures can include connection details. Print only safe error metadata.
  if (/^Mongo/.test(String(error?.name || ''))) {
    console.error(`Database operation failed (${error.name}, code=${error.code ?? 'n/a'}, codeName=${error.codeName ?? 'n/a'}).`);
  } else {
    console.error(error?.message || String(error));
  }
  process.exitCode = 1;
});
