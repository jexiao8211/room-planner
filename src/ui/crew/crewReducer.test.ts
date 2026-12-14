import { describe, expect, it } from "vitest";
import type { CrewAgentInfo, CrewEvent, CrewEventBody, CrewPiece, CrewPlan, CrewScene } from "../../shared/crewTypes";
import type { PlacedItem } from "../../shared/types";
import { defaultRoom, fullPart } from "../../lib/presets";
import { MAX_FEED, MAX_FLASHES, MAX_TRIED, NEUTRAL_FLASH, applyCrewEvent, initialCrewView, isCrewWorking, reduceCrewEvents, shownDraft, shownFloorPlan, type CrewRunView } from "./crewReducer";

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
const scene = (...items: PlacedItem[]): CrewScene => ({ room: defaultRoom(), items });

/** Number bodies 1.. and give each a time (the given one, or 100 ms after the last). */
function seq(bodies: Array<CrewEventBody & { t?: number }>): CrewEvent[] {
  let t = 0;
  return bodies.map((b, i) => {
    t = b.t ?? t + 100;
    return { ...b, seq: i + 1, t } as CrewEvent;
  });
}

const lead: CrewAgentInfo = { id: "lead", role: "lead", name: "Lead designer", color: "#5b5bd6", task: "Plan the room" };
const sleep: CrewAgentInfo = { id: "designer-1", role: "designer", name: "Sleep zone", color: "#2f9e6b", zoneId: "z1", task: "Furnish the sleep zone" };
const work: CrewAgentInfo = { id: "designer-2", role: "designer", name: "Work zone", color: "#d9822b", zoneId: "z2", task: "Furnish the work zone" };
const stylist: CrewAgentInfo = { id: "stylist", role: "stylist", name: "Stylist", color: "#c2459b", task: "Dress the room" };
const inspector: CrewAgentInfo = { id: "inspector", role: "inspector", name: "Inspector", color: "#5f6672", task: "Check the layout" };

const plan: CrewPlan = {
  concept: "A calm guest room with a compact desk.",
  palette: [
    { name: "Oat", hex: "#e8dcc8" },
    { name: "Walnut", hex: "#6b4a32" },
    { name: "Sage", hex: "#9caf88" },
  ],
  zones: [
    { id: "z1", name: "Sleep zone", rect: { x1: 0, z1: 0, x2: 2, z2: 4 }, purpose: "Guest bed" },
    { id: "z2", name: "Work zone", rect: { x1: 2, z1: 0, x2: 4, z2: 4 }, purpose: "Desk" },
  ],
  tasks: [
    { id: "t1", role: "designer", zoneId: "z1", title: "Sleep", goal: "A bed", mustHave: ["bed"] },
    { id: "t2", role: "designer", zoneId: "z2", title: "Work", goal: "A desk", mustHave: ["desk"] },
    { id: "t3", role: "stylist", title: "Style", goal: "Warm", mustHave: [] },
  ],
};

const finished = (agentId: string, costUsd: number, secs: number, summary = "Done."): CrewEventBody => ({
  type: "agent.finished",
  agentId,
  status: "done",
  summary,
  costUsd,
  secs,
  turns: 3,
  toolCalls: 2,
});

const overlap = { id: "overlap:bed,desk", kind: "overlap" as const, severity: "error" as const, message: "The desk overlaps the bed by 12 cm", itemIds: ["bed", "desk"], ownerAgentId: "designer-2" };

