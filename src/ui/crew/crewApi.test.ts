import { afterEach, describe, expect, it, vi } from "vitest";
import type { CrewEvent } from "../../shared/crewTypes";
import { ApiRequestError, ConnectionLostError } from "../api";
import { RECONNECT_DELAYS_MS, cancelCrewRun, crewEventsUrl, getCrewReplay, getCrewStatus, getCrewTrace, startCrewRun, subscribeCrewEvents, type EventSourceLike } from "./crewApi";

/** Stands in for the browser's EventSource: the test plays the server. */
class FakeSource implements EventSourceLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
  }
  send(e: unknown) {
    this.onmessage?.({ data: typeof e === "string" ? e : JSON.stringify(e) });
  }
  drop() {
    this.onerror?.({});
  }
}

const ev = (seq: number, type: CrewEvent["type"] = "phase"): CrewEvent =>
  (type === "run.finished"
    ? { type, status: "done", summary: "", costUsd: 0, secs: 1, itemsAdded: 0, findingsOpen: 0, seq, t: seq * 100 }
    : { type: "phase", phase: "build", seq, t: seq * 100 }) as CrewEvent;

function follow(after?: number) {
  const sources: FakeSource[] = [];
  const events: CrewEvent[] = [];
  const errors: Error[] = [];
  const stop = subscribeCrewEvents(
    "run 1",
    (e) => events.push(e),
    (e) => errors.push(e),
    {
      after,
      open: (url) => {
        const s = new FakeSource(url);
        sources.push(s);
        return s;
      },
    },
  );
  return { sources, events, errors, stop, last: () => sources[sources.length - 1] };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("subscribeCrewEvents", () => {
  it("opens the run's stream from the start and delivers events in order", () => {
    const f = follow();
    expect(f.sources.map((s) => s.url)).toEqual(["/api/crew/runs/run%201/events?after=0"]);
    f.last().send(ev(1));
    f.last().send(ev(2));
    expect(f.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(crewEventsUrl("abc", 7)).toBe("/api/crew/runs/abc/events?after=7");
  });

  it("skips duplicates and anything that is not an event", () => {
    const f = follow(3);
    expect(f.last().url).toContain("after=3");
    f.last().send(ev(3));
    f.last().send("not json");
    f.last().send({ hello: 1 });
    f.last().send(ev(4));
    f.last().send(ev(4));
    expect(f.events.map((e) => e.seq)).toEqual([4]);
    expect(f.errors).toEqual([]);
  });

  it("reopens a dropped stream after the last seq it saw", () => {
    vi.useFakeTimers();
    const f = follow();
    f.last().send(ev(1));
    f.last().send(ev(2));
    const first = f.last();
    first.drop();
    // Closed by hand: the browser's own retry would ask for after=0 again.
    expect(first.closed).toBe(true);
    expect(f.sources).toHaveLength(1);
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0] - 1);
    expect(f.sources).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(f.sources).toHaveLength(2);
    expect(f.last().url).toBe("/api/crew/runs/run%201/events?after=2");
    f.last().send(ev(2)); // the server resends from its buffer
    f.last().send(ev(3));
    expect(f.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    // Messages from the old source are no longer listened to.
    first.send(ev(9));
    expect(f.events).toHaveLength(3);
  });

  it("gives up after the retries and reports it once", () => {
    vi.useFakeTimers();
    const f = follow();
    for (let i = 0; i < RECONNECT_DELAYS_MS.length; i++) {
      f.last().drop();
      expect(f.errors).toHaveLength(0);
      vi.advanceTimersByTime(RECONNECT_DELAYS_MS[i]);
    }
    expect(f.sources).toHaveLength(RECONNECT_DELAYS_MS.length + 1);
    f.last().drop();
    expect(f.errors).toHaveLength(1);
    expect(f.errors[0]).toBeInstanceOf(ConnectionLostError);
    vi.advanceTimersByTime(60_000);
    expect(f.sources).toHaveLength(RECONNECT_DELAYS_MS.length + 1);
    expect(vi.getTimerCount()).toBe(0);
    // The whole wait stays well inside the 30 s the server keeps a run with no listener.
    expect(RECONNECT_DELAYS_MS.reduce((a, b) => a + b, 0)).toBeLessThan(15_000);
  });

  it("an event resets the retry count", () => {
    vi.useFakeTimers();
    const f = follow();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < RECONNECT_DELAYS_MS.length; i++) {
        f.last().drop();
        vi.advanceTimersByTime(RECONNECT_DELAYS_MS[i]);
      }
      f.last().send(ev(round + 1));
    }
    expect(f.errors).toEqual([]);
    expect(f.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("ends by itself after run.finished: the server closing the stream is not a drop", () => {
    vi.useFakeTimers();
    const f = follow();
    f.last().send(ev(1));
    const s = f.last();
    s.send(ev(2, "run.finished"));
    expect(f.events.map((e) => e.type)).toEqual(["phase", "run.finished"]);
    expect(s.closed).toBe(true);
    s.drop();
    vi.advanceTimersByTime(60_000);
    expect(f.sources).toHaveLength(1);
    expect(f.errors).toEqual([]);
  });

  it("the returned function stops listening and cancels a pending reconnect", () => {
    vi.useFakeTimers();
    const f = follow();
    f.last().drop();
    expect(vi.getTimerCount()).toBe(1);
    f.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(f.sources).toHaveLength(1);

    const g = follow();
    const s = g.last();
    g.stop();
    expect(s.closed).toBe(true);
    s.send(ev(1));
    expect(g.events).toEqual([]);
  });

  it("reports a browser without EventSource instead of throwing", () => {
    vi.stubGlobal("EventSource", undefined);
    const errors: Error[] = [];
    const stop = subscribeCrewEvents("r", () => {}, (e) => errors.push(e));
    expect(errors).toHaveLength(1);
    stop();
  });
});

describe("requests", () => {
  const respond = (status: number, body: unknown) =>
    vi.fn(async (_url: string, _init?: RequestInit) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

  it("calls the crew routes", async () => {
    const fetchMock = respond(200, { ok: true });
    vi.stubGlobal("fetch", fetchMock);
    await getCrewStatus();
    await startCrewRun({ brief: { text: "x y z", shop: false, keepExisting: true }, scene: { room: {} as never, items: [] }, units: "metric" });
    await cancelCrewRun("run/1");
    await getCrewReplay("sample");
    await getCrewTrace("run-1");
    expect(fetchMock.mock.calls.map((c) => [c[1]?.method ?? "GET", c[0]])).toEqual([
      ["GET", "/api/crew/status"],
      ["POST", "/api/crew/runs"],
      ["POST", "/api/crew/runs/run%2F1/cancel"],
      ["GET", "/api/crew/replays/sample"],
      ["GET", "/api/crew/runs/run-1/trace"],
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ brief: { text: "x y z" }, units: "metric" });
  });

  it("turns a refusal into an ApiRequestError with the server's words", async () => {
    vi.stubGlobal("fetch", respond(409, { error: "A crew run is already in progress." }));
    const err = await startCrewRun({ brief: { text: "x", shop: false, keepExisting: true }, scene: { room: {} as never, items: [] }, units: "metric" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err).toMatchObject({ status: 409, message: "A crew run is already in progress." });
  });

  it("turns an unreachable server into a ConnectionLostError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(getCrewStatus()).rejects.toBeInstanceOf(ConnectionLostError);
  });
});
