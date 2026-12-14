// HTTP for the design crew: start a run, follow its events (server-sent events), stop it, fetch recordings.
// A live run needs the Claude subscription; every other provider is pointed at a bundled recording instead, so
// this endpoint can never become a way to spend money without the user's own Claude login.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Router, type Request, type Response } from "express";
import type { ApiError, PlacedItem, Units } from "../../src/shared/types";
import type { CrewBrief, CrewEvent, CrewEventBody, CrewReplayInfo, CrewStartRequest, CrewStartResponse, CrewStatusResponse, CrewTrace, RunEndStatus } from "../../src/shared/crewTypes";
import { normalizeItem, normalizeRoom } from "../../src/state/validate";
import { crewStyle } from "../../src/shared/crewStyles";
import type { AiProvider } from "../provider";
import { eventStamper, makeTrace, runCrew } from "./orchestrator";
import { createSubscriptionRunner, type AgentRunner } from "./runner";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface CrewRouterOptions {
  provider: AiProvider;
  /** Runs the agents of a live run. Defaults to the Claude subscription runner (tests inject a scripted one). */
  runner?: AgentRunner;
  /** Where finished runs are recorded. Defaults to CREW_TRACE_DIR, else crew-traces/ in the project folder. */
  traceDir?: string;
  /** Folder of bundled recordings (<id>.json). Defaults to replays/ next to this file. */
  replayDir?: string;
  /** Environment to read CREW_TRACE_DIR from, and that the agents' environment is filtered from. */
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** A live run nobody is listening to is stopped after this long (ms). */
  idleMs?: number;
  /** A comment line is sent on a quiet event stream this often (ms), so proxies keep it open. */
  heartbeatMs?: number;
  log?: (line: string) => void;
}

export const MAX_ITEMS = 300;
/** Doors and windows a room may have (each one is a pass over the floor grid in the checks). */
export const MAX_OPENINGS = 40;
/** The longest wall (m) a crew works on: the checks and the floor map grow with the floor's area. */
export const MAX_ROOM_SIDE = 30;
export const BRIEF_CHARS = { min: 3, max: 1000 } as const;
export const IDLE_MS = 30_000;
export const HEARTBEAT_MS = 15_000;
/** Finished runs kept in memory (their recordings are on disk as well). */
const KEPT_RUNS = 5;
/** Run and replay ids become file names: letters, digits, dash and underscore only. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

interface LiveRun {
  id: string;
  req: CrewStartRequest;
  events: CrewEvent[];
  listeners: Set<(e: CrewEvent) => void>;
  abort: AbortController;
  /** Who played the agents (a recording says so). */
  source: CrewTrace["source"];
  /** Set once run.finished is in `events`. */
  trace: CrewTrace | null;
  idle: ReturnType<typeof setTimeout> | null;
}

class BadRequest extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (res: Response, status: number, error: string) => void res.status(status).json({ error } satisfies ApiError);

/** A clean start request from an untrusted body, or a BadRequest saying what is wrong with it. */
export function parseStartRequest(body: unknown): CrewStartRequest {
  if (!isObj(body) || !isObj(body.brief)) throw new BadRequest("Tell the crew what you want: the request needs a brief.");
  const text = typeof body.brief.text === "string" ? body.brief.text.trim() : "";
  if (text.length < BRIEF_CHARS.min) throw new BadRequest("Tell the crew what you want in a few words.");
  if (text.length > BRIEF_CHARS.max) throw new BadRequest(`The brief is too long (limit ${BRIEF_CHARS.max} characters).`);
  const budget = body.brief.budgetUsd;
  const brief: CrewBrief = {
    text,
    shop: body.brief.shop === true,
    // Removing what is in the room has to be asked for.
    keepExisting: body.brief.keepExisting !== false,
    ...(typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? { budgetUsd: Math.min(budget, 1_000_000) } : {}),
    ...(typeof body.brief.style === "string" && crewStyle(body.brief.style) ? { style: body.brief.style } : {}),
  };
  if (!isObj(body.scene)) throw new BadRequest("The request needs the room to design (scene).");
  const openings = isObj(body.scene.room) ? body.scene.room.openings : undefined;
  if (Array.isArray(openings) && openings.length > MAX_OPENINGS) throw new BadRequest(`The room has too many doors and windows for a crew run (limit ${MAX_OPENINGS}).`);
  const room = normalizeRoom(body.scene.room);
  if (!room) throw new BadRequest("The room in the request is not valid (it needs a width, depth and height).");
  if (Math.max(room.width, room.depth, room.height) > MAX_ROOM_SIDE) throw new BadRequest(`The room is too large for a crew run (limit ${MAX_ROOM_SIDE} m a side).`);
  const rawItems = body.scene.items ?? [];
  if (!Array.isArray(rawItems)) throw new BadRequest("The items in the request are not a list.");
  if (rawItems.length > MAX_ITEMS) throw new BadRequest(`The room has too many items for a crew run (limit ${MAX_ITEMS}).`);
  const items = rawItems.map(normalizeItem).filter((it): it is PlacedItem => !!it);
  const units: Units = body.units === "metric" ? "metric" : "imperial";
  return { brief, scene: { room, items }, units };
}

