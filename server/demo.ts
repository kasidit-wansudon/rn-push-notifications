// The server with a stand-in for Firebase: what a phone would show is printed here. `npm run demo`
import { createServer } from 'node:http';
import { createFakeFcm } from './fakeFcm.ts';
import { createFcm } from './fcm.ts';
import { createHandler } from './handler.ts';
import { createStore } from './store.ts';
import { createWorker } from './worker.ts';

const port = Number(process.env.PORT ?? 4100);
const fake = createFakeFcm();
const store = createStore();
const worker = createWorker(store, createFcm(fake.account, fake)).start();

const handler = createHandler({
  store,
  serverKey: 'demo-server-key-0001',
  categories: ['orders', 'offers'],
  // Only for the demo: the bearer token is the name. A real backend looks at its own session here.
  authenticate: (request) => request.headers.get('authorization')?.match(/^Bearer (\w+)$/)?.[1] ?? null,
  onQueued: worker.wake,
});

createServer(async (incoming, outgoing) => {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const request = new Request(`http://localhost:${port}${incoming.url}`, {
    method: incoming.method, headers: incoming.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  const answer = await handler(request).catch((error) => {
    console.error(error);
    return Response.json({ error: 'Something went wrong' }, { status: 500 });
  });
  if (request.url.endsWith('/push/register') && answer.ok) {
    const { token, platform } = JSON.parse(Buffer.concat(chunks).toString());
    fake.phones.set(token, ({ notification, data, apns }) => {
      console.log(`[${platform} phone ${token}] ${notification.title}: ${notification.body} (badge ${apns.payload.aps.badge}, opens ${data.link ?? 'the app'})`);
    });
  }
  outgoing.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
}).listen(port, () => console.log(`Push server on http://localhost:${port}/api/v1/push, Firebase is played by a stand-in`));
