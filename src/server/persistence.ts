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

/** Stores successful idempotent response for deterministic replay across restarts. */
export async function completeIdempotencyKey(params: {
  db: Db;
  rawDb?: Db | null;
  recordId?: string | null;
  response: any;
  isSandbox?: boolean;
}): Promise<void> {
  if (!params.recordId) return;
  const targetDb = !params.isSandbox && params.rawDb ? params.rawDb : params.db;
  await targetDb.collection('idempotency_keys').updateOne(
    { _id: params.recordId as any },
    {
      $set: {
        status: 'completed',
        completedAt: new Date().toISOString(),
        response: params.response,
      },
    }
  );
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
 * Serializes, versions, clones, persists synchronously to MongoDB (pms_app_state + changed domain collections),
 * and only then updates in-memory state — guaranteeing durability before HTTP 200.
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

    const clonedData = cloneStateSafe(baseData);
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

    const persistWrites = async () => {
      // Write durably to raw MongoDB using targeted $set on changedKeys only (fast: avoids uploading full 4.7MB state)
      // while syncing only touched domain documents in parallel before reporting success to the client.
      const target = !opts.isSandbox && rawDb ? rawDb : opts.db;
      const col = target.collection('pms_app_state');
      const setDoc: Record<string, any> = {
        updatedAt: nowIso,
        'data._stateRevision': nextRevision,
      };
      if (opts.changedKeys && opts.changedKeys.size > 0) {
        for (const key of opts.changedKeys) {
          if (Object.prototype.hasOwnProperty.call(nextStateData, key)) {
            setDoc[`data.${key}`] = nextStateData[key];
          }
        }
      }
      const writeBackupDoc = async () => {
        const updated = await col.updateOne({ _id: 'FULL_PMS_BACKUP' as any }, { $set: setDoc });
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
      await Promise.all([
        writeBackupDoc(),
        opts.syncDomains(nextStateData, opts.changedKeys, baseData),
      ]);
    };

    if (!opts.isSandbox && opts.mongoClient) {
      await runWithOptionalMongoTransaction(opts.mongoClient, persistWrites);
    } else {
      await persistWrites();
    }

    // Commit to RAM cache strictly after durable DB persistence succeeds
    opts.syncMemState(nextStateData, nowIso);

    return {
      result: mutationOut.result,
      revision: nextRevision,
      updatedAt: nowIso,
      persistedData: nextStateData,
    };
  });
}