/** A whole run: plan, two designers in parallel, a note, a conflict, the stylist, one fix round, done. */
const RUN = seq([
  { type: "run.started", runId: "run-1", mode: "live", brief: { text: "guest room with a desk", shop: false, keepExisting: true }, budgetCapUsd: 3, t: 0 },
  { type: "phase", phase: "plan" },
  { type: "agent.started", agent: lead },
  { type: "agent.text", agentId: "lead", text: "Two zones: sleep by the window, work by the door." },
  { type: "plan", plan },
  finished("lead", 0.12, 8, "Planned 2 zones."),
  { type: "phase", phase: "build", t: 9000 },
  { type: "agent.started", agent: sleep },
  { type: "agent.started", agent: work },
  { type: "agent.tool", agentId: "designer-1", tool: "get_scene", summary: "Looked at the room" },
  { type: "agent.tool", agentId: "designer-1", tool: "apply_actions", summary: "Applied 1 change", chips: [{ status: "ok", label: "Added Bed", swatch: "#e8dcc8" }] },
  { type: "scene", agentId: "designer-1", scene: scene(item("bed", "Bed")), touched: ["bed"] },
  { type: "agent.tool", agentId: "designer-2", tool: "apply_actions", summary: "Applied 1 change", chips: [{ status: "adjusted", label: "Added Desk", note: "moved to a free spot" }] },
  { type: "scene", agentId: "designer-2", scene: scene(item("bed", "Bed"), item("desk", "Desk", 3)), touched: ["desk"] },
  { type: "conflict", agentId: "designer-2", message: "That is Sleep zone's item: send it a note", itemIds: ["bed"] },
  { type: "agent.note", agentId: "designer-2", toAgentId: "designer-1", text: "Can the bed move 20 cm north?" },
  finished("designer-1", 0.2, 30),
  finished("designer-2", 0.25, 34),
  { type: "phase", phase: "style", t: 45000 },
  { type: "agent.started", agent: stylist },
  { type: "scene", agentId: "stylist", scene: scene(item("bed", "Bed"), item("desk", "Desk", 3), item("rug", "Rug", 2)), touched: ["rug", "bed"] },
  finished("stylist", 0.18, 20),
  { type: "phase", phase: "inspect", round: 1, t: 66000 },
  { type: "check", round: 1, findings: [overlap], passed: ["Doors clear", "Everything reachable"] },
  { type: "agent.started", agent: inspector },
  finished("inspector", 0.1, 9, "1 issue to fix."),
  { type: "phase", phase: "fix", round: 1 },
  { type: "agent.started", agent: { ...work, task: "Fix 1 issue" } },
  { type: "scene", agentId: "designer-2", scene: scene(item("bed", "Bed"), item("desk", "Desk", 3.2), item("rug", "Rug", 2)), touched: ["desk"] },
  finished("designer-2", 0.07, 11, "Moved the desk."),
  { type: "phase", phase: "inspect", round: 2 },
  { type: "check", round: 2, findings: [], passed: ["No overlaps", "Doors clear", "Everything reachable"] },
  { type: "phase", phase: "done" },
  { type: "run.finished", status: "done", summary: "A calm guest room.", costUsd: 0.92, secs: 96, itemsAdded: 3, findingsOpen: 0, t: 96000 },
]);

const lane = (v: CrewRunView, id: string) => v.lanes.find((l) => l.agent.id === id)!;

