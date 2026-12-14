// Design crew, browser side: one run at a time, live (server-sent events) or replayed from a recording on timers.
// Both feed the same reducer (crewReducer.ts) and drive the planner the same way: the room is checkpointed once
// before the run's first scene and every later scene is set without an undo step, so the whole run is one undo.
import { create, type StoreApi, type UseBoundStore } from "zustand";
import type { CrewBrief, CrewEvent, CrewScene, CrewStartResponse, CrewStatusResponse, CrewTrace } from "../../shared/crewTypes";
import type { PlacedItem, Room } from "../../shared/types";
import { usePlanner } from "../../state/store";
import { dropDanglingSupports, normalizeItem, normalizeRoom } from "../../state/validate";
import { useVersions } from "../../state/versions";
import * as crewApi from "./crewApi";
import { applyCrewEvent, initialCrewView, isCrewWorking, type CrewRunView } from "./crewReducer";

export type ReplaySpeed = 1 | 4 | 16;
export const REPLAY_SPEEDS: readonly ReplaySpeed[] = [1, 4, 16];
/** Real time: at ×4 the whole sample is 16 s and each line of the story is on screen for about a second. */
export const DEFAULT_REPLAY_SPEED: ReplaySpeed = 1;
/** A recorded wait longer than this plays as this long (the product search takes minutes). */
export const MAX_REPLAY_GAP_MS = 4000;
/** Name of the auto version saved before a run changes the room. */
export const BEFORE_CREW_VERSION = "Before design crew";
/** Name of the auto version saved when replaying a run would discard edits made on top of its result. */
export const BEFORE_CREW_REPLAY_VERSION = "Before crew replay";
/**
 * Set in the browser's storage while a run that has changed the room is still going. The planner saves the room as
 * it changes but not the undo stack, so a page that dies mid-run reopens on a half-furnished room with no undo:
 * the mark is how the next load knows to say so.
 */
export const CREW_INTERRUPTED_KEY = "room-planner-crew-interrupted";

export interface CrewReplay {
  trace: CrewTrace;
  speed: ReplaySpeed;
  playing: boolean;
}

export interface CrewState {
  view: CrewRunView;
  /** What the server can do (live runs or only recordings); null until loadStatus() has answered. */
  status: CrewStatusResponse | null;
  replay: CrewReplay | null;
  /** (Additive) The last run's changes are still on the planner's undo stack: undoRun() will do something. */
  canUndo: boolean;
  /** (Additive) The last run's step was undone (by undoRun or the planner's own undo): the room is not the crew's. */
  undone: boolean;
  /** (Additive) The page was closed or reloaded in the middle of a run the last time: see CREW_INTERRUPTED_KEY. */
  interrupted: boolean;

  loadStatus: () => Promise<void>;
  /** Start a run on the current room. Live on a subscription server; otherwise the server names a recording to play. */
  start: (brief: CrewBrief) => Promise<void>;
  /** Stop the run or the replay; the room stays as it is now. */
  cancel: () => Promise<void>;
  /** Play a recording (a bundled replay's id, or a trace) into the room. */
  playReplay: (idOrTrace: string | CrewTrace, speed?: ReplaySpeed) => Promise<void>;
  /** Change the speed of the replay; applies to the events still to come. */
  setSpeed: (speed: ReplaySpeed) => void;
  /** Watch the last run again, from the room it started in. */
  replayLastRun: () => Promise<void>;
  /** Back to idle (stops anything running); keeps the room. */
  dismiss: () => void;
  /** Put the room back to how it was before the run: one planner undo step. */
  undoRun: () => void;
  /** The page is going away (pagehide). A replay still playing is undone, so the next load opens the user's own room. */
  leavePage: () => void;
  /** The user has read the note about an interrupted run. */
  dismissInterrupted: () => void;
}

export interface CrewTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
}

export type CrewApi = Pick<typeof crewApi, "getCrewStatus" | "startCrewRun" | "cancelCrewRun" | "getCrewReplay" | "getCrewTrace" | "subscribeCrewEvents">;

export type CrewStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface CrewStoreDeps {
  api: CrewApi;
  timers: CrewTimers;
  /** Where the interrupted-run mark is kept; null for none. Default: the browser's localStorage when there is one. */
  storage: CrewStorage | null;
}

function browserStorage(): CrewStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage switched off
  }
}

// Looked up at call time, so a test's fake timers (installed after this module loads) are the ones used.
const realTimers: CrewTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
};

