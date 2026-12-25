import type { Inbox, Preferences } from '../server/wire';
import { createCall, type Api } from './http';
import type { Category, Message, Off, Permission, Phone, Storage } from './phone';
import { createRegistration } from './registration';
import { createReminders, type Reminder } from './reminders';

export interface PushOptions {
  phone: Phone;
  api: Api;
  storage: Storage;
  categories: readonly Category[];
  /** Return false to keep a push quiet while the app is open, for example in the chat it belongs to. */
  shouldShow?: (message: Message) => boolean;
  onError?: (error: unknown) => void;
}

export interface PushState {
  /** Undefined until `signIn` or `signOut` has been called. */
  user: string | null | undefined;
  permission: Permission;
  unread: number;
  /** Null until they have been loaded. */
  preferences: Preferences | null;
}

type Change = Partial<Preferences>;

const SAME_TAP_MS = 5_000;
const isPath = (link: string | undefined): link is string => !!link && /^\/(?!\/)/.test(link);

export function createPush({ phone, api, storage, categories, shouldShow = () => true, onError = console.warn }: PushOptions) {
  const call = createCall(api);
  const registration = createRegistration({ phone, call, storage });
  const reminders = createReminders({ phone, storage });
  const listeners = new Set<() => void>();
  let state: PushState = { user: undefined, permission: 'undetermined', unread: 0, preferences: null };

  function set(change: Partial<PushState>): void {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  }
  const quietly = (work: Promise<unknown>) => void work.catch(onError);

  /** Drops an answer that belongs to somebody who has signed out in the meantime. */
  async function forUser<T>(request: () => Promise<T>, use: (answer: T) => void): Promise<T> {
    const { user } = state;
    const answer = await request();
    if (user && state.user === user) use(answer);
    return answer;
  }

  let asked = 0;
  let shown = 0;
  /** Answers may overtake each other. Only one to a newer question than the last one changes the badge. */
  function unreadFrom(question: number, unread: number): void {
    if (question < shown) return;
    shown = question;
    set({ unread });
    quietly(phone.setBadge(unread));
  }
  function askUnread<T extends { unread: number }>(method: 'GET' | 'POST', path: string): Promise<T> {
    const question = ++asked;
    return forUser(() => call<T>(method, path), ({ unread }) => unreadFrom(question, unread));
  }

  // --- taps ---------------------------------------------------------------
  // A tap can start the app. At that moment there is no navigation and nobody knows who is signed in, so it
  // waits until both are there.

  let open: ((link: string) => void) | null = null;
  let waiting: Message | null = null;
  let last: { id: string; at: number } | null = null;

  function tapped(message: Message): void {
    if (last?.id === message.id && Date.now() - last.at < SAME_TAP_MS) return;
    last = { id: message.id, at: Date.now() };
    waiting = message;
    follow();
  }
  function follow(): void {
    if (!waiting || !open || !state.user) return;
    const message = waiting;
    waiting = null;
    if (message.user && message.user !== state.user) return;
    if (message.user) quietly(markRead(message.id));
    if (isPath(message.link)) open(message.link);
  }

  function received(message: Message): void {
    if (message.user && message.user !== state.user) return;
    if (message.badge !== undefined) unreadFrom(++asked, message.badge);
    if (shouldShow(message)) quietly(phone.show(message));
  }

  // --- inbox and preferences ----------------------------------------------

  const inbox = (before?: string) => askUnread<Inbox>('GET', `logs${before ? `?before=${before}` : ''}`);
  const markRead = (id: string | 'all') => askUnread('POST', `logs/${encodeURIComponent(id)}/read`);

  let confirmed: Preferences | null = null;
  let changes: Change[] = [];
  let line: Promise<unknown> = Promise.resolve();
  const merge = (a: Preferences, b: Change): Preferences => ({ enabled: b.enabled ?? a.enabled, categories: { ...a.categories, ...b.categories } });
  const showPreferences = () => set({ preferences: confirmed && changes.reduce(merge, confirmed) });

  function forgetPreferences(): void {
    confirmed = null;
    changes = [];
  }

  /** One request after the other, so that an old answer cannot undo a newer switch. */
  function inLine(step: () => Promise<unknown>): Promise<void> {
    const { user } = state;
    const result = line.then(async () => {
      if (state.user === user) await step();
    });
    line = result.catch(() => {});
    return result;
  }
  const loadPreferences = () =>
    inLine(async () => {
      await forUser(() => call<Preferences>('GET', 'preferences'), (answer) => (confirmed = answer));
      showPreferences();
    });

  /** The switch moves at once. If the server cannot be reached it moves back, and only this one. */
  function setPreferences(change: Change): Promise<void> {
    changes = [...changes, change];
    showPreferences();
    return inLine(async () => {
      try {
        await forUser(() => call<Preferences>('PUT', 'preferences', change), (answer) => (confirmed = answer));
      } finally {
        changes = changes.filter((each) => each !== change);
        showPreferences();
      }
    });
  }

  // --- life ---------------------------------------------------------------

  function refresh(): void {
    quietly(phone.permission().then((permission) => set({ permission })));
    quietly(reminders.refresh());
    quietly(registration.sync());
    if (!state.user) return;
    quietly(askUnread('GET', 'logs?limit=1'));
    quietly(loadPreferences());
  }

  /** Takes everything of the user who leaves off the phone. What one step cannot do must not stop the others. */
  const tidy = () => [phone.setBadge(0), phone.clear(), reminders.set([])].map((work) => work.catch(onError));

  return {
    getState: () => state,
    subscribe(listener: () => void): Off {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Call it once, outside of any component. It asks for nothing and shows nothing. */
    start(): Off {
      // Android throws a push away if its channel does not exist.
      quietly(phone.setCategories(categories));
      const offs = [
        phone.onTap(tapped),
        phone.onMessage(received),
        phone.onToken(() => quietly(registration.sync())),
        phone.onActive(refresh),
      ];
      refresh();
      return () => {
        offs.forEach((off) => off());
        registration.stop();
      };
    },

    /** Also on every start, as soon as the app knows that somebody is signed in. */
    async signIn(user: string): Promise<void> {
      if (state.user === user) return;
      const gone = state.user ? tidy() : []; // somebody else was signed in until now
      forgetPreferences();
      set({ user, unread: 0, preferences: null });
      follow();
      refresh();
      await Promise.all([registration.signIn(user), ...gone]);
    },

    /** Call it before the app deletes its own session: the server has to know who is leaving. */
    async signOut(): Promise<void> {
      forgetPreferences();
      set({ user: null, unread: 0, preferences: null });
      // All of it begins at once: the next user may sign in while this is still running.
      await Promise.all([registration.signOut(async () => api.headers()), ...tidy()]);
    },

    /** Shows the question of the system. iOS asks only once in a lifetime, so explain first what it is for. */
    async askPermission(): Promise<Permission> {
      const permission = await phone.askPermission();
      set({ permission });
      await registration.sync();
      return permission;
    },

    /** `open` gets the path of a tapped notification, also of the one that started the app. */
    onOpen(listener: (link: string) => void): Off {
      open = listener;
      follow();
      return () => {
        if (open === listener) open = null;
      };
    },

    inbox,
    markRead,
    setPreferences,
    /** The complete list. What is missing in it is cancelled. */
    setReminders: (list: readonly Reminder[]) => reminders.set(list),
  };
}

export type Push = ReturnType<typeof createPush>;
