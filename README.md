# rn-push-notifications

Push notifications for React Native, both halves of them: a library for the app and a small server that
sends through Firebase Cloud Messaging, to Android directly and to iPhones through APNs.

Showing a notification is one line. This is about the rest: a phone that changes hands, a tap that starts
an app in which nobody is signed in yet, a token that died, Google asking for a break in the middle of a
broadcast.

## See the server work

Node 22.18 or newer. Firebase is played by a stand-in that prints what a phone would show.

```bash
git clone https://github.com/kasidit-wansudon/rn-push-notifications.git
cd rn-push-notifications
npm install
npm run demo
```

In a second terminal, first be the app of Ada, then the backend that has news for her:

```bash
curl -X POST localhost:4100/api/v1/push/register -H 'authorization: Bearer ada' \
  -d '{"token":"adas-iphone","platform":"ios"}'

curl -X POST localhost:4100/api/v1/push/send -H 'authorization: Bearer demo-server-key-0001' \
  -d '{"user":"ada","category":"orders","title":"On its way","body":"Order 42 has left the shop","link":"/orders/42"}'
```

The first terminal shows:

```
[ios phone adas-iphone] On its way: Order 42 has left the shop (badge 1, opens /orders/42)
```

## In the app

Not on npm. The package is TypeScript source, Metro compiles it together with your app.

```bash
npm install github:kasidit-wansudon/rn-push-notifications \
  @react-native-firebase/app @react-native-firebase/messaging react-native-notify-kit
```

[Notify Kit](https://github.com/marcocrupi/react-native-notify-kit) is the maintained continuation of
Notifee, which was archived in April 2026. Set up both libraries as their documentation says: the two
Firebase files, and for iOS the push capability and an APNs key in the Firebase console.

Create it in `index.js`, not in a component. A tap can arrive before the first screen exists.

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createPush, pushLinking } from 'rn-push-notifications';
import { nativePhone } from 'rn-push-notifications/native';

export const push = createPush({
  phone: nativePhone(),
  api: { url: 'https://api.example.com/api/v1/push', headers: () => ({ authorization: `Bearer ${session.token}` }) },
  storage: AsyncStorage,
  categories: [
    { id: 'orders', name: 'Your orders', importance: 'high' }, // on Android these are the channels
    { id: 'offers', name: 'Offers', importance: 'low' },
  ],
});
push.start(); // asks the user nothing
```

Tell it who is signed in, on every start and at every change. Sign out **before** you throw the session away:

```ts
await push.signIn(user.id);
await push.signOut();
```

Taps go through the same table as your other links, here with React Navigation:

```tsx
const linking = { ...pushLinking(push, 'shop://'), config: { screens: { Order: 'orders/:id' } } };

<NavigationContainer linking={linking}>…</NavigationContainer>
```

And the rest:

| | |
|---|---|
| `usePush(push)` | `{ user, permission, unread, preferences }`, kept up to date |
| `push.askPermission()` | the system's question. iOS asks it once, so explain first what it is for |
| `push.setPreferences({ categories: { offers: false } })` | moves at once, moves back if the server cannot be reached |
| `push.inbox(before?)`, `push.markRead(id)`, `push.markRead('all')` | what was sent, also while pushes were off |
| `push.setReminders([...])` | the complete list of local notifications: `{ at }`, `{ daily: '08:00' }`, `{ weekly: 1, time: '09:00' }` |
| `push.onOpen(path => …)` | taps, if you do not use React Navigation |

[`example/App.tsx`](example/App.tsx) is a settings screen with all of it.

## On the server

`server/` needs nothing but Node: copy `store.ts`, `fcm.ts`, `worker.ts`, `handler.ts` and `wire.ts` into
your backend. The handler is a function from `Request` to `Response`.

```ts
const store = createStore('push.sqlite');
const account = JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS!, 'utf8'));
const worker = createWorker(store, createFcm(account)).start();

const handler = createHandler({
  store,
  authenticate: (request) => userIdFromYourSession(request), // or null
  serverKey: process.env.PUSH_SERVER_KEY!,
  categories: ['orders', 'offers'],
  onQueued: worker.wake,
});
app.all('/api/v1/push/*', (c) => handler(c.req.raw)); // Hono, as an example
```

| Method | Path | Who | |
|---|---|---|---|
| POST | `/push/register` | user | `{ token, platform }` |
| DELETE | `/push/token/:token` | user | only his own |
| GET, PUT | `/push/preferences` | user | `PUT` changes only what it mentions |
| GET | `/push/logs?before=&limit=` | user | the inbox with the number of unread ones |
| POST | `/push/logs/:id/read` | user | `:id` can be `all` |
| POST | `/push/send` | server key | `{ user, category, title, body?, link?, key? }` |
| GET | `/push/send/:id` | server key | what became of it on each phone |
| POST | `/push/broadcast` | server key | like `send`, to every user with a phone |

With a `key` a call can be repeated without sending twice.

## Rules it keeps

**A phone belongs to one person.** When somebody else signs in, what is still queued for the one before is
dropped, and his notifications, reminders and badge leave the phone. If the sign-out happens without a connection, the app destroys the token as soon as it can, also
after a restart. An open app shows and opens nothing that is addressed to another user.

**A tap waits** until somebody is signed in and the navigation listens. Firebase and Notify Kit sometimes both
report the same one, it counts once. Only paths like `/orders/42` are opened, never a web address.

**Sending follows [Google's advice](https://firebase.google.com/docs/cloud-messaging/scale-fcm).** Everything
goes through a queue in the database. Errors are repeated after 10, 20, 40 seconds and so on, a 429 stops the
whole queue for as long as it says, and after an hour it gives up. A dead token is deleted, unless the phone
has registered again in the meantime. The key of a wrong Firebase project only makes the sending fail, it does
not delete anybody's phone. After a crash an unfinished push is sent again; it has the same id, so
it replaces the first one on the screen.

**Reminders follow the clock on the wall**, over summer time and, once the app has been opened there, in
another time zone. iOS keeps at most 64 of them, so
the nearest 60 are handed over and the rest move up when the app is opened.

## Tests

```bash
npm test            # server with node:test, then the app side with Jest
npm run typecheck
```

The app tests run the real client against the real server, with a phone made of variables and a stand-in for
Firebase that checks signatures and access tokens ([`server/fakeFcm.ts`](server/fakeFcm.ts)). The adapter
for the two native libraries, [`src/native.ts`](src/native.ts), is tested against mocks.

## Limits

- **It has not run on a phone or against a real Firebase project yet.** That needs a Firebase and an Apple
  developer account. The code follows the public documentation and types of both.
- Accepted by FCM is not the same as seen: `sent` means that Google has taken it.
- A phone that is signed out without a connection and never opened again can still show pushes for the old
  user, until it is opened with a connection.
- The number on the app icon is an iOS thing. Android shows a dot or a number as the launcher likes.
- A broadcast is written in one transaction for all users. Fine for thousands; for millions use FCM topics.
- SQLite, so one machine. Several processes on it can share the queue. Nothing is ever deleted from the inbox
  or the list of deliveries; clean up yourself when it grows.
- The handler limits neither the size of a request nor how many come. Your server or proxy has to.
- Text only: no pictures, buttons or silent pushes.

## License

MIT
