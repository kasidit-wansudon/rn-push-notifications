export interface Api {
  /** Where the server's handler is mounted, for example `https://api.example.com/api/v1/push`. */
  url: string;
  /** The headers that tell your backend who is signed in. Called for every request. */
  headers: () => Record<string, string> | Promise<Record<string, string>>;
}

export class PushError extends Error {
  /** Null if there was no answer. */
  readonly status: number | null;
  constructor(status: number | null, message: string) {
    super(message);
    this.name = 'PushError';
    this.status = status;
  }
}

export type Call = <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>;

export function createCall(api: Api): Call {
  return async <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const who = headers ?? (await api.headers());
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 15_000);
    try {
      const response = await fetch(`${api.url.replace(/\/+$/, '')}/${path}`, {
        method,
        headers: { ...who, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: abort.signal,
      });
      const answer = await response.json();
      if (!response.ok) throw new PushError(response.status, String(answer?.error ?? `The server answered ${response.status}`));
      return answer as T;
    } catch (error) {
      throw error instanceof PushError ? error : new PushError(null, 'No answer from the push server');
    } finally {
      clearTimeout(timer);
    }
  };
}
