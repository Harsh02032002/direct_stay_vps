import { Db, MongoClient } from 'mongodb';

export class StateConflictError extends Error {
  readonly status = 409;
  readonly latestRevision: number;
  constructor(message: string, latestRevision: number) {
    super(message);
    this.name = 'StateConflictError';
    this.latestRevision = latestRevision;
  }
}

export class IdempotencyConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

/** Deep-clones plain JSON state structures safely without sharing mutable array references. */
export function cloneStateSafe<T>(value: T): T {
  try {
    if (typeof structuredClone === 'function') {
      return structuredClone(value);
    }
  } catch {
    // Fallback for any non-clonable property
  }
  return JSON.parse(JSON.stringify(value));
}

/** Extracts the monotonic state revision integer stored on pms_app_state data. */
export function getStateRevision(stateData: Record<string, any> | null | undefined): number {
  const raw = Number(stateData?._stateRevision ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

/** Stamps a monotonically increasing optimistic _version and audit metadata on an entity record. */
export function stampEntityVersion<T extends Record<string, any>>(
  entity: T,
  prevEntity?: Record<string, any> | null,
  nowIso = new Date().toISOString(),
  actor?: string
): T {
  const prevVer = Number(prevEntity?._version ?? entity?._version ?? 0);
  const nextVer = Number.isFinite(prevVer) && prevVer >= 0 ? Math.floor(prevVer) + 1 : 1;
  return {
    ...entity,
    _version: nextVer,
    updatedAt: nowIso,
    ...(actor ? { updatedBy: actor } : {}),
  };
}

let cachedReplicaSetSupport: { client: MongoClient; supported: boolean } | null = null;
let idempotencyIndexEnsured = false;
const completedIdempotencyCache = new Map<string, any>();

function rememberCompletedIdempotency(recordId: string, response: any) {
  if (!recordId) return;
  completedIdempotencyCache.set(recordId, response);
  if (completedIdempotencyCache.size > 500) {
    const firstKey = completedIdempotencyCache.keys().next().value;
    if (firstKey) completedIdempotencyCache.delete(firstKey);
  }
}

/** Detects once per client connection whether MongoDB supports multi-document transactions. */
export async function isReplicaSetTransactionsSupported(client: MongoClient | null | undefined): Promise<boolean> {
  if (!client) return false;
  if (cachedReplicaSetSupport && cachedReplicaSetSupport.client === client) {
    return cachedReplicaSetSupport.supported;
  }
  let supported = false;
  try {
    const info = await client.db('admin').command({ hello: 1 });
    supported = Boolean(info && (info.setName || info.msg === 'isdbgrid'));
  } catch {
    supported = false;
  }
  cachedReplicaSetSupport = { client, supported };
  return supported;
}

/** Executes fn inside a Mongo multi-document transaction when replica-set supported, else runs directly. */
export async function runWithOptionalMongoTransaction<T>(
  client: MongoClient | null | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const canTx = await isReplicaSetTransactionsSupported(client);
  if (!canTx || !client) {
    return fn();
  }
  const session = client.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn();
    });
    return result;
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (msg.includes('Transaction numbers are only allowed on a replica set')) {
      cachedReplicaSetSupport = { client, supported: false };
      return fn();
    }
    throw err;
  } finally {
    await session.endSession().catch(() => {});
  }
}

export interface IdempotencyClaimResult {
  action: 'execute' | 'replay';
  recordId: string;
  cachedResponse?: any;
}

/**
 * Claims an idempotency key in MongoDB `idempotency_keys` (or sandbox collection).
 * Returns `{ action: 'replay', cachedResponse }` if a previous completed call exists.
 */
