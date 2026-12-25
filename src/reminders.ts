import type { Alarm, Phone, Storage } from './phone';

export interface Reminder {
  id: string;
  category: string;
  title: string;
  body: string;
  link?: string;
  /** Once at a moment, or by the clock on the wall: `daily: '08:00'`, `weekly: 1` is Monday. */
  when: { at: number } | { daily: string } | { weekly: number; time: string };
}

const KEY = 'push.reminders';
const PREFIX = 'reminder:';
/** iOS keeps 64 scheduled notifications and drops the rest without a word. Some room is left for the app. */
const LIMIT = 60;

/** The next moment at which the clock on the wall shows this time, also over a change to summer time. */
export function nextTime(when: Reminder['when'], now: number): number | null {
  if ('at' in when) return when.at > now ? when.at : null;
  const [, hour, minute] = /^([01]\d|2[0-3]):([0-5]\d)$/.exec('daily' in when ? when.daily : when.time) ?? [];
  if (hour === undefined || ('weekly' in when && !(Number.isInteger(when.weekly) && when.weekly >= 0 && when.weekly <= 6))) {
    throw new RangeError(`Not a time for a reminder: ${JSON.stringify(when)}`);
  }
  const today = new Date(now);
  for (let day = 0; ; day++) {
    const next = new Date(today.getFullYear(), today.getMonth(), today.getDate() + day, Number(hour), Number(minute));
    if (next.getTime() > now && ('daily' in when || next.getDay() === when.weekly)) return next.getTime();
  }
}

/** What the phone should have scheduled: everything that repeats, then the nearest of the rest. */
export function plan(reminders: readonly Reminder[], now: number, limit = LIMIT): Alarm[] {
  return reminders
    .flatMap(({ when, id, category, title, body, link }): Alarm[] => {
      const first = nextTime(when, now);
      const repeat = 'daily' in when ? 'daily' : 'weekly' in when ? 'weekly' : undefined;
      return first === null ? [] : [{ id: PREFIX + id, category, title, body, first, ...(link && { link }), ...(repeat && { repeat }) }];
    })
    .sort((a, b) => Number(!!b.repeat) - Number(!!a.repeat) || a.first - b.first)
    .slice(0, limit);
}

/**
 * The app says what the reminders are, not what has changed. This compares the list with the phone and
 * touches only the differences. Called again on every start, it also moves up the ones that did not fit
 * and corrects the time after a flight to another time zone.
 */
export function createReminders({ phone, storage }: { phone: Phone; storage: Storage }) {
  let line: Promise<unknown> = Promise.resolve();

  async function update(list?: readonly Reminder[]): Promise<void> {
    const text = await storage.getItem(KEY);
    const saved = text ? (JSON.parse(text) as { list: Reminder[]; done: Record<string, string> }) : { list: [], done: {} };
    const wanted = list ?? saved.list;
    if (!text && wanted.length === 0) return;
    const alarms = plan(wanted, Date.now());
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // `first` moves on every day by itself, so for a repeating alarm the time zone is compared instead.
    const mark = ({ first, ...alarm }: Alarm) => JSON.stringify([alarm, wanted.find((each) => PREFIX + each.id === alarm.id)!.when, alarm.repeat ? zone : first]);

    const there = new Set((await phone.scheduled()).filter((id) => id.startsWith(PREFIX)));
    const done = Object.fromEntries(alarms.map((alarm) => [alarm.id, mark(alarm)]));
    // Written first: if the app dies in the middle, an alarm may be set twice (same id), but none is forgotten.
    await storage.setItem(KEY, JSON.stringify({ list: wanted, done: {} }));
    for (const id of there) if (!done[id]) await phone.cancel(id);
    for (const alarm of alarms) {
      if (!there.has(alarm.id) || saved.done[alarm.id] !== done[alarm.id]) await phone.schedule(alarm);
    }
    await storage.setItem(KEY, JSON.stringify({ list: wanted, done }));
  }

  const run = (list?: readonly Reminder[]) => {
    const result = line.then(() => update(list));
    line = result.catch(() => {});
    return result;
  };
  return {
    set(list: readonly Reminder[]): Promise<void> {
      if (new Set(list.map(({ id }) => id)).size !== list.length) throw new RangeError('Two reminders have the same id');
      plan(list, Date.now()); // complains about a wrong time now and not on some later start
      return run(list);
    },
    refresh: () => run(),
  };
}
