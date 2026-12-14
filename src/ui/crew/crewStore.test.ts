import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrewAgentInfo, CrewBrief, CrewEvent, CrewEventBody, CrewScene, CrewStartResponse, CrewTrace } from "../../shared/crewTypes";
import type { PlacedItem, Room } from "../../shared/types";
import { defaultRoom, fullPart } from "../../lib/presets";
import { usePlanner } from "../../state/store";
import { useVersions } from "../../state/versions";
import { ApiRequestError, ConnectionLostError } from "../api";
import { BEFORE_CREW_REPLAY_VERSION, BEFORE_CREW_VERSION, CREW_INTERRUPTED_KEY, createCrewStore, replaySchedule, type CrewApi, type CrewStorage, type CrewTimers } from "./crewStore";

const P = () => usePlanner.getState();
const names = () => P().items.map((it) => it.name);

const item = (id: string, name: string, x = 1): PlacedItem => ({
  id,
  name,
  position: { x, y: 0, z: 1 },
  rotationY: 0,
  dims: { w: 0.5, h: 0.5, d: 0.5 },
  color: "#888888",
  mount: "floor",
  parts: [fullPart("box")],
  origin: "shape",
});

function seq(bodies: Array<CrewEventBody & { t: number }>): CrewEvent[] {
  return bodies.map((b, i) => ({ ...b, seq: i + 1 }) as CrewEvent);
}

const brief: CrewBrief = { text: "guest room with a desk", shop: false, keepExisting: true };
const designer: CrewAgentInfo = { id: "designer-1", role: "designer", name: "Sleep zone", color: "#2f9e6b", task: "Furnish the sleep zone" };
const sampleRoom: Room = { ...defaultRoom(), name: "Sample room", width: 5, depth: 4 };
const SOFA = item("sofa", "Sofa");
const BED = item("bed", "Bed", 2);
const DESK = item("desk", "Desk", 3);
const sampleScene = (...items: PlacedItem[]): CrewScene => ({ room: sampleRoom, items });

/**
 * A short recorded run. Recorded times 0, 1000, 10000, 10200, 10400, 10400: with the 9 s wait capped at 4 s they
 * play at 0, 1000, 5000, 5200, 5400, 5400.
 */
function runEvents(runId = "run-1", mode: "live" | "replay" = "live"): CrewEvent[] {
  return seq([
    { type: "run.started", runId, mode, brief, budgetCapUsd: 3, t: 0 },
    { type: "agent.started", agent: designer, t: 1000 },
    { type: "scene", agentId: "designer-1", scene: sampleScene(SOFA, BED), touched: ["bed"], t: 10000 },
    { type: "scene", agentId: "designer-1", scene: sampleScene(SOFA, BED, DESK), touched: ["desk"], t: 10200 },
    { type: "agent.finished", agentId: "designer-1", status: "done", summary: "Done.", costUsd: 0.2, secs: 9, turns: 3, toolCalls: 2, t: 10400 },
    { type: "run.finished", status: "done", summary: "A guest room.", costUsd: 0.2, secs: 10, itemsAdded: 2, findingsOpen: 0, t: 10400 },
  ]);
}

function makeTrace(over: Partial<CrewTrace> = {}): CrewTrace {
  return {
    version: 1,
    id: "sample",
    title: "Sample run",
    recordedAt: "2026-01-01T00:00:00.000Z",
    source: "scripted",
    units: "imperial",
    brief,
    start: sampleScene(SOFA),
    events: runEvents(),
    ...over,
  };
}

