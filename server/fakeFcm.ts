import { createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { buildMessage, ServiceAccount } from './fcm.ts';

export type FcmMessage = ReturnType<typeof buildMessage>['message'];

/**
 * Stands in for Google while there is no Firebase project: hands out access tokens for a correctly signed
 * request, takes messages in the format of FCM HTTP v1 and passes them on to `phones`.
 */
export function createFakeFcm({ now = Date.now } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account: ServiceAccount = {
    project_id: 'demo', client_email: 'push@demo.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
  const phones = new Map<string, (message: FcmMessage) => void>();
  const access = new Map<string, number>();
  const log = { messages: [] as FcmMessage[], tokenRequests: 0 };
  /** Tests put answers here that are given instead of the normal one. */
  const next: (() => Response | Promise<Response>)[] = [];

  function signIn(form: URLSearchParams): Response {
    log.tokenRequests++;
    const [header = '', claims = '', signature = ''] = (form.get('assertion') ?? '').split('.');
    const { iss, scope, aud, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url').toString());
    const fits = iss === account.client_email && scope === 'https://www.googleapis.com/auth/firebase.messaging'
      && aud === 'https://oauth2.googleapis.com/token' && exp - iat <= 3600 && Math.abs(iat - now() / 1000) < 60
      && form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer'
      && createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url');
    if (!fits) return Response.json({ error: 'invalid_grant', error_description: 'Invalid JWT' }, { status: 400 });
    const token = randomBytes(12).toString('hex');
    access.set(token, now() + 3600_000);
    return Response.json({ access_token: token, expires_in: 3600, token_type: 'Bearer' });
  }

  const fetch = (async (input: string, init: RequestInit) => {
    if (input === 'https://oauth2.googleapis.com/token') return signIn(new URLSearchParams(init.body as string));
    if (input !== `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`) return new Response('', { status: 404 });
    const special = next.shift();
    if (special) return special();
    const bearer = new Headers(init.headers).get('authorization')?.slice('Bearer '.length) ?? '';
    if ((access.get(bearer) ?? 0) <= now()) return failure(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
    const { message } = JSON.parse(init.body as string) as { message: FcmMessage };
    const phone = phones.get(message.token);
    if (!phone) return failure(404, 'NOT_FOUND', 'Requested entity was not found.', [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }]);
    log.messages.push(message);
    phone(message);
    return Response.json({ name: `projects/demo/messages/${log.messages.length}` });
  }) as typeof globalThis.fetch;

  return { account, fetch, phones, next, log, revokeAccess: () => access.clear() };
}

export function failure(status: number, name: string, message: string, details: object[] = [], headers: Record<string, string> = {}): Response {
  return Response.json({ error: { code: status, status: name, message, details } }, { status, headers });
}
