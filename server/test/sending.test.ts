import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFakeFcm, failure, type FcmMessage } from '../fakeFcm.ts';
import { buildMessage, createFcm, retryAfter } from '../fcm.ts';
import { createStore } from '../store.ts';
import { createWorker } from '../worker.ts';

const note = { category: 'orders', title: 'On its way', body: 'Order 42 left the shop', link: '/orders/42' };
const FCM_ERROR = 'type.googleapis.com/google.firebase.fcm.v1.FcmError';

function setup({ parallel }: { parallel?: number } = {}) {
  const clock = { now: Date.parse('2026-03-01T09:00:00Z') };
  const now = () => clock.now;
  const fake = createFakeFcm({ now });
  const store = createStore(':memory:', { now });
  const fcm = createFcm(fake.account, { fetch: fake.fetch, now });
  const worker = createWorker(store, fcm, { now, random: () => 0, parallel });
  const screen: Record<string, FcmMessage[]> = {};
  const phone = (user: string, token: string, platform: 'ios' | 'android' = 'ios') => {
    screen[token] = [];
    fake.phones.set(token, (message) => screen[token]!.push(message));
    store.register(user, { token, platform });
  };
  const titles = (token: string) => screen[token]!.map((message) => message.notification.title);
  return { clock, fake, store, fcm, worker, phone, screen, titles };
}

test('a note reaches every phone of the user and nobody else', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.phone('ada', 'ada-pixel', 'android');
  s.phone('bob', 'bob-iphone');
  const { id, phones } = s.store.send('ada', note);
  assert.equal(phones, 2);
  assert.equal(await s.worker.drain(), null);
  assert.deepEqual([s.titles('ada-iphone'), s.titles('ada-pixel'), s.titles('bob-iphone')], [['On its way'], ['On its way'], []]);
  assert.deepEqual(s.screen['ada-iphone']![0], {
    token: 'ada-iphone',
    notification: { title: 'On its way', body: 'Order 42 left the shop' },
    data: { id, user: 'ada', category: 'orders', link: '/orders/42' },
    android: { priority: 'HIGH', ttl: '3600s', notification: { channel_id: 'orders', tag: id, notification_count: 1 } },
    apns: { headers: { 'apns-collapse-id': id, 'apns-priority': '10' }, payload: { aps: { badge: 1, sound: 'default', 'thread-id': 'orders' } } },
  });
});

test('the badge is the number of unread notes at the moment of sending', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  const badges = async () => {
    s.store.send('ada', note);
    await s.worker.drain();
    return s.screen['ada-iphone']!.at(-1)!.apns.payload.aps.badge;
  };
  assert.deepEqual([await badges(), await badges()], [1, 2]);
  assert.equal(s.store.markRead('ada', s.store.inbox('ada').items[0]!.id), 1);
  assert.equal(await badges(), 2);
  assert.equal(s.store.markRead('bob'), 0); // somebody else's reading changes nothing
  assert.equal(await badges(), 3);
});

test('what is queued for a phone does not appear after somebody else signed in there', async () => {
  const s = setup();
  s.phone('ada', 'shared-phone');
  const { id } = s.store.send('ada', note);
  s.store.register('bob', { token: 'shared-phone', platform: 'ios' });
  await s.worker.drain();
  assert.deepEqual(s.titles('shared-phone'), []);
  assert.equal(s.store.status(id)[0]!.error, 'phone is gone');
  s.store.send('bob', note);
  await s.worker.drain();
  assert.equal(s.screen['shared-phone']![0]!.data.user, 'bob');
});

test('a phone that reports its token again keeps what is queued for it', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.store.send('ada', note);
  s.store.register('ada', { token: 'ada-iphone', platform: 'ios' });
  await s.worker.drain();
  assert.equal(s.screen['ada-iphone']!.length, 1);
});