/** A fake server: every call is recorded; the live stream is driven by hand through `emit` / `drop`. */
function fakeApi(over: Partial<CrewApi> = {}) {
  const stream = { onEvent: null as ((e: CrewEvent) => void) | null, onError: null as ((e: Error) => void) | null, closed: 0 };
  const base = {
    getCrewStatus: vi.fn(async () => ({ live: true, activeRunId: null, replays: [] })),
    startCrewRun: vi.fn(async (): Promise<CrewStartResponse> => ({ mode: "live", runId: "run-1" })),
    cancelCrewRun: vi.fn(async () => {}),
    getCrewReplay: vi.fn(async () => makeTrace()),
    getCrewTrace: vi.fn(async () => makeTrace({ id: "run-1", source: "subscription" })),
    subscribeCrewEvents: vi.fn((_runId: string, onEvent: (e: CrewEvent) => void, onError: (e: Error) => void) => {
      stream.onEvent = onEvent;
      stream.onError = onError;
      return () => {
        stream.closed++;
      };
    }),
  } satisfies CrewApi;
  const api = Object.assign(base, over);
  return { api, stream, emit: (e: CrewEvent) => stream.onEvent?.(e), drop: (e: Error) => stream.onError?.(e) };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let userRoom: Room;
let userItems: PlacedItem[];

beforeEach(() => {
  vi.useFakeTimers();
  // The user's own room: one chair, and one earlier edit on the undo stack.
  usePlanner.setState({ room: { ...defaultRoom(), name: "My room" }, items: [], selectedId: null, previewTargetId: null, preview: null, past: [], future: [] });
  P().addItem({ name: "Chair", dims: { w: 0.5, h: 0.9, d: 0.5 }, mount: "floor", color: "#444444", parts: [fullPart("box")], origin: "shape" });
  userRoom = P().room;
  userItems = P().items;
  useVersions.setState({ versions: [], storageNote: null, baseline: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("replaySchedule", () => {
  it("keeps recorded times and shortens waits over 4 s to 4 s", () => {
    expect(replaySchedule([{ t: 0 }, { t: 1000 }, { t: 10000 }, { t: 10200 }])).toEqual([0, 1000, 5000, 5200]);
    expect(replaySchedule([{ t: 9000 }, { t: 9100 }])).toEqual([4000, 4100]);
    expect(replaySchedule([{ t: 0 }, { t: 180000 }, { t: 180500 }], 4000)).toEqual([0, 4000, 4500]);
  });

  it("never goes backwards on times that do", () => {
    expect(replaySchedule([{ t: 500 }, { t: 100 }, { t: 600 }, { t: Number.NaN }])).toEqual([500, 500, 600, 600]);
    expect(replaySchedule([])).toEqual([]);
  });
});

describe("replay", () => {
  it("fires events in order at t / speed, with the long wait capped", () => {
    const { api } = fakeApi();
    const crew = createCrewStore({ api });
    const lastSeq = () => crew.getState().view.lastSeq;

    void crew.getState().playReplay(makeTrace(), 4);
    // t = 0 plays at once; the room already shows the recording's start.
    expect(lastSeq()).toBe(1);
    expect(crew.getState().view.status).toBe("running");
    expect(crew.getState().replay).toMatchObject({ speed: 4, playing: true });
    expect(names()).toEqual(["Sofa"]);

    vi.advanceTimersByTime(249);
    expect(lastSeq()).toBe(1);
    vi.advanceTimersByTime(1); // 250 ms = 1000 / 4
    expect(lastSeq()).toBe(2);
    vi.advanceTimersByTime(999); // 1249 ms: the 9 s wait is 4 s, so 1000 ms at ×4
    expect(lastSeq()).toBe(2);
    vi.advanceTimersByTime(1); // 1250 ms
    expect(lastSeq()).toBe(3);
    expect(names()).toEqual(["Sofa", "Bed"]);
    vi.advanceTimersByTime(49);
    expect(lastSeq()).toBe(3);
    vi.advanceTimersByTime(1); // 1300 ms
    expect(lastSeq()).toBe(4);
    expect(crew.getState().replay?.playing).toBe(true);
    vi.advanceTimersByTime(50); // 1350 ms: the last two share a time
    expect(lastSeq()).toBe(6);

    expect(crew.getState().view.status).toBe("done");
    expect(crew.getState().replay?.playing).toBe(false);
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(P().room.name).toBe("Sample room");
    expect(vi.getTimerCount()).toBe(0);
    expect(api.cancelCrewRun).not.toHaveBeenCalled();
  });

  it("shows a recorded live run as a replay", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    expect(crew.getState().view.mode).toBe("replay");
    vi.runAllTimers();
    expect(crew.getState().view.mode).toBe("replay");
    expect(crew.getState().view.runId).toBe("run-1");
    expect(crew.getState().view.finish?.itemsAdded).toBe(2);
    expect(crew.getState().view.lanes[0]).toMatchObject({ status: "done", stints: 1, costUsd: 0.2 });
    expect(crew.getState().view.flashes.map((f) => f.color)).toEqual([designer.color, designer.color]);
  });

  it("shows each floor plan the lead tries as it plays, then the plan, without touching the room", () => {
    const zones = [{ id: "z1", name: "Sleep zone", rect: { x1: -2.5, z1: -2, x2: 0, z2: 2 }, purpose: "bed" }];
    const bed = { id: "piece-1", name: "Bed", zoneId: "z1", x: -1.5, z: 0, w: 1, d: 2, h: 0.5, rotationDeg: 90 };
    const plan = { concept: "A guest room.", palette: [], zones, tasks: [], pieces: [bed] };
    const events = seq([
      { type: "run.started", runId: "run-1", mode: "live", brief, budgetCapUsd: 3, t: 0 },
      { type: "plan.draft", agentId: "lead", attempt: 1, zones, pieces: [{ ...bed, x: -2.4 }], problems: ["The bed sticks out of the room"], t: 1000 },
      { type: "plan.draft", agentId: "lead", attempt: 2, zones, pieces: [bed], problems: [], t: 2000 },
      { type: "plan", plan, t: 3000 },
      { type: "plan", plan: { ...plan, pieces: [{ ...bed, x: -1.2 }] }, t: 4000 },
      { type: "run.finished", status: "done", summary: "Planned.", costUsd: 0, secs: 4, itemsAdded: 0, findingsOpen: 0, t: 4000 },
    ]);
    const crew = createCrewStore({ api: fakeApi().api });
    const view = () => crew.getState().view;
    void crew.getState().playReplay(makeTrace({ events }), 1);
    expect(view().draft).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(view().draft).toMatchObject({ attempt: 1, problems: ["The bed sticks out of the room"] });
    vi.advanceTimersByTime(1000);
    expect(view().draft).toMatchObject({ attempt: 2, problems: [] });
    expect(view().draft?.pieces[0].x).toBe(-1.5);
    vi.advanceTimersByTime(1000);
    expect(view().draft).toBeNull();
    expect(view().plan?.pieces?.[0].x).toBe(-1.5);
    vi.advanceTimersByTime(1000);
    // The lead moved a piece later in the run: the latest plan is the plan.
    expect(view().plan?.pieces?.[0].x).toBe(-1.2);
    expect([view().planTries, view().planProblems, view().status]).toEqual([2, 0, "done"]);
    // A floor plan is a drawing: only scene events change the room.
    expect(names()).toEqual(["Sofa"]);
  });

  it("never fires early when t / speed is not a whole millisecond", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.advanceTimersByTime(62); // 1000 / 16 = 62.5
    expect(crew.getState().view.lastSeq).toBe(1);
    vi.advanceTimersByTime(1);
    expect(crew.getState().view.lastSeq).toBe(2);
  });

  it("defaults to ×1 (the story is read, not skimmed) and remembers the speed last chosen", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace());
    expect(crew.getState().replay?.speed).toBe(1);
    crew.getState().setSpeed(16);
    void crew.getState().playReplay(makeTrace());
    expect(crew.getState().replay?.speed).toBe(16);
    crew.getState().setSpeed(3 as 4);
    expect(crew.getState().replay?.speed).toBe(16);
  });

  it("setSpeed applies to the events still to come, including the wait in progress", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    const lastSeq = () => crew.getState().view.lastSeq;
    void crew.getState().playReplay(makeTrace(), 1);
    vi.advanceTimersByTime(500); // half way to the event at 1000
    expect(lastSeq()).toBe(1);

    crew.getState().setSpeed(16); // 500 recorded ms left = 31.25 ms
    expect(crew.getState().replay).toMatchObject({ speed: 16, playing: true });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(31);
    expect(lastSeq()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(lastSeq()).toBe(2);
    // The capped 4 s wait now takes 250 ms (it began 12 recorded ms in: 32 ms at ×16 is 512).
    vi.advanceTimersByTime(249);
    expect(lastSeq()).toBe(2);
    vi.advanceTimersByTime(1);
    expect(lastSeq()).toBe(3);

    crew.getState().setSpeed(1); // slower again: 200 recorded ms to the next
    vi.advanceTimersByTime(180);
    expect(lastSeq()).toBe(3);
    vi.advanceTimersByTime(20);
    expect(lastSeq()).toBe(4);
  });

  it("cancel stops the timers and keeps the room as it is", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(1250);
    expect(names()).toEqual(["Sofa", "Bed"]);

    void crew.getState().cancel();
    expect(vi.getTimerCount()).toBe(0);
    expect(crew.getState().view.status).toBe("cancelled");
    expect(crew.getState().replay?.playing).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(crew.getState().view.lastSeq).toBe(3);
    expect(names()).toEqual(["Sofa", "Bed"]);
    // A cancelled run is still one undo step.
    expect(crew.getState().canUndo).toBe(true);
    P().undo();
    expect(P().items).toBe(userItems);
  });

  it("cancel leaves no lane working", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(300);
    expect(crew.getState().view.lanes[0].status).toBe("working");
    void crew.getState().cancel();
    expect(crew.getState().view.lanes[0].status).toBe("cancelled");
  });

  it("dismiss goes back to idle, clears the timers and keeps the room", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(1250);
    crew.getState().dismiss();
    expect(vi.getTimerCount()).toBe(0);
    expect(crew.getState().view.status).toBe("idle");
    expect(crew.getState().view.lanes).toEqual([]);
    expect(crew.getState().replay).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(crew.getState().view.lastSeq).toBe(0);
    expect(names()).toEqual(["Sofa", "Bed"]);
  });

  it("starting another replay stops the one playing", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 1);
    vi.advanceTimersByTime(1500); // A: two events in, a timer pending
    expect(crew.getState().view.lastSeq).toBe(2);

    const other = makeTrace({
      id: "other",
      start: sampleScene(),
      events: seq([
        { type: "run.started", runId: "run-B", mode: "replay", brief, budgetCapUsd: 3, t: 0 },
        { type: "agent.started", agent: designer, t: 1000 },
        { type: "run.finished", status: "done", summary: "", costUsd: 0, secs: 2, itemsAdded: 0, findingsOpen: 0, t: 2000 },
      ]),
    });
    void crew.getState().playReplay(other, 1);
    expect(vi.getTimerCount()).toBe(1);
    expect(crew.getState().view.runId).toBe("run-B");
    expect(crew.getState().view.lastSeq).toBe(1);
    expect(names()).toEqual([]);

    vi.advanceTimersByTime(60_000);
    // Nothing of A arrived late: B has no scene events, so the room is still B's empty start.
    expect(names()).toEqual([]);
    expect(crew.getState().view.runId).toBe("run-B");
    expect(crew.getState().view.status).toBe("done");
    expect(crew.getState().replay?.trace.id).toBe("other");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loads a bundled replay by id, and ignores it if dismissed meanwhile", async () => {
    const pending = deferred<CrewTrace>();
    const { api } = fakeApi({ getCrewReplay: vi.fn(() => pending.promise) });
    const crew = createCrewStore({ api });
    const done = crew.getState().playReplay("sample", 16);
    expect(crew.getState().view).toMatchObject({ status: "starting", mode: "replay" });
    expect(api.getCrewReplay).toHaveBeenCalledWith("sample");
    expect(P().items).toBe(userItems); // nothing touched while loading
    crew.getState().dismiss();
    pending.resolve(makeTrace());
    await done;
    expect(crew.getState().view.status).toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
    expect(P().items).toBe(userItems);
    expect(P().past).toHaveLength(1);

    const again = createCrewStore({ api: fakeApi().api });
    await again.getState().playReplay("sample", 16);
    expect(again.getState().view.status).toBe("running");
    vi.runAllTimers();
    expect(again.getState().view.status).toBe("done");
  });

  it("reports a recording that can't be loaded or played", async () => {
    const { api } = fakeApi({ getCrewReplay: vi.fn(async () => Promise.reject(new ApiRequestError("No such replay", 404))) });
    const crew = createCrewStore({ api });
    await crew.getState().playReplay("nope");
    expect(crew.getState().view).toMatchObject({ status: "error", error: "No such replay" });

    await crew.getState().playReplay({ version: 1, events: "x" } as unknown as CrewTrace);
    expect(crew.getState().view.status).toBe("error");
    expect(P().items).toBe(userItems);
    expect(P().past).toHaveLength(1);
  });

  it("says so when a recording stops before the run finished", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace({ events: runEvents().slice(0, 3) }), 16);
    vi.runAllTimers();
    expect(crew.getState().view.status).toBe("error");
    expect(crew.getState().view.error).toMatch(/recording ends/i);
    expect(crew.getState().view.lanes[0].status).toBe("failed");
    expect(crew.getState().replay?.playing).toBe(false);
    expect(names()).toEqual(["Sofa", "Bed"]);
  });

  it("uses injected timers", () => {
    vi.useRealTimers();
    let clock = 0;
    const waits: Array<{ fn: () => void; at: number }> = [];
    const timers: CrewTimers = {
      now: () => clock,
      setTimeout: (fn, ms) => {
        const w = { fn, at: clock + ms };
        waits.push(w);
        return w;
      },
      clearTimeout: (h) => {
        const i = waits.indexOf(h as (typeof waits)[number]);
        if (i >= 0) waits.splice(i, 1);
      },
    };
    const crew = createCrewStore({ api: fakeApi().api, timers });
    void crew.getState().playReplay(makeTrace(), 4);
    expect(waits.map((w) => w.at)).toEqual([250]);
    clock = 250;
    waits.shift()!.fn();
    expect(crew.getState().view.lastSeq).toBe(2);
    expect(waits.map((w) => w.at)).toEqual([1250]);
    crew.getState().dismiss();
    expect(waits).toEqual([]);
  });
});

