/**
 * DirectStay PMS — Authoritative Canonical Payment Ledger, Refunds & Undo Check-Out (Phase 5)
 *
 * Guarantees:
 * 1. Single canonical `payment_ledger` MongoDB collection for actual money movement.
 * 2. Preserves unique transaction identities — NEVER deduplicates solely by amount.
 * 3. Strictly separates invoice reversal Credit Notes (`CN/...`) from actual cash/UPI refunds.
 * 4. Retains all collected receipts across Undo Check-Out & prevents double collection on Re-Checkout.
 */

import { Db } from 'mongodb';
import { r2, toPaise, fromPaise } from '../utils/billCalculator';
import { buildStayBill, isActiveInvoice, resolveConsistentInvoiceTotals } from '../utils/stayBilling';
import { deduplicateInvoicesByBooking } from '../utils/invoiceConditions';
import { normalizeBillSettings } from '../utils/billCalculator';
import { normalizeCanonicalPayBucket, normalizePaymentDateYmd } from '../utils/canonicalPayments';
import { getSettledFoodInvoiceSummaryForStay, mergeRetainedPaymentsOnUndoCheckout } from '../utils/undoCheckoutLifecycle';
import { getTodayIst } from '../utils/reportingDates';
import { resolveHotelRecord } from './billingEngine';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  commitAuthoritativeStateMutation,
  releaseIdempotencyKey,
  stampEntityVersion,
} from './persistence';
import type { OpHttpResult, ServerCallerCtx, StayOperationDeps } from './stayOperations';

type AnyRec = Record<string, any>;

export interface PaymentLedgerDoc {
  hotelId: string;
  paymentId: string;
  stayKey: string;
  bookingId?: string;
  checkinId?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  posOrderId?: string;
  entryType: 'advance' | 'settlement' | 'pos_settlement' | 'invoice_payment' | 'refund';
  direction: 'in' | 'out';
  amount: number;
  signedAmount: number;
  method: string;
  modeBucket: 'cash' | 'upi' | 'icici';
  date: string;
  reference?: string;
  notes?: string;
  recordedBy: string;
  createdAt: string;
  updatedAt: string;
}

let paymentLedgerIndexesReady = false;

export async function ensurePaymentLedgerIndexes(db: Db): Promise<void> {
  if (paymentLedgerIndexesReady) return;
  try {
    const col = db.collection('payment_ledger');
    // Independent indexes: create them in parallel (one round trip instead of three after a restart)
    await Promise.all([
      col.createIndex({ hotelId: 1, paymentId: 1 }, { unique: true, name: 'uniq_hotel_payment_id' }),
      col.createIndex({ hotelId: 1, stayKey: 1, date: 1 }, { name: 'idx_hotel_stay_date' }),
      col.createIndex({ hotelId: 1, invoiceId: 1 }, { name: 'idx_hotel_invoice' }),
    ]);
    paymentLedgerIndexesReady = true;
  } catch {
    paymentLedgerIndexesReady = true;
  }
}

export async function upsertPaymentLedgerEntries(
  db: Db,
  entries: PaymentLedgerDoc[]
): Promise<void> {
  if (!Array.isArray(entries) || entries.length === 0) return;
  await ensurePaymentLedgerIndexes(db);
  const col = db.collection('payment_ledger');
  // One bulkWrite round trip instead of one sequential updateOne per entry. Same filters/updates; if a paymentId
  // repeats in the batch the last entry wins, exactly like the old sequential loop (and avoids upsert races).
  const lastByKey = new Map<string, PaymentLedgerDoc>();
  for (const entry of entries) {
    if (!entry || !entry.hotelId || !entry.paymentId || r2(entry.amount) === 0) continue;
    lastByKey.set(`${entry.hotelId}\u0000${entry.paymentId}`, entry);
  }
  if (lastByKey.size === 0) return;
  const ops = Array.from(lastByKey.values()).map((entry) => ({
    updateOne: {
      filter: { hotelId: entry.hotelId, paymentId: entry.paymentId },
      update: {
        $set: {
          stayKey: entry.stayKey,
          bookingId: entry.bookingId,
          checkinId: entry.checkinId,
          invoiceId: entry.invoiceId,
          invoiceNumber: entry.invoiceNumber,
          posOrderId: entry.posOrderId,
          entryType: entry.entryType,
          direction: entry.direction,
          amount: Math.abs(r2(entry.amount)),
          signedAmount: r2(entry.signedAmount),
          method: entry.method,
          modeBucket: entry.modeBucket,
          date: entry.date,
          reference: entry.reference,
          notes: entry.notes,
          recordedBy: entry.recordedBy,
          updatedAt: entry.updatedAt,
        },
        $setOnInsert: {
          hotelId: entry.hotelId,
          paymentId: entry.paymentId,
          createdAt: entry.createdAt,
        },
      },
      upsert: true,
    },
  }));
  await col.bulkWrite(ops as any, { ordered: false });
}