test('a dead token is forgotten, a refused message is not blamed on the phone', async () => {
  const s = setup();
  s.phone('ada', 'uninstalled');
  s.phone('ada', 'ada-iphone');
  s.fake.phones.delete('uninstalled');
  const { id } = s.store.send('ada', note);
  await s.worker.drain();
  assert.match(s.store.status(id)[0]!.error!, /^UNREGISTERED/);
  assert.equal(s.store.send('ada', note).phones, 1);
  await s.worker.drain();

  const invalid = (field: string) => () => failure(400, 'INVALID_ARGUMENT', 'Invalid', [
    { '@type': FCM_ERROR, errorCode: 'INVALID_ARGUMENT' }, { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field }] },
  ]);
  s.fake.next.push(invalid('message.data'));
  s.store.send('ada', note);
  await s.worker.drain();
  assert.equal(s.store.send('ada', note).phones, 1);
  s.fake.next.push(invalid('message.token'));
  await s.worker.drain();
  assert.equal(s.store.send('ada', note).phones, 0);
});

test('a phone that registers again while the bad news is on its way stays', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.fake.next.push(async () => {
    s.clock.now += 100;
    s.store.register('ada', { token: 'ada-iphone', platform: 'ios' });
    return failure(404, 'NOT_FOUND', 'gone', [{ errorCode: 'UNREGISTERED' }]);
  });
  s.store.send('ada', note);
  await s.worker.drain();
  assert.equal(s.store.send('ada', note).phones, 1);
});

test('a broken server is asked again after 10, 20, 40 seconds, and not for ever', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  const { id } = s.store.send('ada', note);
  const start = s.clock.now;
  const waits: number[] = [];
  for (;;) {
    s.fake.next.push(() => failure(503, 'UNAVAILABLE', 'try later'));
    const next = await s.worker.drain();
    if (next === null) break;
    waits.push((next - s.clock.now) / 1000);
    s.clock.now = next;
  }
  assert.deepEqual(waits.slice(0, 4), [10, 20, 40, 80]);
  assert.ok(s.clock.now - start <= 60 * 60_000);
  assert.deepEqual(s.store.status(id).map(({ status, error }) => [status, error]), [['failed', 'gave up after an hour, 503: try later']]);
  assert.deepEqual(s.titles('ada-iphone'), []);
});

test('no network counts as "later"', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.store.send('ada', note);
  s.fake.next.push(() => Promise.reject(new TypeError('fetch failed')));
  s.clock.now = (await s.worker.drain())!;
  await s.worker.drain();
  assert.deepEqual(s.titles('ada-iphone'), ['On its way']);
});

test('after a 429 the whole queue waits as long as FCM asks', async () => {
  const s = setup({ parallel: 1 });
  s.phone('ada', 'ada-iphone');
  s.phone('bob', 'bob-iphone');
  s.store.send('ada', note);
  s.store.send('bob', note);
  s.fake.next.push(() => failure(429, 'RESOURCE_EXHAUSTED', 'too fast', [{ errorCode: 'QUOTA_EXCEEDED' }], { 'retry-after': '90' }));
  const next = await s.worker.drain();
  assert.equal(next, s.clock.now + 90_000);
  s.clock.now += 89_999;
  await s.worker.drain();
  assert.equal(s.fake.log.messages.length, 0); // bob was not tried either
  s.clock.now += 1;
  assert.equal(await s.worker.drain(), null);
  assert.equal(s.fake.log.messages.length, 2);
});

test('a 429 without a time means a minute, then two, however many answers came at once', async () => {
  const s = setup();
  for (const user of ['ada', 'bob', 'cleo']) {
    s.phone(user, `${user}-phone`);
    s.store.send(user, note);
  }
  const busy = () => failure(429, 'RESOURCE_EXHAUSTED', 'too fast');
  s.fake.next.push(busy, busy, busy);
  let next = (await s.worker.drain())!;
  assert.equal(next - s.clock.now, 60_000);
  s.clock.now = next;
  s.fake.next.push(busy, busy, busy);
  next = (await s.worker.drain())!;
  assert.equal(next - s.clock.now, 120_000);
});