describe("one undo step", () => {
  it("after a replay, one planner undo restores the exact starting room and items", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    const past = P().past.length;
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    expect(crew.getState().view.status).toBe("done");
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(P().room.width).toBe(5);
    // The recording's start and every scene after it: still a single step on the stack.
    expect(P().past).toHaveLength(past + 1);

    P().undo();
    expect(P().room).toBe(userRoom);
    expect(P().items).toBe(userItems);
    expect(names()).toEqual(["Chair"]);
    expect(P().past).toHaveLength(past);
  });

  it("undoRun does the same, once", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    expect(crew.getState().canUndo).toBe(true);

    crew.getState().undoRun();
    expect(P().room).toBe(userRoom);
    expect(P().items).toBe(userItems);
    expect(crew.getState().canUndo).toBe(false);
    // A second click must not undo the user's own earlier edit (adding the chair).
    crew.getState().undoRun();
    expect(P().items).toBe(userItems);
    expect(P().past).toHaveLength(1);
  });

  it("follows the planner's own undo and redo", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    P().undo();
    expect(crew.getState().canUndo).toBe(false);
    P().redo();
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(crew.getState().canUndo).toBe(true);
    crew.getState().undoRun();
    expect(P().items).toBe(userItems);
  });

  it("undoRun also takes back edits made on top of the run", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    P().removeItem("desk");
    expect(names()).toEqual(["Sofa", "Bed"]);
    crew.getState().undoRun();
    expect(P().items).toBe(userItems);
    expect(P().room).toBe(userRoom);
  });

  it("undoRun during a replay stops it first", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(1250);
    crew.getState().undoRun();
    expect(vi.getTimerCount()).toBe(0);
    expect(crew.getState().view.status).toBe("cancelled");
    vi.advanceTimersByTime(60_000);
    expect(P().items).toBe(userItems);
  });

  it("drops a selection that points at an item the scene no longer has", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    P().select(userItems[0].id);
    void crew.getState().playReplay(makeTrace(), 16);
    expect(P().selectedId).toBeNull();
    usePlanner.setState({ selectedId: "sofa" });
    vi.runAllTimers();
    expect(P().selectedId).toBe("sofa");
  });

  it("saves the design as an auto version named for the crew before changing it", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    const versions = useVersions.getState().versions;
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ name: BEFORE_CREW_VERSION, auto: true, reason: "crew" });
    expect(versions[0].items.map((i) => i.name)).toEqual(["Chair"]);
    expect(versions[0].room.name).toBe("My room");
  });
});