export function buildLedgerDocsFromStayPayments(params: {
  hotelId: string;
  stayKey: string;
  bookingId?: string;
  checkinId?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  posOrderId?: string;
  defaultEntryType: PaymentLedgerDoc['entryType'];
  recordedBy: string;
  nowIso: string;
  payments: AnyRec[];
}): PaymentLedgerDoc[] {
  const { hotelId, stayKey, bookingId, checkinId, invoiceId, invoiceNumber, posOrderId, defaultEntryType, recordedBy, nowIso } = params;
  const out: PaymentLedgerDoc[] = [];
  const seen = new Set<string>();
  const todayIst = getTodayIst();

  (Array.isArray(params.payments) ? params.payments : []).forEach((p, idx) => {
    if (!p) return;
    const rawAmt = r2(Number(p.amount) || 0);
    if (rawAmt === 0) return;
    const notesStr = String(p.notes || p.note || '').trim();
    if (notesStr.toLowerCase().includes('marked as due')) return;
    const paymentId = String(p.id || `${stayKey}:pay:${idx}:${Date.now()}`).trim();
    if (seen.has(paymentId)) return;
    seen.add(paymentId);

    const isRefund =
      rawAmt < 0 ||
      String(p.paymentType || '').toLowerCase() === 'refund' ||
      paymentId.toLowerCase().startsWith('ref-');
    const isAdv =
      !isRefund &&
      (String(p.paymentType || '').toLowerCase().includes('advance') ||
        notesStr.toLowerCase().includes('advance'));
    const method = String(p.paymentMethod || p.method || 'Cash').trim() || 'Cash';
    const date = normalizePaymentDateYmd(p.date || p.dateTime) || todayIst;

    out.push({
      hotelId,
      paymentId,
      stayKey,
      bookingId,
      checkinId,
      invoiceId,
      invoiceNumber,
      posOrderId,
      entryType: isRefund ? 'refund' : isAdv ? 'advance' : defaultEntryType,
      direction: isRefund ? 'out' : 'in',
      amount: Math.abs(rawAmt),
      signedAmount: isRefund ? -Math.abs(rawAmt) : Math.abs(rawAmt),
      method,
      modeBucket: normalizeCanonicalPayBucket(method),
      date,
      reference: p.referenceId || p.referenceNo || p.transactionId || p.reference || undefined,
      notes: notesStr || undefined,
      recordedBy,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  });

  return out;
}

const isRefundAuthorizedRole = (role?: string | null): boolean => {
  const r = String(role || '').trim().toLowerCase();
  return ['superadmin', 'owner', 'hotelowner', 'admin', 'hoteladmin', 'manager', 'accounts'].includes(r);
};

async function runWithLedgerIdempotency(
  deps: StayOperationDeps,
  hotelId: string,
  operation: string,
  idempotencyKey: string,
  fn: () => Promise<OpHttpResult>
): Promise<OpHttpResult> {
  const claim = await claimIdempotencyKey({
    db: deps.db,
    rawDb: deps.rawDb,
    hotelId,
    scope: operation,
    key: idempotencyKey,
    isSandbox: deps.isSandbox,
  });
  if (claim?.action === 'replay' && claim.cachedResponse) {
    return claim.cachedResponse as OpHttpResult;
  }
  try {
    const out = await fn();
    if (claim?.recordId) {
      if (out.status >= 200 && out.status < 300) {
        await completeIdempotencyKey({
          db: deps.db,
          rawDb: deps.rawDb,
          recordId: claim.recordId,
          response: out,
          isSandbox: deps.isSandbox,
        });
      } else {
        await releaseIdempotencyKey({
          db: deps.db,
          rawDb: deps.rawDb,
          recordId: claim.recordId,
          isSandbox: deps.isSandbox,
        });
      }
    }
    return out;
  } catch (err) {
    if (claim?.recordId) {
      await releaseIdempotencyKey({
        db: deps.db,
        rawDb: deps.rawDb,
        recordId: claim.recordId,
        isSandbox: deps.isSandbox,
      });
    }
    throw err;
  }
}

/**
 * Authoritative Stay / Invoice Payment Recording (`POST /api/payments/record`).
 * Preserves unique transaction IDs (`entries[]`), allows legitimate equal-value payments
 * with distinct IDs, rejects double settlement over remaining balance on settled invoices,
 * and persists atomically to `payment_ledger`, `bookings`, `checkins`, `invoices`, `vouchers`, & `auditLogs`.
 */
export async function executeAuthoritativePaymentRecord(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload } = params;
  const bookingId = String(payload.bookingId || '').trim();
  const checkinId = String(payload.checkinId || '').trim();
  const invoiceId = String(payload.invoiceId || '').trim();

  if (!bookingId && !checkinId && !invoiceId) {
    return {
      status: 400,
      body: { success: false, error: 'bookingId, checkinId, or invoiceId is required to record payment.' },
    };
  }

  const rawEntries: AnyRec[] =
    Array.isArray(payload.entries) && payload.entries.length > 0
      ? payload.entries
      : [
          {
            id: payload.paymentId || payload.id,
            amount: payload.amount,
            method: payload.method || payload.paymentMethod || 'Cash',
            paymentType: payload.paymentType,
            date: payload.date,
            reference: payload.reference || payload.transactionId || payload.referenceNo,
            notes: payload.notes,
          },
        ];

  const validEntries = rawEntries
    .filter((e) => e && Number.isFinite(Number(e.amount)) && r2(Number(e.amount)) > 0)
    .map((e, idx) => ({
      id: String(e.id || `PAY-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`).trim(),
      amount: r2(Number(e.amount)),
      method: String(e.method || e.paymentMethod || 'Cash').trim() || 'Cash',
      paymentType: String(e.paymentType || (payload.isAdvance ? 'Advance Deposit' : 'Settle Balance')),
      date: normalizePaymentDateYmd(e.date) || getTodayIst(),
      reference: String(e.reference || e.transactionId || e.referenceNo || '').trim() || undefined,
      notes: String(e.notes || e.note || '').trim() || undefined,
    }));

  if (validEntries.length === 0) {
    return {
      status: 400,
      body: { success: false, error: 'At least one positive payment amount > ₹0 is required.' },
    };
  }

  const idemKey =
    params.idempotencyKey ||
    `pay:${bookingId || checkinId || invoiceId}:${validEntries.map((e) => e.id).join(',')}`;

  return runWithLedgerIdempotency(deps, hotelId, 'payment_record', idemKey, async () => {
    const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
      db: deps.db,
      rawDb: deps.rawDb,
      mongoClient: deps.mongoClient,
      isSandbox: deps.isSandbox,
      withLock: deps.withLock,
      expectedRevision: params.expectedRevision,
      changedKeys: new Set(['bookings', 'checkins', 'invoices', 'vouchers', 'auditLogs']),
      syncMemState: deps.syncMemState,
      syncDomains: deps.syncDomains,
      mutate: async (stateData, ctx) => {
        const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
        const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
        const invoicesList: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
        const vouchersList: AnyRec[] = Array.isArray(stateData.vouchers) ? stateData.vouchers : [];

        const targetInv = invoiceId
          ? invoicesList.find((i) => i && (i.hotelId || 'hotel-1') === hotelId && (i.id === invoiceId || i.invoiceNumber === invoiceId)) || null
          : null;

        const bkgLookup = bookingId || targetInv?.bookingId || checkinId;
        const ciLookup = checkinId || targetInv?.checkInId || bookingId;

        const dbBooking =
          bookingsList.find((b) => b && (b.hotelId || 'hotel-1') === hotelId && (b.id === bkgLookup || b.bookingNo === bkgLookup)) ||
          null;
        const dbCheckin =
          checkinsList.find(
            (c) => c && (c.hotelId || 'hotel-1') === hotelId && (c.id === ciLookup || c.bookingId === (dbBooking?.id || bkgLookup))
          ) || null;

        if (!targetInv && !dbBooking && !dbCheckin) {
          return {
            abortPersist: true,
            result: { status: 404, body: { success: false, error: 'Target stay or invoice record not found.' } },
          };
        }

        const totalNewPaise = validEntries.reduce((s, e) => s + toPaise(e.amount), 0);
        const totalNew = fromPaise(totalNewPaise);
        const todayIst = getTodayIst();
        const stayKey = String(dbBooking?.id || dbCheckin?.id || targetInv?.bookingId || targetInv?.id);
        const recordedBy = `${caller.username || caller.role || 'Staff'} (${caller.role || 'Staff'})`;

        // If targeted by Booking/Check-In WITHOUT an invoiceId and an active finalized primary invoice exists,
        // check whether Hub is attempting an unauthorized post-finalization mutation vs collecting a real unpaid balance.
        const stayKeySet = new Set([dbBooking?.id, dbCheckin?.id, dbCheckin?.bookingId, targetInv?.id].filter(Boolean).map(String));
        const activeFinalizedStayInv =
          targetInv ||
          invoicesList.find(
            (inv) =>
              inv &&
              (inv.hotelId || 'hotel-1') === hotelId &&
              isActiveInvoice(inv) &&
              !inv.isSeparateInvoice &&
              (inv.isFinalInvoice === true || inv.invoiceStatus === 'Finalized') &&
              (stayKeySet.has(String(inv.bookingId || '')) || stayKeySet.has(String(inv.checkInId || '')))
          ) ||
          null;

        if (activeFinalizedStayInv && !targetInv && !payload.allowFinalizedReceivableCollection) {
          return {
            abortPersist: true,
            result: {
              status: 409,
              body: {
                success: false,
                error: `Invoice ${activeFinalizedStayInv.invoiceNumber || activeFinalizedStayInv.id} is already Finalized. Use Post-Checkout Revision or Invoice Settlement for balance collection.`,
              },
            },
          };
        }

        // Invoice receivable settlement validation (prevents duplicate over-collection)
        let updatedInv: AnyRec | null = null;
        if (targetInv) {
          if (!isActiveInvoice(targetInv)) {
            return {
              abortPersist: true,
              result: {
                status: 400,
                body: { success: false, error: `Cannot record payment against ${targetInv.invoiceStatus || 'inactive'} invoice.` },
              },
            };
          }
          const totals = resolveConsistentInvoiceTotals(targetInv);
          const remaining = totals.balance;
          if (remaining <= 0.01) {
            return {
              abortPersist: true,
              result: { status: 409, body: { success: false, duplicate: true, error: 'Duplicate payment prevented: Invoice is already settled in full.' } },
            };
          }
          if (totalNew > remaining + 0.01) {
            return {
              abortPersist: true,
              result: {
                status: 400,
                body: { success: false, error: `Payment amount (₹${totalNew}) exceeds remaining receivable (₹${remaining}).` },
              },
            };
          }
          const existingHist: AnyRec[] = Array.isArray(targetInv.paymentHistory) ? [...targetInv.paymentHistory] : [];
          if (existingHist.length === 0 && totals.receipts > 0) {
            existingHist.push({
              id: `PH-INIT-${targetInv.id}`,
              amount: totals.receipts,
              paymentMethod: targetInv.paymentMethod || 'Cash',
              date: String(targetInv.dateCreated || todayIst).slice(0, 10),
              notes: 'Initial / Advance Payment',
            });
          }
          const existingHistIds = new Set(existingHist.map((h) => String(h?.id || '')).filter(Boolean));
          for (const e of validEntries) {
            if (existingHistIds.has(e.id)) continue;
            existingHist.push({
              id: e.id,
              amount: e.amount,
              paymentMethod: e.method,
              date: e.date,
              referenceNo: e.reference,
              recordedBy,
              notes: e.notes || (totalNew + totals.receipts >= totals.grandTotal - 0.01 ? 'Final Invoice Settlement' : 'Partial Invoice Payment'),
            });
          }
          const nextPaid = r2(totals.receipts + totalNew);
          const nextBal = Math.max(0, r2(totals.grandTotal - nextPaid));
          const isPaidNow = nextBal <= 0.01;
          updatedInv = stampEntityVersion(
            {
              ...targetInv,
              paidAmount: nextPaid,
              amountPaid: nextPaid,
              pendingAmount: nextBal,
              outstandingAmount: nextBal,
              isPaid: isPaidNow,
              paymentStatus: isPaidNow ? 'Paid' : 'Partially Paid',
              paymentMethod: validEntries.length > 1 ? validEntries.map((e) => `${e.method} ₹${e.amount}`).join(' + ') : validEntries[0].method,
              paymentHistory: existingHist,
            },
            targetInv,
            ctx.nowIso,
            caller.username || 'Staff'
          );
          stateData.invoices = invoicesList.map((i) => (i && i.id === targetInv.id ? updatedInv! : i));
        }

        const timeLabel = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
        const newPaymentItems = validEntries.map((e, idx) => ({
          id: e.id,
          bookingId: dbBooking?.id || stayKey,
          amount: e.amount,
          paymentMethod: e.method,
          paymentType: e.paymentType,
          transactionId: e.reference || `TXN-${Date.now()}-${idx}`,
          referenceId: e.reference,
          date: e.date,
          dateTime: e.date,
          time: timeLabel,
          recordedBy: caller.username || 'Reception Desk',
          notes: e.notes || `${e.paymentType} (${e.method})`,
        }));

        let updatedBooking: AnyRec | null = null;
        if (dbBooking) {
          const prevPays: AnyRec[] = Array.isArray(dbBooking.payments) ? dbBooking.payments : [];
          const prevIds = new Set(prevPays.map((p) => String(p?.id || '')).filter(Boolean));
          const addedPays = newPaymentItems.filter((np) => !prevIds.has(np.id));
          const mergedPays = [...addedPays, ...prevPays];
          const prevPaidSum = Number(dbBooking.amountPaid ?? 0);
          const nextPaid = r2(prevPaidSum + addedPays.reduce((s, p) => s + p.amount, 0));
          const grandRef = r2(Number(dbBooking.totalPayable ?? dbBooking.totalAmount ?? updatedInv?.totalAmount ?? 0));
          const nextDue = grandRef > 0 ? Math.max(0, r2(grandRef - nextPaid)) : Math.max(0, r2(Number(dbBooking.dueAmount || 0) - totalNew));
          const completeCheckout = Boolean(payload.completeCheckout);
          updatedBooking = stampEntityVersion(
            {
              ...dbBooking,
              amountPaid: nextPaid,
              dueAmount: nextDue,
              paymentStatus: nextDue <= 0.01 ? 'Fully Paid' : 'Partially Paid',
              payments: mergedPays,
              status: completeCheckout ? 'Checked Out' : dbBooking.status,
              isCheckedOut: completeCheckout ? true : dbBooking.isCheckedOut,
            },
            dbBooking,
            ctx.nowIso,
            caller.username || 'Staff'
          );
          stateData.bookings = bookingsList.map((b) => (b && b.id === dbBooking.id ? updatedBooking! : b));
        }

        let updatedCheckin: AnyRec | null = null;
        if (dbCheckin) {
          const prevCiPays: AnyRec[] = Array.isArray(dbCheckin.payments) ? dbCheckin.payments : [];
          const prevIds = new Set(prevCiPays.map((p) => String(p?.id || '')).filter(Boolean));
          const addedPays = newPaymentItems.filter((np) => !prevIds.has(np.id));
          const mergedPays = [...prevCiPays, ...addedPays];
          const activePays = mergedPays.filter((p) => p && Number(p.amount) !== 0 && !String(p.notes || '').toLowerCase().includes('marked as due'));
          const cashSum = r2(activePays.filter((p) => String(p.paymentMethod || '').toLowerCase().includes('cash')).reduce((s, p) => s + Number(p.amount || 0), 0));
          const onlineSum = r2(activePays.filter((p) => !String(p.paymentMethod || '').toLowerCase().includes('cash')).reduce((s, p) => s + Number(p.amount || 0), 0));
          const advSum = r2(activePays.filter((p) => p.paymentType === 'Advance Deposit').reduce((s, p) => s + Number(p.amount || 0), 0));
          const totalCollectedStay = r2(cashSum + onlineSum);
          const ciTotal = r2(Number(dbCheckin.totalAmount ?? updatedBooking?.totalPayable ?? 0));
          const ciPending = ciTotal > 0 ? Math.max(0, r2(ciTotal - totalCollectedStay)) : 0;

          updatedCheckin = stampEntityVersion(
            {
              ...dbCheckin,
              payments: mergedPays,
              advanceAmount: advSum > 0 ? advSum : dbCheckin.advanceAmount,
              cashAmountPaid: cashSum,
              onlineAmountPaid: onlineSum,
              pendingAmount: ciPending,
            },
            dbCheckin,
            ctx.nowIso,
            caller.username || 'Staff'
          );
          stateData.checkins = checkinsList.map((c) => (c && c.id === dbCheckin.id ? updatedCheckin! : c));
        }

        // Persist canonical Voucher(s) & `payment_ledger` entries
        const partyGuest = String(dbBooking?.customerName || dbBooking?.guestName || dbCheckin?.guestName || targetInv?.guestName || 'Guest');
        const newVouchers = validEntries.map((entry, idx) => ({
          id: `VCH-${entry.id}`,
          hotelId,
          voucherNumber: `RV-${String(Date.now() + idx).slice(-5)}`,
          voucherType: 'Receipt',
          date: entry.date,
          amount: entry.amount,
          paymentMode: entry.method,
          partyName: `${partyGuest}${dbBooking?.bookingNo ? ` (Booking ${dbBooking.bookingNo})` : ''}`,
          category: targetInv ? 'Invoice Receivable Settlement' : 'Room & Folio Settlement',
          referenceNumber: entry.reference || entry.id,
          description: entry.notes || `Payment received via ${entry.method}`,
          createdBy: caller.username || 'Reception Desk',
          sourceType: targetInv ? 'invoice_payment' : 'booking_payment',
          sourceId: targetInv ? targetInv.id : stayKey,
        }));
        const existingVchIds = new Set(vouchersList.map((v) => String(v?.id || '')).filter(Boolean));
        const addedVouchers = newVouchers.filter((v) => !existingVchIds.has(v.id));
        stateData.vouchers = [
          ...addedVouchers,
          ...vouchersList,
        ];

        const ledgerDocs = buildLedgerDocsFromStayPayments({
          hotelId,
          stayKey,
          bookingId: dbBooking?.id,
          checkinId: dbCheckin?.id,
          invoiceId: updatedInv?.id,
          invoiceNumber: updatedInv?.invoiceNumber,
          defaultEntryType: updatedInv ? 'invoice_payment' : 'settlement',
          recordedBy,
          nowIso: ctx.nowIso,
          payments: validEntries,
        });
        await upsertPaymentLedgerEntries(deps.db, ledgerDocs);

        const modeSummary = validEntries.map((e) => `${e.method} ₹${e.amount}`).join(' + ');
        const auditEntry = {
          id: deps.generateAuditId('AUD-PAY'),
          hotelId,
          timestamp: ctx.nowIso,
          dateTime: ctx.nowIso,
          action: updatedInv ? 'Invoice Payment Recorded' : 'Bill Payment Recorded',
          performedBy: recordedBy,
          details: `Recorded payment ₹${totalNew.toLocaleString('en-IN')} via ${modeSummary} for ${partyGuest}${
            updatedInv ? ` (Invoice ${updatedInv.invoiceNumber})` : ''
          }.`,
        };
        stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

        return {
          result: {
            status: 200,
            body: {
              success: true,
              mergeMode: 'upsert',
              stateRevision: ctx.revision,
              recordedTotal: totalNew,
              entries: newPaymentItems,
              ledgerEntries: ledgerDocs,
              booking: updatedBooking,
              checkin: updatedCheckin,
              invoice: updatedInv,
              bookings: updatedBooking ? [updatedBooking] : [],
              checkins: updatedCheckin ? [updatedCheckin] : [],
              invoices: updatedInv ? [updatedInv] : [],
              vouchers: addedVouchers,
              auditLogs: [auditEntry],
            },
          },
        };
      },
    });
    return committed.result;
  });
}