export async function claimIdempotencyKey(params: {
  db: Db;
  rawDb?: Db | null;
  hotelId: string;
  scope: string;
  key?: string | null;
  isSandbox?: boolean;
}): Promise<IdempotencyClaimResult | null> {
  const rawKey = String(params.key || '').trim();
  if (!rawKey) return null;

  const targetDb = !params.isSandbox && params.rawDb ? params.rawDb : params.db;
  const col = targetDb.collection('idempotency_keys');

  if (!idempotencyIndexEnsured && !params.isSandbox) {
    idempotencyIndexEnsured = true;
    col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'ttl_expiresAt' }).catch(() => {});
  }

  const recordId = `${params.hotelId}:${params.scope}:${rawKey}`;
  if (completedIdempotencyCache.has(recordId)) {
    return { action: 'replay', recordId, cachedResponse: completedIdempotencyCache.get(recordId) };
  }
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  try {
    await col.insertOne({
      _id: recordId as any,
      hotelId: params.hotelId,
      scope: params.scope,
      key: rawKey,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt,
    });
    return { action: 'execute', recordId };
  } catch (err: any) {
    const isDup = err?.code === 11000 || String(err?.message || '').includes('E11000');
    if (!isDup) throw err;

    const existing: any = await col.findOne({ _id: recordId as any });
    if (existing?.status === 'completed' && existing?.response !== undefined) {
      return { action: 'replay', recordId, cachedResponse: existing.response };
    }
    const ageMs = existing?.createdAt ? Date.now() - Date.parse(existing.createdAt) : 0;
    if (existing?.status === 'pending' && ageMs >= 0 && ageMs < 30_000) {
      throw new IdempotencyConflictError('A matching request is already in progress. Please wait a moment.');
    }
    // Stale crashed pending key older than 30s — reclaim atomically
    await col.replaceOne(
      { _id: recordId as any },
      {
        _id: recordId as any,
        hotelId: params.hotelId,
        scope: params.scope,
        key: rawKey,
        status: 'pending',
        createdAt: now.toISOString(),
        expiresAt,
      },
      { upsert: true }
    );
    return { action: 'execute', recordId };
  }
}

/** Stores successful idempotent response for deterministic replay immediately in RAM & durably in MongoDB. */
export async function completeIdempotencyKey(params: {
  db: Db;
  rawDb?: Db | null;
  recordId?: string | null;
  response: any;
  isSandbox?: boolean;
}): Promise<void> {
  if (!params.recordId) return;
  rememberCompletedIdempotency(params.recordId, params.response);
  const targetDb = !params.isSandbox && params.rawDb ? params.rawDb : params.db;
  // Persist asynchronously after authoritative DB commit so HTTP 200 never stalls on a second Atlas RTT
  // or fails after the business mutation already succeeded; RAM cache handles immediate retries in 0ms.
  void targetDb
    .collection('idempotency_keys')
    .updateOne(
      { _id: params.recordId as any },
      {
        $set: {
          status: 'completed',
          completedAt: new Date().toISOString(),
          response: params.response,
        },
      }
    )
    .catch((err: any) => {
      console.warn('⚠️ Background idempotency_keys completion warning:', err?.message || err);
    });
}

/** Releases a pending idempotency claim when a mutation fails so callers can safely retry. */
export async function releaseIdempotencyKey(params: {
  db: Db;
  rawDb?: Db | null;
  recordId?: string | null;
  isSandbox?: boolean;
}): Promise<void> {
  if (!params.recordId) return;
  const targetDb = !params.isSandbox && params.rawDb ? params.rawDb : params.db;
  await targetDb
    .collection('idempotency_keys')
    .deleteOne({ _id: params.recordId as any, status: 'pending' })
    .catch(() => {});
}

export interface AuthoritativeMutationOptions<TResult> {
  db: Db;
  rawDb?: Db | null;
  mongoClient?: MongoClient | null;
  isSandbox?: boolean;
  withLock: <X>(fn: () => Promise<X>) => Promise<X>;
  expectedRevision?: number | null;
  changedKeys: Set<string>;
  syncMemState: (data: Record<string, any>, updatedAt: string) => void;
  syncDomains: (
    data: Record<string, any>,
    keys: Set<string>,
    previous?: Record<string, any>
  ) => Promise<void>;
  mutate: (
    stateData: Record<string, any>,
    ctx: { revision: number; nowIso: string; db: Db; rawDb: Db | null }
  ) => Promise<{ nextState?: Record<string, any>; result: TResult; abortPersist?: boolean }>;
}

