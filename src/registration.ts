import { PushError, type Call } from './http';
import type { Phone, Storage } from './phone';

const KEY = 'push.registration';
const MONTH = 30 * 24 * 60 * 60_000;
const FIRST_RETRY = 5_000;
const LAST_RETRY = 10 * 60_000;

interface Saved {
  user: string;
  token: string;
  /** When the server confirmed it. 0: it was asked, but the answer has not come (yet). */
  at: number;
  /** The user has signed out, but the token could not be removed yet. */
  leaving?: boolean;
}

/** On an iPhone without a connection to Apple the token may never come. The sign-out must not wait for it. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The phone did not return a push token')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Keeps one fact true on the server: this phone belongs to the user who is signed in, or to nobody.
 * All steps run one after the other. A sign-out that comes while the registration is still on its way is
 * therefore carried out after it, and not overtaken by it.
 */
export function createRegistration({ phone, call, storage }: { phone: Phone; call: Call; storage: Storage }) {
  let user: string | null = null;
  let line: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  function inLine<T>(step: () => Promise<T>): Promise<T> {
    const result = line.then(step);
    line = result.catch(() => {});
    return result;
  }
  async function read(): Promise<Saved | null> {
    const text = await storage.getItem(KEY);
    return text ? (JSON.parse(text) as Saved) : null;
  }
  const write = (saved: Saved | null) => (saved ? storage.setItem(KEY, JSON.stringify(saved)) : storage.removeItem(KEY));

  async function step(): Promise<void> {
    const mine = user;
    const saved = await read();
    if (mine === null) {
      // Without the session of the old user the server cannot be asked. Without a token it has nothing to send to.
      if (saved?.leaving) {
        await within(30_000, phone.forgetToken());
        await write(null);
      }
      return;
    }
    if ((await phone.permission()) !== 'granted') return;
    const token = await within(30_000, phone.token());
    if (user !== mine) return; // signed out while the phone was thinking. The next step is already waiting
    // Google advises to report a token once a month even if it has not changed.
    if (saved && !saved.leaving && saved.user === mine && saved.token === token && Date.now() - saved.at < MONTH) return;
    // Written first: if the answer gets lost the server may know the phone, and the sign-out has to remove it.
    await write({ user: mine, token, at: 0, leaving: saved?.leaving });
    await call('POST', 'register', { token, platform: phone.os });
    await write({ user: mine, token, at: Date.now() });
  }

  let next: Promise<void> | null = null;
  /**
   * Never throws. What fails is tried again, sooner at first, and whenever the app comes to the front.
   * A start calls this several times at once. One that has not begun yet does the work of all.
   */
  function sync(): Promise<void> {
    clearTimeout(timer);
    next ??= attempt();
    return next;
  }

  async function attempt(): Promise<void> {
    try {
      await inLine(() => {
        next = null;
        return step();
      });
      failures = 0;
    } catch (error) {
      if (error instanceof PushError && error.status !== null && error.status < 500 && error.status !== 429) return;
      clearTimeout(timer);
      timer = setTimeout(sync, Math.min(LAST_RETRY, FIRST_RETRY * 2 ** failures++));
    }
  }

  return {
    sync,
    signIn(name: string): Promise<void> {
      user = name;
      failures = 0;
      return sync();
    },
    /** `headersOf` is asked right away, because the app may throw its session away after the call. */
    async signOut(headersOf: () => Promise<Record<string, string>>): Promise<void> {
      user = null;
      failures = 0;
      const headers = headersOf().catch(() => null); // no session any more: then only the token can go
      await inLine(async () => {
        const saved = await read();
        if (!saved) return;
        await write({ ...saved, leaving: true });
        const who = await headers;
        if (who) await call('DELETE', `token/${encodeURIComponent(saved.token)}`, undefined, who).catch(() => {});
      });
      await sync();
    },
    stop: () => clearTimeout(timer),
  };
}