function isTrace(v: unknown): v is CrewTrace {
  return isObj(v) && v.version === 1 && typeof v.id === "string" && Array.isArray(v.events) && isObj(v.start) && isObj(v.brief);
}

function readTrace(file: string): CrewTrace | null {
  try {
    const trace: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isTrace(trace) ? trace : null;
  } catch {
    return null;
  }
}

function replayInfo(id: string, trace: CrewTrace): CrewReplayInfo {
  const end = [...trace.events].reverse().find((e) => e.type === "run.finished");
  const agents = new Set(trace.events.flatMap((e) => (e.type === "agent.started" ? [e.agent.id] : [])));
  const lastT = trace.events.length ? trace.events[trace.events.length - 1].t : 0;
  return {
    id,
    title: trace.title,
    brief: trace.brief.text,
    source: trace.source,
    secs: end?.type === "run.finished" ? end.secs : Math.round(lastT / 1000),
    costUsd: end?.type === "run.finished" ? end.costUsd : 0,
    agents: agents.size,
  };
}

export function crewRouter(opts: CrewRouterOptions): Router {
  const { provider } = opts;
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.log(line));
  const idleMs = opts.idleMs ?? IDLE_MS;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const replayDir = opts.replayDir ?? path.join(HERE, "replays");
  const traceDir = opts.traceDir ?? ((env.CREW_TRACE_DIR ?? "").trim() || path.resolve(HERE, "../../crew-traces"));
  const live = provider.kind === "subscription";
  // Made on the first live run: mock and api servers never need it.
  let runner = opts.runner;

  const runs = new Map<string, LiveRun>();
  let active: LiveRun | null = null;

  // ---------- bundled recordings ----------

  /**
   * Summaries by file, re-read only when a file changes (they are a few hundred KB each). Runs recorded from a
   * real crew come first, then by file name: the first one is what a server without the subscription plays.
   */
  const infoCache = new Map<string, { mtimeMs: number; info: CrewReplayInfo | null }>();
  function replays(): CrewReplayInfo[] {
    let names: string[] = [];
    try {
      names = readdirSync(replayDir).filter((n) => n.endsWith(".json") && ID.test(n.slice(0, -5))).sort();
    } catch {
      return [];
    }
    const rank = (r: CrewReplayInfo) => (r.source === "subscription" ? 0 : 1);
    return names.flatMap(readInfo).sort((x, y) => rank(x) - rank(y));
  }
  function readInfo(name: string): CrewReplayInfo[] {
    const file = path.join(replayDir, name);
    try {
      const { mtimeMs } = statSync(file);
      let hit = infoCache.get(name);
      if (!hit || hit.mtimeMs !== mtimeMs) {
        const trace = readTrace(file);
        hit = { mtimeMs, info: trace ? replayInfo(name.slice(0, -5), trace) : null };
        infoCache.set(name, hit);
      }
      return hit.info ? [hit.info] : [];
    } catch {
      return [];
    }
  }

  // ---------- live runs ----------

  const finishedStatus = (run: LiveRun): RunEndStatus | null => {
    const end = run.events[run.events.length - 1];
    return end?.type === "run.finished" ? end.status : null;
  };

  function disarmIdle(run: LiveRun): void {
    if (run.idle) clearTimeout(run.idle);
    run.idle = null;
  }

  /** Stop a run that nobody is watching: the tab was closed, and agents cost money. */
  function armIdle(run: LiveRun): void {
    disarmIdle(run);
    if (run.trace || run.listeners.size) return;
    run.idle = setTimeout(() => {
      if (run.trace || run.listeners.size) return;
      log(`[crew] ${run.id}: nobody has listened for ${Math.round(idleMs / 1000)} s, stopping`);
      run.abort.abort();
    }, idleMs);
    run.idle.unref?.();
  }

  function saveTrace(trace: CrewTrace): void {
    try {
      mkdirSync(traceDir, { recursive: true });
      writeFileSync(path.join(traceDir, `${trace.id}.json`), JSON.stringify(trace));
    } catch (err) {
      log(`[crew] ${trace.id}: could not save the recording: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Called with the run's last event, before listeners see it: by then the run is over for every route. */
  function finish(run: LiveRun): void {
    disarmIdle(run);
    if (active === run) active = null;
    run.trace = makeTrace({ id: run.id, req: run.req, events: run.events, source: run.source, recordedAt: new Date().toISOString() });
    saveTrace(run.trace);
    const done = [...runs.values()].filter((r) => r.trace);
    for (const old of done.slice(0, Math.max(0, done.length - KEPT_RUNS))) runs.delete(old.id);
  }

  function start(req: CrewStartRequest): LiveRun {
    runner ??= createSubscriptionRunner({ env, log });
    const id = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const run: LiveRun = { id, req, events: [], listeners: new Set(), abort: new AbortController(), source: runner.kind, trace: null, idle: null };
    runs.set(id, run);
    active = run;
    const stamp = eventStamper(now);
    const emit = (body: CrewEventBody) => {
      if (run.trace) return; // nothing follows run.finished
      const e = stamp(body);
      run.events.push(e);
      if (e.type === "run.finished") finish(run);
      for (const listener of [...run.listeners]) listener(e);
    };
    armIdle(run);
    const startedAt = now();
    const deps ={ runner, searchProducts: (r: Parameters<AiProvider["searchProducts"]>[0], s?: AbortSignal, onCost?: (usd: number) => void) => provider.searchProducts(r, s, onCost), now, log };
    runCrew(req, id, deps, emit, run.abort.signal)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log(`[crew] ${id}: the run broke: ${message}`);
        emit({ type: "error", message: `The crew run broke: ${message}` });
      })
      .finally(() => {
        // The orchestrator always ends with run.finished; this is for the case where it could not.
        if (!run.trace) emit({ type: "run.finished", status: "failed", summary: "The run ended unexpectedly.", costUsd: 0, secs: Math.round((now() - startedAt) / 100) / 10, itemsAdded: 0, findingsOpen: 0 });
      });
    return run;
  }

  // ---------- routes ----------

  const router = Router();

  router.get("/api/crew/status", (_req, res) => {
    res.json({ live, activeRunId: active?.id ?? null, replays: replays() } satisfies CrewStatusResponse);
  });

  router.post("/api/crew/runs", (req, res) => {
    let parsed: CrewStartRequest;
    try {
      parsed = parseStartRequest(req.body);
    } catch (err) {
      if (err instanceof BadRequest) return fail(res, 400, err.message);
      throw err;
    }
    if (!live) {
      const first = replays()[0];
      if (!first) return fail(res, 503, "A live crew needs the Claude subscription, and this server has no recorded run to show instead.");
      return void res.json({ mode: "replay", replayId: first.id } satisfies CrewStartResponse);
    }
    if (active) return fail(res, 409, "A crew is already working. Wait for it to finish, or stop it first.");
    const run = start(parsed);
    res.json({ mode: "live", runId: run.id } satisfies CrewStartResponse);
  });

  const findRun = (req: Request, res: Response): LiveRun | null => {
    const run = runs.get(String(req.params.id));
    if (!run) fail(res, 404, "No such crew run (the server may have restarted since it ran).");
    return run ?? null;
  };

  router.get("/api/crew/runs/:id/events", (req, res) => {
    const run = findRun(req, res);
    if (!run) return;
    // ?after= on our own reconnects; Last-Event-ID when the browser reconnects by itself.
    const asked = Number(typeof req.query.after === "string" ? req.query.after : req.get("last-event-id"));
    let sent = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : 0;

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    let beat: ReturnType<typeof setInterval> | null = null;
    const leave = () => {
      if (beat) clearInterval(beat);
      beat = null;
      if (run.listeners.delete(write)) armIdle(run);
    };
    const write = (e: CrewEvent) => {
      if (e.seq > sent) {
        sent = e.seq;
        res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      }
      // The stream ends with the run, also for a listener whose cursor was already past this event.
      if (e.type === "run.finished") {
        leave();
        res.end();
      }
    };

    // Joining and catching up happen in one go, so no event can fall between the buffer and the live feed.
    run.listeners.add(write);
    disarmIdle(run);
    for (const e of [...run.events]) write(e);
    if (res.writableEnded) return;
    if (run.trace) {
      // The run is over and this listener already had its last event: nothing will ever follow.
      leave();
      res.end();
      return;
    }
    beat = setInterval(() => res.write(": keep-alive\n\n"), heartbeatMs);
    beat.unref?.();
    res.on("close", leave);
  });

  router.post("/api/crew/runs/:id/cancel", (req, res) => {
    const run = findRun(req, res);
    if (!run) return;
    run.abort.abort();
    res.json({ ok: true, status: finishedStatus(run) ?? "cancelling" });
  });

  router.get("/api/crew/runs/:id/trace", (req, res) => {
    const id = String(req.params.id);
    const run = runs.get(id);
    if (run && !run.trace) return fail(res, 409, "This run is still going: its recording is ready when it ends.");
    const file = path.join(traceDir, `${id}.json`);
    const trace = run?.trace ?? (ID.test(id) && existsSync(file) ? readTrace(file) : null);
    if (!trace) return fail(res, 404, "No recording of that run.");
    res.json(trace);
  });

  router.get("/api/crew/replays", (_req, res) => {
    res.json(replays());
  });

  router.get("/api/crew/replays/:id", (req, res) => {
    const id = String(req.params.id);
    const trace = ID.test(id) ? readTrace(path.join(replayDir, `${id}.json`)) : null;
    if (!trace) return fail(res, 404, "No such recorded run.");
    res.json(trace);
  });

  return router;
}
