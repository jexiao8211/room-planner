// Design crew: the view of a run, built from its event stream (see CREW-SPEC.md). Pure: no React, no stores, no
// clock. A live run and a replay go through the same function, so what the dock shows is the same either way.
import type {
  AgentEndStatus,
  CrewAgentInfo,
  CrewBrief,
  CrewChip,
  CrewEvent,
  CrewFinding,
  CrewMode,
  CrewPhase,
  CrewPiece,
  CrewPlan,
  CrewScene,
  CrewZone,
  RunEndStatus,
} from "../../shared/crewTypes";

export interface LaneEntry {
  seq: number;
  t: number;
  kind: "text" | "tool" | "note-out" | "note-in" | "conflict" | "status";
  text: string;
  chips?: CrewChip[];
  /** For notes: the other agent's lane name. */
  peer?: string;
  /** For tool calls: the tool's name ("try_layout"), when the event had one. */
  tool?: string;
}

/** A floor plan the lead tried, with what the code checks said about it (no problems = clean). */
export interface CrewDraft {
  agentId: string;
  attempt: number;
  zones: CrewZone[];
  pieces: CrewPiece[];
  problems: string[];
}

export interface Lane {
  agent: CrewAgentInfo;
  status: "working" | AgentEndStatus;
  /** How many times this agent has started (2+ = it came back: to fix something, or the lead to revise its floor plan). */
  stints: number;
  feed: LaneEntry[];
  /** Summed over the lane's finished stints. */
  costUsd: number;
  secs: number;
  turns: number;
  toolCalls: number;
  /** t of the current stint's start. */
  startedAt: number;
}

export interface CrewRunView {
  runId: string | null;
  mode: CrewMode | null;
  brief: CrewBrief | null;
  status: "idle" | "starting" | "running" | RunEndStatus | "error";
  phase: CrewPhase | null;
  round: number;
  plan: CrewPlan | null;
  /** The floor plan the lead is trying right now: the latest one, until the plan arrives. */
  draft: CrewDraft | null;
  /** The floor plans the lead tried, oldest first: the plan that arrives is matched to the try it came from. */
  tried: CrewDraft[];
  /**
   * How many floor plans the lead tried, and how many problems the last of them still had (0 = clean). Once the plan
   * is in: the number and the problems of the try it was, when it is one of them (the lead may keep an earlier one).
   */
  planTries: number;
  planProblems: number;
  /** In order of first appearance. */
  lanes: Lane[];
  checks: Array<{ round: number; findings: CrewFinding[]; passed: string[] }>;
  /** Latest snapshot. */
  scene: CrewScene | null;
  /** Items just touched (oldest first, one per item). */
  flashes: Array<{ itemId: string; color: string; t: number }>;
  /** Ids of the items the shopper put in the room (the real products of this run). */
  shopped: string[];
  /** Finished agents' cost so far; the run's total once it has finished. */
  costUsd: number;
  /** t of the last event. */
  t: number;
  finish: Extract<CrewEvent, { type: "run.finished" }> | null;
  error: string | null;
  lastSeq: number;
}

/** Flashes kept (the overlay fades them out long before this many pile up). */
export const MAX_FLASHES = 40;
/** Feed entries kept per lane: a chatty agent must not grow the view without bound. */
export const MAX_FEED = 200;
/** Tries of the floor plan kept: a lead that never stops trying must not grow the view without bound. */
export const MAX_TRIED = 20;
/** Flash color for a scene change with no known agent behind it. */
export const NEUTRAL_FLASH = "#8a8f98";

export function initialCrewView(): CrewRunView {
  return {
    runId: null,
    mode: null,
    brief: null,
    status: "idle",
    phase: null,
    round: 0,
    plan: null,
    draft: null,
    tried: [],
    planTries: 0,
    planProblems: 0,
    lanes: [],
    checks: [],
    scene: null,
    flashes: [],
    shopped: [],
    costUsd: 0,
    t: 0,
    finish: null,
    error: null,
    lastSeq: 0,
  };
}

/** True while agents may still be working (the dock shows, the tab's dot is on). */
export function isCrewWorking(view: Pick<CrewRunView, "status">): boolean {
  return view.status === "starting" || view.status === "running";
}

/**
 * The draft to draw: the floor plan the lead is trying, while the run is working. (A run that stopped in the middle
 * of planning leaves its last try in the view; that is not a plan to show.)
 */
export function shownDraft(view: Pick<CrewRunView, "status" | "draft">): CrewDraft | null {
  return isCrewWorking(view) ? view.draft : null;
}