describe("live run", () => {
  it("starts on the current room and follows the event stream", async () => {
    const { api, emit, stream } = fakeApi();
    const crew = createCrewStore({ api });
    const events = runEvents();

    const started = crew.getState().start(brief);
    expect(crew.getState().view).toMatchObject({ status: "starting", brief });
    expect(crew.getState().view.scene?.items).toBe(userItems);
    await started;
    expect(api.startCrewRun).toHaveBeenCalledWith({ brief, scene: { room: userRoom, items: userItems }, units: "imperial" });
    expect(api.subscribeCrewEvents).toHaveBeenCalledTimes(1);
    expect(api.subscribeCrewEvents.mock.calls[0][0]).toBe("run-1");
    expect(crew.getState().view).toMatchObject({ status: "starting", runId: "run-1", mode: "live" });
    expect(crew.getState().replay).toBeNull();

    emit(events[0]);
    emit(events[1]);
    expect(crew.getState().view).toMatchObject({ status: "running", mode: "live", lastSeq: 2 });
    // Nothing has changed the room yet: no undo step, no version.
    expect(P().past).toHaveLength(1);
    expect(P().items).toBe(userItems);
    expect(crew.getState().canUndo).toBe(false);
    expect(useVersions.getState().versions).toHaveLength(0);

    emit(events[2]);
    expect(names()).toEqual(["Sofa", "Bed"]);
    expect(P().past).toHaveLength(2);
    expect(crew.getState().canUndo).toBe(true);
    expect(useVersions.getState().versions.map((v) => v.name)).toEqual([BEFORE_CREW_VERSION]);

    // A duplicate (the stream resumed a little early) does nothing, not even to the planner.
    const shown = P().items;
    emit(events[2]);
    expect(P().items).toBe(shown);

    emit(events[3]);
    emit(events[4]);
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(P().past).toHaveLength(2); // still the one checkpoint
    expect(crew.getState().view.costUsd).toBeCloseTo(0.2);

    emit(events[5]);
    expect(crew.getState().view).toMatchObject({ status: "done", mode: "live", lastSeq: 6 });
    expect(crew.getState().view.finish?.summary).toBe("A guest room.");
    // The finished run is not cancelled, and the tab's status is refreshed.
    expect(api.cancelCrewRun).not.toHaveBeenCalled();
    expect(api.getCrewStatus).toHaveBeenCalledTimes(1);
    expect(stream.closed).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    crew.getState().undoRun();
    expect(P().room).toBe(userRoom);
    expect(P().items).toBe(userItems);
  });

  it("a run that never changes the room leaves no undo step", async () => {
    const { api, emit } = fakeApi();
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    emit(runEvents()[0]);
    emit({ type: "run.finished", status: "failed", summary: "The lead failed.", costUsd: 0.1, secs: 3, itemsAdded: 0, findingsOpen: 0, seq: 2, t: 3000 });
    expect(crew.getState().view.status).toBe("failed");
    expect(P().past).toHaveLength(1);
    expect(crew.getState().canUndo).toBe(false);
    crew.getState().undoRun();
    expect(P().items).toBe(userItems);
    expect(P().past).toHaveLength(1);
  });

  it("plays the recording the server names when it has no live crew", async () => {
    const { api } = fakeApi({ startCrewRun: vi.fn(async (): Promise<CrewStartResponse> => ({ mode: "replay", replayId: "sample" })) });
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    expect(api.getCrewReplay).toHaveBeenCalledWith("sample");
    expect(api.subscribeCrewEvents).not.toHaveBeenCalled();
    expect(crew.getState().view).toMatchObject({ status: "running", mode: "replay" });
    expect(crew.getState().replay).toMatchObject({ speed: 1, playing: true });
    vi.runAllTimers();
    expect(crew.getState().view.status).toBe("done");
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    P().undo();
    expect(P().items).toBe(userItems);
  });

  it("shows why a run could not start", async () => {
    const { api } = fakeApi({ startCrewRun: vi.fn(async () => Promise.reject(new ApiRequestError("A crew run is already in progress.", 409))) });
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    expect(crew.getState().view).toMatchObject({ status: "error", error: "A crew run is already in progress." });
    expect(api.subscribeCrewEvents).not.toHaveBeenCalled();
    expect(P().past).toHaveLength(1);
  });

  it("cancel asks the server and waits for the stream to end the run", async () => {
    const { api, emit, stream } = fakeApi();
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    emit(runEvents()[0]);
    emit(runEvents()[1]);

    await crew.getState().cancel();
    expect(api.cancelCrewRun).toHaveBeenCalledWith("run-1");
    expect(stream.closed).toBe(0);
    expect(crew.getState().view.status).toBe("running");

    emit({ type: "agent.finished", agentId: "designer-1", status: "cancelled", summary: "", costUsd: 0.05, secs: 2, turns: 1, toolCalls: 0, seq: 3, t: 2000 });
    emit({ type: "run.finished", status: "cancelled", summary: "Cancelled.", costUsd: 0.05, secs: 2, itemsAdded: 0, findingsOpen: 0, seq: 4, t: 2100 });
    expect(crew.getState().view.status).toBe("cancelled");
    expect(crew.getState().view.lanes[0].status).toBe("cancelled");
    expect(api.cancelCrewRun).toHaveBeenCalledTimes(1);
    // Nothing to cancel any more.
    await crew.getState().cancel();
    expect(api.cancelCrewRun).toHaveBeenCalledTimes(1);
  });

  it("cancel ends the run here when the server can't be asked", async () => {
    const { api, emit, stream } = fakeApi({ cancelCrewRun: vi.fn(async () => Promise.reject(new ConnectionLostError("down", null))) });
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    emit(runEvents()[0]);
    emit(runEvents()[1]);
    await crew.getState().cancel();
    expect(crew.getState().view.status).toBe("cancelled");
    expect(crew.getState().view.lanes[0].status).toBe("cancelled");
    expect(stream.closed).toBe(1);
    expect(api.cancelCrewRun).toHaveBeenCalledTimes(1);
    // Late events from the abandoned stream are not shown.
    emit(runEvents()[2]);
    expect(P().items).toBe(userItems);
  });

  it("a stream that stays down ends the run as an error", async () => {
    const { api, emit, drop, stream } = fakeApi();
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    runEvents().slice(0, 3).forEach(emit);
    drop(new ConnectionLostError("Lost the connection to the crew run.", null));
    expect(crew.getState().view).toMatchObject({ status: "error", error: "Lost the connection to the crew run." });
    expect(crew.getState().view.lanes[0].status).toBe("failed");
    expect(stream.closed).toBe(1);
    expect(api.cancelCrewRun).toHaveBeenCalledWith("run-1");
    // What the crew had done is still one undo step.
    expect(names()).toEqual(["Sofa", "Bed"]);
    crew.getState().undoRun();
    expect(P().items).toBe(userItems);
  });

  it("dismiss during a live run cancels it on the server and stops listening", async () => {
    const { api, emit, stream } = fakeApi();
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    emit(runEvents()[0]);
    crew.getState().dismiss();
    expect(api.cancelCrewRun).toHaveBeenCalledWith("run-1");
    expect(stream.closed).toBe(1);
    expect(crew.getState().view.status).toBe("idle");
    emit(runEvents()[1]);
    expect(crew.getState().view.lanes).toEqual([]);
  });

  it("a run whose start answer arrives after a dismiss is cancelled, not followed", async () => {
    const pending = deferred<CrewStartResponse>();
    const { api } = fakeApi({ startCrewRun: vi.fn(() => pending.promise) });
    const crew = createCrewStore({ api });
    const started = crew.getState().start(brief);
    crew.getState().dismiss();
    pending.resolve({ mode: "live", runId: "run-late" });
    await started;
    expect(api.cancelCrewRun).toHaveBeenCalledWith("run-late");
    expect(api.subscribeCrewEvents).not.toHaveBeenCalled();
    expect(crew.getState().view.status).toBe("idle");
  });

  it("cancel while the start request is out stops there", async () => {
    const pending = deferred<CrewStartResponse>();
    const { api } = fakeApi({ startCrewRun: vi.fn(() => pending.promise) });
    const crew = createCrewStore({ api });
    const started = crew.getState().start(brief);
    await crew.getState().cancel();
    expect(crew.getState().view.status).toBe("cancelled");
    pending.resolve({ mode: "replay", replayId: "sample" });
    await started;
    expect(api.getCrewReplay).not.toHaveBeenCalled();
    expect(crew.getState().view.status).toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starting again while a run is live stops the old one first", async () => {
    const first = fakeApi();
    const crew = createCrewStore({ api: first.api });
    await crew.getState().start(brief);
    const oldEmit = first.stream.onEvent!;
    oldEmit(runEvents()[0]);
    first.api.startCrewRun.mockResolvedValueOnce({ mode: "live", runId: "run-2" });

    await crew.getState().start({ ...brief, text: "a reading nook" });
    expect(first.api.cancelCrewRun).toHaveBeenCalledWith("run-1");
    expect(first.stream.closed).toBe(1);
    expect(first.api.subscribeCrewEvents.mock.calls.map((c) => c[0])).toEqual(["run-1", "run-2"]);
    expect(crew.getState().view).toMatchObject({ status: "starting", runId: "run-2", lastSeq: 0 });
    // The old stream's handler is dead.
    oldEmit(runEvents()[1]);
    expect(crew.getState().view.lanes).toEqual([]);
  });

  it("starting a live run stops a replay that is playing", async () => {
    const { api } = fakeApi();
    const crew = createCrewStore({ api });
    void crew.getState().playReplay(makeTrace(), 1);
    vi.advanceTimersByTime(500);
    await crew.getState().start(brief);
    expect(vi.getTimerCount()).toBe(0);
    expect(crew.getState().replay).toBeNull();
    expect(crew.getState().view).toMatchObject({ mode: "live", runId: "run-1", lastSeq: 0 });
    vi.advanceTimersByTime(60_000);
    expect(crew.getState().view.lastSeq).toBe(0);
  });
});

