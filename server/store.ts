import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Inbox, InboxItem, Preferences, Registration } from './wire.ts';

export interface Note {
  category: string;
  title: string;
  body: string;
  link?: string;
  /** Repeating a call with the same key sends nothing new. */
  key?: string;
}

/** One notification for one phone, with everything needed to send it. */
export interface Delivery {
  id: number;
  attempts: number;
  queuedAt: number;
  device: number;
  token: string;
  platform: Registration['platform'];
  note: { id: string; user: string; category: string; title: string; body: string; link: string | null };
  unread: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  TEXT NOT NULL,
  token    TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  seen_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_user ON devices (user_id);
CREATE TABLE IF NOT EXISTS preferences (
  user_id    TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL DEFAULT 1,
  categories TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS notifications (
  seq        INTEGER PRIMARY KEY,
  id         TEXT NOT NULL UNIQUE,
  user_id    TEXT NOT NULL,
  category   TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  link       TEXT,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL,
  read_at    INTEGER,
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS notifications_unread ON notifications (user_id) WHERE read_at IS NULL;
CREATE TABLE IF NOT EXISTS deliveries (
  id              INTEGER PRIMARY KEY,
  notification_id TEXT NOT NULL REFERENCES notifications(id),
  device_id       INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_at         INTEGER NOT NULL,
  queued_at       INTEGER NOT NULL,
  error           TEXT
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (next_at) WHERE status = 'queued';
`;

/** How long a delivery belongs to whoever took it. After a crash somebody else takes it then. */
const LEASE_MS = 120_000;

export function createStore(path = ':memory:', { now = Date.now } = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  const get = <T>(sql: string, ...values: SQLInputValue[]) => db.prepare(sql).get(...values) as T | undefined;
  const all = <T>(sql: string, ...values: SQLInputValue[]) => db.prepare(sql).all(...values) as T[];
  const run = (sql: string, ...values: SQLInputValue[]) => Number(db.prepare(sql).run(...values).changes);

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * A token names a phone, not a person. When somebody else signs in on that phone the old row goes away
   * instead of being changed: whatever is still queued for it must not appear on the screen of the new user.
   */
  function register(user: string, { token, platform }: Registration): void {
    transaction(() => {
      run('DELETE FROM devices WHERE token = ? AND user_id <> ?', token, user);
      run(
        `INSERT INTO devices (user_id, token, platform, seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (token) DO UPDATE SET seen_at = excluded.seen_at, platform = excluded.platform`,
        user, token, platform, now(),
      );
    });
  }

  const unregister = (user: string, token: string) => run('DELETE FROM devices WHERE token = ? AND user_id = ?', token, user) === 1;

  /** FCM says that the token is dead. Unless the phone has registered it again while the answer was on its way. */
  const dropDevice = (device: number, askedAt: number) => run('DELETE FROM devices WHERE id = ? AND seen_at <= ?', device, askedAt);

  function preferences(user: string): Preferences {
    const row = get<{ enabled: number; categories: string }>('SELECT enabled, categories FROM preferences WHERE user_id = ?', user);
    return { enabled: row?.enabled !== 0, categories: row ? JSON.parse(row.categories) : {} };
  }

  /** Merges, so that two phones that change different switches do not undo each other. */
  function updatePreferences(user: string, change: Partial<Preferences>): Preferences {
    return transaction(() => {
      const old = preferences(user);
      const next = { enabled: change.enabled ?? old.enabled, categories: { ...old.categories, ...change.categories } };
      run(
        `INSERT INTO preferences VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET enabled = excluded.enabled, categories = excluded.categories`,
        user, Number(next.enabled), JSON.stringify(next.categories),
      );
      return next;
    });
  }

  /** Puts the note into the inbox and queues it for each phone. Muted notes are only in the inbox. */
  function add(user: string, note: Note): { id: string; phones: number } {
    const id = randomUUID();
    const added = run(
      `INSERT INTO notifications (id, user_id, category, title, body, link, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
      id, user, note.category, note.title, note.body, note.link ?? null, note.key ?? null, now(),
    );
    if (!added) {
      const { id: known } = get<{ id: string }>('SELECT id FROM notifications WHERE user_id = ? AND dedupe_key = ?', user, note.key!)!;
      return { id: known, phones: 0 };
    }
    const wanted = preferences(user);
    if (!wanted.enabled || wanted.categories[note.category] === false) return { id, phones: 0 };
    const phones = run(
      'INSERT INTO deliveries (notification_id, device_id, next_at, queued_at) SELECT ?, id, ?, ? FROM devices WHERE user_id = ?', id, now(), now(), user,
    );
    return { id, phones };
  }

  const send = (user: string, note: Note) => transaction(() => add(user, note));

  /** Everybody who has a phone registered. All or nothing, so with a key it can simply be called again. */
  const broadcast = (note: Note) =>
    transaction(() => {
      const users = all<{ user_id: string }>('SELECT DISTINCT user_id FROM devices');
      const phones = users.reduce((sum, { user_id }) => sum + add(user_id, note).phones, 0);
      return { users: users.length, phones };
    });

  const unread = (user: string) => get<{ count: number }>('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL', user)!.count;

  function inbox(user: string, { before, limit = 30 }: { before?: number; limit?: number } = {}): Inbox {
    const rows = all<Record<string, any>>(
      'SELECT * FROM notifications WHERE user_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', user, before ?? Number.MAX_SAFE_INTEGER, limit + 1,
    );
    const items = rows.slice(0, limit).map((row): InboxItem => ({
      id: row.id, category: row.category, title: row.title, body: row.body, link: row.link,
      sentAt: new Date(row.created_at).toISOString(), read: row.read_at !== null,
    }));
    return { items, unread: unread(user), next: rows.length > limit ? String(rows[limit - 1]!.seq) : null };
  }

  /** Without an id everything is marked. Returns what is left. */
  function markRead(user: string, id?: string): number {
    run(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL ${id === undefined ? '' : 'AND id = ?'}`, now(), user, ...(id === undefined ? [] : [id]));
    return unread(user);
  }

  /**
   * Takes what is due. Moving `next_at` is the lock: a second worker does not see these any more, and if
   * this one dies they come up again by themselves.
   */
  function take(limit: number): Delivery[] {
    return transaction(() => {
      run(`UPDATE deliveries SET status = 'failed', error = 'phone is gone' WHERE status = 'queued' AND next_at <= ? AND device_id NOT IN (SELECT id FROM devices)`, now());
      const rows = all<Record<string, any>>(
        `SELECT q.id, q.attempts, q.queued_at, d.id AS device, d.token, d.platform,
                n.id AS note_id, n.user_id, n.category, n.title, n.body, n.link
         FROM deliveries q JOIN devices d ON d.id = q.device_id JOIN notifications n ON n.id = q.notification_id
         WHERE q.status = 'queued' AND q.next_at <= ? ORDER BY q.id LIMIT ?`,
        now(), limit,
      );
      return rows.map((row) => {
        run('UPDATE deliveries SET attempts = attempts + 1, next_at = ? WHERE id = ?', now() + LEASE_MS, row.id);
        return {
          id: row.id, attempts: row.attempts + 1, queuedAt: row.queued_at, device: row.device, token: row.token, platform: row.platform,
          note: { id: row.note_id, user: row.user_id, category: row.category, title: row.title, body: row.body, link: row.link },
          unread: unread(row.user_id),
        };
      });
    });
  }

  const finish = (delivery: number, status: 'sent' | 'failed', error: string | null = null) =>
    run('UPDATE deliveries SET status = ?, error = ? WHERE id = ?', status, error, delivery);
  const postpone = (delivery: number, until: number, error: string) =>
    run('UPDATE deliveries SET next_at = ?, error = ? WHERE id = ?', until, error, delivery);

  return {
    register, unregister, dropDevice, preferences, updatePreferences, send, broadcast, inbox, markRead, take, finish, postpone,
    /** When the next delivery is due, or null if there is none. */
    nextDue: () => get<{ at: number | null }>(`SELECT MIN(next_at) AS at FROM deliveries WHERE status = 'queued'`)!.at,
    status: (id: string) =>
      all<{ platform: string | null; status: string; attempts: number; error: string | null }>(
        `SELECT d.platform, q.status, q.attempts, q.error FROM deliveries q LEFT JOIN devices d ON d.id = q.device_id WHERE q.notification_id = ? ORDER BY q.id`, id,
      ).map((row) => ({ ...row })),
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof createStore>;