/** The floor plan to draw: the draft the lead is trying while there is one, otherwise the plan. */
export function shownFloorPlan(view: Pick<CrewRunView, "status" | "draft" | "plan">): CrewDraft | CrewPlan | null {
  return shownDraft(view) ?? view.plan;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): number => (isNum(v) ? v : 0);

function entry(e: CrewEvent, kind: LaneEntry["kind"], text: string, extra?: Pick<LaneEntry, "chips" | "peer" | "tool">): LaneEntry {
  return { seq: e.seq, t: e.t, kind, text, ...extra };
}

/** The lanes with `change` applied to the lane of `agentId`; the same array when there is no such lane. */
function withLane(lanes: Lane[], agentId: string, change: (lane: Lane) => Lane): Lane[] {
  const i = lanes.findIndex((l) => l.agent.id === agentId);
  if (i < 0) return lanes;
  const next = [...lanes];
  next[i] = change(lanes[i]);
  return next;
}

function push(lane: Lane, item: LaneEntry): Lane {
  return { ...lane, feed: [...lane.feed, item].slice(-MAX_FEED) };
}

const laneName = (lanes: Lane[], agentId: string): string => lanes.find((l) => l.agent.id === agentId)?.agent.name ?? agentId;

/** Whether two floor plans put the same pieces in the same places, facing the same way. */
function samePieces(a: readonly CrewPiece[], b: readonly CrewPiece[]): boolean {
  const same = (p: CrewPiece, q: CrewPiece) => !!p && !!q && p.name === q.name && p.x === q.x && p.z === q.z && p.w === q.w && p.d === q.d && p.rotationDeg === q.rotationDeg;
  return a.length === b.length && a.every((p, i) => same(p, b[i]));
}

/** How a lane that never reported back ends when the run does (no spinner on a finished run). */
const LEFT_WORKING: Record<RunEndStatus, AgentEndStatus> = { done: "done", failed: "failed", cancelled: "cancelled", budget: "budget" };

/**
 * The view after one event. Total: an event that is malformed, of an unknown type, or not newer than the last one
 * applied (seq <= lastSeq: a duplicate after a reconnect) returns the same view object. Events about an agent that
 * never started are counted (seq, t) but change no lane.
 */