describe("replayLastRun", () => {
  async function finishedLiveRun(over: Partial<CrewApi> = {}) {
    const fake = fakeApi(over);
    const crew = createCrewStore({ api: fake.api });
    await crew.getState().start(brief);
    runEvents().forEach(fake.emit);
    expect(crew.getState().view.status).toBe("done");
    return { crew, ...fake };
  }

  it("plays the server's recording of the live run, from the room it started in", async () => {
    const { crew, api } = await finishedLiveRun();
    const past = P().past.length;
    const replaying = crew.getState().replayLastRun();
    await replaying;
    expect(api.getCrewTrace).toHaveBeenCalledWith("run-1");
    expect(crew.getState().view).toMatchObject({ status: "running", mode: "replay", lastSeq: 1 });
    expect(crew.getState().replay).toMatchObject({ speed: 1, playing: true });
    expect(names()).toEqual(["Sofa"]); // the recording's start
    vi.runAllTimers();
    expect(crew.getState().view.status).toBe("done");
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    // Run + replay are still one step back to the user's room.
    expect(P().past).toHaveLength(past);
    crew.getState().undoRun();
    expect(P().room).toBe(userRoom);
    expect(P().items).toBe(userItems);
    expect(useVersions.getState().versions).toHaveLength(1);

    // Again: no second request for the trace.
    await crew.getState().replayLastRun();
    expect(api.getCrewTrace).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
  });

  it("Undo while the recording is still loading: the replay never starts over the restored room", async () => {
    let release = () => {};
    const { crew } = await finishedLiveRun({ getCrewTrace: vi.fn(() => new Promise<never>((_, reject) => (release = () => reject(new ApiRequestError("No trace", 404))))) });
    const replaying = crew.getState().replayLastRun();
    crew.getState().undoRun();
    expect(names()).toEqual(["Chair"]);
    release();
    await replaying;
    vi.runAllTimers();
    expect(names()).toEqual(["Chair"]);
    expect(crew.getState().replay?.playing ?? false).toBe(false);
  });

  it("falls back to the events this page saw when the server has no recording", async () => {
    const { crew } = await finishedLiveRun({ getCrewTrace: vi.fn(async () => Promise.reject(new ApiRequestError("No trace", 404))) });
    await crew.getState().replayLastRun();
    const trace = crew.getState().replay!.trace;
    expect(trace).toMatchObject({ version: 1, id: "run-1", source: "subscription", brief, units: "imperial" });
    expect(trace.events).toHaveLength(6);
    // It starts from the user's room as the run found it.
    expect(trace.start.items).toBe(userItems);
    expect(names()).toEqual(["Chair"]);
    vi.runAllTimers();
    expect(crew.getState().view.status).toBe("done");
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    P().undo();
    expect(P().items).toBe(userItems);
  });

  it("replays a replay at the speed it was watched at", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    const past = P().past.length;
    void crew.getState().replayLastRun();
    expect(crew.getState().replay).toMatchObject({ speed: 16, playing: true });
    expect(crew.getState().view.lastSeq).toBe(1);
    vi.runAllTimers();
    expect(P().past).toHaveLength(past);
    P().undo();
    expect(P().items).toBe(userItems);
  });

  it("keeps edits made on top of the result as a version before replaying over them", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    P().removeItem("desk");
    P().updateItem("bed", { name: "Daybed" });

    void crew.getState().replayLastRun();
    const versions = useVersions.getState().versions;
    expect(versions.map((v) => v.name)).toEqual([BEFORE_CREW_REPLAY_VERSION, BEFORE_CREW_VERSION]);
    expect(versions[0].items.map((i) => i.name)).toEqual(["Sofa", "Daybed"]);
    vi.runAllTimers();
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    // Still one step back to the user's own room.
    P().undo();
    expect(P().items).toBe(userItems);

    // Replaying an untouched result saves nothing more.
    P().redo();
    void crew.getState().replayLastRun();
    vi.runAllTimers();
    expect(useVersions.getState().versions).toHaveLength(2);
  });

  it("an error the run reported is not replaced by the lost connection", async () => {
    const { api, emit, drop } = fakeApi();
    const crew = createCrewStore({ api });
    await crew.getState().start(brief);
    emit(runEvents()[0]);
    emit({ type: "error", message: "The lead crashed", seq: 2, t: 500 });
    drop(new ConnectionLostError("Lost the connection to the crew run.", null));
    expect(crew.getState().view).toMatchObject({ status: "error", error: "The lead crashed" });
  });

  it("does nothing when there has been no run", async () => {
    const crew = createCrewStore({ api: fakeApi().api });
    await crew.getState().replayLastRun();
    expect(crew.getState().view.status).toBe("idle");
    expect(P().items).toBe(userItems);
  });
});