/**
 * Authoritative Explicit Guest Refund Recording (`POST /api/payments/refund`).
 * Separate from Invoice Credit Notes (`CN/...`) — records real outflow to guest in
 * `payment_ledger` (`direction: 'out'`), stay payments, refund vouchers, & audit log.
 */
export async function executeAuthoritativePaymentRefund(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload } = params;
  if (!isRefundAuthorizedRole(caller.rawRole || caller.role)) {
    return {
      status: 403,
      body: { success: false, error: `Forbidden: Role "${caller.rawRole || caller.role}" is not permitted to issue customer refunds.` },
    };
  }

  const bookingId = String(payload.bookingId || '').trim();
  const checkinId = String(payload.checkinId || '').trim();
  const invoiceId = String(payload.invoiceId || '').trim();
  const refundAmt = r2(Number(payload.amount || 0));
  const method = String(payload.method || payload.paymentMethod || 'UPI').trim() || 'UPI';
  const refundDate = normalizePaymentDateYmd(payload.date) || getTodayIst();
  const reason = String(payload.reason || payload.notes || 'Customer Refund Issued').trim();

  if (!bookingId && !checkinId && !invoiceId) {
    return { status: 400, body: { success: false, error: 'bookingId, checkinId, or invoiceId is required for refund.' } };
  }
  if (!Number.isFinite(refundAmt) || refundAmt <= 0) {
    return { status: 400, body: { success: false, error: 'Refund amount must be positive (> ₹0).' } };
  }

  const refundId = String(payload.refundId || payload.id || `REF-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`).trim();
  const idemKey = params.idempotencyKey || `refund:${bookingId || checkinId || invoiceId}:${refundId}`;

  return runWithLedgerIdempotency(deps, hotelId, 'payment_refund', idemKey, async () => {
    const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
      db: deps.db,
      rawDb: deps.rawDb,
      mongoClient: deps.mongoClient,
      isSandbox: deps.isSandbox,
      withLock: deps.withLock,
      expectedRevision: params.expectedRevision,
      changedKeys: new Set(['bookings', 'checkins', 'vouchers', 'auditLogs']),
      syncMemState: deps.syncMemState,
      syncDomains: deps.syncDomains,
      mutate: async (stateData, ctx) => {
        const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
        const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
        const vouchersList: AnyRec[] = Array.isArray(stateData.vouchers) ? stateData.vouchers : [];

        const dbBooking =
          bookingsList.find((b) => b && (b.hotelId || 'hotel-1') === hotelId && (b.id === (bookingId || checkinId) || b.bookingNo === bookingId)) ||
          null;
        const dbCheckin =
          checkinsList.find(
            (c) => c && (c.hotelId || 'hotel-1') === hotelId && (c.id === (checkinId || bookingId) || c.bookingId === (dbBooking?.id || bookingId))
          ) || null;

        if (!dbBooking && !dbCheckin) {
          return { abortPersist: true, result: { status: 404, body: { success: false, error: 'Target stay not found.' } } };
        }

        const existingPays = mergeRetainedPaymentsOnUndoCheckout({
          guestPayments: dbCheckin?.payments,
          bookingPayments: dbBooking?.payments,
        });
        const netCollected = r2(existingPays.reduce((s, p) => s + Number(p.amount || 0), 0));
        const maxRefundable = netCollected > 0 ? netCollected : r2(Number(dbBooking?.amountPaid ?? dbCheckin?.advanceAmount ?? 0));
        if (refundAmt > maxRefundable + 0.01) {
          return {
            abortPersist: true,
            result: {
              status: 400,
              body: {
                success: false,
                error: `Refund ₹${refundAmt} exceeds net collected receipts (₹${maxRefundable}). Cannot create unbacked refund.`,
              },
            },
          };
        }

        const stayKey = String(dbBooking?.id || dbCheckin?.id);
        const recordedBy = `${caller.username || caller.role || 'Admin'} (${caller.role || 'Admin'})`;
        const refEntry = {
          id: refundId,
          bookingId: dbBooking?.id || stayKey,
          amount: -refundAmt,
          paymentMethod: method,
          paymentType: 'Refund',
          transactionId: payload.reference || `REF-${Date.now().toString().slice(-6)}`,
          date: refundDate,
          dateTime: refundDate,
          recordedBy: caller.username || 'Admin',
          notes: reason,
        };

        let updatedBooking: AnyRec | null = null;
        if (dbBooking) {
          const prevPays: AnyRec[] = Array.isArray(dbBooking.payments) ? dbBooking.payments : [];
          const nextPays = [...prevPays, refEntry];
          const netPaid = r2(Math.max(0, Number(dbBooking.amountPaid || 0) - refundAmt));
          updatedBooking = stampEntityVersion(
            {
              ...dbBooking,
              payments: nextPays,
              amountPaid: netPaid,
              refundAmount: r2(Number(dbBooking.refundAmount || 0) + refundAmt),
              paymentStatus: netPaid <= 0 ? 'Refunded' : dbBooking.paymentStatus,
            },
            dbBooking,
            ctx.nowIso,
            caller.username || 'Admin'
          );
          stateData.bookings = bookingsList.map((b) => (b && b.id === dbBooking.id ? updatedBooking! : b));
        }

        let updatedCheckin: AnyRec | null = null;
        if (dbCheckin) {
          const prevCiPays: AnyRec[] = Array.isArray(dbCheckin.payments) ? dbCheckin.payments : [];
          const nextCiPays = [...prevCiPays, refEntry];
          const cashSum = r2(nextCiPays.filter((p) => String(p.paymentMethod || '').toLowerCase().includes('cash')).reduce((s, p) => s + Number(p.amount || 0), 0));
          const onlineSum = r2(nextCiPays.filter((p) => !String(p.paymentMethod || '').toLowerCase().includes('cash')).reduce((s, p) => s + Number(p.amount || 0), 0));
          updatedCheckin = stampEntityVersion(
            {
              ...dbCheckin,
              payments: nextCiPays,
              cashAmountPaid: cashSum,
              onlineAmountPaid: onlineSum,
            },
            dbCheckin,
            ctx.nowIso,
            caller.username || 'Admin'
          );
          stateData.checkins = checkinsList.map((c) => (c && c.id === dbCheckin.id ? updatedCheckin! : c));
        }

        const guestName = String(dbBooking?.customerName || dbBooking?.guestName || dbCheckin?.guestName || 'Guest');
        const refVoucher = {
          id: `VCH-${refundId}`,
          hotelId,
          voucherNumber: `RF-${Date.now().toString().slice(-5)}`,
          voucherType: 'Payment',
          date: refundDate,
          amount: refundAmt,
          paymentMode: method,
          partyName: guestName,
          category: 'Guest Refund',
          referenceNumber: refEntry.transactionId,
          description: reason,
          createdBy: caller.username || 'Admin',
          sourceType: 'refund',
          sourceId: stayKey,
        };
        stateData.vouchers = [refVoucher, ...vouchersList];

        const ledgerDoc: PaymentLedgerDoc = {
          hotelId,
          paymentId: refundId,
          stayKey,
          bookingId: dbBooking?.id,
          checkinId: dbCheckin?.id,
          invoiceId: invoiceId || undefined,
          entryType: 'refund',
          direction: 'out',
          amount: refundAmt,
          signedAmount: -refundAmt,
          method,
          modeBucket: normalizeCanonicalPayBucket(method),
          date: refundDate,
          reference: refEntry.transactionId,
          notes: reason,
          recordedBy,
          createdAt: ctx.nowIso,
          updatedAt: ctx.nowIso,
        };
        await upsertPaymentLedgerEntries(deps.db, [ledgerDoc]);

        const auditEntry = {
          id: deps.generateAuditId('AUD-REF'),
          hotelId,
          timestamp: ctx.nowIso,
          dateTime: ctx.nowIso,
          action: 'Explicit Refund Recorded',
          performedBy: recordedBy,
          details: `Issued explicit refund of ₹${refundAmt.toLocaleString('en-IN')} via ${method} to ${guestName}. Reason: ${reason}.`,
        };
        stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

        return {
          result: {
            status: 200,
            body: {
              success: true,
              mergeMode: 'upsert',
              stateRevision: ctx.revision,
              refund: refEntry,
              ledgerEntry: ledgerDoc,
              booking: updatedBooking,
              checkin: updatedCheckin,
              bookings: updatedBooking ? [updatedBooking] : [],
              checkins: updatedCheckin ? [updatedCheckin] : [],
              vouchers: [refVoucher],
              auditLogs: [auditEntry],
            },
          },
        };
      },
    });
    return committed.result;
  });
}