test('of several pauses the longest counts, and a push that got through ends the row of refusals', async () => {
  const s = setup({ parallel: 2 });
  for (const user of ['ada', 'bob']) {
    s.phone(user, `${user}-phone`);
    s.store.send(user, note);
  }
  const busy = (headers = {}) => () => failure(429, 'RESOURCE_EXHAUSTED', 'too fast', [], headers);
  s.fake.next.push(busy({ 'retry-after': '90' }), busy({ 'retry-after': '30' }));
  s.clock.now = (await s.worker.drain())!;
  assert.equal(s.clock.now, Date.parse('2026-03-01T09:01:30Z'));
  assert.equal(await s.worker.drain(), null);
  s.store.send('ada', note);
  s.fake.next.push(busy());
  assert.equal(await s.worker.drain(), s.clock.now + 60_000);
});

test('repeats are spread, so that not everybody comes back in the same second', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.store.send('ada', note);
  s.fake.next.push(() => failure(500, 'INTERNAL', 'oops'));
  assert.equal(await createWorker(s.store, s.fcm, { now: () => s.clock.now, random: () => 1 }).drain(), s.clock.now + 15_000);
});

test('a pause of zero seconds is not taken literally', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.store.send('ada', note);
  s.fake.next.push(() => failure(429, 'RESOURCE_EXHAUSTED', 'too fast', [], { 'retry-after': '0' }));
  assert.equal(await s.worker.drain(), s.clock.now + 10_000);
  assert.equal(s.fake.log.messages.length, 0);
});

test('a 503 that names a time is asked again then, and does not hold up the others', async () => {
  const s = setup({ parallel: 1 });
  s.phone('ada', 'ada-iphone');
  s.phone('bob', 'bob-iphone');
  s.store.send('ada', note);
  s.store.send('bob', note);
  s.fake.next.push(() => failure(503, 'UNAVAILABLE', 'overloaded', [], { 'retry-after': '300' }));
  assert.equal(await s.worker.drain(), s.clock.now + 300_000);
  assert.deepEqual([s.titles('ada-iphone').length, s.titles('bob-iphone').length], [0, 1]);
});

test('two workers never send the same delivery, and what a crashed one had taken is sent later', async () => {
  const s = setup({ parallel: 3 });
  for (let i = 0; i < 20; i++) {
    s.phone(`user${i}`, `phone-${i}`);
    s.store.send(`user${i}`, note);
  }
  const crashed = s.store.take(2);
  const other = createWorker(s.store, s.fcm, { now: () => s.clock.now, parallel: 3 });
  await Promise.all([s.worker.drain(), other.drain()]);
  assert.equal(s.fake.log.messages.length, 18);
  s.clock.now = s.store.nextDue()!;
  await s.worker.drain();
  assert.equal(s.fake.log.messages.length, 20);
  assert.equal(new Set(s.fake.log.messages.map((message) => message.token)).size, 20);
  assert.equal(crashed.length, 2);
});

test('two processes share one database file without sending twice', () => {
  const folder = mkdtempSync(join(tmpdir(), 'push-'));
  const [one, two] = [createStore(join(folder, 'push.sqlite')), createStore(join(folder, 'push.sqlite'))];
  one.register('ada', { token: 'ada-iphone', platform: 'ios' });
  for (let i = 0; i < 10; i++) two.send('ada', note);
  const taken = [one.take(4), two.take(4), one.take(4), two.take(4)].map((batch) => batch.map(({ id }) => id));
  assert.deepEqual(taken.map((batch) => batch.length), [4, 4, 2, 0]);
  assert.equal(new Set(taken.flat()).size, 10);
  one.close();
  two.close();
  rmSync(folder, { recursive: true });
});

test('one access token for many requests, a new one before it ends or when it is revoked', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  for (let i = 0; i < 30; i++) s.store.send('ada', note);
  await s.worker.drain();
  assert.equal(s.fake.log.tokenRequests, 1);

  s.clock.now += 55 * 60_000;
  s.store.send('ada', note);
  await s.worker.drain();
  assert.equal(s.fake.log.tokenRequests, 2);

  s.fake.revokeAccess();
  for (let i = 0; i < 5; i++) s.store.send('ada', note);
  await s.worker.drain();
  assert.equal(s.fake.log.tokenRequests, 3);
  assert.equal(s.titles('ada-iphone').length, 36);
});