/**
 * Lightweight copy for authoritative mutations: shallow-copies top-level state and changed array
 * containers so unchanged multi-megabyte records keep reference equality (O(1) diff, <0.2ms CPU)
 * instead of deep-cloning the entire multi-hotel FULL_PMS_BACKUP on every request.
 */
function cloneStateForMutation(
  baseData: Record<string, any>,
  changedKeys?: Set<string>
): Record<string, any> {
  const next: Record<string, any> = { ...baseData };
  if (changedKeys && changedKeys.size > 0) {
    for (const key of changedKeys) {
      const val = baseData[key];
      if (Array.isArray(val)) {
        next[key] = val.slice();
      } else if (val && typeof val === 'object') {
        next[key] = cloneStateSafe(val);
      }
    }
  }
  return next;
}

/** True when two arrays hold exactly the same item references (a `slice()` copy nobody modified). */
function isUnchangedArrayCopy(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Other write paths (/api/db/sync, audit logs…) bump `_stateRevision` in RAM first and upload the full
 * document to Atlas in a background flush. A targeted delta issued meanwhile fails its revision precondition
 * and used to fall back to uploading whole arrays (MBs). server.ts registers a waiter that resolves once that
 * background flush is idle, so we can retry the tiny delta instead. Resolves `true` if the flush is idle.
 */
/**
 * Audit logs are stored in the `audit_logs` collection, not in FULL_PMS_BACKUP. Mutations keep prepending entries
 * to `stateData.auditLogs` (so API responses still return them); on commit we hand those entries to this sink and
 * persist an empty array instead. If the append fails, `requeue` puts them back into RAM state so the background
 * flush retries them — history is never dropped. With no sink registered (unit tests), logs stay in state.
 */
export interface AuditLogSink {
  append: (entries: Record<string, any>[]) => Promise<unknown>;
  requeue: (entries: Record<string, any>[]) => void;
}
let auditLogSink: AuditLogSink | null = null;
export function registerAuditLogSink(sink: AuditLogSink | null): void {
  auditLogSink = sink;
}

/**
 * Optional async transform applied to every changed top-level state value before it is persisted (server.ts uses
 * it to move inline base64 images to the durable media_blobs collection). Must return the original value if it
 * cannot complete safely.
 */
let stateValueTransform: ((value: any, key: string) => Promise<any>) | null = null;
export function registerStateValueTransform(fn: ((value: any, key: string) => Promise<any>) | null): void {
  stateValueTransform = fn;
}

let pendingStateFlushWaiter: (() => Promise<boolean>) | null = null;
export function registerPendingStateFlushWaiter(fn: (() => Promise<boolean>) | null): void {
  pendingStateFlushWaiter = fn;
}

/**
 * Builds an atomic, tiny (~2–8 KB) MongoDB delta update against `pms_app_state` (`FULL_PMS_BACKUP`)
 * instead of uploading full 4–6 MB multi-hotel arrays on every Check-In, Payment, or Checkout.
 * Guards every index/prepend patch with exact revision + `$size` preconditions and falls back
 * transparently to full changed-key `$set` if the remote document diverged.
 */
function buildTargetedBackupUpdate(params: {
  baseData: Record<string, any>;
  nextStateData: Record<string, any>;
  changedKeys: Set<string>;
  currentRevision: number;
  nextRevision: number;
  nowIso: string;
}): {
  canUseTargeted: boolean;
  filter: Record<string, any>;
  preSetDoc: Record<string, any>;
  setDoc: Record<string, any>;
  pushDoc: Record<string, any>;
  fallbackSetDoc: Record<string, any>;
} {
  const { baseData, nextStateData, changedKeys, currentRevision, nextRevision, nowIso } = params;
  const filter: Record<string, any> = { _id: 'FULL_PMS_BACKUP' as any };
  if (currentRevision > 0) {
    filter['data._stateRevision'] = currentRevision;
  } else {
    filter.$or = [
      { 'data._stateRevision': 0 },
      { 'data._stateRevision': { $exists: false } },
    ];
  }

  const preSetDoc: Record<string, any> = {};
  const setDoc: Record<string, any> = {
    updatedAt: nowIso,
    'data._stateRevision': nextRevision,
  };
  const pushDoc: Record<string, any> = {};
  const fallbackSetDoc: Record<string, any> = {
    updatedAt: nowIso,
    'data._stateRevision': nextRevision,
  };

  const MAX_DELTA_ITEMS = 30;
  let hasTargetedDiff = false;

  for (const key of changedKeys) {
    if (!Object.prototype.hasOwnProperty.call(nextStateData, key)) continue;
    const baseVal = baseData[key];
    const nextVal = nextStateData[key];
    // Keys are declared up-front and their arrays are slice()-copied before mutate(); skip the ones the
    // mutation did not actually touch so neither the delta nor the fallback re-uploads them.
    if (baseVal === nextVal || isUnchangedArrayCopy(baseVal, nextVal)) continue;
    fallbackSetDoc[`data.${key}`] = nextVal;

    if (!Array.isArray(baseVal) || !Array.isArray(nextVal)) {
      setDoc[`data.${key}`] = nextVal;
      continue;
    }

    const baseLen = baseVal.length;
    const nextLen = nextVal.length;

    // Case 1: Same length — check for pure in-place element replacements
    if (nextLen === baseLen) {
      const changedIdx: number[] = [];
      for (let i = 0; i < baseLen; i++) {
        if (baseVal[i] !== nextVal[i]) {
          changedIdx.push(i);
          if (changedIdx.length > MAX_DELTA_ITEMS) break;
        }
      }
      if (changedIdx.length === 0) continue;
      if (changedIdx.length <= MAX_DELTA_ITEMS) {
        filter[`data.${key}`] = { $size: baseLen };
        for (const idx of changedIdx) {
          setDoc[`data.${key}.${idx}`] = nextVal[idx];
        }
        hasTargetedDiff = true;
        continue;
      }
      setDoc[`data.${key}`] = nextVal;
      continue;
    }

    // Case 2: Prepended K items (1..MAX_DELTA_ITEMS) at index 0 (+ optional in-place tail updates)
    const deltaLen = nextLen - baseLen;
    if (deltaLen > 0 && deltaLen <= MAX_DELTA_ITEMS) {
      let prependAligned = true;
      const tailChangedIdx: number[] = [];
      for (let j = 0; j < baseLen; j++) {
        const bItem = baseVal[j];
        const nItem = nextVal[deltaLen + j];
        if (bItem === nItem) continue;
        if (
          bItem &&
          nItem &&
          bItem.id !== undefined &&
          bItem.id !== null &&
          String(bItem.id) === String(nItem.id)
        ) {
          tailChangedIdx.push(j);
          if (tailChangedIdx.length > MAX_DELTA_ITEMS) {
            prependAligned = false;
            break;
          }
        } else {
          prependAligned = false;
          break;
        }
      }
      if (prependAligned) {
        filter[`data.${key}`] = { $size: baseLen };
        for (const j of tailChangedIdx) {
          preSetDoc[`data.${key}.${j}`] = nextVal[deltaLen + j];
        }
        pushDoc[`data.${key}`] = {
          $each: nextVal.slice(0, deltaLen),
          $position: 0,
        };
        hasTargetedDiff = true;
        continue;
      }

      // Case 3: Appended K items at tail (+ optional in-place prefix updates)
      let appendAligned = true;
      const prefixChangedIdx: number[] = [];
      for (let j = 0; j < baseLen; j++) {
        const bItem = baseVal[j];
        const nItem = nextVal[j];
        if (bItem === nItem) continue;
        if (
          bItem &&
          nItem &&
          bItem.id !== undefined &&
          bItem.id !== null &&
          String(bItem.id) === String(nItem.id)
        ) {
          prefixChangedIdx.push(j);
          if (prefixChangedIdx.length > MAX_DELTA_ITEMS) {
            appendAligned = false;
            break;
          }
        } else {
          appendAligned = false;
          break;
        }
      }
      if (appendAligned) {
        filter[`data.${key}`] = { $size: baseLen };
        for (const j of prefixChangedIdx) {
          preSetDoc[`data.${key}.${j}`] = nextVal[j];
        }
        pushDoc[`data.${key}`] = {
          $each: nextVal.slice(baseLen),
        };
        hasTargetedDiff = true;
        continue;
      }
    }

    // Fallback for deletions / reorders / bulk edits on this specific key
    setDoc[`data.${key}`] = nextVal;
  }

  return {
    canUseTargeted: hasTargetedDiff,
    filter,
    preSetDoc,
    setDoc,
    pushDoc,
    fallbackSetDoc,
  };
}

/**
 * Serializes, versions, diffs, persists synchronously to MongoDB (targeted delta on pms_app_state +
 * touched domain documents only), and commits to in-memory state — guaranteeing full Phase 7
 * restart durability before HTTP 200 in ~100–250ms instead of uploading 4–6 MB per write.
 */
export async function commitAuthoritativeStateMutation<TResult>(
  opts: AuthoritativeMutationOptions<TResult>
): Promise<{ result: TResult; revision: number; updatedAt: string; persistedData: Record<string, any> }> {
  return opts.withLock(async () => {
    const rawDb = opts.rawDb || null;
    const stateDoc: any = await opts.db
      .collection('pms_app_state')
      .findOne({ _id: 'FULL_PMS_BACKUP' as any });
    const baseData: Record<string, any> =
      stateDoc && stateDoc.data && typeof stateDoc.data === 'object' ? stateDoc.data : {};
    const currentRevision = getStateRevision(baseData);

    if (
      opts.expectedRevision !== undefined &&
      opts.expectedRevision !== null &&
      Number.isFinite(Number(opts.expectedRevision)) &&
      Number(opts.expectedRevision) >= 0 &&
      currentRevision > Number(opts.expectedRevision)
    ) {
      throw new StateConflictError(
        `Stale state revision (${opts.expectedRevision} < ${currentRevision}). Please refresh before saving.`,
        currentRevision
      );
    }

    const clonedData = cloneStateForMutation(baseData, opts.changedKeys);
    const nextRevision = currentRevision + 1;
    const nowIso = new Date().toISOString();

    const mutationOut = await opts.mutate(clonedData, {
      revision: nextRevision,
      nowIso,
      db: opts.db,
      rawDb,
    });
    const nextStateData = mutationOut.nextState || clonedData;

    if (mutationOut.abortPersist) {
      return {
        result: mutationOut.result,
        revision: currentRevision,
        updatedAt: String(stateDoc?.updatedAt || nowIso),
        persistedData: baseData,
      };
    }

    nextStateData._stateRevision = nextRevision;

    // Move audit entries out of the state document into the audit_logs collection (see AuditLogSink)
    const effectiveChangedKeys = new Set<string>(opts.changedKeys || []);
    const sink = auditLogSink;
    let auditEntriesToAppend: Record<string, any>[] = [];
    if (sink && Array.isArray(nextStateData.auditLogs) && nextStateData.auditLogs.length > 0) {
      auditEntriesToAppend = nextStateData.auditLogs.filter((e: any) => e && e.id);
      nextStateData.auditLogs = [];
      effectiveChangedKeys.add('auditLogs');
    }
    if (stateValueTransform) {
      for (const key of effectiveChangedKeys) {
        if (key === 'auditLogs' || !Object.prototype.hasOwnProperty.call(nextStateData, key)) continue;
        const before = nextStateData[key];
        if (before === baseData[key] || isUnchangedArrayCopy(baseData[key], before)) continue;
        try {
          nextStateData[key] = await stateValueTransform(before, key);
        } catch {
          nextStateData[key] = before;
        }
      }
    }
    let auditAppendFailed = false;
    const appendAudit = async () => {
      if (!sink || auditEntriesToAppend.length === 0) return;
      try {
        await sink.append(auditEntriesToAppend);
      } catch (err: any) {
        auditAppendFailed = true;
        console.warn('[AuditLogs] append failed; re-queued for background flush:', err?.message || err);
      }
    };

    const persistWrites = async () => {
      const target = !opts.isSandbox && rawDb ? rawDb : opts.db;
      const col = target.collection('pms_app_state');
      const targeted = buildTargetedBackupUpdate({
        baseData,
        nextStateData,
        changedKeys: effectiveChangedKeys,
        currentRevision,
        nextRevision,
        nowIso,
      });

      const writeFullChangedKeys = async () => {
        const updated = await col.updateOne(
          { _id: 'FULL_PMS_BACKUP' as any },
          {
            $set: targeted.fallbackSetDoc,
            $unset: { 'data._pendingPatchRev': '' },
          }
        );
        if (!updated.matchedCount) {
          await col.replaceOne(
            { _id: 'FULL_PMS_BACKUP' as any },
            {
              _id: 'FULL_PMS_BACKUP' as any,
              data: nextStateData,
              updatedAt: nowIso,
            },
            { upsert: true }
          );
        }
      };

      const writeFullData = async () => {
        await col.replaceOne(
          { _id: 'FULL_PMS_BACKUP' as any },
          { _id: 'FULL_PMS_BACKUP' as any, data: nextStateData, updatedAt: nowIso },
          { upsert: true }
        );
      };

      // Revision precondition failed: usually a background full-document flush from another write path has
      // not reached Atlas yet. Wait for it and retry the tiny delta once. If the flush is still not idle, only
      // a full write is safe (a partial $set would bump Atlas past changes still sitting in RAM).
      const recoverFromMismatch = async (retryTargeted: () => Promise<boolean>) => {
        if (pendingStateFlushWaiter) {
          const idle = await pendingStateFlushWaiter().catch(() => false);
          if (idle) {
            if (await retryTargeted()) return;
            await writeFullChangedKeys();
            return;
          }
          await writeFullData();
          return;
        }
        await writeFullChangedKeys();
      };

      const writeBackupDoc = async () => {
        if (opts.isSandbox || !targeted.canUseTargeted) {
          await writeFullChangedKeys();
          return;
        }
        const hasPreSet = Object.keys(targeted.preSetDoc).length > 0;
        const hasPush = Object.keys(targeted.pushDoc).length > 0;

        if (!hasPreSet) {
          const updateSpec: Record<string, any> = { $set: targeted.setDoc };
          if (hasPush) updateSpec.$push = targeted.pushDoc;
          const tryTargeted = async () => (await col.updateOne(targeted.filter, updateSpec)).matchedCount === 1;
          if (await tryTargeted()) return;
          await recoverFromMismatch(tryTargeted);
          return;
        }

        // Ordered 2-step bulkWrite in 1 network RTT when the same array has both in-place edits and a prepend/append
        const step2Update: Record<string, any> = {
          $set: targeted.setDoc,
          $unset: { 'data._pendingPatchRev': '' as const },
        };
        if (hasPush) step2Update.$push = targeted.pushDoc;
        const tryTargetedBulk = async () => {
          const bulkRes = await col.bulkWrite(
            [
              {
                updateOne: {
                  filter: targeted.filter,
                  update: {
                    $set: {
                      ...targeted.preSetDoc,
                      'data._pendingPatchRev': nextRevision,
                    },
                  },
                },
              },
              {
                updateOne: {
                  filter: {
                    _id: 'FULL_PMS_BACKUP' as any,
                    'data._pendingPatchRev': nextRevision,
                  },
                  update: step2Update as any,
                },
              },
            ],
            { ordered: true }
          );
          return bulkRes.matchedCount >= 2;
        };
        if (await tryTargetedBulk()) return;
        await recoverFromMismatch(tryTargetedBulk);
      };

      await Promise.all([
        writeBackupDoc(),
        opts.syncDomains(nextStateData, effectiveChangedKeys, baseData),
        appendAudit(),
      ]);
    };

    await persistWrites();

    // Commit to RAM cache strictly after durable DB persistence succeeds
    opts.syncMemState(nextStateData, nowIso);
    if (auditAppendFailed && sink) sink.requeue(auditEntriesToAppend);

    return {
      result: mutationOut.result,
      revision: nextRevision,
      updatedAt: nowIso,
      persistedData: nextStateData,
    };
  });
}