describe("applyCrewEvent: a whole run", () => {
  const v = reduceCrewEvents(RUN);

  it("ends finished, with the run's own totals", () => {
    expect(v.status).toBe("done");
    expect(v.runId).toBe("run-1");
    expect(v.mode).toBe("live");
    expect(v.brief?.text).toBe("guest room with a desk");
    expect(v.phase).toBe("done");
    expect(v.round).toBe(2);
    expect(v.plan).toBe(plan);
    expect(v.finish).toMatchObject({ type: "run.finished", itemsAdded: 3, secs: 96 });
    expect(v.costUsd).toBe(0.92);
    expect(v.t).toBe(96000);
    expect(v.lastSeq).toBe(RUN.length);
    expect(v.error).toBeNull();
    expect(isCrewWorking(v)).toBe(false);
  });

  it("has one lane per agent, in order of first appearance", () => {
    expect(v.lanes.map((l) => l.agent.id)).toEqual(["lead", "designer-1", "designer-2", "stylist", "inspector"]);
    expect(v.lanes.every((l) => l.status === "done")).toBe(true);
  });

  it("opens a second stint in the same lane and sums its numbers", () => {
    const l = lane(v, "designer-2");
    expect(l.stints).toBe(2);
    expect(l.agent.task).toBe("Fix 1 issue");
    expect(l.costUsd).toBeCloseTo(0.32);
    expect(l.secs).toBe(45);
    expect(l.turns).toBe(6);
    expect(l.toolCalls).toBe(4);
    // The fix stint started at its own agent.started, not at the first one.
    expect(l.startedAt).toBe(RUN.find((e) => e.type === "agent.started" && e.agent.task === "Fix 1 issue")!.t);
    expect(lane(v, "designer-1").stints).toBe(1);
  });

  it("writes each lane's feed in order", () => {
    expect(lane(v, "designer-2").feed.map((f) => [f.kind, f.text])).toEqual([
      ["status", "Furnish the work zone"],
      ["tool", "Applied 1 change"],
      ["conflict", "That is Sleep zone's item: send it a note"],
      ["note-out", "Can the bed move 20 cm north?"],
      ["status", "Done."],
      ["status", "Fix 1 issue"],
      ["status", "Moved the desk."],
    ]);
    const tool = lane(v, "designer-2").feed[1];
    expect(tool.chips).toEqual([{ status: "adjusted", label: "Added Desk", note: "moved to a free spot" }]);
    expect(lane(v, "designer-1").feed[1]).toMatchObject({ kind: "tool", text: "Looked at the room" });
    expect(lane(v, "designer-1").feed[1].chips).toBeUndefined();
    expect(lane(v, "lead").feed[1]).toMatchObject({ kind: "text", text: "Two zones: sleep by the window, work by the door." });
    for (const l of v.lanes) expect(l.feed.map((f) => f.seq)).toEqual([...l.feed.map((f) => f.seq)].sort((a, b) => a - b));
  });

  it("shows a note at both ends with the other lane's name", () => {
    expect(lane(v, "designer-2").feed.find((f) => f.kind === "note-out")).toMatchObject({ peer: "Sleep zone" });
    expect(lane(v, "designer-1").feed.find((f) => f.kind === "note-in")).toMatchObject({ peer: "Work zone", text: "Can the bed move 20 cm north?" });
  });

  it("keeps the checks per round and the latest scene", () => {
    expect(v.checks.map((c) => [c.round, c.findings.length, c.passed.length])).toEqual([
      [1, 1, 2],
      [2, 0, 3],
    ]);
    expect(v.scene?.items.map((i) => i.id)).toEqual(["bed", "desk", "rug"]);
    expect(v.scene?.items[1].position.x).toBe(3.2);
  });

  it("remembers which items the shopper put in the room, and only those", () => {
    const shopper: CrewAgentInfo = { id: "shopper", role: "shopper", name: "Shopper", color: "#8a6d1f", task: "Find a real desk" };
    const v = reduceCrewEvents(
      seq([
        { type: "run.started", runId: "r", mode: "live", brief: { text: "x", shop: true, keepExisting: true }, budgetCapUsd: 6 },
        { type: "agent.started", agent: sleep },
        { type: "agent.started", agent: shopper },
        { type: "scene", agentId: "designer-1", scene: scene(item("bed", "Bed")), touched: ["bed"] },
        { type: "scene", agentId: "shopper", scene: scene(item("bed", "Bed"), item("desk2", "Oak desk", 3)), touched: ["desk2"] },
        { type: "scene", agentId: "shopper", scene: scene(item("bed", "Bed"), item("desk2", "Oak desk", 3)), touched: ["desk2"] },
      ]),
    );
    expect(v.shopped).toEqual(["desk2"]);
  });

  it("flashes touched items in the color of the agent that touched them last", () => {
    // bed: designer-1, then the stylist. desk: designer-2 twice (the fix). One flash per item, oldest first.
    expect(v.flashes.map((f) => [f.itemId, f.color])).toEqual([
      ["rug", stylist.color],
      ["bed", stylist.color],
      ["desk", work.color],
    ]);
    expect(v.flashes[2].t).toBe(RUN.filter((e) => e.type === "scene").at(-1)!.t);
  });

  it("adds up finished agents' cost while the run is going", () => {
    const beforeEnd = reduceCrewEvents(RUN.slice(0, -1));
    expect(beforeEnd.status).toBe("running");
    expect(isCrewWorking(beforeEnd)).toBe(true);
    expect(beforeEnd.costUsd).toBeCloseTo(0.12 + 0.2 + 0.25 + 0.18 + 0.1 + 0.07);
    const mid = reduceCrewEvents(RUN.slice(0, 9));
    expect(mid.phase).toBe("build");
    expect(mid.lanes.map((l) => l.status)).toEqual(["done", "working", "working"]);
    expect(mid.costUsd).toBeCloseTo(0.12);
  });

  it("never changes the view it is given", () => {
    const start = initialCrewView();
    const frozen = JSON.stringify(start);
    let cur = start;
    for (const e of RUN) {
      const snapshot = JSON.stringify(cur);
      const next = applyCrewEvent(cur, e);
      expect(JSON.stringify(cur)).toBe(snapshot);
      cur = next;
    }
    expect(JSON.stringify(start)).toBe(frozen);
  });
});

