import { createFakeFcm, type FcmMessage } from '../server/fakeFcm';
import { createFcm } from '../server/fcm';
import { createHandler } from '../server/handler';
import { createStore } from '../server/store';
import { createWorker } from '../server/worker';
import { createPush, type PushOptions } from '../src/client';
import type { Alarm, Message, Permission, Phone, Storage } from '../src/phone';

const KEY = 'server-key-for-the-tests';
export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

export function memoryStorage(): Storage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => values.set(key, value),
    removeItem: async (key) => values.delete(key),
  };
}

/** A phone made of variables. It is connected to the stand-in for Firebase, like a real one to the real one. */
export function createFakePhone(fcm: ReturnType<typeof createFakeFcm>) {
  let counter = 0;
  let token: string | null = null;
  const on = { message: new Set<(m: Message) => void>(), tap: new Set<(m: Message) => void>(), active: new Set<() => void>(), token: new Set<(t: string) => void>() };
  const listen = <T>(set: Set<T>) => (listener: T) => (set.add(listener), () => void set.delete(listener));
  const name = `phone${Math.random().toString(36).slice(2, 8)}`;

  const it = {
    permission: 'granted' as Permission,
    answer: 'granted' as Permission,
    inFront: true,
    online: true,
    badge: 0,
    channels: [] as string[],
    /** What a person sees on the lock screen or as a banner. */
    screen: new Map<string, Message>(),
    alarms: new Map<string, Alarm>(),
    /** Tap reports that arrive before anybody listens: the app was started by them. */
    startedBy: [] as Message[],
    tap(id: string, times = 1) {
      const message = it.screen.get(id)!;
      it.screen.delete(id);
      for (let i = 0; i < times; i++) on.tap.forEach((listener) => listener(message));
      return message;
    },
    comeToFront: () => on.active.forEach((listener) => listener()),
    replaceToken() {
      if (token) fcm.phones.delete(token);
      token = null;
      void phone.token().then((next) => on.token.forEach((listener) => listener(next)));
    },
  };

  function deliver({ notification, data, apns }: FcmMessage) {
    const message: Message = { ...data, ...notification, badge: apns.payload.aps.badge };
    if (it.inFront) return on.message.forEach((listener) => listener(message));
    it.screen.set(message.id, message);
    it.badge = message.badge!;
  }

  const phone: Phone = {
    os: 'ios',
    permission: async () => it.permission,
    askPermission: async () => (it.permission = it.answer),
    async token() {
      if (!token) {
        if (!it.online) throw new Error('no network');
        token = `${name}-${++counter}`;
        fcm.phones.set(token, deliver);
      }
      return token;
    },
    async forgetToken() {
      if (!it.online) throw new Error('no network');
      if (token) fcm.phones.delete(token);
      token = null;
    },
    onToken: listen(on.token),
    onMessage: listen(on.message),
    onTap(listener) {
      it.startedBy.splice(0).forEach(listener);
      return listen(on.tap)(listener);
    },
    onActive: listen(on.active),
    setCategories: async (categories) => void (it.channels = categories.map(({ id }) => id)),
    show: async (message) => void it.screen.set(message.id, message),
    schedule: jest.fn(async (alarm: Alarm) => void it.alarms.set(alarm.id, alarm)),
    scheduled: async () => [...it.alarms.keys()],
    cancel: jest.fn(async (id: string) => void it.alarms.delete(id)),
    clear: async () => {
      it.screen.clear();
      it.alarms.clear();
    },
    setBadge: async (count) => void (it.badge = count),
  };
  return Object.assign(it, { phone });
}

/** The real server and the real client. Only Firebase, the phone and the wire between them are played. */
export function createWorld() {
  const fcm = createFakeFcm();
  const store = createStore();
  const worker = createWorker(store, createFcm(fcm.account, fcm));
  const handler = createHandler({
    store, serverKey: KEY, categories: ['orders', 'offers'],
    authenticate: (request) => request.headers.get('authorization')?.match(/^Bearer (\w+)$/)?.[1] ?? null,
  });
  const wire = { online: true, requests: [] as string[], hold: async (_request: string): Promise<void> => {} };
  global.fetch = (async (url: string, init: RequestInit) => {
    const request = `${init.method} ${url.split('/push/')[1]}`;
    wire.requests.push(request);
    if (!wire.online) throw new TypeError('Network request failed');
    const response = await handler(new Request(url, { method: init.method, headers: init.headers, body: init.body }));
    await wire.hold(request);
    return response;
  }) as typeof fetch;

  function app(device = createFakePhone(fcm), storage = memoryStorage(), options: Partial<PushOptions> = {}) {
    const session = { user: null as string | null };
    const errors: unknown[] = [];
    const push = createPush({
      phone: device.phone,
      api: { url: 'https://api.example.com/push', headers: (): Record<string, string> => (session.user ? { authorization: `Bearer ${session.user}` } : {}) },
      storage,
      categories: [{ id: 'orders', name: 'Orders', importance: 'high' }, { id: 'offers', name: 'Offers' }],
      onError: (error) => errors.push(error),
      ...options,
    });
    const stop = push.start();
    return {
      push, device, storage, errors, stop, session,
      async signIn(user: string) {
        session.user = user;
        await push.signIn(user);
        await settle();
      },
      async signOut() {
        const leaving = push.signOut();
        session.user = null;
        await leaving;
      },
      /** The process ends and starts again. The phone and its storage stay. */
      restart(more: Partial<PushOptions> = {}) {
        stop();
        return app(device, storage, more);
      },
    };
  }

  return {
    fcm, store, wire, app,
    async send(user: string, note: { title?: string; category?: string; link?: string } = {}) {
      const { id } = store.send(user, { category: 'orders', title: 'Hello', body: '', ...note });
      await worker.drain();
      await settle();
      return id;
    },
    phonesOf: (user: string) => {
      const { id } = store.send(user, { category: 'orders', title: 'count', body: '' });
      return store.status(id).length;
    },
  };
}