describe("loadStatus", () => {
  it("stores the server's status and keeps the last one through a failed refresh", async () => {
    const { api } = fakeApi();
    const crew = createCrewStore({ api });
    expect(crew.getState().status).toBeNull();
    await crew.getState().loadStatus();
    expect(crew.getState().status).toEqual({ live: true, activeRunId: null, replays: [] });
    api.getCrewStatus.mockRejectedValueOnce(new ConnectionLostError("down", null));
    await crew.getState().loadStatus();
    expect(crew.getState().status?.live).toBe(true);
  });
});

describe("dev debug hook", () => {
  it("lets a browser test play a hand-made trace", async () => {
    vi.resetModules();
    const win: { __crewDebug?: { playTrace: (t: CrewTrace, speed?: 1 | 4 | 16) => Promise<void> } } = {};
    vi.stubGlobal("window", win);
    const fresh = await import("./crewStore");
    const planner = (await import("../../state/store")).usePlanner;
    expect(typeof win.__crewDebug?.playTrace).toBe("function");
    void win.__crewDebug!.playTrace(makeTrace(), 16);
    vi.runAllTimers();
    expect(fresh.useCrew.getState().view.status).toBe("done");
    expect(fresh.useCrewStore).toBe(fresh.useCrew);
    expect(planner.getState().items.map((i) => i.name)).toEqual(["Sofa", "Bed", "Desk"]);
  });
});