describe("applyCrewEvent: edge cases", () => {
  const running = reduceCrewEvents(RUN.slice(0, 9)); // through both designers starting

  it("ignores events that are not newer than the last one", () => {
    expect(applyCrewEvent(running, RUN[3])).toBe(running);
    expect(applyCrewEvent(running, RUN[8])).toBe(running);
    expect(applyCrewEvent(running, { ...RUN[9], seq: 0 })).toBe(running);
    // Replaying the whole stream on top of itself (a reconnect from 0) changes nothing.
    expect(reduceCrewEvents(RUN, reduceCrewEvents(RUN))).toEqual(reduceCrewEvents(RUN));
  });

  it("ignores unknown and malformed events", () => {
    expect(applyCrewEvent(running, { type: "agent.dance", seq: 10, t: 1 } as unknown as CrewEvent)).toBe(running);
    expect(applyCrewEvent(running, null as unknown as CrewEvent)).toBe(running);
    expect(applyCrewEvent(running, { type: "phase", phase: "style" } as unknown as CrewEvent)).toBe(running);
    expect(applyCrewEvent(running, { type: "phase", phase: "style", seq: "11", t: 5 } as unknown as CrewEvent)).toBe(running);
    expect(applyCrewEvent(running, { type: "agent.started", seq: 10, t: 5 } as unknown as CrewEvent)).toBe(running);
    expect(applyCrewEvent(running, { type: "scene", seq: 10, t: 5, touched: ["x"] } as unknown as CrewEvent)).toBe(running);
    expect(applyCrewEvent(running, { type: "plan", seq: 10, t: 5 } as unknown as CrewEvent)).toBe(running);
  });

  it("accepts a gap in seq (the stream resumes from what it has)", () => {
    const v = applyCrewEvent(running, { type: "phase", phase: "style", seq: 50, t: 20000 });
    expect(v.phase).toBe("style");
    expect(v.lastSeq).toBe(50);
  });

  it("counts an event about an agent that never started, without inventing a lane", () => {
    let v = applyCrewEvent(running, { type: "agent.text", agentId: "ghost", text: "boo", seq: 10, t: 9500 });
    v = applyCrewEvent(v, { type: "agent.tool", agentId: "ghost", tool: "get_scene", summary: "Looked", seq: 11, t: 9600 });
    v = applyCrewEvent(v, { ...finished("ghost", 5, 5), seq: 12, t: 9700 } as CrewEvent);
    expect(v.lanes).toBe(running.lanes);
    expect(v.costUsd).toBe(running.costUsd);
    expect(v.lastSeq).toBe(12);
    expect(v.t).toBe(9700);
  });

  it("delivers a note to a lane that exists and names an unknown peer by its id", () => {
    const v = applyCrewEvent(running, { type: "agent.note", agentId: "designer-1", toAgentId: "stylist", text: "Rug under the bed?", seq: 10, t: 9500 });
    expect(lane(v, "designer-1").feed.at(-1)).toMatchObject({ kind: "note-out", peer: "stylist" });
    expect(v.lanes.some((l) => l.agent.id === "stylist")).toBe(false);
  });

  it("uses a neutral color for a scene change nobody is named for", () => {
    const v = applyCrewEvent(running, { type: "scene", scene: scene(item("a", "A")), touched: ["a", "a"], seq: 10, t: 9500 });
    expect(v.flashes).toEqual([{ itemId: "a", color: NEUTRAL_FLASH, t: 9500 }]);
    // No touched ids: the scene updates, the flashes stay the same array.
    const w = applyCrewEvent(v, { type: "scene", agentId: "designer-1", scene: scene(), touched: [], seq: 11, t: 9600 });
    expect(w.scene?.items).toEqual([]);
    expect(w.flashes).toBe(v.flashes);
  });

  it("keeps only the last 40 flashes", () => {
    const ids = Array.from({ length: 55 }, (_, i) => `it-${i}`);
    let v = applyCrewEvent(running, { type: "scene", agentId: "designer-1", scene: scene(), touched: ids.slice(0, 30), seq: 10, t: 9500 });
    v = applyCrewEvent(v, { type: "scene", agentId: "designer-2", scene: scene(), touched: ids.slice(30), seq: 11, t: 9600 });
    expect(v.flashes).toHaveLength(MAX_FLASHES);
    expect(MAX_FLASHES).toBe(40);
    expect(v.flashes[0]).toEqual({ itemId: "it-15", color: sleep.color, t: 9500 });
    expect(v.flashes.at(-1)).toEqual({ itemId: "it-54", color: work.color, t: 9600 });
  });

  it("caps a lane's feed", () => {
    let v = running;
    for (let i = 0; i < MAX_FEED + 25; i++) v = applyCrewEvent(v, { type: "agent.text", agentId: "designer-1", text: `line ${i}`, seq: 10 + i, t: 9500 + i });
    const feed = lane(v, "designer-1").feed;
    expect(feed).toHaveLength(MAX_FEED);
    expect(feed.at(-1)?.text).toBe(`line ${MAX_FEED + 24}`);
  });

  it("starts a run from a clean view but keeps a seeded scene", () => {
    const seeded = { ...initialCrewView(), status: "starting" as const, scene: scene(item("old", "Old")), error: "stale" };
    const v = applyCrewEvent(seeded, RUN[0]);
    expect(v.status).toBe("running");
    expect(v.scene).toBe(seeded.scene);
    expect(v.error).toBeNull();
    expect(v.lanes).toEqual([]);
  });

  it("an error event marks the run failed-to-follow; a later run.finished decides the final status", () => {
    const err = applyCrewEvent(running, { type: "error", message: "The lead crashed", seq: 10, t: 9500 });
    expect(err.status).toBe("error");
    expect(err.error).toBe("The lead crashed");
    const end = applyCrewEvent(err, { type: "run.finished", status: "failed", summary: "", costUsd: 0.3, secs: 10, itemsAdded: 0, findingsOpen: 0, seq: 11, t: 9600 });
    expect(end.status).toBe("failed");
    expect(end.error).toBe("The lead crashed");
    // Lanes still working when the run ends stop with it.
    expect(end.lanes.map((l) => l.status)).toEqual(["done", "failed", "failed"]);
    // An error after the end does not reopen the status.
    expect(applyCrewEvent(end, { type: "error", message: "late", seq: 12, t: 9700 }).status).toBe("failed");
  });

  it("a cancelled run leaves no lane working", () => {
    const end = applyCrewEvent(running, { type: "run.finished", status: "cancelled", summary: "Cancelled.", costUsd: 0.12, secs: 10, itemsAdded: 0, findingsOpen: 0, seq: 10, t: 9500 });
    expect(end.status).toBe("cancelled");
    expect(end.lanes.map((l) => l.status)).toEqual(["done", "cancelled", "cancelled"]);
  });

  it("records an agent's own end status", () => {
    const v = applyCrewEvent(running, { type: "agent.finished", agentId: "designer-1", status: "max_turns", summary: "", costUsd: 0.6, secs: 50, turns: 12, toolCalls: 9, seq: 10, t: 9500 });
    const l = lane(v, "designer-1");
    expect(l.status).toBe("max_turns");
    expect(l.feed).toHaveLength(lane(running, "designer-1").feed.length); // no empty summary line
    expect(v.status).toBe("running");
  });

  it("a phase without a round keeps the round", () => {
    let v = applyCrewEvent(running, { type: "phase", phase: "inspect", round: 2, seq: 10, t: 1 });
    v = applyCrewEvent(v, { type: "phase", phase: "shop", seq: 11, t: 2 });
    expect([v.phase, v.round]).toEqual(["shop", 2]);
  });
});

