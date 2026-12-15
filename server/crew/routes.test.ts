// The crew's HTTP routes. Live runs are played by the scripted runner (no AI); the event stream is read over a real
// socket, the way the browser reads it.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import express from "express";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Room } from "../../src/shared/types";
import type { CrewEvent, CrewReplayInfo, CrewStartRequest, CrewStartResponse, CrewStatusResponse, CrewTrace } from "../../src/shared/crewTypes";
import { CREW_STYLES, crewStyle } from "../../src/shared/crewStyles";
import { reduceCrewEvents } from "../../src/ui/crew/crewReducer";
import { createApp } from "../app";
import { createMockProvider } from "../mock";
import { draftScene } from "./floorplan";
import { placementNotes } from "./placement";
import type { AiProvider } from "../provider";
import { MAX_ITEMS, crewRouter, parseStartRequest, type CrewRouterOptions } from "./routes";
import { createScriptedRunner, type AgentScript, type CrewScript } from "./scriptedRunner";

const ROOM: Room = {
  name: "Test room",
  width: 4,
  depth: 4,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#bbbbbb",
  openings: [{ id: "door_1", kind: "door", wall: "south", offset: 2, width: 0.8, height: 2, sill: 0 }],
};
const START: CrewStartRequest = { brief: { text: "A bedroom with a desk", shop: false, keepExisting: true }, scene: { room: ROOM, items: [] }, units: "metric" };

const PLAN = {
  concept: "A quiet bedroom with a desk by the east wall.",
  palette: [{ name: "Oak", hex: "#b98f62" }],
  zones: [
    { name: "Sleep zone", purpose: "sleeping", x1: -2, z1: -2, x2: 0, z2: 2, goal: "Bed on the north wall.", mustHave: ["bed"] },
    { name: "Work corner", purpose: "working", x1: 0, z1: -2, x2: 2, z2: 2, goal: "Desk on the east wall.", mustHave: ["desk"] },
  ],
  stylist: { goal: "Nothing more.", mustHave: [] as string[] },
  shopping: { query: "", maxPrice: 0, forItemName: "" },
  pieces: [] as unknown[],
  removeExistingIds: [] as string[],
};
const box = (name: string, x: number, z: number, w: number, d: number) => ({ type: "addShape", preset: "box", name, dims: { w, h: 0.6, d }, color: "#b98f62", placement: { kind: "at", x, z } });
const place =
  (name: string, x: number, z: number, w: number, d: number): AgentScript =>
  async (_spec, _hooks, call) => {
    await call("apply_actions", { actions: [box(name, x, z, w, d)] });
    return { text: `Placed the ${name.toLowerCase()}.` };
  };

/** A promise and the function that lets it through. */
function latch(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** A short, clean run. With a gate, the lead holds the whole run until the gate opens. */
const crew = (gate?: Promise<void>): CrewScript => ({
  lead: async () => {
    await gate;
    return { structured: PLAN };
  },
  "designer-1": place("Bed", -1, -1.2, 1.4, 1.6),
  "designer-2": place("Desk", 1.5, -1, 0.6, 1.2),
  stylist: () => ({ text: "Nothing to add." }),
  inspector: async (_spec, _hooks, call) => {
    await call("run_checks");
    return { structured: { verdict: "pass", assignments: [], notes: "The room works." } };
  },
});

/** The mock provider wearing the subscription's badge: the router then runs live, on the injected runner. */
const subscription = (): AiProvider => ({ ...createMockProvider({ searchDelayMs: 0 }), kind: "subscription", mode: "live" });

const servers: Server[] = [];
const tempDirs: string[] = [];

async function listenOn(app: express.Express): Promise<string> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "crew-routes-test-"));
  tempDirs.push(dir);
  return dir;
}