describe("the planner's own undo and edits in the middle of a run", () => {
  const BOX = { name: "Box", dims: { w: 0.4, h: 0.4, d: 0.4 }, mount: "floor" as const, color: "#aa5500", parts: [fullPart("box")], origin: "shape" as const };

  it("a toolbar undo mid-run costs nothing: the finished run is still one undo away from the user's room", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(1250);
    expect(names()).toEqual(["Sofa", "Bed"]);

    // The toolbar's undo is enabled mid-run: it takes the run's step off the stack.
    P().undo();
    expect(P().items).toBe(userItems);
    vi.runAllTimers();

    expect(crew.getState().view.status).toBe("done");
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(crew.getState()).toMatchObject({ canUndo: true, undone: false });
    // No second "before" version for the same room.
    expect(useVersions.getState().versions.map((v) => v.name)).toEqual([BEFORE_CREW_VERSION]);
    crew.getState().undoRun();
    expect(P().room).toBe(userRoom);
    expect(P().items).toBe(userItems);
    expect(crew.getState()).toMatchObject({ canUndo: false, undone: true });
  });

  it("the same in a live run", async () => {
    const { api, emit } = fakeApi();
    const crew = createCrewStore({ api });
    const events = runEvents();
    await crew.getState().start(brief);
    events.slice(0, 3).forEach(emit);
    P().undo();
    events.slice(3).forEach(emit);
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(crew.getState()).toMatchObject({ canUndo: true, undone: false });
    P().undo();
    expect(P().items).toBe(userItems);
    expect(P().room).toBe(userRoom);
  });

  it("an item the user adds mid-run is not lost for good when the next scene lands: one undo shows it again", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(1250);
    P().addItem(BOX);
    expect(names()).toEqual(["Sofa", "Bed", "Box"]);
    vi.runAllTimers();
    // The crew works on its own copy of the room, so its next scene does not have the box...
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    // ...but the user's edit is a step on the undo stack, not gone.
    P().undo();
    expect(names()).toEqual(["Sofa", "Bed", "Box"]);
    P().redo();
    // And the whole run, the user's edit included, still goes back to the room before it.
    expect(crew.getState().canUndo).toBe(true);
    crew.getState().undoRun();
    expect(P().items).toBe(userItems);
    expect(P().room).toBe(userRoom);
  });
});

