import { createHash, timingSafeEqual } from 'node:crypto';
import type { Note, Store } from './store.ts';
import type { Preferences } from './wire.ts';

export interface HandlerOptions {
  store: Store;
  /** Who is asking? Look at the session or token of your own backend. Null means nobody. */
  authenticate: (request: Request) => Promise<string | null> | string | null;
  /** For your backend, which may send to everybody. Never put it into the app. */
  serverKey: string;
  /** The categories of the app. Anything else is refused, because Android would show nothing for it. */
  categories: readonly string[];
  /** Called after something was queued. */
  onQueued?: () => void;
}

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BYTES = 3500; // FCM takes 4096 with everything around it
const digest = (text: string) => createHash('sha256').update(text).digest();

/** A function from Request to Response, so it fits into Hono, Next.js, Bun, Deno and, with demo.ts, node:http. */
export function createHandler({ store, authenticate, serverKey, categories, onQueued = () => {} }: HandlerOptions) {
  if (serverKey.length < 16) throw new Error('serverKey needs at least 16 characters');

  const user = async (request: Request) => {
    const id = await authenticate(request);
    if (!id) throw new Refusal(401, 'Sign in first');
    return id;
  };
  const backendOnly = (request: Request) => {
    const given = request.headers.get('authorization')?.replace(/^Bearer /i, '') ?? '';
    if (!timingSafeEqual(digest(given), digest(serverKey))) throw new Refusal(401, 'Wrong server key');
  };
  const json = async (request: Request): Promise<Record<string, unknown>> => {
    const body: unknown = await request.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Refusal(400, 'The body has to be a JSON object');
    return body as Record<string, unknown>;
  };

  function note(body: Record<string, unknown>): Note {
    const { category, title, body: text = '', link, key } = body;
    if (typeof category !== 'string' || !categories.includes(category)) throw new Refusal(400, `category is one of ${categories.join(', ')}`);
    if (typeof title !== 'string' || !title.trim() || typeof text !== 'string') throw new Refusal(400, 'title is needed, title and body are text');
    if (link !== undefined && (typeof link !== 'string' || !/^\/(?!\/)/.test(link))) throw new Refusal(400, 'link is a path inside the app, like /orders/42');
    if (key !== undefined && (typeof key !== 'string' || !key || key.length > 200)) throw new Refusal(400, 'key is a text of up to 200 characters');
    if (Buffer.byteLength(JSON.stringify([title, text, link])) > MAX_BYTES) throw new Refusal(400, `title, body and link together are longer than ${MAX_BYTES} bytes`);
    return { category, title, body: text, link, key };
  }

  function preferences(body: Record<string, unknown>): Partial<Preferences> {
    const { enabled, categories: changes = {} } = body;
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Refusal(400, 'enabled is true or false');
    if (typeof changes !== 'object' || changes === null) throw new Refusal(400, 'categories is an object');
    for (const [name, on] of Object.entries(changes)) {
      if (!categories.includes(name) || typeof on !== 'boolean') throw new Refusal(400, `Unknown category or value: ${name}`);
    }
    return { ...(enabled !== undefined && { enabled }), categories: changes as Record<string, boolean> };
  }

  async function route(request: Request): Promise<unknown> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^.*?\/push\//, '');
    const [first, id, last] = path.split('/').map(decodeURIComponent);
    switch (`${request.method} ${first}${id === undefined ? '' : '/:id'}${last === undefined ? '' : `/${last}`}`) {
      case 'POST register': {
        const who = await user(request);
        const { token, platform } = await json(request);
        if (typeof token !== 'string' || !/^\S{8,4096}$/.test(token)) throw new Refusal(400, 'token is missing');
        if (platform !== 'ios' && platform !== 'android') throw new Refusal(400, 'platform is ios or android');
        store.register(who, { token, platform });
        return { registered: true };
      }
      case 'DELETE token/:id':
        return { removed: store.unregister(await user(request), id!) };
      case 'GET preferences':
        return store.preferences(await user(request));
      case 'PUT preferences':
        return store.updatePreferences(await user(request), preferences(await json(request)));
      case 'GET logs': {
        const who = await user(request);
        const number = (name: string) => {
          const value = url.searchParams.get(name);
          if (value === null) return undefined;
          if (!/^\d{1,15}$/.test(value)) throw new Refusal(400, `${name} is a number`);
          return Number(value);
        };
        return store.inbox(who, { before: number('before'), limit: Math.min(Math.max(number('limit') ?? 30, 1), 100) });
      }
      case 'POST logs/:id/read':
        return { unread: store.markRead(await user(request), id === 'all' ? undefined : id) };
      case 'POST send': {
        backendOnly(request);
        const body = await json(request);
        if (typeof body.user !== 'string' || !body.user) throw new Refusal(400, 'user is missing');
        const result = store.send(body.user, note(body));
        onQueued();
        return result;
      }
      case 'POST broadcast': {
        backendOnly(request);
        const result = store.broadcast(note(await json(request)));
        onQueued();
        return result;
      }
      case 'GET send/:id':
        backendOnly(request);
        return store.status(id!);
      default:
        throw new Refusal(404, 'Not found');
    }
  }

  return async (request: Request): Promise<Response> => {
    try {
      return Response.json(await route(request));
    } catch (error) {
      if (error instanceof Refusal) return Response.json({ error: error.message }, { status: error.status });
      if (error instanceof URIError) return Response.json({ error: 'Not found' }, { status: 404 });
      throw error;
    }
  };
}