/**
 * Authoritative Undo Check-Out (`POST /api/billing/checkout/:stayId/undo`).
 * - Reverses finalized primary checkout invoice via immutable Credit Note (`CN/...`) + `Superseded` lock.
 * - Retains ALL real cash/UPI receipts intact in stay & `payment_ledger` (NO phantom refunds).
 * - Excludes already-settled separate Food Bills (`-F`) from reopened folio so Re-Checkout never double-bills food or double-collects.
 */
export async function executeAuthoritativeUndoCheckout(
  deps: StayOperationDeps,
  params: {
    hotelId: string;
    stayId: string;
    caller: ServerCallerCtx;
    payload: AnyRec;
    idempotencyKey?: string;
    expectedRevision?: number | null;
  }
): Promise<OpHttpResult> {
  const { hotelId, caller, payload } = params;
  const stayId = String(params.stayId || payload.checkinId || payload.bookingId || '').trim();
  if (!stayId) {
    return { status: 400, body: { success: false, error: 'stayId is required to undo checkout.' } };
  }

  const idemKey = params.idempotencyKey || `undo:${stayId}:${Date.now()}`;
  return runWithLedgerIdempotency(deps, hotelId, 'undo_checkout', idemKey, async () => {
    const committed = await commitAuthoritativeStateMutation<OpHttpResult>({
      db: deps.db,
      rawDb: deps.rawDb,
      mongoClient: deps.mongoClient,
      isSandbox: deps.isSandbox,
      withLock: deps.withLock,
      expectedRevision: params.expectedRevision,
      changedKeys: new Set(['checkins', 'bookings', 'rooms', 'invoices', 'auditLogs']),
      syncMemState: deps.syncMemState,
      syncDomains: deps.syncDomains,
      mutate: async (stateData, ctx) => {
        const hotel = resolveHotelRecord(stateData, hotelId);
        const bookingsList: AnyRec[] = Array.isArray(stateData.bookings) ? stateData.bookings : [];
        const checkinsList: AnyRec[] = Array.isArray(stateData.checkins) ? stateData.checkins : [];
        const invoicesList: AnyRec[] = Array.isArray(stateData.invoices) ? stateData.invoices : [];
        const roomsList: AnyRec[] = Array.isArray(stateData.rooms) ? stateData.rooms : [];
        const posList: AnyRec[] = Array.isArray(stateData.posOrders) ? stateData.posOrders : [];
        const waterList: AnyRec[] = Array.isArray(stateData.waterBottles) ? stateData.waterBottles : [];

        const hotelCheckins = checkinsList.filter((c) => c && (c.hotelId || 'hotel-1') === hotelId);
        const hotelRooms = roomsList.filter((r) => r && (r.hotelId || 'hotel-1') === hotelId);
        const hotelInvoices = invoicesList.filter((i) => i && (i.hotelId || 'hotel-1') === hotelId);
        const hotelPos = posList.filter((o) => o && (o.hotelId || 'hotel-1') === hotelId);
        const hotelWater = waterList.filter((w) => w && (w.hotelId || 'hotel-1') === hotelId);

        const guest =
          hotelCheckins.find((c) => c.id === stayId || c.bookingId === stayId) || null;
        if (!guest) {
          return { abortPersist: true, result: { status: 404, body: { success: false, error: 'Target checked-out stay not found.' } } };
        }
        if (!guest.checkedOutDateTime && String(guest.status || '').toLowerCase() !== 'checked out') {
          return { abortPersist: true, result: { status: 409, body: { success: false, error: 'Guest stay is already active In-House.' } } };
        }

        // Enforce 24h undo window unless SuperAdmin overrides explicitly
        if (guest.checkedOutDateTime && caller.role !== 'SuperAdmin') {
          const outMs = new Date(guest.checkedOutDateTime).getTime();
          if (Number.isFinite(outMs) && Date.now() - outMs > 24 * 60 * 60 * 1000) {
            return { abortPersist: true, result: { status: 400, body: { success: false, error: 'Undo window (24 hours) is over for this check-out.' } } };
          }
        }

        const stayRoomNumbers = Array.from(
          new Set([guest.roomNumber, ...(Array.isArray(guest.bookedRooms) ? guest.bookedRooms.map((br: AnyRec) => br.roomNumber) : [])].filter(Boolean).map(String))
        );
        const conflict = hotelCheckins.find((c) => {
          if (c.id === guest.id || c.checkedOutDateTime) return false;
          const roomsOfOther = [c.roomNumber, ...(Array.isArray(c.bookedRooms) ? c.bookedRooms.map((br: AnyRec) => br.roomNumber) : [])].filter(Boolean).map(String);
          return roomsOfOther.some((rn) => stayRoomNumbers.includes(rn));
        });
        if (conflict) {
          return {
            abortPersist: true,
            result: {
              status: 409,
              body: {
                success: false,
                error: `Cannot undo: Room ${conflict.roomNumber} is currently occupied by ${String(conflict.guestName || 'another guest')}.`,
              },
            },
          };
        }

        const snap = guest.checkoutUndoSnapshot || null;
        const origCheckedOutDateTime = String(guest.checkedOutDateTime || '').trim();
        const origPlannedCheckOut = String(guest.plannedCheckOutDate || snap?.guest?.checkOutDate || snap?.booking?.checkOutDate || '').slice(0, 10);
        const { checkoutUndoSnapshot: _snap, checkedOutDateTime: _outAt, checkedOutBy: _outBy, ...rest } = guest;

        const matchedUndoBooking =
          bookingsList.find(
            (b) =>
              b &&
              (b.hotelId || 'hotel-1') === hotelId &&
              (b.id === guest.id || (guest.bookingId && b.id === guest.bookingId) || (snap?.booking?.id && b.id === snap.booking.id))
          ) || null;

        const restoredPayments = mergeRetainedPaymentsOnUndoCheckout({
          guestPayments: guest.payments,
          snapPayments: snap?.guest?.payments,
          bookingPayments: matchedUndoBooking?.payments,
        });
        const restoredExtraCharges = Array.isArray(snap?.guest?.extraCharges)
          ? snap.guest.extraCharges
          : (guest.extraCharges || []).filter((ec: AnyRec) => !String(ec?.id || '').startsWith('EC-FINE-'));
        const restoredDiscount =
          snap?.guest?.discount !== undefined
            ? Math.max(0, Number(snap.guest.discount) || 0)
            : Math.max(0, Number(guest.discount ?? guest.discountAmount ?? 0) || 0);

        const activeRetained = restoredPayments.filter((p) => p && Number(p.amount) !== 0 && !String(p.notes || '').toLowerCase().includes('marked as due'));
        const restoredCash = r2(activeRetained.filter((p) => String(p.paymentMethod || '').toLowerCase().includes('cash')).reduce((s, p) => s + (Number(p.amount) || 0), 0));
        const restoredOnline = r2(activeRetained.filter((p) => !String(p.paymentMethod || '').toLowerCase().includes('cash')).reduce((s, p) => s + (Number(p.amount) || 0), 0));
        const restoredAdvance = r2(activeRetained.filter((p) => p.paymentType === 'Advance Deposit').reduce((s, p) => s + (Number(p.amount) || 0), 0));
        const totalRetained = r2(restoredCash + restoredOnline);

        const undoSettledFood = getSettledFoodInvoiceSummaryForStay(hotelInvoices, [guest.id, guest.bookingId, matchedUndoBooking?.id]);
        const restoredDraftCheckin: AnyRec = {
          ...rest,
          checkOutDate: snap?.guest?.checkOutDate || rest.checkOutDate,
          status: 'Active',
          isCheckedOut: false,
          payments: restoredPayments,
          extraCharges: restoredExtraCharges,
          discount: restoredDiscount,
          discountAmount: restoredDiscount,
          advanceAmount: restoredAdvance > 0 ? restoredAdvance : totalRetained,
          cashAmountPaid: restoredCash,
          onlineAmountPaid: restoredOnline,
        };

        const restoredSettings = normalizeBillSettings(hotel);
        const restoredStayBill = buildStayBill({
          booking: matchedUndoBooking
            ? ({ ...matchedUndoBooking, payments: restoredPayments as any, advanceAmount: totalRetained } as any)
            : null,
          checkin: restoredDraftCheckin as any,
          posOrders: hotelPos as any,
          waterBottles: hotelWater as any,
          rooms: hotelRooms as any,
          settings: restoredSettings,
          discountOverride: restoredDiscount,
          ...(undoSettledFood.hasSettledFoodInvoice
            ? {
                excludeFoodOrderNumbers: undoSettledFood.billedPosOrderNumbers,
                excludeAllPriorFood: undoSettledFood.billedPosOrderNumbers.length === 0,
                excludeFoodSettlementPayments: true,
                excludePaymentIds: undoSettledFood.settledFoodPaymentIds,
              }
            : {}),
        });

        const undoActor = caller.username || caller.role || 'Front Desk';
        const restoredGuest = stampEntityVersion(
          {
            ...restoredDraftCheckin,
            totalAmount: restoredStayBill.bill.grandTotal,
            finalAmount: restoredStayBill.bill.grandTotal,
            gstAmount: restoredStayBill.bill.totalTax,
            pendingAmount: restoredStayBill.bill.balance,
            refundDue: restoredStayBill.bill.refundDue,
            checkoutUndoneAt: ctx.nowIso,
            checkoutUndoneBy: undoActor,
          },
          guest,
          ctx.nowIso,
          undoActor
        );
        stateData.checkins = checkinsList.map((c) => (c && c.id === guest.id ? restoredGuest : c));

        // Ensure canonical payment_ledger holds ALL retained payments (never lost across undo)
        const ledgerDocs = buildLedgerDocsFromStayPayments({
          hotelId,
          stayKey: String(matchedUndoBooking?.id || guest.id),
          bookingId: matchedUndoBooking?.id,
          checkinId: guest.id,
          defaultEntryType: 'settlement',
          recordedBy: undoActor,
          nowIso: ctx.nowIso,
          payments: restoredPayments,
        });
        await upsertPaymentLedgerEntries(deps.db, ledgerDocs);

        // Rooms: back to pre-checkout occupied state
        stateData.rooms = roomsList.map((r) => {
          if (!r || (r.hotelId || 'hotel-1') !== hotelId || !stayRoomNumbers.includes(String(r.number))) return r;
          const prior = (snap?.rooms || []).find((pr: AnyRec) => String(pr.number) === String(r.number));
          return {
            ...r,
            status: prior?.status && prior.status !== 'Dirty' ? prior.status : 'Occupied',
            cleaningStatus: prior?.cleaningStatus || 'Clean',
          };
        });

        // Booking: synchronized back to Active Checked-In
        const restoredPayStatus =
          restoredStayBill.bill.grandTotal > 0 && restoredStayBill.bill.balance <= 0
            ? 'Fully Paid'
            : restoredStayBill.bill.receipts > 0
            ? 'Partially Paid'
            : 'Unpaid';
        const undoDateStr = getTodayIst();
        let updatedBooking: AnyRec | null = null;
        if (matchedUndoBooking) {
          const pb = snap?.booking;
          updatedBooking = stampEntityVersion(
            {
              ...matchedUndoBooking,
              checkOutDate: pb?.checkOutDate || matchedUndoBooking.checkOutDate,
              isCheckedIn: pb ? Boolean(pb.isCheckedIn) : true,
              isCompleted: pb ? Boolean(pb.isCompleted) : false,
              isCheckedOut: false,
              status: pb?.status && String(pb.status).toLowerCase() !== 'checkedout' ? pb.status : 'Confirmed',
              payments: restoredPayments.map((p, idx) => ({
                id: p.id || `pay-undo-${matchedUndoBooking.id}-${idx + 1}`,
                bookingId: matchedUndoBooking.id,
                amount: Number(p.amount) || 0,
                paymentMethod: p.paymentMethod,
                paymentType: p.paymentType,
                date: String(p.date || p.dateTime || undoDateStr).slice(0, 10),
                notes: p.notes,
              })),
              advanceAmount: totalRetained,
              amountPaid: totalRetained,
              dueAmount: restoredStayBill.bill.balance,
              totalPayable: restoredStayBill.bill.grandTotal,
              totalAmount: restoredStayBill.bill.grandTotal,
              paymentStatus: restoredPayStatus,
            },
            matchedUndoBooking,
            ctx.nowIso,
            undoActor
          );
          stateData.bookings = bookingsList.map((b) => (b && b.id === matchedUndoBooking.id ? updatedBooking! : b));
        }

        // Invoice Credit Note Reversal
        const targetCheckoutInv =
          hotelInvoices.find(
            (inv) =>
              inv &&
              !inv.isSuperseded &&
              !inv.isCreditNote &&
              inv.invoiceType !== 'Credit Note' &&
              ((snap?.finalInvoiceId && inv.id === snap.finalInvoiceId) ||
                (!inv.isSeparateInvoice && (inv.bookingId === guest.id || inv.checkInId === guest.id)))
          ) || null;

        let creditNoteInvoice: AnyRec | null = null;
        if (targetCheckoutInv) {
          const targetIsFinalized = targetCheckoutInv.isFinalInvoice === true || targetCheckoutInv.invoiceStatus === 'Finalized';
          if (targetIsFinalized) {
            const creditNoteId = `CN-UNDO-${targetCheckoutInv.id}-${Date.now()}`;
            const creditNoteNumber = `CN/${targetCheckoutInv.invoiceNumber}`;
            const resolvedOrig = resolveConsistentInvoiceTotals(targetCheckoutInv);
            const origSub = Math.abs(resolvedOrig.subtotal);
            const origTaxable = Math.abs(resolvedOrig.taxableAmount);
            const origTax = Math.abs(resolvedOrig.totalTax);
            const origCgst = Math.abs(resolvedOrig.cgst);
            const origSgst = Math.abs(resolvedOrig.sgst);
            const origFinal = Math.abs(resolvedOrig.grandTotal);

            const reversedLedgerLines = Array.isArray(targetCheckoutInv.ledgerLines)
              ? targetCheckoutInv.ledgerLines
                  .filter((l: AnyRec) => l && l.type !== 'receipt')
                  .map((l: AnyRec) => ({ ...l, charges: -Math.abs(Number(l.charges || 0)), receipts: 0 }))
              : undefined;
            const reversedTaxRows = Array.isArray(targetCheckoutInv.taxRows)
              ? targetCheckoutInv.taxRows.map((tr: AnyRec) => ({
                  ...tr,
                  taxable: -Math.abs(Number(tr.taxable || 0)),
                  cgst: -Math.abs(Number(tr.cgst || 0)),
                  sgst: -Math.abs(Number(tr.sgst || 0)),
                  tax: -Math.abs(Number(tr.tax || 0)),
                }))
              : undefined;
            const reversedPaymentsAudit = Array.isArray(targetCheckoutInv.paymentHistory)
              ? targetCheckoutInv.paymentHistory.map((p: AnyRec) => ({ ...p }))
              : [];

            const snapshotBackfillFor = (inv: AnyRec): Record<string, any> => {
              const out: Record<string, any> = {};
              if (!inv.arrivalTime && guest.arrivalTime) out.arrivalTime = guest.arrivalTime;
              if (!inv.checkedOutDateTime && origCheckedOutDateTime) out.checkedOutDateTime = origCheckedOutDateTime;
              if (!inv.plannedCheckOutDate && origPlannedCheckOut && String(inv.checkOutDate || '').slice(0, 10) !== origPlannedCheckOut) {
                out.plannedCheckOutDate = origPlannedCheckOut;
                out.isEarlyCheckOut = true;
              }
              return out;
            };

            creditNoteInvoice = {
              ...targetCheckoutInv,
              ...snapshotBackfillFor(targetCheckoutInv),
              id: creditNoteId,
              hotelId,
              invoiceNumber: creditNoteNumber,
              invoiceType: 'Credit Note',
              isCreditNote: true,
              isSeparateInvoice: true,
              isFinalInvoice: true,
              invoiceStatus: 'Finalized',
              isSuperseded: false,
              supersededByInvoiceId: undefined,
              supersededByInvoiceNumber: undefined,
              supersededAt: undefined,
              parentInvoiceId: targetCheckoutInv.id,
              originalInvoiceNumber: targetCheckoutInv.invoiceNumber,
              reversedPayments: reversedPaymentsAudit,
              dateCreated: undoDateStr,
              date: undoDateStr,
              subtotal: -origSub,
              taxableAmount: -origTaxable,
              gst: -origTax,
              taxAmount: -origTax,
              cgst: -origCgst,
              sgst: -origSgst,
              finalAmount: -origFinal,
              totalAmount: -origFinal,
              advancePaid: 0,
              paidAmount: 0,
              amountPaid: 0,
              pendingAmount: 0,
              outstandingAmount: 0,
              isPaid: true,
              paymentStatus: 'Refunded',
              paymentHistory: [],
              ledgerLines: reversedLedgerLines,
              taxRows: reversedTaxRows,
              notes: `Credit Note / Reversal for Undo Check-Out of ${targetCheckoutInv.invoiceNumber} by ${undoActor} (${ctx.nowIso})`,
            };

            // Lock superseded original number in registry so it is NEVER reused
            if (targetCheckoutInv.invoiceNumber) {
              await deps.db.collection('invoice_registry').updateOne(
                { hotelId, invoiceNumberUpper: String(targetCheckoutInv.invoiceNumber).trim().toUpperCase() },
                {
                  $set: {
                    status: 'Superseded',
                    supersededByInvoiceId: creditNoteId,
                    supersededByInvoiceNumber: creditNoteNumber,
                    supersededAt: ctx.nowIso,
                    updatedAt: ctx.nowIso,
                  },
                }
              ).catch(() => {});
            }

            const supersededList = invoicesList.map((inv) => {
              if (!inv) return inv;
              if (inv.id === targetCheckoutInv.id) {
                return {
                  ...inv,
                  ...snapshotBackfillFor(inv),
                  isSuperseded: true,
                  invoiceStatus: 'Superseded',
                  supersededByInvoiceId: creditNoteId,
                  supersededByInvoiceNumber: creditNoteNumber,
                  supersededAt: ctx.nowIso,
                };
              }
              return inv;
            });
            stateData.invoices = deduplicateInvoicesByBooking([creditNoteInvoice as any, ...supersededList]);
          } else if (snap) {
            if (snap.hadInvoice && snap.invoice) {
              stateData.invoices = invoicesList.map((inv) =>
                inv && (inv.id === snap.invoice.id || inv.id === snap.finalInvoiceId) ? snap.invoice : inv
              );
            } else if (snap.finalInvoiceId) {
              stateData.invoices = invoicesList.filter((inv) => inv && inv.id !== snap.finalInvoiceId);
            }
          }
        }

        const auditEntry = {
          id: deps.generateAuditId('AUD-UNDO'),
          hotelId,
          timestamp: ctx.nowIso,
          dateTime: ctx.nowIso,
          action: 'Check-Out Reverted (Authoritative)',
          performedBy: `${undoActor} (${caller.role || 'Staff'})`,
          details: `Check-out of ${guest.guestName} (Room ${guest.roomNumber}) reverted by ${undoActor}.${
            creditNoteInvoice ? ` Finalized invoice ${targetCheckoutInv?.invoiceNumber} superseded via Credit Note ${creditNoteInvoice.invoiceNumber}.` : ''
          } Retained receipts: ₹${totalRetained}. Guest is In-House again.`,
        };
        stateData.auditLogs = [auditEntry, ...(Array.isArray(stateData.auditLogs) ? stateData.auditLogs : [])];

        const stayIdSet = new Set(
          [guest.id, guest.bookingId, matchedUndoBooking?.id, stayId].filter(Boolean).map(String)
        );
        const removedDraftInvoice = Boolean(
          !creditNoteInvoice && snap && !snap.hadInvoice && snap.finalInvoiceId
        );
        const stayInvoicesAfterUndo = (stateData.invoices as AnyRec[]).filter(
          (i) =>
            i &&
            (i.hotelId || 'hotel-1') === hotelId &&
            (stayIdSet.has(String(i.bookingId || '')) ||
              (creditNoteInvoice && i.id === creditNoteInvoice.id) ||
              (targetCheckoutInv && i.id === targetCheckoutInv.id) ||
              (snap?.invoice && i.id === snap.invoice.id))
        );
        const changedRoomsAfterUndo = (stateData.rooms as AnyRec[]).filter(
          (r) =>
            r &&
            (r.hotelId || 'hotel-1') === hotelId &&
            stayRoomNumbers.includes(String(r.number))
        );

        return {
          result: {
            status: 200,
            body: {
              success: true,
              mergeMode: removedDraftInvoice ? 'replace' : 'upsert',
              stateRevision: ctx.revision,
              checkin: restoredGuest,
              booking: updatedBooking,
              creditNote: creditNoteInvoice,
              retainedTotal: totalRetained,
              checkins: removedDraftInvoice
                ? (stateData.checkins as AnyRec[]).filter((c) => c && (c.hotelId || 'hotel-1') === hotelId)
                : [restoredGuest],
              bookings: removedDraftInvoice
                ? (stateData.bookings as AnyRec[]).filter((b) => b && (b.hotelId || 'hotel-1') === hotelId)
                : updatedBooking
                ? [updatedBooking]
                : [],
              rooms: removedDraftInvoice
                ? (stateData.rooms as AnyRec[]).filter((r) => r && (r.hotelId || 'hotel-1') === hotelId)
                : changedRoomsAfterUndo,
              invoices: removedDraftInvoice
                ? (stateData.invoices as AnyRec[]).filter((i) => i && (i.hotelId || 'hotel-1') === hotelId)
                : stayInvoicesAfterUndo,
              auditLogs: [auditEntry],
            },
          },
        };
      },
    });
    return committed.result;
  });
}
