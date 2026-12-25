import { createReminders, nextTime, plan, type Reminder } from '../src/reminders';
import { createFakeFcm } from '../server/fakeFcm';
import { createFakePhone, memoryStorage } from './world';

const local = (text: string) => new Date(text).getTime(); // without a zone: New York, see jest.config.js
const reminder = (id: string, when: Reminder['when']): Reminder => ({ id, category: 'offers', title: id, body: '', when });

describe('the next time', () => {
  test('today if it is still to come, tomorrow otherwise', () => {
    const now = local('2026-06-10T08:00:00');
    expect(nextTime({ daily: '08:01' }, now)).toBe(local('2026-06-10T08:01:00'));
    expect(nextTime({ daily: '08:00' }, now)).toBe(local('2026-06-11T08:00:00'));
    expect(nextTime({ daily: '00:00' }, local('2026-12-31T23:59:59'))).toBe(local('2027-01-01T00:00:00'));
  });

  test('eight in the morning stays eight in the morning when the clocks change', () => {
    const spring = nextTime({ daily: '08:00' }, local('2026-03-07T09:00:00'))!;
    expect(new Date(spring).toString()).toContain('Mar 08 2026 08:00:00 GMT-0400');
    expect(spring - local('2026-03-07T08:00:00')).toBe(23 * 3600_000);
    const autumn = nextTime({ daily: '08:00' }, local('2026-10-31T09:00:00'))!;
    expect(autumn - local('2026-10-31T08:00:00')).toBe(25 * 3600_000);
  });

  test('a time that does not exist on that night comes an hour later, not a day', () => {
    expect(new Date(nextTime({ daily: '02:30' }, local('2026-03-08T00:00:00'))!).toString()).toContain('Mar 08 2026 03:30:00');
  });

  test('weekdays', () => {
    const wednesday = local('2026-06-10T12:00:00');
    expect(nextTime({ weekly: 3, time: '12:30' }, wednesday)).toBe(local('2026-06-10T12:30:00'));
    expect(nextTime({ weekly: 3, time: '12:00' }, wednesday)).toBe(local('2026-06-17T12:00:00'));
    expect(nextTime({ weekly: 0, time: '09:00' }, wednesday)).toBe(local('2026-06-14T09:00:00'));
  });

  test('nonsense is refused', () => {
    for (const when of [{ daily: '24:00' }, { daily: '8:00' }, { weekly: 7, time: '08:00' }, { weekly: 1.5, time: '08:00' }]) {
      expect(() => nextTime(when, 0)).toThrow(RangeError);
    }
  });
});

test('there is room for the repeating ones and then for the nearest', () => {
  const now = local('2026-06-10T08:00:00');
  const many = [
    reminder('past', { at: now - 1 }),
    reminder('far', { at: now + 9000 }),
    reminder('near', { at: now + 1000 }),
    reminder('daily', { daily: '07:00' }),
    reminder('middle', { at: now + 5000 }),
  ];
  expect(plan(many, now, 3).map(({ id, repeat }) => [id, repeat])).toEqual([['reminder:daily', 'daily'], ['reminder:near', undefined], ['reminder:middle', undefined]]);
});

describe('on the phone', () => {
  function setup() {
    const device = createFakePhone(createFakeFcm());
    const storage = memoryStorage();
    const schedule = jest.mocked(device.phone.schedule);
    return { device, storage, schedule, reminders: createReminders({ phone: device.phone, storage }), ids: () => [...device.alarms.keys()].sort() };
  }
  const soon = (minutes: number) => ({ at: Date.now() + minutes * 60_000 });

  test('only differences are touched, and alarms of the app itself stay', async () => {
    const { device, reminders, schedule, ids } = setup();
    device.alarms.set('timer', { id: 'timer', category: '', title: '', body: '', first: 0 });
    const tea = reminder('tea', { daily: '16:00' });
    await reminders.set([tea, reminder('call', soon(5))]);
    expect(ids()).toEqual(['reminder:call', 'reminder:tea', 'timer']);
    schedule.mockClear();
    await reminders.set([tea]);
    expect(ids()).toEqual(['reminder:tea', 'timer']);
    expect(schedule).not.toHaveBeenCalled();
    await reminders.set([{ ...tea, title: 'Tea time' }]);
    expect(device.alarms.get('reminder:tea')!.title).toBe('Tea time');
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  test('more than sixty: the rest moves up when the app is opened again', async () => {
    const { device, storage, reminders, ids } = setup();
    await reminders.set(Array.from({ length: 70 }, (_, i) => reminder(String(100 + i), soon(i + 1))));
    expect(ids()).toHaveLength(60);
    expect(ids()).not.toContain('reminder:160');
    for (const id of ids().slice(0, 10)) device.alarms.delete(id); // they have rung
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10.5 * 60_000);
    await createReminders({ phone: device.phone, storage }).refresh();
    clock.mockRestore();
    expect(ids()).toHaveLength(60);
    expect(ids()).toContain('reminder:169');
  });

  test('after a flight the clock on the wall counts again', async () => {
    const { schedule, storage, device, reminders } = setup();
    await reminders.set([reminder('tea', { daily: '16:00' }), reminder('call', soon(60))]);
    schedule.mockClear();
    await reminders.refresh();
    expect(schedule).not.toHaveBeenCalled();
    const zone = jest.spyOn(Intl, 'DateTimeFormat').mockReturnValue({ resolvedOptions: () => ({ timeZone: 'Asia/Bangkok' }) } as Intl.DateTimeFormat);
    await createReminders({ phone: device.phone, storage }).refresh();
    zone.mockRestore();
    expect(schedule.mock.calls.map(([alarm]) => alarm.id)).toEqual(['reminder:tea']); // a moment stays a moment
  });

  test('an app that dies in the middle finishes the work on the next start', async () => {
    const { device, storage, reminders, schedule, ids } = setup();
    const tea = reminder('tea', { daily: '16:00' });
    await reminders.set([tea]);
    schedule.mockRejectedValueOnce(new Error('killed'));
    await expect(reminders.set([{ ...tea, title: 'Tea time' }, reminder('call', soon(5))])).rejects.toThrow('killed');
    await createReminders({ phone: device.phone, storage }).refresh();
    expect(ids()).toEqual(['reminder:call', 'reminder:tea']);
    expect(device.alarms.get('reminder:tea')!.title).toBe('Tea time');
  });

  test('two with one id and wrong times are reported to the caller', () => {
    const { reminders } = setup();
    expect(() => reminders.set([reminder('a', soon(1)), reminder('a', soon(2))])).toThrow('same id');
    expect(() => reminders.set([reminder('a', { daily: 'noon' })])).toThrow('Not a time');
  });
});
