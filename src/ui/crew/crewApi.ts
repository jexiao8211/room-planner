// Typed client for the design crew endpoints (server/crew/routes.ts), modelled on src/ui/api.ts: the same error
// classes, so callers tell "the server went away" from "the request was refused" the same way.
import type { CrewEvent, CrewStartRequest, CrewStartResponse, CrewStatusResponse, CrewTrace } from "../../shared/crewTypes";
import { ApiRequestError, ConnectionLostError, isAbort } from "../api";
import { isConnectionLossStatus } from "../updateDecision";

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ConnectionLostError("Can't reach the API server — is it running? (npm run dev)", null);
  }
  if (!res.ok) {
    let message = `Request failed (${res.status}${res.statusText ? ` ${res.statusText}` : ""})`;
    let json = false;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (body && typeof body.error === "string" && body.error) {
        message = body.error;
        json = true;
      }
    } catch {
      // Body wasn't JSON (a proxy error page): keep the status message.
    }
    if (isConnectionLossStatus(res.status, json)) throw new ConnectionLostError(message, res.status);
    throw new ApiRequestError(message, res.status);
  }
  return (await res.json()) as T;
}

const run = (id: string) => `/api/crew/runs/${encodeURIComponent(id)}`;

export function getCrewStatus(signal?: AbortSignal): Promise<CrewStatusResponse> {
  return request<CrewStatusResponse>("/api/crew/status", { signal });
}

/** Start a run. 409 (ApiRequestError) when one is already running. */
export function startCrewRun(req: CrewStartRequest, signal?: AbortSignal): Promise<CrewStartResponse> {
  return request<CrewStartResponse>("/api/crew/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
}

export async function cancelCrewRun(id: string, signal?: AbortSignal): Promise<void> {
  await request<unknown>(`${run(id)}/cancel`, { method: "POST", signal });
}

/** A bundled recorded run. */
export function getCrewReplay(id: string, signal?: AbortSignal): Promise<CrewTrace> {
  return request<CrewTrace>(`/api/crew/replays/${encodeURIComponent(id)}`, { signal });
}

/** The recording of a finished live run. */
export function getCrewTrace(runId: string, signal?: AbortSignal): Promise<CrewTrace> {
  return request<CrewTrace>(`${run(runId)}/trace`, { signal });
}

/** The part of EventSource this module uses (a fake stands in for it in tests; node has none). */
export interface EventSourceLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(): void;
}

export interface SubscribeOptions {
  /** Resume after this seq (default 0: from the start of the run). */
  after?: number;
  /** Opens the stream (default: the browser's EventSource). */
  open?: (url: string) => EventSourceLike;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** Reconnect waits after a dropped stream. About 8 s in all: well inside the 30 s the server keeps a run nobody listens to. */
export const RECONNECT_DELAYS_MS = [300, 700, 1500, 2500, 3000];

export function crewEventsUrl(runId: string, after: number): string {
  return `${run(runId)}/events?after=${after}`;
}

function parseEvent(data: unknown): CrewEvent | null {
  if (typeof data !== "string") return null;
  try {
    const e = JSON.parse(data) as CrewEvent;
    return e && typeof e === "object" && typeof e.seq === "number" && typeof e.type === "string" ? e : null;
  } catch {
    return null;
  }
}

/**
 * Follow a live run's events (server-sent events). Each event is delivered once, in order. When the stream drops it
 * is reopened with `after=<last seq seen>`: the browser's own reconnect would ask for the first URL again and replay
 * events already shown. Ends by itself after `run.finished`; `onError` is called once when the stream stays down.
 * Returns a function that stops listening.
 */
export function subscribeCrewEvents(
  runId: string,
  onEvent: (e: CrewEvent) => void,
  onError: (err: Error) => void,
  opts: SubscribeOptions = {},
): () => void {
  const open = opts.open ?? ((url: string) => new EventSource(url) as unknown as EventSourceLike);
  const later = opts.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clear = opts.clearTimeout ?? ((h: unknown) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>));

  let lastSeq = opts.after ?? 0;
  let failures = 0;
  let stopped = false;
  let source: EventSourceLike | null = null;
  let timer: unknown = null;

  const closeSource = () => {
    if (!source) return;
    source.onmessage = null;
    source.onerror = null;
    source.close();
    source = null;
  };

  const stop = () => {
    stopped = true;
    closeSource();
    if (timer !== null) clear(timer);
    timer = null;
  };

  const fail = (message: string) => {
    stop();
    onError(new ConnectionLostError(message, null));
  };

  const connect = () => {
    timer = null;
    if (stopped) return;
    let es: EventSourceLike;
    try {
      es = open(crewEventsUrl(runId, lastSeq));
    } catch {
      fail("This browser can't follow the crew's live updates.");
      return;
    }
    source = es;
    es.onmessage = (msg) => {
      if (stopped) return;
      const e = parseEvent(msg.data);
      if (!e || e.seq <= lastSeq) return;
      lastSeq = e.seq;
      failures = 0;
      // The server closes the stream after this one: stop first, so its close is not taken for a drop.
      if (e.type === "run.finished") stop();
      onEvent(e);
    };
    es.onerror = () => {
      if (stopped) return;
      closeSource();
      const wait = RECONNECT_DELAYS_MS[failures++];
      if (wait === undefined) fail("Lost the connection to the crew run.");
      else timer = later(connect, wait);
    };
  };

  connect();
  return stop;
}