export function applyCrewEvent(state: CrewRunView, e: CrewEvent): CrewRunView {
  if (!e || typeof e !== "object" || !isNum(e.seq) || e.seq <= state.lastSeq) return state;
  const seen = { t: isNum(e.t) ? e.t : state.t, lastSeq: e.seq };
  const ev: CrewEvent = isNum(e.t) ? e : { ...e, t: seen.t };

  switch (ev.type) {
    case "run.started":
      // A run starts from a clean view; the scene the store seeded (the room as the run began) stays.
      return { ...initialCrewView(), scene: state.scene, runId: isStr(ev.runId) ? ev.runId : null, mode: ev.mode ?? null, brief: ev.brief ?? null, status: "running", ...seen };

    case "phase":
      return { ...state, phase: ev.phase, round: isNum(ev.round) ? ev.round : state.round, ...seen };

    case "plan": {
      if (!ev.plan || typeof ev.plan !== "object") return state;
      // The plan is not always the last try: the lead keeps its first floor plan when the one it redrew for the
      // consultant checks out worse. What is said about the tries is then said about the try the plan was.
      const pieces = ev.plan.pieces;
      const from = Array.isArray(pieces) ? [...state.tried].reverse().find((d) => samePieces(d.pieces, pieces)) : undefined;
      // Also when the lead changes the floor plan later in the run: the latest plan is the plan. The tries that
      // led to it are over, so the draft goes; how they went stays.
      return { ...state, plan: ev.plan, draft: null, ...(from ? { planTries: from.attempt, planProblems: from.problems.length } : {}), ...seen };
    }

    case "plan.draft": {
      if (!Array.isArray(ev.zones) || !Array.isArray(ev.pieces) || !Array.isArray(ev.problems)) return state;
      const planTries = state.planTries + 1;
      const draft: CrewDraft = { agentId: ev.agentId, attempt: isNum(ev.attempt) ? ev.attempt : planTries, zones: ev.zones, pieces: ev.pieces, problems: ev.problems.filter(isStr) };
      return { ...state, draft, tried: [...state.tried, draft].slice(-MAX_TRIED), planTries, planProblems: draft.problems.length, ...seen };
    }

    case "agent.started": {
      const agent = ev.agent;
      if (!agent || !isStr(agent.id)) return state;
      const line = entry(ev, "status", agent.task || "Started");
      const known = state.lanes.some((l) => l.agent.id === agent.id);
      const lanes = known
        ? // The same agent again (a fix round, or the lead revising its floor plan): a new stint in its lane, keeping its feed and totals.
          withLane(state.lanes, agent.id, (l) => push({ ...l, agent, status: "working", stints: l.stints + 1, startedAt: ev.t }, line))
        : [...state.lanes, { agent, status: "working" as const, stints: 1, feed: [line], costUsd: 0, secs: 0, turns: 0, toolCalls: 0, startedAt: ev.t }];
      return { ...state, lanes, ...seen };
    }

    case "agent.text":
      if (!isStr(ev.text) || !ev.text) return state;
      return { ...state, lanes: withLane(state.lanes, ev.agentId, (l) => push(l, entry(ev, "text", ev.text))), ...seen };

    case "agent.tool": {
      const extra = { ...(Array.isArray(ev.chips) && ev.chips.length ? { chips: ev.chips } : {}), ...(isStr(ev.tool) && ev.tool ? { tool: ev.tool } : {}) };
      return { ...state, lanes: withLane(state.lanes, ev.agentId, (l) => push(l, entry(ev, "tool", ev.summary || ev.tool || "Tool call", extra))), ...seen };
    }

    case "agent.note": {
      if (!isStr(ev.text)) return state;
      const to = laneName(state.lanes, ev.toAgentId);
      const from = laneName(state.lanes, ev.agentId);
      // Both ends see it: "→ Sleep zone" in the sender's lane, "← Stylist" in the recipient's (when it has started).
      let lanes = withLane(state.lanes, ev.agentId, (l) => push(l, entry(ev, "note-out", ev.text, { peer: to })));
      if (ev.toAgentId !== ev.agentId) lanes = withLane(lanes, ev.toAgentId, (l) => push(l, entry(ev, "note-in", ev.text, { peer: from })));
      return { ...state, lanes, ...seen };
    }

    case "conflict":
      return { ...state, lanes: withLane(state.lanes, ev.agentId, (l) => push(l, entry(ev, "conflict", ev.message || "Refused"))), ...seen };

    case "scene": {
      const scene = ev.scene;
      if (!scene || typeof scene !== "object" || !scene.room || !Array.isArray(scene.items)) return state;
      const by = state.lanes.find((l) => l.agent.id === ev.agentId)?.agent;
      const color = by?.color ?? NEUTRAL_FLASH;
      const touched = [...new Set((Array.isArray(ev.touched) ? ev.touched : []).filter(isStr))];
      // An item touched again flashes once, in the color of whoever touched it last.
      const flashes = touched.length
        ? [...state.flashes.filter((f) => !touched.includes(f.itemId)), ...touched.map((itemId) => ({ itemId, color, t: ev.t }))].slice(-MAX_FLASHES)
        : state.flashes;
      const shopped = by?.role === "shopper" && touched.length ? [...new Set([...state.shopped, ...touched])] : state.shopped;
      return { ...state, scene, flashes, shopped, ...seen };
    }

    case "check": {
      const check = { round: num(ev.round), findings: Array.isArray(ev.findings) ? ev.findings : [], passed: Array.isArray(ev.passed) ? ev.passed : [] };
      return { ...state, checks: [...state.checks, check], ...seen };
    }

    case "agent.finished": {
      if (!state.lanes.some((l) => l.agent.id === ev.agentId)) return { ...state, ...seen };
      const lanes = withLane(state.lanes, ev.agentId, (l) => {
        const done: Lane = {
          ...l,
          status: ev.status,
          costUsd: l.costUsd + num(ev.costUsd),
          secs: l.secs + num(ev.secs),
          turns: l.turns + num(ev.turns),
          toolCalls: l.toolCalls + num(ev.toolCalls),
        };
        return ev.summary ? push(done, entry(ev, "status", ev.summary)) : done;
      });
      return { ...state, lanes, costUsd: state.costUsd + num(ev.costUsd), ...seen };
    }

    case "run.finished": {
      const left = LEFT_WORKING[ev.status] ?? "cancelled";
      const lanes = state.lanes.some((l) => l.status === "working") ? state.lanes.map((l) => (l.status === "working" ? { ...l, status: left } : l)) : state.lanes;
      // The run's own total is the truth (it also counts agents whose lanes never reported a cost).
      return { ...state, lanes, status: ev.status, finish: ev, costUsd: isNum(ev.costUsd) ? ev.costUsd : state.costUsd, ...seen };
    }

    case "error": {
      const ended = state.finish !== null;
      return { ...state, error: isStr(ev.message) && ev.message ? ev.message : "The crew run failed.", status: ended ? state.status : "error", ...seen };
    }

    default:
      return state;
  }
}

/** A view from a whole list of events (a finished trace shown at once, tests). */
export function reduceCrewEvents(events: readonly CrewEvent[], from: CrewRunView = initialCrewView()): CrewRunView {
  return events.reduce(applyCrewEvent, from);
}
