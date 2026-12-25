import { buildMessage } from '../server/fcm';
import { createWorld, settle } from './world';

type World = ReturnType<typeof createWorld>;
let world: World;
const cleanUp: (() => void)[] = [];
function start(...args: Parameters<World['app']>) {
  const app = world.app(...args);
  cleanUp.push(app.stop);
  return app;
}
beforeEach(() => {
  world = createWorld();
});
afterEach(() => cleanUp.splice(0).forEach((stop) => stop()));

const registers = () => world.wire.requests.filter((request) => request === 'POST register').length;

function gate() {
  let open = () => {};
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { closed, open };
}

describe('registration', () => {
  test('nothing is asked and nothing is sent before the user has agreed', async () => {
    const app = start();
    app.device.permission = 'undetermined';
    await app.signIn('ada');
    expect(registers()).toBe(0);
    app.device.answer = 'denied';
    expect(await app.push.askPermission()).toBe('denied');
    expect(registers()).toBe(0);
    app.device.answer = 'granted';
    await app.push.askPermission();
    expect(app.push.getState().permission).toBe('granted');
    expect(world.phonesOf('ada')).toBe(1);
  });

  test('permission that is given in the settings counts when the user comes back', async () => {
    const app = start();
    app.device.permission = 'denied';
    await app.signIn('ada');
    app.device.permission = 'granted';
    app.device.comeToFront();
    await settle();
    expect(world.phonesOf('ada')).toBe(1);
  });

  test('a start without news sends nothing, a new token or a month later does', async () => {
    let app = start();
    await app.signIn('ada');
    app = app.restart();
    cleanUp.push(app.stop);
    await app.signIn('ada');
    expect(registers()).toBe(1);

    app.device.replaceToken();
    await settle();
    expect(registers()).toBe(2);

    const saved = JSON.parse(app.storage.values.get('push.registration')!);
    app.storage.values.set('push.registration', JSON.stringify({ ...saved, at: saved.at - 31 * 24 * 3600_000 }));
    app.device.comeToFront();
    await settle();
    expect(registers()).toBe(3);
  });

  test('without a connection it is tried again, later each time', async () => {
    jest.useFakeTimers();
    try {
      const app = start();
      world.wire.online = false;
      app.session.user = 'ada';
      await app.push.signIn('ada');
      expect(registers()).toBe(1);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(registers()).toBe(2);
      await jest.advanceTimersByTimeAsync(9_000);
      expect(registers()).toBe(2);
      world.wire.online = true;
      await jest.advanceTimersByTimeAsync(1_000);
      expect(registers()).toBe(3);
      expect(world.phonesOf('ada')).toBe(1);
      await jest.advanceTimersByTimeAsync(3600_000);
      expect(registers()).toBe(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a server that takes the request and never answers does not block the line', async () => {
    jest.useFakeTimers();
    try {
      const app = start();
      const answering = global.fetch;
      global.fetch = ((_url: string, { signal }: RequestInit) =>
        new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
      app.session.user = 'ada';
      const coming = app.push.signIn('ada');
      await jest.advanceTimersByTimeAsync(14_000);
      global.fetch = answering;
      await jest.advanceTimersByTimeAsync(6_000); // given up after 15 seconds, asked again 5 later
      await coming;
      expect(world.phonesOf('ada')).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a server that is busy is asked again, one that says no is not', async () => {
    jest.useFakeTimers();
    try {
      const app = start();
      const server = global.fetch;
      let status = 429;
      global.fetch = (async (url: string, init: RequestInit) =>
        url.endsWith('register') && status ? (await server(url, { ...init, headers: {} }), Response.json({ error: 'no' }, { status })) : server(url, init)) as typeof fetch;
      app.session.user = 'ada';
      await app.push.signIn('ada');
      status = 403;
      await jest.advanceTimersByTimeAsync(5_000);
      expect(registers()).toBe(2);
      await jest.advanceTimersByTimeAsync(3600_000);
      expect(registers()).toBe(2);
      status = 0;
      app.device.comeToFront();
      await jest.advanceTimersByTimeAsync(10);
      expect(world.phonesOf('ada')).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a sign-out during the registration wins', async () => {
    const app = start();
    const slow = gate();
    world.wire.hold = (request) => (request === 'POST register' ? slow.closed : Promise.resolve());
    app.session.user = 'ada';
    const signIn = app.push.signIn('ada');
    await settle();
    const signOut = app.signOut();
    slow.open();
    await Promise.all([signIn, signOut]);
    expect(world.phonesOf('ada')).toBe(0);
    expect(app.storage.values.has('push.registration')).toBe(false);
  });

  test('nobody is registered who has signed out while the phone was fetching its token', async () => {
    const app = start();
    const slow = gate();
    const { token } = app.device.phone;
    app.device.phone.token = async () => (await slow.closed, token());
    app.session.user = 'ada';
    const signIn = app.push.signIn('ada');
    await settle();
    const signOut = app.push.signOut(); // the session is still there, so the server would accept it
    slow.open();
    await Promise.all([signIn, signOut]);
    expect(registers()).toBe(0);
  });

  test('a phone that never returns a token does not hold up the sign-out', async () => {
    jest.useFakeTimers();
    try {
      const app = start();
      app.device.phone.token = () => new Promise(() => {});
      app.session.user = 'ada';
      void app.push.signIn('ada');
      await jest.advanceTimersByTimeAsync(10);
      let out = false;
      void app.signOut().then(() => (out = true));
      await jest.advanceTimersByTimeAsync(31_000);
      expect(out).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('sign-out', () => {
  test('removes the phone from the server, the screen, the badge and the schedule', async () => {
    const app = start();
    await app.signIn('ada');
    await app.push.setReminders([{ id: 'tea', category: 'offers', title: 'Tea', body: '', when: { daily: '16:00' } }]);
    app.device.inFront = false;
    await world.send('ada');
    expect([app.device.screen.size, app.device.badge, app.device.alarms.size]).toEqual([1, 1, 1]);
    await app.signOut();
    expect([app.device.screen.size, app.device.badge, app.device.alarms.size]).toEqual([0, 0, 0]);
    expect(app.push.getState()).toMatchObject({ user: null, unread: 0, preferences: null });
    expect(world.phonesOf('ada')).toBe(0);
    app.device.comeToFront();
    await settle();
    expect(app.device.alarms.size).toBe(0);
  });

  test('without a connection the token is destroyed at the next chance, also after a restart', async () => {
    let app = start();
    await app.signIn('ada');
    world.wire.online = app.device.online = false;
    await app.signOut();
    expect(world.phonesOf('ada')).toBe(1); // the server knows nothing yet
    app = app.restart();
    cleanUp.push(app.stop);
    world.wire.online = app.device.online = true;
    app.device.comeToFront();
    await settle();
    app.device.inFront = false;
    await world.send('ada');
    expect(app.device.screen.size).toBe(0);
    expect(world.phonesOf('ada')).toBe(0); // Firebase has told the server
  });

  test('an app that finds out at the start that the session is over also lets go of the phone', async () => {
    let app = start();
    await app.signIn('ada');
    app = app.restart();
    cleanUp.push(app.stop);
    await app.push.signOut(); // without a session, so the server says 401
    app.device.inFront = false;
    await world.send('ada');
    expect(app.device.screen.size).toBe(0);
  });

  test('the next user gets only his own', async () => {
    const app = start();
    await app.signIn('ada');
    world.wire.online = app.device.online = false;
    await app.signOut();
    world.wire.online = app.device.online = true;
    await app.signIn('bob');
    app.device.inFront = false;
    await world.send('ada', { title: 'for ada' });
    await world.send('bob', { title: 'for bob' });
    expect([...app.device.screen.values()].map((message) => message.title)).toEqual(['for bob']);
  });

  test('works without a sign-out in between, and a late push for the user before stays hidden', async () => {
    const app = start();
    await app.signIn('ada');
    const token = await app.device.phone.token();
    await app.signIn('bob');
    expect([world.phonesOf('ada'), world.phonesOf('bob')]).toEqual([0, 1]);
    const late = buildMessage({ token, unread: 9, note: { id: 'x', user: 'ada', category: 'orders', title: 'for ada', body: '', link: null } }).message;
    world.fcm.phones.get(token)!(late);
    expect([app.device.screen.size, app.push.getState().unread]).toEqual([0, 0]);
  });

  test('a change of user without a sign-out takes the notifications, reminders and badge of the one before along', async () => {
    const app = start();
    await app.signIn('ada');
    await app.push.setReminders([{ id: 'tea', category: 'offers', title: 'for ada', body: '', when: { daily: '16:00' } }]);
    await world.send('ada');
    world.wire.online = false; // so that no answer for bob corrects the numbers
    const coming = app.signIn('bob');
    await app.push.setReminders([{ id: 'new', category: 'offers', title: 'for bob', body: '', when: { daily: '16:00' } }]);
    await coming;
    expect([app.push.getState().unread, app.device.badge, app.device.screen.size]).toEqual([0, 0, 0]);
    expect([...app.device.alarms.keys()]).toEqual(['reminder:new']);
  });

  test('a start is no change of user: reminders and notifications stay', async () => {
    let app = start();
    await app.signIn('ada');
    await app.push.setReminders([{ id: 'tea', category: 'offers', title: 'Tea', body: '', when: { daily: '16:00' } }]);
    app.device.inFront = false;
    await world.send('ada');
    app = app.restart();
    cleanUp.push(app.stop);
    await app.signIn('ada');
    expect([app.device.alarms.size, app.device.screen.size, app.device.badge]).toEqual([1, 1, 1]);
  });

  test('a registration whose answer got lost is undone as well', async () => {
    const app = start();
    world.wire.hold = async (request) => {
      if (request === 'POST register') throw new TypeError('Network request failed');
    };
    await app.signIn('ada');
    expect(world.phonesOf('ada')).toBe(1); // the server knows the phone, the app does not know that
    await app.signOut();
    expect(world.phonesOf('ada')).toBe(0);
  });

  test('a new user who cannot be registered does not make the app forget that the old one has left', async () => {
    let app = start();
    await app.signIn('ada');
    world.wire.online = app.device.online = false;
    await app.signOut();
    await app.signIn('bob');
    app = app.restart();
    cleanUp.push(app.stop);
    world.wire.online = app.device.online = true;
    app.device.comeToFront(); // nobody is signed in yet
    await settle();
    app.device.inFront = false;
    await world.send('ada');
    expect(app.device.screen.size).toBe(0);
  });

  test('the same user can come back while the old token is still waiting to be destroyed', async () => {
    const app = start();
    await app.signIn('ada');
    app.device.online = false; // the server hears of the sign-out, Firebase does not
    await app.signOut();
    expect(world.phonesOf('ada')).toBe(0);
    await app.signIn('ada');
    expect(world.phonesOf('ada')).toBe(1);
  });

  test('the next user may sign in before the sign-out has finished', async () => {
    const app = start();
    await app.signIn('ada');
    await app.push.setReminders([{ id: 'old', category: 'offers', title: 'for ada', body: '', when: { daily: '16:00' } }]);
    const leaving = app.signOut();
    app.session.user = 'bob';
    const coming = app.push.signIn('bob');
    const reminder = app.push.setReminders([{ id: 'new', category: 'offers', title: 'for bob', body: '', when: { daily: '16:00' } }]);
    await Promise.all([leaving, coming, reminder]);
    await settle();
    expect([...app.device.alarms.keys()]).toEqual(['reminder:new']);
    app.device.inFront = false;
    await world.send('ada', { title: 'for ada' });
    await world.send('bob', { title: 'for bob' });
    expect([...app.device.screen.values()].map((message) => message.title)).toEqual(['for bob']);
  });

  test('a session that is already gone and a phone that refuses to tidy up do not keep the token alive', async () => {
    const app = start(undefined, undefined, { api: { url: 'https://api.example.com/push', headers: () => headers() } });
    let headers = (): Record<string, string> => ({ authorization: 'Bearer ada' });
    await app.signIn('ada');
    app.device.phone.clear = async () => {
      throw new Error('no such screen');
    };
    headers = () => {
      throw new TypeError('session is null');
    };
    await app.push.signOut();
    expect(app.errors.map(String)).toContain('Error: no such screen');
    app.device.inFront = false;
    await world.send('ada');
    expect(app.device.screen.size).toBe(0);
  });

  test('an answer that was meant for the user before is dropped', async () => {
    const app = start();
    await app.signIn('ada');
    await world.send('ada');
    const slow = gate();
    world.wire.hold = (request) => (request.startsWith('GET logs') || request === 'GET preferences' ? slow.closed : Promise.resolve());
    app.device.comeToFront();
    await settle();
    await app.signOut();
    slow.open();
    await settle();
    expect(app.push.getState()).toMatchObject({ unread: 0, preferences: null });
    expect(app.device.badge).toBe(0);
  });
});

describe('taps', () => {
  const opened = (app: ReturnType<typeof start>) => {
    const links: string[] = [];
    app.push.onOpen((link) => links.push(link));
    return links;
  };

  test('opens the link once, even if the system reports the tap twice, and marks it read', async () => {
    const app = start();
    await app.signIn('ada');
    const links = opened(app);
    app.device.inFront = false;
    const id = await world.send('ada', { link: '/orders/42' });
    await world.send('ada');
    expect(app.device.badge).toBe(2);
    app.device.tap(id, 2);
    await settle();
    expect(links).toEqual(['/orders/42']);
    expect(app.device.badge).toBe(1);
    expect(world.wire.requests.filter((request) => request.endsWith('/read'))).toHaveLength(1);
  });

  test('a tap that starts the app waits for the session and for the navigation', async () => {
    let app = start();
    await app.signIn('ada');
    app.device.inFront = false;
    const id = await world.send('ada', { link: '/orders/42' });
    app.device.startedBy.push(app.device.screen.get(id)!);

    app = app.restart();
    cleanUp.push(app.stop);
    const links = opened(app);
    await settle();
    expect(links).toEqual([]);
    await app.signIn('ada');
    expect(links).toEqual(['/orders/42']);

    app.device.startedBy.push({ id: 'other', user: 'ada', category: 'orders', title: '', body: '', link: '/orders/43' });
    app = app.restart();
    cleanUp.push(app.stop);
    await app.signIn('ada');
    expect(opened(app)).toEqual(['/orders/43']);
  });

  test('a navigation that is replaced does not take the listener of the new one with it', async () => {
    const app = start();
    await app.signIn('ada');
    const off = app.push.onOpen(() => {});
    const links = opened(app);
    off();
    app.device.inFront = false;
    app.device.tap(await world.send('ada', { link: '/orders/42' }));
    expect(links).toEqual(['/orders/42']);
  });

  test('the notification of somebody else opens nothing', async () => {
    const app = start();
    app.device.startedBy.push({ id: 'old', user: 'ada', category: 'orders', title: '', body: '', link: '/orders/42' });
    const again = app.restart();
    cleanUp.push(again.stop);
    const links = opened(again);
    await again.signIn('bob');
    expect(links).toEqual([]);
    expect(world.wire.requests).not.toContain('POST logs/old/read');
  });

  test('only paths of the app are opened', async () => {
    const app = start();
    await app.signIn('ada');
    const links = opened(app);
    for (const [index, link] of ['https://evil.example', '//evil.example', 'orders/1', '/', undefined].entries()) {
      app.device.screen.set(String(index), { id: String(index), category: 'orders', title: '', body: '', link });
      app.device.tap(String(index));
    }
    expect(links).toEqual(['/']);
  });
});

describe('while the app is open', () => {
  test('a push is shown, unless the app does not want it, and sets the badge either way', async () => {
    const app = start(undefined, undefined, { shouldShow: ({ link }) => link !== '/chat/7' });
    await app.signIn('ada');
    expect(app.device.channels).toEqual(['orders', 'offers']);
    await world.send('ada', { title: 'one' });
    await world.send('ada', { title: 'two', link: '/chat/7' });
    expect([...app.device.screen.values()].map((message) => message.title)).toEqual(['one']);
    expect([app.device.badge, app.push.getState().unread]).toEqual([2, 2]);
  });

  test('a slow old answer does not bring the badge back', async () => {
    const app = start();
    await app.signIn('ada');
    await world.send('ada');
    const slow = gate();
    world.wire.hold = (request) => (request === 'GET logs' ? slow.closed : Promise.resolve());
    const list = app.push.inbox();
    await settle();
    await app.push.markRead('all');
    slow.open();
    expect((await list).items).toHaveLength(1);
    expect([app.device.badge, app.push.getState().unread]).toEqual([0, 0]);
  });

  test('coming back shows what was read on another phone', async () => {
    const [phone, tablet] = [start(), start()];
    await phone.signIn('ada');
    await tablet.signIn('ada');
    await world.send('ada');
    await phone.push.markRead('all');
    expect(tablet.device.badge).toBe(1);
    tablet.device.comeToFront();
    await settle();
    expect(tablet.device.badge).toBe(0);
  });
});

describe('preferences', () => {
  const categories = (app: ReturnType<typeof start>) => app.push.getState().preferences?.categories;

  test('a switch moves at once and works on the server', async () => {
    const app = start();
    await app.signIn('ada');
    const saving = app.push.setPreferences({ categories: { offers: false } });
    expect(categories(app)).toEqual({ offers: false });
    await saving;
    await world.send('ada', { category: 'offers' });
    await world.send('ada', { category: 'orders' });
    expect([...app.device.screen.values()].map((message) => message.category)).toEqual(['orders']);
  });

  test('the switch that fails moves back, the others stay', async () => {
    const app = start();
    await app.signIn('ada');
    const slow = gate();
    world.wire.hold = () => slow.closed;
    const good = app.push.setPreferences({ categories: { offers: false } });
    await settle();
    const bad = app.push.setPreferences({ categories: { nonsense: false } });
    const failed = expect(bad).rejects.toMatchObject({ status: 400 });
    const last = app.push.setPreferences({ categories: { orders: false } });
    expect(categories(app)).toEqual({ offers: false, nonsense: false, orders: false });
    const seen: unknown[] = [];
    const stop = app.push.subscribe(() => seen.push(categories(app)?.orders));
    slow.open();
    await Promise.all([good, failed, last]);
    stop();
    expect(new Set(seen)).toEqual(new Set([false])); // it never jumps back in between
    expect(categories(app)).toEqual({ offers: false, orders: false });
    expect(world.store.preferences('ada').categories).toEqual({ offers: false, orders: false });
  });

  test('a change of one user is not carried into the session of the next', async () => {
    const app = start();
    await app.signIn('ada');
    const slow = gate();
    world.wire.hold = (request) => (request === 'PUT preferences' ? slow.closed : Promise.resolve());
    const first = app.push.setPreferences({ categories: { offers: false } });
    const second = app.push.setPreferences({ enabled: false });
    await app.signOut();
    app.session.user = 'bob';
    const signIn = app.push.signIn('bob');
    slow.open();
    await Promise.all([first, second, signIn]);
    await settle();
    expect(app.push.getState().preferences).toEqual({ enabled: true, categories: {} });
    expect(world.store.preferences('bob')).toEqual({ enabled: true, categories: {} });
  });
});