test('a late 401 does not throw away the access token that was fetched after it', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  s.phone('bob', 'bob-iphone');
  s.store.send('ada', note);
  s.store.send('bob', note);
  const no = () => failure(401, 'UNAUTHENTICATED', 'expired');
  s.fake.next.push(no, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return no();
  });
  await s.worker.drain();
  assert.equal(s.fake.log.messages.length, 2);
  assert.equal(s.fake.log.tokenRequests, 2);
});

test('a wrong service account is not remembered', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  const stranger = createFakeFcm();
  const account = { ...stranger.account };
  const fcm = createFcm(account, { fetch: s.fake.fetch, now: () => s.clock.now });
  const delivery = { token: 'ada-iphone', note: { id: '1', user: 'ada', category: 'orders', title: 'a', body: 'b', link: null }, unread: 0 };
  const outcome = await fcm.send(delivery);
  assert.deepEqual(outcome, { kind: 'later', error: 'Google refused the service account: Invalid JWT' });
  account.private_key = s.fake.account.private_key;
  assert.equal((await fcm.send(delivery)).kind, 'sent');
  assert.equal('link' in buildMessage(delivery).message.data, false); // FCM refuses null
});

test('a missing APNs key is reported and does not end in a loop', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  const { id } = s.store.send('ada', note);
  s.fake.next.push(() => failure(401, 'UNAUTHENTICATED', 'Auth error from APNS', [{ '@type': FCM_ERROR, errorCode: 'THIRD_PARTY_AUTH_ERROR' }]));
  assert.equal(await s.worker.drain(), null);
  assert.deepEqual([s.store.status(id)[0]!.status, s.store.status(id)[0]!.platform], ['failed', 'ios']);
});

test('the key of another Firebase project does not delete the phones', async () => {
  const s = setup();
  s.phone('ada', 'ada-iphone');
  const { id } = s.store.send('ada', note);
  s.fake.next.push(() => failure(403, 'PERMISSION_DENIED', 'SenderId mismatch', [{ '@type': FCM_ERROR, errorCode: 'SENDER_ID_MISMATCH' }]));
  assert.equal(await s.worker.drain(), null);
  assert.match(s.store.status(id)[0]!.error!, /^SENDER_ID_MISMATCH/);
  s.store.send('ada', note);
  s.fake.next.push(() => failure(404, 'NOT_FOUND', 'Project not found')); // a project id with a typing error
  assert.equal(await s.worker.drain(), null);
  assert.equal(s.store.send('ada', note).phones, 1);
});

test('Retry-After in seconds, as a date, and as nonsense', () => {
  const now = Date.parse('2026-03-01T09:00:00Z');
  assert.equal(retryAfter('120', now), 120_000);
  assert.equal(retryAfter('Sun, 01 Mar 2026 09:00:30 GMT', now), 30_000);
  assert.equal(retryAfter('Sun, 01 Mar 2026 08:00:00 GMT', now), 0);
  assert.equal(retryAfter('soon', now), null);
  assert.equal(retryAfter(null, now), null);
});

test('the running worker sends a new note at once and stops cleanly', async () => {
  const fake = createFakeFcm();
  const store = createStore();
  const arrived = new Promise<void>((resolve) => fake.phones.set('ada-iphone', () => resolve()));
  store.register('ada', { token: 'ada-iphone', platform: 'ios' });
  const running = createWorker(store, createFcm(fake.account, fake)).start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.send('ada', note);
  const asked = performance.now();
  running.wake();
  await arrived;
  assert.ok(performance.now() - asked < 1000);
  const { id } = store.send('ada', note);
  running.wake();
  await running.stop(); // waits for the request that is on its way
  assert.equal(store.status(id)[0]!.status, 'sent');
  store.send('ada', note);
  running.wake();
  assert.notEqual(store.nextDue(), null);
});