describe("applyCrewEvent: the floor plan", () => {
  const piece = (id: string, name: string, zoneId: string, x: number): CrewPiece => ({ id, name, zoneId, x, z: 1, w: 1, d: 2, h: 0.5, rotationDeg: 0 });
  const bed = piece("piece-1", "Bed", "z1", 1);
  const desk = piece("piece-2", "Desk", "z2", 3);
  const tried = (attempt: number, pieces: CrewPiece[], problems: string[]): CrewEventBody => ({ type: "plan.draft", agentId: "lead", attempt, zones: plan.zones, pieces, problems });
  const floorPlan: CrewPlan = { ...plan, pieces: [bed, desk] };

  /** The lead tries three floor plans, then answers with the plan. */
  const PLANNING = seq([
    { type: "run.started", runId: "run-2", mode: "live", brief: { text: "guest room with a desk", shop: false, keepExisting: true }, budgetCapUsd: 3, t: 0 },
    { type: "phase", phase: "plan" },
    { type: "agent.started", agent: lead },
    tried(1, [bed, { ...desk, x: 1.5 }], ["The desk overlaps the bed by 50 cm", "The desk blocks the door"]),
    { type: "agent.tool", agentId: "lead", tool: "try_layout", summary: "Tried floor plan 1: 2 problems", chips: [{ status: "failed", label: "The desk overlaps the bed by 50 cm" }] },
    tried(2, [bed, { ...desk, x: 2.6 }], ["The desk chair cannot be pulled out"]),
    tried(3, [bed, desk], []),
    { type: "plan", plan: floorPlan },
  ]);

  it("keeps the latest try, with what the checks said about it", () => {
    const first = reduceCrewEvents(PLANNING.slice(0, 4));
    expect(first.draft).toMatchObject({ agentId: "lead", attempt: 1, problems: ["The desk overlaps the bed by 50 cm", "The desk blocks the door"] });
    expect(first.draft?.zones).toBe(plan.zones);
    expect(first.draft?.pieces.map((p) => p.x)).toEqual([1, 1.5]);
    expect([first.planTries, first.planProblems]).toEqual([1, 2]);
    expect(first.plan).toBeNull();
  });

  it("replaces it with the next try and counts the tries", () => {
    const second = reduceCrewEvents(PLANNING.slice(0, 6));
    expect(second.draft).toMatchObject({ attempt: 2, problems: ["The desk chair cannot be pulled out"] });
    expect(second.draft?.pieces.map((p) => p.x)).toEqual([1, 2.6]);
    expect([second.planTries, second.planProblems]).toEqual([2, 1]);
    const third = reduceCrewEvents(PLANNING.slice(0, 7));
    expect(third.draft).toMatchObject({ attempt: 3, problems: [] });
    expect([third.planTries, third.planProblems]).toEqual([3, 0]);
  });

  it("drops the draft when the plan arrives, and remembers how the tries went", () => {
    const v = reduceCrewEvents(PLANNING);
    expect(v.draft).toBeNull();
    expect(v.plan).toBe(floorPlan);
    expect([v.planTries, v.planProblems]).toEqual([3, 0]);
    expect(v.lastSeq).toBe(PLANNING.length);
  });

  it("takes the latest plan when the lead changes the floor plan later in the run", () => {
    const moved: CrewPlan = { ...floorPlan, pieces: [bed, { ...desk, x: 3.4 }] };
    const v = applyCrewEvent(reduceCrewEvents(PLANNING), { type: "plan", plan: moved, seq: 20, t: 60000 });
    expect(v.plan).toBe(moved);
    expect(v.plan?.pieces?.[1].x).toBe(3.4);
    // The count of tries is the first planning's: a later plan is not a new try.
    expect([v.planTries, v.planProblems]).toEqual([3, 0]);
    expect(v.draft).toBeNull();
  });

  it("ignores a try that is malformed", () => {
    const at = reduceCrewEvents(PLANNING.slice(0, 4));
    const bad = (body: object) => applyCrewEvent(at, { type: "plan.draft", agentId: "lead", attempt: 2, seq: 10, t: 500, ...body } as unknown as CrewEvent);
    expect(bad({ zones: plan.zones, pieces: [bed] })).toBe(at);
    expect(bad({ zones: plan.zones, pieces: "none", problems: [] })).toBe(at);
    expect(bad({ pieces: [bed], problems: [] })).toBe(at);
    // A try without its number takes the next one; problems that are not words are not counted.
    const v = applyCrewEvent(at, { type: "plan.draft", agentId: "lead", zones: plan.zones, pieces: [bed], problems: ["Too crowded", 7], seq: 10, t: 500 } as unknown as CrewEvent);
    expect(v.draft).toMatchObject({ attempt: 2, problems: ["Too crowded"] });
    expect(v.planProblems).toBe(1);
  });

  it("shows a draft only while the run is working, and before the plan", () => {
    const trying = reduceCrewEvents(PLANNING.slice(0, 6));
    expect(shownDraft(trying)).toBe(trying.draft);
    expect(shownFloorPlan(trying)).toBe(trying.draft);
    // A run stopped in the middle of planning still has its last try in the view: it is not drawn as a plan.
    const stopped = applyCrewEvent(trying, { type: "run.finished", status: "cancelled", summary: "", costUsd: 0, secs: 5, itemsAdded: 0, findingsOpen: 0, seq: 10, t: 5000 });
    expect(stopped.draft).toBe(trying.draft);
    expect(shownDraft(stopped)).toBeNull();
    expect(shownFloorPlan(stopped)).toBeNull();
    const planned = reduceCrewEvents(PLANNING);
    expect(shownFloorPlan(planned)).toBe(floorPlan);
  });

  it("keeps the tool's name on a tool line", () => {
    const v = reduceCrewEvents(PLANNING);
    expect(lane(v, "lead").feed[1]).toMatchObject({ kind: "tool", tool: "try_layout", text: "Tried floor plan 1: 2 problems" });
  });

  it("a recording from before floor plans has no draft, no tries and the plan it always had", () => {
    for (let n = 1; n <= RUN.length; n++) {
      const v = reduceCrewEvents(RUN.slice(0, n));
      expect([v.draft, v.planTries, v.planProblems]).toEqual([null, 0, 0]);
      expect(shownFloorPlan(v)).toBe(v.plan);
    }
    expect(reduceCrewEvents(RUN).plan).toBe(plan);
    expect(reduceCrewEvents(RUN).plan?.pieces).toBeUndefined();
  });

  it("a new run starts without the last run's draft and tries", () => {
    const v = applyCrewEvent(reduceCrewEvents(PLANNING.slice(0, 6)), { ...RUN[0], seq: 30, t: 0 });
    expect([v.draft, v.planTries, v.planProblems, v.tried]).toEqual([null, 0, 0, []]);
  });

  it("keeps every try, up to a ceiling", () => {
    expect(reduceCrewEvents(PLANNING).tried.map((d) => d.attempt)).toEqual([1, 2, 3]);
    const many = seq([...PLANNING.slice(0, 3), ...Array.from({ length: MAX_TRIED + 5 }, (_, i) => tried(i + 1, [{ ...bed, x: i }], []))]);
    const v = reduceCrewEvents(many);
    expect(v.tried).toHaveLength(MAX_TRIED);
    expect(v.tried[0].attempt).toBe(6);
    expect(v.planTries).toBe(MAX_TRIED + 5);
  });

  describe("with the consultant", () => {
    const consultant: CrewAgentInfo = { id: "consultant", role: "consultant", name: "Feng shui consultant", color: "#0e8f9c", task: "Review the plan: flow and placement" };
    const turned = [{ ...bed, rotationDeg: 90 }, desk];
    /** The server's order: the lead's tries, the lead done, the consultant and its notes, the lead again, then the plan. */
    const REVIEWED = seq([
      ...PLANNING.slice(0, 7),
      finished("lead", 0.05, 30, "Planned 2 zones, 2 pieces on the floor plan"),
      { type: "agent.started", agent: consultant },
      { type: "agent.text", agentId: "consultant", text: "One change: the bed lies in the door's line." },
      { type: "agent.note", agentId: "consultant", toAgentId: "lead", text: "Bed (bed in the door's line): Turn the bed to face the door." },
      finished("consultant", 0.04, 12, "Asked the lead for 1 change"),
      { type: "agent.started", agent: { ...lead, task: "Revise the floor plan" } },
      tried(4, [{ ...bed, rotationDeg: 90, x: 2.4 }, desk], ["The bed overlaps the desk by 10 cm"]),
      tried(5, turned, []),
      finished("lead", 0.03, 15, "Revised the floor plan"),
    ]);

    it("gives the consultant its own lane after the lead's, with its note at both ends", () => {
      const v = reduceCrewEvents(REVIEWED.slice(0, 12));
      expect(v.lanes.map((l) => l.agent.id)).toEqual(["lead", "consultant"]);
      expect(lane(v, "consultant")).toMatchObject({ status: "done", stints: 1, costUsd: 0.04, agent: { role: "consultant", color: "#0e8f9c" } });
      expect(lane(v, "consultant").feed.map((f) => [f.kind, f.peer ?? null, f.text])).toEqual([
        ["status", null, "Review the plan: flow and placement"],
        ["text", null, "One change: the bed lies in the door's line."],
        ["note-out", "Lead designer", "Bed (bed in the door's line): Turn the bed to face the door."],
        ["status", null, "Asked the lead for 1 change"],
      ]);
      // The lead has finished its first stint: the note still lands in its lane, after its closing line.
      expect(lane(v, "lead").status).toBe("done");
      expect(lane(v, "lead").feed.slice(-2).map((f) => [f.kind, f.peer ?? null, f.text])).toEqual([
        ["status", null, "Planned 2 zones, 2 pieces on the floor plan"],
        ["note-in", "Feng shui consultant", "Bed (bed in the door's line): Turn the bed to face the door."],
      ]);
      // No plan yet: the lead's last try is still the floor plan to draw.
      expect(v.plan).toBeNull();
      expect(shownFloorPlan(v)).toBe(v.draft);
      expect(v.draft?.attempt).toBe(3);
    });

    it("the lead's second stint is the same lane, and its tries count on from the first", () => {
      const v = reduceCrewEvents(REVIEWED);
      expect(v.lanes.map((l) => l.agent.id)).toEqual(["lead", "consultant"]);
      expect(lane(v, "lead")).toMatchObject({ status: "done", stints: 2, costUsd: 0.08, secs: 45, agent: { task: "Revise the floor plan" } });
      expect(v.phase).toBe("plan");
      expect(v.draft).toMatchObject({ attempt: 5, problems: [] });
      expect([v.planTries, v.planProblems]).toEqual([5, 0]);
      const planned = applyCrewEvent(v, { type: "plan", plan: { ...floorPlan, pieces: turned }, seq: 99, t: 99000 });
      expect([planned.draft, planned.planTries, planned.planProblems]).toEqual([null, 5, 0]);
    });

    it("a plan that is an earlier try (the revision was dropped) is told as that try", () => {
      // The lead's revision still had a problem, so the run builds from the first floor plan: try 3.
      const dropped = seq([...REVIEWED.slice(0, 14), finished("lead", 0.03, 15, "Kept the first floor plan: the revised one did not pass the checks"), { type: "plan", plan: floorPlan }]);
      const before = reduceCrewEvents(dropped.slice(0, -1));
      expect([before.planTries, before.planProblems]).toEqual([4, 1]);
      const v = reduceCrewEvents(dropped);
      expect(v.plan).toBe(floorPlan);
      expect([v.planTries, v.planProblems]).toEqual([3, 0]);
    });

    it("a plan that is none of the tries leaves what was said about the last one", () => {
      const own = seq([...REVIEWED, { type: "plan", plan: { ...floorPlan, pieces: [bed, { ...desk, z: 2 }] } }]);
      expect([reduceCrewEvents(own).planTries, reduceCrewEvents(own).planProblems]).toEqual([5, 0]);
      // Nor does a plan without a floor plan, or one whose pieces are not a list.
      const bare = seq([...REVIEWED.slice(0, 14), { type: "plan", plan }]);
      expect([reduceCrewEvents(bare).planTries, reduceCrewEvents(bare).planProblems]).toEqual([4, 1]);
      const broken = seq([...REVIEWED.slice(0, 14), { type: "plan", plan: { ...plan, pieces: "none" } as unknown as CrewPlan }]);
      expect([reduceCrewEvents(broken).planTries, reduceCrewEvents(broken).planProblems]).toEqual([4, 1]);
    });
  });

  it("never changes the view it is given", () => {
    let cur = initialCrewView();
    for (const e of PLANNING) {
      const snapshot = JSON.stringify(cur);
      const next = applyCrewEvent(cur, e);
      expect(JSON.stringify(cur)).toBe(snapshot);
      cur = next;
    }
  });
});
