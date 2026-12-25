import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHandler } from '../handler.ts';
import { createStore } from '../store.ts';

const KEY = 'a-server-key-of-some-length';

function setup() {
  const store = createStore();
  let woken = 0;
  const handler = createHandler({
    store, serverKey: KEY, categories: ['orders', 'offers'], onQueued: () => woken++,
    authenticate: (request) => request.headers.get('authorization')?.match(/^Bearer user:(\w+)$/)?.[1] ?? null,
  });
  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const response = await handler(new Request(`https://api.example.com/api/v1/push/${path}`, {
      method, headers: { authorization: `Bearer ${who}` }, ...(body !== undefined && { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: (await response.json()) as any };
  };
  const send = (body: object = {}) => call(KEY, 'POST', 'send', { user: 'ada', category: 'orders', title: 'Hello', ...body });
  return { store, call, send, woken: () => woken };
}
const ada = 'user:ada';
const bob = 'user:bob';

test('sending needs the server key, reading needs the user', async () => {
  const s = setup();
  for (const who of [ada, '', `${KEY}x`]) {
    assert.equal((await s.call(who, 'POST', 'send', { user: 'bob', category: 'orders', title: 'x' })).status, 401);
    assert.equal((await s.call(who, 'POST', 'broadcast', { category: 'orders', title: 'x' })).status, 401);
    assert.equal((await s.call(who, 'GET', 'send/1')).status, 401);
  }
  for (const [method, path] of [['GET', 'logs'], ['GET', 'preferences'], ['PUT', 'preferences'], ['POST', 'register'], ['DELETE', 'token/x'], ['POST', 'logs/all/read']] as const) {
    assert.equal((await s.call(KEY, method, path, method === 'GET' ? undefined : {})).status, 401, path);
  }
  assert.equal(s.woken(), 0);
  assert.throws(() => createHandler({ store: s.store, serverKey: '', categories: [], authenticate: () => null }));
});

test('nobody can remove the phone or read the notes of another user', async () => {
  const s = setup();
  await s.call(ada, 'POST', 'register', { token: 'ada:phone/1', platform: 'ios' });
  assert.deepEqual((await s.call(bob, 'DELETE', `token/${encodeURIComponent('ada:phone/1')}`)).body, { removed: false });
  const { body } = await s.send();
  assert.equal(body.phones, 1);
  assert.equal((await s.call(bob, 'GET', 'logs')).body.items.length, 0);
  await s.call(bob, 'POST', `logs/${body.id}/read`);
  assert.equal((await s.call(ada, 'GET', 'logs')).body.unread, 1);
  assert.deepEqual((await s.call(ada, 'POST', `logs/${body.id}/read`)).body, { unread: 0 });
  assert.deepEqual((await s.call(ada, 'DELETE', `token/${encodeURIComponent('ada:phone/1')}`)).body, { removed: true });
});

test('a muted category is not pushed but can be read in the app', async () => {
  const s = setup();
  await s.call(ada, 'POST', 'register', { token: 'ada-phone', platform: 'ios' });
  await s.call(ada, 'PUT', 'preferences', { categories: { offers: false } });
  assert.equal((await s.send({ category: 'offers' })).body.phones, 0);
  assert.equal((await s.send()).body.phones, 1);
  const { body } = await s.call(ada, 'PUT', 'preferences', { enabled: false });
  assert.deepEqual(body, { enabled: false, categories: { offers: false } }); // the first change is still there
  assert.equal((await s.send()).body.phones, 0);
  assert.equal((await s.call(ada, 'GET', 'logs')).body.items.length, 3);
});

test('a repeated call with a key sends nothing again', async () => {
  const s = setup();
  for (const user of ['ada', 'bob']) await s.call(`user:${user}`, 'POST', 'register', { token: `${user}-phone`, platform: 'android' });
  const first = await s.send({ key: 'order-42-shipped' });
  const again = await s.send({ key: 'order-42-shipped' });
  assert.deepEqual([first.body.phones, again.body.phones, again.body.id], [1, 0, first.body.id]);
  assert.equal((await s.send()).body.phones, 1);
  const sale = { category: 'offers', title: 'Sale', key: 'sale' };
  assert.deepEqual((await s.call(KEY, 'POST', 'broadcast', sale)).body, { users: 2, phones: 2 });
  assert.deepEqual((await s.call(KEY, 'POST', 'broadcast', sale)).body, { users: 2, phones: 0 });
  assert.equal((await s.call(bob, 'GET', 'logs')).body.items.length, 1);
});

test('the inbox goes back page by page and does not repeat when something new arrives', async () => {
  const s = setup();
  for (let i = 1; i <= 5; i++) await s.send({ title: `note ${i}` });
  const first = (await s.call(ada, 'GET', 'logs?limit=2')).body;
  await s.send({ title: 'new' });
  const second = (await s.call(ada, 'GET', `logs?limit=2&before=${first.next}`)).body;
  const third = (await s.call(ada, 'GET', `logs?limit=2&before=${second.next}`)).body;
  assert.deepEqual([first, second, third].map((page) => page.items.map((item: any) => item.title)), [['note 5', 'note 4'], ['note 3', 'note 2'], ['note 1']]);
  assert.equal(third.next, null);
  for (let i = 0; i < 100; i++) await s.send();
  const lengths = ['', '?limit=0', '?limit=5000'].map(async (query) => (await s.call(ada, 'GET', `logs${query}`)).body.items.length);
  assert.deepEqual(await Promise.all(lengths), [30, 1, 100]);
});

test('what FCM or the app could not handle is refused when sending, not found out later', async () => {
  const s = setup();
  const bad = [
    { category: 'unknown' }, { title: '' }, { title: 7 }, { body: null }, { link: 'https://evil.example' }, { link: '//evil.example' }, { link: 'orders' },
    { key: '' }, { user: '' }, { body: 'ก'.repeat(1200) },
  ];
  for (const change of bad) assert.equal((await s.send(change)).status, 400, JSON.stringify(change).slice(0, 60));
  assert.equal((await s.send({ body: 'ก'.repeat(1100) })).status, 200);
  for (const change of [{ enabled: 'no' }, { categories: { orders: 1 } }, { categories: { __proto__x: true } }, { categories: null }]) {
    assert.equal((await s.call(ada, 'PUT', 'preferences', change)).status, 400);
  }
  for (const body of [{}, { token: 'a b c d e f g', platform: 'ios' }, { token: 'long-enough', platform: 'web' }, []]) assert.equal((await s.call(ada, 'POST', 'register', body)).status, 400);
  for (const path of ['logs?before=x', 'logs?limit=-1']) assert.equal((await s.call(ada, 'GET', path)).status, 400);
  for (const path of ['nothing', 'token/%E0%A4%A', 'logs/1/2/3']) assert.equal((await s.call(ada, 'GET', path)).status, 404, path);
});
