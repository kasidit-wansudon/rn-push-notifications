import type { Fcm, Outcome } from './fcm.ts';
import type { Delivery, Store } from './store.ts';

// The numbers are Google's: at least 10 s before a repeat, 60 s after a 429 without Retry-After, and after
// an hour a message is no longer worth it. https://firebase.google.com/docs/cloud-messaging/scale-fcm
const FIRST_WAIT = 10_000;
const FIRST_WAIT_429 = 60_000;
const GIVE_UP_AFTER = 60 * 60_000;

interface Options {
  now?: () => number;
  /** 0 to 1. Spreads the repeats so that they do not all arrive in the same second. */
  random?: () => number;
  /** How many requests are open at the same time. */
  parallel?: number;
}

export function createWorker(store: Store, fcm: Fcm, { now = Date.now, random = Math.random, parallel = 20 }: Options = {}) {
  let pausedUntil = 0;
  let refusals = 0; // 429 in a row

  function settle(delivery: Delivery, outcome: Outcome, askedAt: number): void {
    const backoff = (first: number, times: number) => first * 2 ** (times - 1) * (1 + random() / 2);
    if (outcome.kind === 'sent') {
      refusals = 0;
      store.finish(delivery.id, 'sent');
      return;
    }
    if (outcome.kind === 'refused' || outcome.kind === 'gone') {
      store.finish(delivery.id, 'failed', outcome.error);
      if (outcome.kind === 'gone') store.dropDevice(delivery.device, askedAt);
      return;
    }
    const slowDown = outcome.kind === 'slowDown';
    if (slowDown && now() >= pausedUntil) refusals++; // twenty answers to one burst are one refusal
    const wait = outcome.waitMs ?? (slowDown ? backoff(FIRST_WAIT_429, Math.max(1, refusals)) : backoff(FIRST_WAIT, delivery.attempts));
    const next = now() + Math.max(FIRST_WAIT, wait); // "Retry-After: 0" would be a loop without a pause
    if (slowDown) pausedUntil = Math.max(pausedUntil, next);
    if (next > delivery.queuedAt + GIVE_UP_AFTER) store.finish(delivery.id, 'failed', `gave up after an hour, ${outcome.error}`);
    else store.postpone(delivery.id, next, outcome.error);
  }

  /** Sends everything that is due now. Returns when to come back, or null if the queue is empty. */
  async function drain(): Promise<number | null> {
    while (now() >= pausedUntil) {
      const batch = store.take(parallel);
      if (batch.length === 0) break;
      const askedAt = now();
      await Promise.all(batch.map(async (delivery) => settle(delivery, await fcm.send(delivery), askedAt)));
    }
    const due = store.nextDue();
    return due === null ? null : Math.max(due, pausedUntil);
  }

  /** Runs until stopped. `wake` is for right after a new note, so nobody waits for the next look. */
  function start(onError: (error: unknown) => void = console.error) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<void> = Promise.resolve();
    let busy = false;
    let stopped = false;
    const round = async () => {
      busy = true;
      let next: number | null = null;
      try {
        next = await drain();
      } catch (error) {
        onError(error);
      }
      busy = false;
      if (stopped) return;
      clearTimeout(timer);
      // Looks every five seconds in any case: another process may have queued something.
      timer = setTimeout(wake, Math.min(5_000, Math.max(50, (next ?? Infinity) - now())));
    };
    function wake(): void {
      if (!busy && !stopped) running = round();
    }
    wake();
    return {
      wake,
      /** Waits for the requests that are on their way. */
      async stop() {
        stopped = true;
        clearTimeout(timer);
        await running;
      },
    };
  }

  return { drain, start };
}