/**
 * When each event of a recording plays, in recorded milliseconds from the start of the replay: the events' own
 * times, with every wait longer than MAX_REPLAY_GAP_MS shortened to it. Divide by the speed for wall time.
 */
export function replaySchedule(events: ReadonlyArray<Pick<CrewEvent, "t">>, maxGapMs = MAX_REPLAY_GAP_MS): number[] {
  let prev = 0;
  let at = 0;
  return events.map((e) => {
    const t = typeof e.t === "number" && Number.isFinite(e.t) ? e.t : prev;
    at += Math.min(Math.max(0, t - prev), maxGapMs);
    prev = Math.max(prev, t);
    return at;
  });
}

function isTrace(v: unknown): v is CrewTrace {
  const t = v as CrewTrace | null;
  return !!t && typeof t === "object" && Array.isArray(t.events) && !!t.start && Array.isArray(t.start.items) && normalizeRoom(t.start.room) !== null;
}

const message = (e: unknown, fallback: string): string => (e instanceof Error && e.message ? e.message : fallback);
const noop = () => {};

interface Design {
  room: Room;
  items: PlacedItem[];
}

/**
 * Show a scene in the planner without an undo step (the run's one checkpoint is taken before the first of these).
 * Returns what the planner now holds.
 */
function showScene(scene: CrewScene): Design {
  const p = usePlanner.getState();
  const items = dropDanglingSupports(scene.items.map(normalizeItem).filter((it): it is PlacedItem => it !== null));
  const has = (id: string | null) => (id && items.some((it) => it.id === id) ? id : null);
  const room = normalizeRoom(scene.room) ?? p.room;
  usePlanner.setState({ room, items, selectedId: has(p.selectedId), previewTargetId: has(p.previewTargetId) });
  return { room, items };
}

/** Keep the design the crew is about to replace as an auto version. Best effort: a version never blocks a run. */
function saveAutoVersion(name: string): void {
  try {
    const versions = useVersions.getState();
    // autoSnapshot only knows its own reasons (and names); the closest is "chat", renamed to say what it is.
    const v = versions.autoSnapshot("chat");
    if (v) versions.renameVersion(v.id, name);
  } catch {
    // storage trouble: the undo step still covers the run
  }
}

interface Playback {
  events: CrewEvent[];
  /** replaySchedule(events). */
  at: number[];
  next: number;
  /** Recorded-time position at `anchor` (wall clock), moving at `speed` since. */
  pos: number;
  anchor: number;
  speed: ReplaySpeed;
}

interface LiveRecording {
  runId: string;
  start: CrewScene;
  units: CrewTrace["units"];
  brief: CrewBrief;
  events: CrewEvent[];
}

