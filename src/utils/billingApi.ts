/**
 * Client bridge for authoritative backend billing commands & state patches.
 * Avoids redundant partial /api/db/sync overwrites after durable backend commits.
 */
import { savePmsData } from './dummyData';

export interface AuthoritativeStatePatchEvent {
  hotelId?: string;
  stateRevision?: number;
  /** upsert merges these rows by id. A full list still replaces that hotel's rows. */
  mergeMode?: 'replace' | 'upsert';
  bookings?: any[];
  checkins?: any[];
  invoices?: any[];
  rooms?: any[];
  posOrders?: any[];
  vouchers?: any[];
  waterBottles?: any[];
  auditLogs?: any[];
  notifications?: any[];
  expenses?: any[];
  pettyCash?: any[];
  dailyClosings?: any[];
  inventoryProducts?: any[];
  inventoryStockMovements?: any[];
}

export const AUTHORITATIVE_STATE_PATCH_EVENT = 'pms-authoritative-state-patch';

let clientKnownStateRevision = 0;
let authoritativePatchSeq = 0;

export function getAuthoritativePatchSeq(): number {
  return authoritativePatchSeq;
}

export function getClientKnownStateRevision(): number {
  return clientKnownStateRevision;
}

export function setClientKnownStateRevision(rev?: number | null): void {
  if (typeof rev === 'number' && Number.isFinite(rev) && rev >= 0) {
    clientKnownStateRevision = Math.max(clientKnownStateRevision, Math.floor(rev));
  }
}

export function resetClientKnownStateRevision(): void {
  clientKnownStateRevision = 0;
}

export function generateIdempotencyKey(prefix = 'IDEM'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function hasAuthSessionToken(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.sessionStorage?.getItem('pms_auth_token') ||
      window.localStorage?.getItem('pms_auth_token') ||
      window.sessionStorage?.getItem('pms_session_token')
  );
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (typeof window !== 'undefined') {
    const token =
      window.sessionStorage?.getItem('pms_auth_token') ||
      window.localStorage?.getItem('pms_auth_token') ||
      window.sessionStorage?.getItem('pms_session_token');
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      headers['x-session-token'] = token;
    }
  }
  return headers;
}

export class AuthoritativeApiError extends Error {
  readonly status: number;
  readonly payload: any;
  constructor(message: string, status: number, payload?: any) {
    super(message);
    this.name = 'AuthoritativeApiError';
    this.status = status;
    this.payload = payload;
  }
}

/** Dispatches server-persisted state into pmsMemoryCache (skipping /api/db/sync) & notifies App root. */
export function publishAuthoritativeStatePatch(patch: AuthoritativeStatePatchEvent): void {
  if (!patch) return;
  authoritativePatchSeq += 1;
  if (patch.stateRevision !== undefined) {
    setClientKnownStateRevision(patch.stateRevision);
  }
  const cachePatch: Record<string, any> = {};
  const keys: Array<keyof AuthoritativeStatePatchEvent> = [
    'bookings',
    'checkins',
    'invoices',
    'rooms',
    'posOrders',
    'vouchers',
    'waterBottles',
    'auditLogs',
    'notifications',
    'expenses',
    'pettyCash',
    'dailyClosings',
    'inventoryProducts',
    'inventoryStockMovements',
  ];
  keys.forEach((k) => {
    if (Array.isArray(patch[k])) {
      cachePatch[k] = patch[k];
    }
  });
  if (patch.mergeMode !== 'upsert' && Object.keys(cachePatch).length > 0) {
    savePmsData(cachePatch, true);
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AUTHORITATIVE_STATE_PATCH_EVENT, { detail: patch }));
  }
}

export function subscribeAuthoritativeStatePatch(
  handler: (patch: AuthoritativeStatePatchEvent) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev: Event) => {
    const ce = ev as CustomEvent<AuthoritativeStatePatchEvent>;
    if (ce?.detail) handler(ce.detail);
  };
  window.addEventListener(AUTHORITATIVE_STATE_PATCH_EVENT, listener);
  return () => window.removeEventListener(AUTHORITATIVE_STATE_PATCH_EVENT, listener);
}

export function checkoutEditVersion(record: { id: string } & object) {
  const versioned = record as { id: string; _version?: number; updatedAt?: string };
  return { id: versioned.id, version: Number(versioned._version ?? 0), updatedAt: String(versioned.updatedAt ?? '') };
}

/** Executes an authoritative backend billing/stay request with auth, idempotency, and durable error checking. */
export async function callAuthoritativeBillingApi<T = any>(
  endpoint: string,
  body: Record<string, any>,
  opts?: { idempotencyKey?: string; expectedRevision?: number | null }
): Promise<T> {
  if (typeof fetch !== 'function') {
    throw new AuthoritativeApiError('Fetch unavailable in current environment.', 0);
  }
  const headers = getAuthHeaders();
  const payload = {
    ...body,
    ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
    ...(opts?.expectedRevision !== undefined && opts.expectedRevision !== null
      ? { expectedRevision: opts.expectedRevision }
      : {}),
  };

  const idempotencyKey = opts?.idempotencyKey;
  const requestBody = JSON.stringify(payload);
  const send = () => fetch(endpoint, {
    method: 'POST',
    credentials: 'include',
    headers: {
      ...headers,
      'x-request-id': generateIdempotencyKey('req'),
      ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
    },
    body: requestBody,
  });

  let res: Response | undefined;
  try {
    res = await send();
  } catch (error) {
    if (!idempotencyKey || !(error instanceof TypeError)) throw error;
  }
  if (idempotencyKey && (!res || [502, 503, 504].includes(res.status))) {
    void res?.body?.cancel().catch(() => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 600));
    res = await send();
  }
  if (!res) throw new AuthoritativeApiError('Request did not receive a response.', 0);

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok || data?.success === false) {
    if (res.status === 409 && data?.latestRevision !== undefined && Number.isFinite(Number(data.latestRevision))) {
      setClientKnownStateRevision(Number(data.latestRevision));
    }
    throw new AuthoritativeApiError(
      data?.error || data?.blockedReason || `Request failed (${res.status})`,
      res.status,
      data
    );
  }
  if (data?.stateRevision !== undefined) {
    setClientKnownStateRevision(Number(data.stateRevision));
  }
  return data as T;
}

/** Fetches an authoritative GET report with the active session. */
export async function fetchAuthoritativeBillingApi<T = any>(endpoint: string): Promise<T> {
  if (typeof fetch !== 'function') {
    throw new AuthoritativeApiError('Fetch unavailable in current environment.', 0);
  }
  const headers = getAuthHeaders();
  const res = await fetch(endpoint, {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || data?.success === false) {
    if (res.status === 409 && data?.latestRevision !== undefined && Number.isFinite(Number(data.latestRevision))) {
      setClientKnownStateRevision(Number(data.latestRevision));
    }
    throw new AuthoritativeApiError(
      data?.error || data?.blockedReason || `Request failed (${res.status})`,
      res.status,
      data
    );
  }
  if (data?.stateRevision !== undefined) {
    setClientKnownStateRevision(Number(data.stateRevision));
  }
  return data as T;
}