describe("undone", () => {
  it("is true once the run's step has been undone, whatever way the run ended, and false again after a redo", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 4);
    expect(crew.getState().undone).toBe(false);
    vi.advanceTimersByTime(1250);
    void crew.getState().cancel();
    expect(crew.getState()).toMatchObject({ canUndo: true, undone: false });
    crew.getState().undoRun();
    expect(crew.getState().view.status).toBe("cancelled");
    expect(crew.getState()).toMatchObject({ canUndo: false, undone: true });
    P().redo();
    expect(crew.getState()).toMatchObject({ canUndo: true, undone: false });
    P().undo();
    expect(crew.getState()).toMatchObject({ canUndo: false, undone: true });
    // A new run starts clean.
    void crew.getState().playReplay(makeTrace(), 4);
    expect(crew.getState()).toMatchObject({ canUndo: true, undone: false });
  });

  it("is not claimed when the run's step merely fell off a full undo stack", () => {
    const crew = createCrewStore({ api: fakeApi().api });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    for (let i = 0; i < 120; i++) P().checkpoint();
    expect(crew.getState()).toMatchObject({ canUndo: false, undone: false });
  });
});

describe("leaving the page in the middle of a run", () => {
  function fakeStorage(): CrewStorage & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  }

  it("a replay is undone, so the reloaded page opens the user's own room", () => {
    const storage = fakeStorage();
    const crew = createCrewStore({ api: fakeApi().api, storage });
    void crew.getState().playReplay(makeTrace(), 4);
    vi.advanceTimersByTime(1250);
    expect(names()).toEqual(["Sofa", "Bed"]);
    expect(storage.data.has(CREW_INTERRUPTED_KEY)).toBe(true);

    crew.getState().leavePage();
    expect(P().items).toBe(userItems);
    expect(P().room).toBe(userRoom);
    expect(vi.getTimerCount()).toBe(0);
    expect(storage.data.has(CREW_INTERRUPTED_KEY)).toBe(false);
    expect(createCrewStore({ api: fakeApi().api, storage }).getState().interrupted).toBe(false);
  });

  it("a finished replay is left alone", () => {
    const storage = fakeStorage();
    const crew = createCrewStore({ api: fakeApi().api, storage });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    crew.getState().leavePage();
    expect(names()).toEqual(["Sofa", "Bed", "Desk"]);
    expect(storage.data.size).toBe(0);
  });

  it("a live run that had changed the room leaves a note for the next load, until it is dismissed or a run starts", async () => {
    const storage = fakeStorage();
    const { api, emit } = fakeApi();
    const crew = createCrewStore({ api, storage });
    const events = runEvents();
    await crew.getState().start(brief);
    emit(events[0]);
    emit(events[1]);
    // Nothing in the room has changed yet: a reload now loses nothing.
    expect(storage.data.size).toBe(0);
    emit(events[2]);
    expect(storage.data.has(CREW_INTERRUPTED_KEY)).toBe(true);
    crew.getState().leavePage();
    expect(names()).toEqual(["Sofa", "Bed"]); // the live run's work is kept; the server run goes on or idles out

    const next = createCrewStore({ api: fakeApi().api, storage });
    expect(next.getState().interrupted).toBe(true);
    next.getState().dismissInterrupted();
    expect(next.getState().interrupted).toBe(false);
    expect(storage.data.size).toBe(0);

    storage.setItem(CREW_INTERRUPTED_KEY, "1");
    const again = createCrewStore({ api: fakeApi().api, storage });
    void again.getState().playReplay(makeTrace(), 16);
    expect(again.getState().interrupted).toBe(false);
  });

  it("a run that ends takes its mark away again", async () => {
    const storage = fakeStorage();
    const { api, emit } = fakeApi();
    const crew = createCrewStore({ api, storage });
    await crew.getState().start(brief);
    runEvents().forEach(emit);
    expect(crew.getState().view.status).toBe("done");
    expect(storage.data.size).toBe(0);
    expect(createCrewStore({ api: fakeApi().api, storage }).getState().interrupted).toBe(false);
  });

  it("works without storage", () => {
    const crew = createCrewStore({ api: fakeApi().api, storage: null });
    void crew.getState().playReplay(makeTrace(), 16);
    vi.runAllTimers();
    expect(crew.getState()).toMatchObject({ interrupted: false, canUndo: true });
  });
});