export function createCrewStore(deps: Partial<CrewStoreDeps> = {}): UseBoundStore<StoreApi<CrewState>> {
  const api: CrewApi = deps.api ?? crewApi;
  const timers: CrewTimers = deps.timers ?? realTimers;
  const storage = deps.storage === undefined ? browserStorage() : deps.storage;
  /** Storage is a nicety here: it never breaks a run. */
  const stored = <T>(fn: (s: CrewStorage) => T, fallback: T): T => {
    try {
      return storage ? fn(storage) : fallback;
    } catch {
      return fallback;
    }
  };

  /** Bumped whenever the current run / replay is replaced or stopped: late callbacks of the old one do nothing. */
  let token = 0;
  let timer: unknown = null;
  let playback: Playback | null = null;
  let unsubscribe: (() => void) | null = null;
  /** The live run still going on the server (cancelled there when it is abandoned here). */
  let liveRunId: string | null = null;
  let recording: LiveRecording | null = null;
  /** What replayLastRun() plays. */
  let lastRun: { trace: CrewTrace | null; liveRunId: string | null } | null = null;
  /** The planner design just before the current run's first scene: the undo entry undoRun() goes back to. */
  let before: Design | null = null;
  /** The design the crew last put in the planner (anything else there now is the user's own edit). */
  let shown: Design | null = null;
  /** Whether the current run has taken its checkpoint yet. */
  let checkpointed = false;
  let preferredSpeed: ReplaySpeed = DEFAULT_REPLAY_SPEED;

  const useCrew = create<CrewState>()((set, get) => {
    const onUndoStack = () => {
      const b = before;
      return !!b && usePlanner.getState().past.some((s) => s.room === b.room && s.items === b.items);
    };

    /** Stop whatever is feeding events (timers, the event stream) and drop its late callbacks. */
    const stopFeed = () => {
      token++;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      playback = null;
      unsubscribe?.();
      unsubscribe = null;
      if (liveRunId) void api.cancelCrewRun(liveRunId).catch(noop); // don't leave it spending with nobody watching
      liveRunId = null;
    };

    /** The view when a run is ended from this side (cancel, a lost stream): nothing is left "working". */
    const endView = (status: "cancelled" | "error", error: string | null = null) =>
      set((s) => ({
        view: { ...s.view, status, error, lanes: s.view.lanes.map((l) => (l.status === "working" ? { ...l, status: status === "error" ? "failed" : "cancelled" } : l)) },
        replay: s.replay ? { ...s.replay, playing: false } : null,
      }));

    const fail = (error: string) => {
      stopFeed();
      // What the run itself said went wrong (an error event) beats "lost the connection".
      endView("error", get().view.error ?? error);
    };

    /** Once per run, before its first scene: auto version, then the one undo step. */
    const checkpointOnce = (version = true) => {
      if (checkpointed) return;
      checkpointed = true;
      if (version) saveAutoVersion(BEFORE_CREW_VERSION);
      const p = usePlanner.getState();
      before = { room: p.room, items: p.items };
      p.checkpoint();
      set({ canUndo: true, undone: false });
    };

    /** `before` is kept: a planner redo puts the run back, and it can then be undone again. */
    const undoToBefore = () => {
      while (onUndoStack()) usePlanner.getState().undo();
      set({ canUndo: false });
    };

    /** A new run has changed nothing yet: there is nothing of it to undo. */
    const resetRun = () => {
      checkpointed = false;
      before = null;
      set({ canUndo: false, undone: false });
      // A new run is the user moving on from the interrupted one.
      get().dismissInterrupted();
    };

    /** One event of the current run (live or replayed): the planner first, then the view. */
    const handle = (e: CrewEvent, mine: number) => {
      if (mine !== token || !e || typeof e !== "object" || !(e.seq > get().view.lastSeq)) return;
      if (e.type === "scene" && e.scene && Array.isArray(e.scene.items)) {
        const p = usePlanner.getState();
        if (checkpointed && !onUndoStack()) {
          // The planner's own undo took the run's step off the stack mid-run. Without a new one this scene would
          // overwrite the room with nothing to go back to. (No second "before" version: the first still stands.)
          checkpointed = false;
          checkpointOnce(false);
        } else if (checkpointed && shown && (p.room !== shown.room || p.items !== shown.items)) {
          // The user changed something mid-run. The crew works on its own copy of the room, so this scene does not
          // have that change: keep it as a step on the undo stack (`before` stays the room before the run).
          p.checkpoint();
        } else {
          checkpointOnce();
        }
        shown = showScene(e.scene);
      }
      const view = applyCrewEvent(get().view, e);
      // A recording of a live run says "live" in its run.started; what is on screen is a replay.
      set({ view: playback && view.mode !== "replay" ? { ...view, mode: "replay" } : view });
    };

    const position = (p: Playback) => p.pos + (timers.now() - p.anchor) * p.speed;

    /** Play every event that is due, then wait for the next one. */
    const pump = (mine: number) => {
      if (mine !== token || !playback) return;
      timer = null;
      const p = playback;
      const pos = position(p);
      while (p.next < p.events.length && p.at[p.next] <= pos) {
        handle(p.events[p.next++], mine);
        if (mine !== token) return; // a handler ended the replay
      }
      if (p.next >= p.events.length) {
        playback = null;
        if (isCrewWorking(get().view)) endView("error", "The recording ends before the run finished.");
        else set((s) => ({ replay: s.replay ? { ...s.replay, playing: false } : null }));
        return;
      }
      // Rounded up (and never 0), so the timer cannot fire just before the event is due and spin.
      timer = timers.setTimeout(() => pump(mine), Math.max(1, Math.ceil((p.at[p.next] - pos) / p.speed)));
    };

    /**
     * Start playing a trace into the room. The current feed must already be stopped. `version` false: the design
     * about to be replaced is already saved (replaying the last run from the room it started in).
     */
    const begin = (trace: CrewTrace, speed: ReplaySpeed, version = true) => {
      if (!isTrace(trace)) {
        endView("error", "That recording can't be played.");
        return;
      }
      preferredSpeed = speed;
      lastRun = { trace, liveRunId: null };
      resetRun();
      checkpointOnce(version);
      shown = showScene(trace.start);
      const events = trace.events.filter((e) => e && typeof e === "object");
      playback = { events, at: replaySchedule(events), next: 0, pos: 0, anchor: timers.now(), speed };
      set({ view: { ...initialCrewView(), status: "starting", mode: "replay", brief: trace.brief ?? null, scene: trace.start }, replay: { trace, speed, playing: true } });
      pump(token);
    };

    const onLiveEvent = (e: CrewEvent, mine: number) => {
      if (mine !== token) return;
      const fresh = e && e.seq > get().view.lastSeq;
      handle(e, mine);
      if (!fresh) return;
      recording?.events.push(e);
      if (e.type !== "run.finished") return;
      // The stream ends itself after this event; the run is over on the server too.
      const rec = recording;
      const whole = !!rec && rec.events.every((x, i) => x.seq === i + 1);
      lastRun = {
        liveRunId: rec?.runId ?? liveRunId,
        trace:
          rec && whole
            ? { version: 1, id: rec.runId, title: rec.brief.text.slice(0, 80), recordedAt: new Date(timers.now()).toISOString(), source: "subscription", units: rec.units, brief: rec.brief, start: rec.start, events: rec.events }
            : null,
      };
      unsubscribe = null;
      liveRunId = null;
      recording = null;
      void get().loadStatus();
    };

    return {
      view: initialCrewView(),
      status: null,
      replay: null,
      canUndo: false,
      undone: false,
      interrupted: stored((s) => s.getItem(CREW_INTERRUPTED_KEY) !== null, false),

      loadStatus: async () => {
        try {
          set({ status: await api.getCrewStatus() });
        } catch {
          // Keep what we knew: a blip must not flip the tab to "recordings only".
        }
      },

      start: async (brief) => {
        stopFeed();
        const mine = token;
        const p = usePlanner.getState();
        const scene: CrewScene = { room: p.room, items: p.items };
        resetRun();
        set({ view: { ...initialCrewView(), status: "starting", brief, scene }, replay: null });
        let res: CrewStartResponse;
        try {
          res = await api.startCrewRun({ brief, scene, units: p.units });
        } catch (e) {
          if (mine === token) fail(message(e, "Couldn't start the crew."));
          return;
        }
        if (mine !== token) {
          // Cancelled or replaced while the request was out: the run it started must not keep going.
          if (res.mode === "live") void api.cancelCrewRun(res.runId).catch(noop);
          return;
        }
        if (res.mode === "live") {
          liveRunId = res.runId;
          recording = { runId: res.runId, start: scene, units: p.units, brief, events: [] };
          set((s) => ({ view: { ...s.view, runId: res.runId, mode: "live" } }));
          unsubscribe = api.subscribeCrewEvents(
            res.runId,
            (e) => onLiveEvent(e, mine),
            (err) => {
              if (mine === token) fail(message(err, "Lost the connection to the crew run."));
            },
          );
          return;
        }
        set((s) => ({ view: { ...s.view, mode: "replay" } }));
        let trace: CrewTrace;
        try {
          trace = await api.getCrewReplay(res.replayId);
        } catch (e) {
          if (mine === token) fail(message(e, "Couldn't load the recorded run."));
          return;
        }
        if (mine === token) begin(trace, preferredSpeed);
      },

      cancel: async () => {
        if (!isCrewWorking(get().view)) return;
        const id = liveRunId;
        if (id) {
          // The server ends the run; its lanes and run.finished (cancelled) arrive on the stream.
          const mine = token;
          try {
            await api.cancelCrewRun(id);
          } catch {
            if (mine !== token || !isCrewWorking(get().view)) return;
            liveRunId = null; // unreachable or already gone: stop watching it
            stopFeed();
            endView("cancelled");
          }
          return;
        }
        stopFeed();
        endView("cancelled");
      },

      playReplay: async (idOrTrace, speed) => {
        stopFeed();
        const mine = token;
        const at = speed && REPLAY_SPEEDS.includes(speed) ? speed : preferredSpeed;
        if (typeof idOrTrace !== "string") {
          begin(idOrTrace, at);
          return;
        }
        resetRun();
        set({ view: { ...initialCrewView(), status: "starting", mode: "replay" }, replay: null });
        let trace: CrewTrace;
        try {
          trace = await api.getCrewReplay(idOrTrace);
        } catch (e) {
          if (mine === token) fail(message(e, "Couldn't load the recorded run."));
          return;
        }
        if (mine === token) begin(trace, at);
      },

      setSpeed: (speed) => {
        if (!REPLAY_SPEEDS.includes(speed)) return;
        preferredSpeed = speed;
        const r = get().replay;
        if (!r || r.speed === speed) return;
        set({ replay: { ...r, speed } });
        const p = playback;
        if (!p) return;
        // Re-anchor at where the replay is now, then wait for the next event at the new speed.
        p.pos = position(p);
        p.anchor = timers.now();
        p.speed = speed;
        if (timer !== null) timers.clearTimeout(timer);
        pump(token);
      },

      replayLastRun: async () => {
        const last = lastRun;
        if (!last) return;
        stopFeed();
        const mine = token;
        let trace = last.trace;
        if (last.liveRunId) {
          // The server's recording is the reference; the events this page saw are the fallback.
          try {
            const served = await api.getCrewTrace(last.liveRunId);
            if (isTrace(served)) trace = served;
          } catch {
            // keep the local one
          }
          if (mine !== token) return;
        }
        if (!trace) {
          fail("The recording of that run isn't available any more.");
          return;
        }
        // Back to the room the run started from first, so run + replay stay one undo step. That discards what the
        // user changed on top of the run's result (the replay's checkpoint clears redo): keep it as a version.
        const p = usePlanner.getState();
        const undoing = onUndoStack();
        if (undoing && shown && (p.room !== shown.room || p.items !== shown.items)) saveAutoVersion(BEFORE_CREW_REPLAY_VERSION);
        undoToBefore();
        // (begin() also makes this trace the last run, so replaying again does not ask the server.)
        // Back at the run's own starting design, its "before" version is already there: not a second one.
        begin(trace, get().replay?.speed ?? preferredSpeed, !undoing);
      },

      dismiss: () => {
        stopFeed();
        set({ view: initialCrewView(), replay: null });
      },

      undoRun: () => {
        // Nothing may set another scene after the undo.
        const busy = isCrewWorking(get().view) || !!playback;
        // Also a recording that is still loading: it must not start playing over the room the undo brought back.
        stopFeed();
        if (busy) endView("cancelled");
        undoToBefore();
      },

      leavePage: () => {
        // A replay costs nothing to watch again; its half-built room with no undo would cost the user theirs.
        // (A live run's work is kept: the mark set while it works tells the next load what happened.)
        if (playback) get().undoRun();
      },

      dismissInterrupted: () => {
        if (!get().interrupted) return;
        stored((s) => s.removeItem(CREW_INTERRUPTED_KEY), undefined);
        set({ interrupted: false });
      },
    };
  });

  // The planner's own undo / redo can take the run's step off the stack (or put it back): keep canUndo true to it.
  usePlanner.subscribe((s, prev) => {
    if (s.past === prev.past || !before) return;
    const can = s.past.some((x) => x.room === before!.room && x.items === before!.items);
    // Gone from a stack that got shorter: undone. (A stack that is full drops its oldest step without undoing it.)
    if (can !== useCrew.getState().canUndo) useCrew.setState({ canUndo: can, undone: !can && s.past.length < prev.past.length });
  });

  // The interrupted-run mark: there for as long as a run that has changed the room is still working.
  let marked = false;
  useCrew.subscribe((s) => {
    const at = s.canUndo && isCrewWorking(s.view);
    if (at === marked) return;
    marked = at;
    stored((st) => (at ? st.setItem(CREW_INTERRUPTED_KEY, "1") : st.removeItem(CREW_INTERRUPTED_KEY)), undefined);
  });

  return useCrew;
}

export const useCrew = createCrewStore();
/** Same store under the longer name. */
export const useCrewStore = useCrew;

declare global {
  interface Window {
    /** Dev only: lets a browser test play a hand-made trace without the server. */
    __crewDebug?: { playTrace: (trace: CrewTrace, speed?: ReplaySpeed) => Promise<void> };
  }
}

// (pagehide, not beforeunload: it also fires when a phone puts the tab away for good.)
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => useCrew.getState().leavePage());
}

if (import.meta.env.DEV && typeof window !== "undefined") {
  window.__crewDebug = { playTrace: (trace, speed) => useCrew.getState().playReplay(trace, speed) };
}