/** A server with only the crew routes, live, played by `script`. */
async function liveServer(script: CrewScript, opts: Partial<CrewRouterOptions> = {}): Promise<{ base: string; traceDir: string }> {
  const traceDir = opts.traceDir ?? tempDir();
  const app = express();
  app.use(express.json());
  app.use(crewRouter({ provider: subscription(), runner: createScriptedRunner(script, { log: () => {} }), traceDir, log: () => {}, ...opts }));
  return { base: await listenOn(app), traceDir };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const post = (base: string, route: string, body?: unknown) =>
  fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async <T>(res: Response | Promise<Response>): Promise<T> => (await (await res).json()) as T;
const status = (base: string) => json<CrewStatusResponse>(fetch(`${base}/api/crew/status`));

async function startLive(base: string): Promise<string> {
  const res = await post(base, "/api/crew/runs", START);
  expect(res.status).toBe(200);
  const body = (await res.json()) as CrewStartResponse;
  if (body.mode !== "live") throw new Error("expected a live run");
  return body.runId;
}

interface Heard {
  events: CrewEvent[];
  /** Everything the server sent, as text. */
  raw: string;
  /** Whether the server ended the stream (false: this side hung up). */
  ended: boolean;
}

/** Read a run's event stream until the server ends it, or until `stop` says to hang up. */
async function hear(base: string, runId: string, after: number | null, stop?: (heard: Heard) => boolean): Promise<Heard> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/crew/runs/${runId}/events${after === null ? "" : `?after=${after}`}`, { signal: ctrl.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const heard: Heard = { events: [], raw: "", ended: false };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let parsed = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      heard.ended = true;
      return heard;
    }
    heard.raw += decoder.decode(value, { stream: true });
    // Whole messages only: one may arrive in pieces.
    for (let end = heard.raw.indexOf("\n\n", parsed); end >= 0; end = heard.raw.indexOf("\n\n", parsed)) {
      const data = heard.raw.slice(parsed, end).split("\n").find((line) => line.startsWith("data: "));
      if (data) heard.events.push(JSON.parse(data.slice(6)) as CrewEvent);
      parsed = end + 2;
    }
    if (stop?.(heard)) {
      ctrl.abort();
      return heard;
    }
  }
}

const seqs = (events: CrewEvent[]) => events.map((e) => e.seq);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("without a Claude subscription", () => {
  const mockApp = () => listenOn(createApp({ provider: createMockProvider({ searchDelayMs: 0 }) }));

  it("status says replays only, and lists the bundled recordings, the ones from a real crew first", async () => {
    const base = await mockApp();
    const body = await status(base);
    expect(body.live).toBe(false);
    expect(body.activeRunId).toBeNull();
    expect(body.replays).toEqual([
      expect.objectContaining({ id: "live-1-studio", source: "subscription", agents: 6 } satisfies Partial<CrewReplayInfo>),
      expect.objectContaining({ id: "live-2-office", source: "subscription", agents: 6 } satisfies Partial<CrewReplayInfo>),
      expect.objectContaining({ id: "live-3-cyberpunk", source: "subscription", agents: 6 } satisfies Partial<CrewReplayInfo>),
      expect.objectContaining({ id: "sample", brief: "A calm bedroom with a small work corner", source: "scripted", agents: 7, costUsd: 1.1 } satisfies Partial<CrewReplayInfo>),
    ]);
    expect(await json<CrewReplayInfo[]>(fetch(`${base}/api/crew/replays`))).toEqual(body.replays);
  });

  it("starting a run answers with the bundled replay, every time, and starts nothing", async () => {
    const base = await mockApp();
    for (let i = 0; i < 2; i++) {
      const res = await post(base, "/api/crew/runs", START);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ mode: "replay", replayId: "live-1-studio" });
    }
    expect((await status(base)).activeRunId).toBeNull();
  });

  it("serves a bundled replay by id, and nothing outside the replay folder", async () => {
    const base = await mockApp();
    const trace = await json<CrewTrace>(fetch(`${base}/api/crew/replays/sample`));
    expect(trace).toMatchObject({ version: 1, id: "sample", source: "scripted" });
    for (const id of ["nope", "..%2F..%2F..%2Fpackage", "sample.json", "sample%00"]) {
      const res = await fetch(`${base}/api/crew/replays/${id}`);
      expect(res.status, id).toBe(404);
      expect(await res.json()).toEqual({ error: "No such recorded run." });
    }
  });

  it("the app's own 404 still answers unknown crew paths", async () => {
    const base = await mockApp();
    const res = await fetch(`${base}/api/crew/nothing-here`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("says so when there is no recording to show either", async () => {
    const app = express();
    app.use(express.json());
    app.use(crewRouter({ provider: createMockProvider(), replayDir: tempDir(), log: () => {} }));
    const base = await listenOn(app);
    expect((await status(base)).replays).toEqual([]);
    const res = await post(base, "/api/crew/runs", START);
    expect(res.status).toBe(503);
    expect((await json<{ error: string }>(res)).error).toContain("no recorded run");
  });
});

describe("what a start request must hold", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `item_${i}`, name: "Box", position: { x: 0, y: 0, z: 0 }, rotationY: 0, dims: { w: 0.3, h: 0.3, d: 0.3 }, color: "#888888", mount: "floor" }));

  it.each([
    ["no body", undefined, "needs a brief"],
    ["a brief of two letters", { ...START, brief: { ...START.brief, text: " ab " } }, "in a few words"],
    ["a brief of 1001 characters", { ...START, brief: { ...START.brief, text: "x".repeat(1001) } }, "too long"],
    ["no scene", { brief: START.brief }, "needs the room"],
    ["a room without a size", { ...START, scene: { room: { name: "?" }, items: [] } }, "room in the request is not valid"],
    ["a room 400 m wide", { ...START, scene: { room: { ...ROOM, width: 400 }, items: [] } }, "too large"],
    ["a room with 41 doors", { ...START, scene: { room: { ...ROOM, openings: Array.from({ length: 41 }, (_, i) => ({ id: `d${i}`, kind: "door", wall: "north", offset: 1, width: 0.8, height: 2, sill: 0 })) }, items: [] } }, "too many doors and windows"],
    ["items that are not a list", { ...START, scene: { room: ROOM, items: "many" } }, "not a list"],
    ["more than 300 items", { ...START, scene: { room: ROOM, items: items(MAX_ITEMS + 1) } }, "too many items"],
  ])("refuses %s with 400", async (_name, body, message) => {
    const { base } = await liveServer(crew());
    const res = await post(base, "/api/crew/runs", body);
    expect(res.status).toBe(400);
    expect((await json<{ error: string }>(res)).error).toContain(message);
    expect((await status(base)).activeRunId).toBeNull();
  });

  it("cleans what it accepts: trimmed brief, safe defaults, broken items dropped", () => {
    const req = parseStartRequest({
      brief: { text: "  A reading nook  ", shop: "yes", budgetUsd: -5 },
      scene: { room: ROOM, items: [...items(MAX_ITEMS - 1), { id: "broken" }] },
      units: "furlongs",
    });
    expect(req.brief).toEqual({ text: "A reading nook", shop: false, keepExisting: true });
    expect(req.scene.items).toHaveLength(MAX_ITEMS - 1);
    expect(req.units).toBe("imperial");
    expect(parseStartRequest({ ...START, brief: { text: "Shop for me", shop: true, keepExisting: false, budgetUsd: 400 } }).brief).toEqual({ text: "Shop for me", shop: true, keepExisting: false, budgetUsd: 400 });
  });

  it("keeps a style the app knows, by its id", () => {
    const styled = (style: unknown) => parseStartRequest({ ...START, brief: { text: "A reading nook", style } }).brief;
    for (const s of CREW_STYLES) expect(styled(s.id)).toEqual({ text: "A reading nook", shop: false, keepExisting: true, style: s.id });
  });

  it.each([
    ["an id nobody knows", "brutalist-barn"],
    ["a style's label instead of its id", "Dark academia"],
    ["an id in another case", "JAPANDI"],
    ["an id with a space after it", "japandi "],
    ["an empty id", ""],
    ["a number", 3],
    ["a list of ids", ["japandi"]],
    ["a whole style", { id: "japandi", wallColor: "#000000" }],
    ["nothing", null],
  ])("drops %s as a style: the brief then has no style at all", (_name, style) => {
    const brief = parseStartRequest({ ...START, brief: { text: "A reading nook", style } }).brief;
    expect(brief).toEqual({ text: "A reading nook", shop: false, keepExisting: true });
    expect(brief).not.toHaveProperty("style");
  });
});

describe("a live run", () => {
  it("is one at a time: a second start gets 409 until the first has ended", async () => {
    const gate = latch();
    const { base } = await liveServer(crew(gate.wait));
    expect(await status(base)).toMatchObject({ live: true, activeRunId: null });
    const runId = await startLive(base);
    expect(runId).toMatch(/^run-[a-z0-9]+-[0-9a-f]{6}$/);
    expect((await status(base)).activeRunId).toBe(runId);

    const second = await post(base, "/api/crew/runs", START);
    expect(second.status).toBe(409);
    expect((await json<{ error: string }>(second)).error).toContain("already working");

    gate.open();
    const heard = await hear(base, runId, 0);
    expect(heard.ended).toBe(true);
    expect(heard.events[heard.events.length - 1]).toMatchObject({ type: "run.finished", status: "done" });
    // By the time a listener has the last event, the run no longer counts as active.
    expect((await status(base)).activeRunId).toBeNull();
    expect(await startLive(base)).not.toBe(runId);
  });

  it("the event stream sends what was buffered, then live events, and resumes after a given seq", async () => {
    const gate = latch();
    const { base } = await liveServer(crew(gate.wait));
    const runId = await startLive(base);

    // The lead is held: three events exist (run.started, phase plan, the lead's lane), all sent before this listener came.
    const early = await hear(base, runId, 0, (h) => h.events.length >= 3);
    expect(early.ended).toBe(false);
    expect(early.events.map((e) => e.type)).toEqual(["run.started", "phase", "agent.started"]);
    expect(seqs(early.events)).toEqual([1, 2, 3]);
    expect(early.raw).toContain("id: 3\ndata: {");

    // A second listener joins while the run moves on, from where the first stopped.
    const rest = hear(base, runId, 3);
    gate.open();
    const late = await rest;
    expect(late.ended).toBe(true);
    const last = late.events[late.events.length - 1];
    expect(last).toMatchObject({ type: "run.finished", status: "done", itemsAdded: 2 });
    expect(seqs(late.events)).toEqual(upTo(last.seq).slice(3));

    // After the run: the whole buffer from 0, the tail from a seq, nothing from the last seq; each ends at once.
    const all = await hear(base, runId, null);
    expect(all.ended).toBe(true);
    expect(all.events).toEqual([...early.events, ...late.events]);
    expect(seqs((await hear(base, runId, last.seq - 2)).events)).toEqual([last.seq - 1, last.seq]);
    expect(await hear(base, runId, last.seq)).toMatchObject({ events: [], ended: true });
    // Garbage in ?after= means "from the start".
    expect((await hear(base, runId, "soon" as unknown as number)).events).toHaveLength(last.seq);
  });

  it("the browser's own reconnect header works like ?after=", async () => {
    const { base } = await liveServer(crew());
    const runId = await startLive(base);
    const all = await hear(base, runId, 0);
    const res = await fetch(`${base}/api/crew/runs/${runId}/events`, { headers: { "Last-Event-ID": String(all.events.length - 1) } });
    const text = await res.text();
    expect(text.match(/^data: /gm)).toHaveLength(1);
    expect(text).toContain('"type":"run.finished"');
  });

  it("records the finished run: served as its trace, and written to the trace folder", async () => {
    const { base, traceDir } = await liveServer(crew());
    const runId = await startLive(base);
    const heard = await hear(base, runId, 0);
    const trace = await json<CrewTrace>(fetch(`${base}/api/crew/runs/${runId}/trace`));
    expect(trace).toMatchObject({ version: 1, id: runId, title: "A bedroom with a desk", source: "scripted", units: "metric", brief: START.brief, start: START.scene });
    expect(trace.events).toEqual(heard.events);
    expect(Number.isNaN(Date.parse(trace.recordedAt))).toBe(false);

    const file = path.join(traceDir, `${runId}.json`);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(trace);

    // A server started later (nothing in memory) still serves the recording from the folder.
    const later = await liveServer(crew(), { traceDir });
    expect(await json<CrewTrace>(fetch(`${later.base}/api/crew/runs/${runId}/trace`))).toEqual(trace);
    expect((await fetch(`${later.base}/api/crew/runs/${runId}/events`)).status).toBe(404);
  });

  it("cancel stops the run: every open lane ends as cancelled, then the run, and the next one may start", async () => {
    const never = new Promise<void>(() => {});
    const { base, traceDir } = await liveServer({
      ...crew(),
      "designer-1": async (_spec, _hooks, call) => {
        await call("get_scene");
        await never;
        return {};
      },
    });
    const runId = await startLive(base);
    // Wait until the designer is at work (its get_scene line), then stop the run while listening.
    const before = await hear(base, runId, 0, (h) => h.events.some((e) => e.type === "agent.tool" && e.agentId === "designer-1"));
    const listening = hear(base, runId, before.events.length);
    expect((await fetch(`${base}/api/crew/runs/${runId}/trace`)).status).toBe(409);

    const res = await post(base, `/api/crew/runs/${runId}/cancel`);
    expect(res.status).toBe(200);
    const after = await listening;
    expect(after.ended).toBe(true);
    const events = [...before.events, ...after.events];
    expect(seqs(events)).toEqual(upTo(events.length));
    expect(events.flatMap((e) => (e.type === "agent.finished" && e.agentId === "designer-1" ? [e.status] : []))).toEqual(["cancelled"]);
    expect(events[events.length - 1]).toMatchObject({ type: "run.finished", status: "cancelled" });

    expect((await status(base)).activeRunId).toBeNull();
    expect(JSON.parse(readFileSync(path.join(traceDir, `${runId}.json`), "utf8")).events).toHaveLength(events.length);
    // Cancelling again is harmless and says how the run ended.
    expect(await json(post(base, `/api/crew/runs/${runId}/cancel`))).toEqual({ ok: true, status: "cancelled" });
  });

  it("a run nobody listens to is stopped", async () => {
    const never = new Promise<void>(() => {});
    const lines: string[] = [];
    const { base } = await liveServer({ ...crew(), lead: () => never.then(() => ({})) }, { idleMs: 40, log: (line) => lines.push(line) });
    const runId = await startLive(base);
    // No listener at all: the run is stopped by the server, and the stream of the ended run says so.
    await expect.poll(async () => (await status(base)).activeRunId, { timeout: 3000 }).toBeNull();
    const heard = await hear(base, runId, 0);
    expect(heard.events[heard.events.length - 1]).toMatchObject({ type: "run.finished", status: "cancelled" });
    expect(lines.join("\n")).toContain("nobody has listened");
  });

  it("a run somebody listens to is left alone, and is stopped once the last listener has gone", async () => {
    const gate = latch();
    const { base } = await liveServer(crew(gate.wait), { idleMs: 400, heartbeatMs: 20 });
    const runId = await startLive(base);
    // Listening for three times the idle limit (the heartbeats are what wakes this reader up): the run is still
    // going, asked while a second listener holds it so the answer cannot race the limit.
    const since = Date.now();
    const holding = hear(base, runId, 0, () => Date.now() - since > 1500);
    const heard = await hear(base, runId, 0, () => Date.now() - since > 1200);
    expect(heard.ended).toBe(false);
    expect(heard.events).toHaveLength(3);
    expect((await status(base)).activeRunId).toBe(runId);
    // Both have hung up, and nobody else is there.
    expect((await holding).ended).toBe(false);
    await expect.poll(async () => (await status(base)).activeRunId, { timeout: 4000 }).toBeNull();
    const all = await hear(base, runId, 0);
    expect(all.events[all.events.length - 1]).toMatchObject({ type: "run.finished", status: "cancelled" });
  });

  it("a quiet stream gets heartbeat comments", async () => {
    const gate = latch();
    const { base } = await liveServer(crew(gate.wait), { heartbeatMs: 15 });
    const runId = await startLive(base);
    const heard = await hear(base, runId, 0, (h) => (h.raw.match(/^: keep-alive$/gm) ?? []).length >= 2);
    expect(heard.ended).toBe(false);
    expect(heard.events).toHaveLength(3);
    gate.open();
    expect((await hear(base, runId, 3)).ended).toBe(true);
  });

  it("answers 404 for a run it does not know", async () => {
    const { base } = await liveServer(crew());
    for (const res of [await fetch(`${base}/api/crew/runs/run-nope/events`), await post(base, "/api/crew/runs/run-nope/cancel"), await fetch(`${base}/api/crew/runs/run-nope/trace`), await fetch(`${base}/api/crew/runs/..%2Fsecrets/trace`)]) {
      expect(res.status).toBe(404);
      expect(typeof (await json<{ error: string }>(res)).error).toBe("string");
    }
  });

  it("a runner that breaks the rules still ends the run with run.finished, and frees the server", async () => {
    const broken = {
      kind: "scripted" as const,
      run: () => {
        throw new Error("the runner blew up");
      },
    };
    const { base } = await liveServer(crew(), { runner: broken });
    const runId = await startLive(base);
    const heard = await hear(base, runId, 0);
    expect(heard.ended).toBe(true);
    expect(heard.events.filter((e) => e.type === "run.finished")).toHaveLength(1);
    expect(heard.events[heard.events.length - 1]).toMatchObject({ type: "run.finished", status: "failed" });
    expect((await status(base)).activeRunId).toBeNull();
  });
});

describe("the bundled sample replay", () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "replays", "sample.json");
  const trace = JSON.parse(readFileSync(file, "utf8")) as CrewTrace;

  it("is a whole recording: seq from 1 without gaps, time never going back, one run.finished at the end", () => {
    expect(trace).toMatchObject({ version: 1, id: "sample", source: "scripted", units: "imperial" });
    expect(seqs(trace.events)).toEqual(upTo(trace.events.length));
    expect(trace.events.every((e, i) => i === 0 || e.t >= trace.events[i - 1].t)).toBe(true);
    expect(trace.events.filter((e) => e.type === "run.finished")).toHaveLength(1);
    const end = trace.events[trace.events.length - 1];
    expect(end).toMatchObject({ type: "run.finished", status: "done", findingsOpen: 0 });
    expect(end.t).toBeGreaterThanOrEqual(45_000);
    expect(end.t).toBeLessThanOrEqual(80_000);
  });

  it("plays through the browser's reducer to a finished room", () => {
    const view = reduceCrewEvents(trace.events);
    expect(view.status).toBe("done");
    expect(view.error).toBeNull();
    expect(view.lanes.map((l) => l.agent.id)).toEqual(["lead", "consultant", "designer-1", "designer-2", "shopper", "stylist", "inspector"]);
    expect(view.plan?.zones.map((z) => z.name)).toEqual(["Sleep zone", "Work corner"]);
    expect(view.checks.map((c) => c.findings.length)).toEqual([1, 0, 0]);
    const names = view.scene?.items.map((it) => it.name) ?? [];
    for (const name of ["Reading chair", "Bed", "West nightstand", "East nightstand", "Dresser", "Desk chair", "Bookshelf", "Rug", "Wall art", "Plant", "Bedside lamp", "Desk lamp", "Oak writing desk with drawer"]) expect(names).toContain(name);
    expect(names).not.toContain("Desk"); // the placeholder gave way to the product
    expect(view.scene?.items.filter((it) => it.product)).toHaveLength(1);
    // The room was built to the lead's floor plan: every piece of furniture on it, the kept chair included.
    expect(view.plan?.pieces?.map((p) => p.name)).toEqual(["Bed", "West nightstand", "East nightstand", "Dresser", "Reading chair", "Desk", "Desk chair", "Bookshelf"]);
    expect(view.plan?.pieces?.filter((p) => p.existingId).map((p) => p.name)).toEqual(["Reading chair"]);
  });

  it("shows a picked style: the brief names it, the plan has its palette, and the lead paints the room in it before anyone builds", () => {
    const style = crewStyle(trace.brief.style)!;
    expect(style.id).toBe("japandi");
    const plan = trace.events.flatMap((e) => (e.type === "plan" ? [e] : []))[0];
    expect(plan.plan.palette).toEqual(style.palette);
    // The recording's room starts in other colors, so the painting is there to see.
    expect([trace.start.room.wallColor, trace.start.room.floorColor]).not.toEqual([style.wallColor, style.floorColor]);
    const scenes = trace.events.flatMap((e) => (e.type === "scene" ? [e] : []));
    expect(scenes[0]).toMatchObject({ agentId: "lead", scene: { room: { wallColor: style.wallColor, floorColor: style.floorColor } } });
    expect(scenes[0].seq).toBeGreaterThan(plan.seq);
    expect(scenes[0].seq).toBeLessThan(trace.events.find((e) => e.type === "phase" && e.phase === "build")!.seq);
    // Nobody repaints after: every later picture of the room has the style's walls and floor.
    for (const s of scenes) expect([s.scene.room.wallColor, s.scene.room.floorColor]).toEqual([style.wallColor, style.floorColor]);
    // What the crew made is in the palette's colors (the client's own chair and the real product keep theirs).
    const hexes = style.palette.map((c) => c.hex);
    for (const it of scenes[scenes.length - 1].scene.items.filter((x) => x.origin !== "existing" && !x.product)) expect(hexes, `${it.name} ${it.color}`).toContain(it.color);
  });

  it("keeps its story in the lanes a visitor reads: a floor plan turned down and one that works, the consultant's one change and the lead's redrawn plan, a piece moved off its place, the inspector's note, the fix", () => {
    const view = reduceCrewEvents(trace.events);
    const feed = (id: string) => view.lanes.find((l) => l.agent.id === id)?.feed ?? [];
    const of = (id: string, kind: string) => feed(id).filter((e) => e.kind === kind).map((e) => (e.peer ? `${e.peer}: ${e.text}` : e.text));

    // The lead tries two floor plans: the code checks turn the first down, the second is the plan it answers with.
    // The third is the one it redraws for the consultant, and the plan the room is built to.
    const drafts = trace.events.flatMap((e) => (e.type === "plan.draft" ? [e] : []));
    expect(drafts.map((d) => [d.agentId, d.attempt, d.problems.length > 0])).toEqual([
      ["lead", 1, true],
      ["lead", 2, false],
      ["lead", 3, false],
    ]);
    const plans = trace.events.flatMap((e) => (e.type === "plan" ? [e.plan] : []));
    expect(plans).toHaveLength(1);
    expect(plans[0].pieces?.map((p) => [p.name, p.x, p.z])).toEqual(drafts[2].pieces.map((p) => [p.name, p.x, p.z]));
    expect(of("lead", "tool").slice(0, 3)).toEqual([expect.stringContaining(`${drafts[0].problems.length} problems`), "Tried floor plan 2: it works", "Tried floor plan 3: it works"]);
    // The chair that was in the room goes to its place on the plan first, by the lead's own hand.
    expect(trace.events.find((e) => e.type === "scene")).toMatchObject({ agentId: "lead", touched: [trace.start.items[0].id] });

    // The placement consultant reads the lead's answer and asks for one change, which is true of that plan: the
    // placement rules notice the desk's back to the door there, and nothing in the plan the lead redraws.
    const noticed = (d: (typeof drafts)[number]) => placementNotes(draftScene(trace.start, d.pieces, [])).map((n) => n.message);
    expect(noticed(drafts[1])).toEqual(["At Desk you sit with your back to the south door"]);
    expect(noticed(drafts[2])).toEqual([]);
    expect(of("consultant", "note-out")).toEqual([expect.stringMatching(/^Lead designer: Desk \(desk with its back to the door\): Turn the desk onto the east wall/)]);
    expect(of("lead", "note-in")).toEqual([expect.stringMatching(/^Feng shui consultant: Desk \(desk with its back to the door\)/)]);
    const ends = trace.events.flatMap((e) => (e.type === "agent.finished" ? [e] : []));
    expect(ends.slice(0, 3).map((e) => [e.agentId, e.summary])).toEqual([
      ["lead", "Planned 2 zones, 8 pieces on the floor plan and one product to find"],
      ["consultant", "Asked the lead for 1 change"],
      ["lead", "Revised the floor plan: 1 placement note before, 0 now"],
    ]);
    // The desk moved from the north wall to the east one, its chair with it; nothing else did.
    const moved = drafts[2].pieces.filter((p, i) => p.x !== drafts[1].pieces[i].x || p.z !== drafts[1].pieces[i].z || p.rotationDeg !== drafts[1].pieces[i].rotationDeg);
    expect(moved.map((p) => [p.name, p.x, p.z, p.rotationDeg])).toEqual([
      ["Desk", 1.8, -0.8, -90],
      ["Desk chair", 1.1, -0.8, 90],
    ]);
    // The plan is sent once, when the lead's second pass is over.
    expect(trace.events.find((e) => e.type === "plan")!.seq).toBeGreaterThan(ends[2].seq);

    // Built to a plan, nobody is refused anything: no rollback, no reaching for a neighbour's item.
    for (const id of ["lead", "designer-1", "designer-2", "stylist", "shopper"]) expect(of(id, "conflict")).toEqual([]);

    // One piece stands off its place: the dresser, built where the plan has it and then slid 45 cm along its wall
    // by its own designer. The check names that designer, the inspector sends that lane back, and the note sits in
    // the lane before the fix stint opens.
    const dresserAt = trace.events.flatMap((e) => (e.type === "scene" ? e.scene.items.filter((it) => it.name === "Dresser").map((it) => it.position.x) : []));
    expect(dresserAt.filter((x, i) => x !== dresserAt[i - 1])).toEqual([-0.45, 0, -0.45]);
    expect(view.checks[0].findings).toEqual([expect.objectContaining({ kind: "off-plan", severity: "error", ownerAgentId: "designer-1" })]);
    expect(of("inspector", "note-out")).toEqual([expect.stringMatching(/^Sleep zone: The Dresser stands/)]);
    expect(of("designer-1", "note-in")).toEqual([expect.stringMatching(/^Inspector: The Dresser stands/)]);
    expect(of("designer-2", "note-in")).toEqual([]);
    const lane = feed("designer-1");
    const noteAt = lane.findIndex((e) => e.kind === "note-in");
    expect(lane[noteAt + 1]).toMatchObject({ kind: "status", text: "Fix 1 issue" });
    expect(view.lanes.find((l) => l.agent.id === "designer-1")).toMatchObject({ stints: 2, status: "done" });
    expect(view.lanes.find((l) => l.agent.id === "inspector")).toMatchObject({ stints: 2, status: "done" });
    // The plan held: the other designer is not called back, and the lead's two stints are its two passes at the plan.
    expect(view.lanes.find((l) => l.agent.id === "designer-2")).toMatchObject({ stints: 1, status: "done" });
    expect(view.lanes.find((l) => l.agent.id === "lead")).toMatchObject({ stints: 2, status: "done" });
    expect(view.lanes.find((l) => l.agent.id === "consultant")).toMatchObject({ stints: 1, status: "done" });
    expect(trace.events.flatMap((e) => (e.type === "agent.started" && e.agent.id === "lead" ? [e.agent.task] : []))).toEqual(["Plan the room", "Revise the floor plan"]);
    expect(view.lanes.every((l) => l.status === "done")).toBe(true);

    // The shopper's lane shows the search, the three finds and the swap.
    expect(of("shopper", "tool")).toEqual([expect.stringContaining("Searching the web"), "Found 3 products", "Looked at the room", "Placed Oak writing desk with drawer ($259) in place of Desk"]);
    // (The sample's costs are example figures written into its script, not measurements.)
    expect(view.finish).toMatchObject({ itemsAdded: 14, productSpendUsd: 259, costUsd: 1.1, secs: 72.4 });
  });

  it("starts from the room the recording was made in", () => {
    expect(trace.start.room).toMatchObject({ width: 4.2, depth: 3.6 });
    expect(trace.start.items.map((it) => it.name)).toEqual(["Reading chair"]);
  });
});
