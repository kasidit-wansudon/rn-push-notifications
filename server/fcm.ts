import { createSign } from 'node:crypto';
import type { Delivery } from './store.ts';
import type { PushData } from './wire.ts';

/** The three fields of the JSON file from Firebase that are needed here. */
export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

/**
 * What an answer of FCM means for the queue.
 * - `gone`: this phone will never get anything again
 * - `slowDown`: FCM is annoyed by all of our requests, not by this one
 */
export type Outcome =
  | { kind: 'sent' }
  | { kind: 'gone'; error: string }
  | { kind: 'refused'; error: string }
  | { kind: 'later'; error: string; waitMs?: number | null }
  | { kind: 'slowDown'; error: string; waitMs: number | null };

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function buildMessage({ token, note, unread }: Pick<Delivery, 'token' | 'note' | 'unread'>) {
  const data: PushData = { id: note.id, user: note.user, category: note.category, ...(note.link && { link: note.link }) };
  return {
    message: {
      token,
      notification: { title: note.title, body: note.body },
      data,
      // The same id on both systems: if a push has to be sent twice, the second replaces the first on the screen.
      android: { priority: 'HIGH', ttl: '3600s', notification: { channel_id: note.category, tag: note.id, notification_count: unread } },
      apns: {
        headers: { 'apns-collapse-id': note.id, 'apns-priority': '10' },
        payload: { aps: { badge: unread, sound: 'default', 'thread-id': note.category } },
      },
    },
  };
}

/** FCM HTTP v1. It reaches Android directly and iOS through APNs, with the APNs key stored in Firebase. */
export function createFcm(account: ServiceAccount, { fetch = globalThis.fetch, now = Date.now } = {}) {
  let access: { token: Promise<string>; until: number } | null = null;

  async function requestAccess(): Promise<{ token: string; seconds: number }> {
    const issued = Math.floor(now() / 1000);
    const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
      iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: TOKEN_URL, iat: issued, exp: issued + 3600,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(account.private_key, 'base64url');
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json()) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!response.ok || !body.access_token) throw new Error(`Google refused the service account: ${body.error_description ?? response.status}`);
    return { token: body.access_token, seconds: body.expires_in ?? 3600 };
  }

  /** One access token for everybody who asks at the same time, renewed five minutes early. */
  function accessToken(): Promise<string> {
    if (access && access.until > now()) return access.token;
    const request = requestAccess();
    const mine = { token: request.then(({ token }) => token), until: now() + 60_000 };
    access = mine;
    request.then(
      ({ seconds }) => (mine.until = now() + (seconds - 300) * 1000),
      () => {
        if (access === mine) access = null;
      },
    );
    return mine.token;
  }

  async function post(delivery: Pick<Delivery, 'token' | 'note' | 'unread'>): Promise<Outcome | 'expired'> {
    const token = accessToken();
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token}`, 'content-type': 'application/json' },
      body: JSON.stringify(buildMessage(delivery)),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return { kind: 'sent' };

    const { error } = (await response.json().catch(() => ({}))) as {
      error?: { message?: string; details?: { errorCode?: string; fieldViolations?: { field?: string }[] }[] };
    };
    const details = error?.details ?? [];
    const code = details.find((detail) => detail.errorCode)?.errorCode;
    const reason = `${code ?? response.status}: ${error?.message ?? 'no details'}`;

    if (response.status === 401 && code !== 'THIRD_PARTY_AUTH_ERROR') {
      if (access?.token === token) access = null;
      return 'expired';
    }
    const waitMs = retryAfter(response.headers.get('retry-after'), now());
    if (response.status === 429) return { kind: 'slowDown', error: reason, waitMs };
    if (response.status >= 500) return { kind: 'later', error: reason, waitMs };
    if (code === 'UNREGISTERED') return { kind: 'gone', error: reason };
    // INVALID_ARGUMENT may also mean that our message is wrong, and SENDER_ID_MISMATCH that somebody has
    // configured another Firebase project. That is no reason to forget a phone.
    const badToken = details.some((detail) => detail.fieldViolations?.some(({ field }) => field === 'message.token'));
    return { kind: badToken ? 'gone' : 'refused', error: reason };
  }

  return {
    async send(delivery: Pick<Delivery, 'token' | 'note' | 'unread'>): Promise<Outcome> {
      try {
        let result = await post(delivery);
        if (result === 'expired') result = await post(delivery);
        return result === 'expired' ? { kind: 'later', error: 'FCM does not accept our access token' } : result;
      } catch (error) {
        return { kind: 'later', error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export type Fcm = ReturnType<typeof createFcm>;

/** Seconds or a date, both are allowed in HTTP. */
export function retryAfter(header: string | null, now: number): number | null {
  if (!header) return null;
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(wait) ? Math.max(0, wait) : null;
}
