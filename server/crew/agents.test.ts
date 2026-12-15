// The plan the run relies on (normalizePlan), who is on the crew, and what the agents' tools answer.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { PlacedItem, ProductCandidate, ProductSearchRequest, Room } from "../../src/shared/types";
import type { CrewBrief, CrewEventBody, CrewPlan, CrewScene } from "../../src/shared/crewTypes";
import { crewStyle } from "../../src/shared/crewStyles";
import { LANE_COLORS } from "../../src/shared/crewLanes";
import {
  AGENT_LIMITS,
  ConsultSchema,
  MAX_CONSULT_CHANGES,
  MAX_PIECES,
  MAX_PLAN_TRIES,
  MAX_REVISE_TRIES,
  PlanOutSchema,
  agentCtx,
  consultantInfo,
  consultantSpec,
  crewRoster,
  designerSpec,
  fallbackPlan,
  fixSpec,
  inspectorSpec,
  leadFixSpec,
  leadSpec,
  normalizePieces,
  normalizePlan,
  placementCount,
  planRemovals,
  readConsult,
  settlePlan,
  shopperSpec,
  stylistSpec,
  type CrewContext,
  type LeadDraft,
} from "./agents";
import { draftScene, floorMap } from "./floorplan";
import { placementNotes } from "./placement";
import { CONSULTANT_SYSTEM, LEAD_SYSTEM, WORKER_SYSTEM, pieceLine } from "./prompts";
import type { AgentSpec } from "./runner";
import { Workspace } from "./workspace";

const ROOM: Room = {
  name: "Studio",
  width: 6,
  depth: 4,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#b89874",
  openings: [{ id: "door_1", kind: "door", wall: "south", offset: 5, width: 0.8, height: 2.03, sill: 0 }],
};
const SCENE: CrewScene = { room: ROOM, items: [] };
const BRIEF: CrewBrief = { text: "A studio to sleep and work in", shop: false, keepExisting: true };

const zone = (name: string, x1: number, z1: number, x2: number, z2: number, extra: Record<string, unknown> = {}) => ({ name, purpose: `${name} purpose`, x1, z1, x2, z2, goal: `${name} goal.`, mustHave: ["bed"], ...extra });
const answer = (zones: unknown[], extra: Record<string, unknown> = {}) => ({
  concept: "Two halves.",
  palette: [
    { name: "Oak", hex: "#B98F62" },
    { name: "Linen", hex: "#e8e1d4" },
    { name: "Sage", hex: "#7d9a7e" },
  ],
  zones,
  stylist: { goal: "A rug and a plant.", mustHave: ["rug", "plant"] },
  shopping: { query: "", maxPrice: 0, forItemName: "" },
  pieces: [] as unknown[],
  removeExistingIds: [] as string[],
  ...extra,
});
const rects = (plan: CrewPlan) => plan.zones.map((z) => [z.rect.x1, z.rect.z1, z.rect.x2, z.rect.z2]);

describe("normalizePlan", () => {
  it("keeps a good plan: stable ids, one designer task per zone, one stylist task, palette in lower case", () => {
    const plan = normalizePlan(answer([zone("Sleep zone", -3, -2, 0, 2), zone("Work corner", 0, -2, 3, 2, { mustHave: ["desk", "desk chair", "Desk"] })]), SCENE, BRIEF);
    expect(plan.concept).toBe("Two halves.");
    expect(plan.palette).toEqual([
      { name: "Oak", hex: "#b98f62" },
      { name: "Linen", hex: "#e8e1d4" },
      { name: "Sage", hex: "#7d9a7e" },
    ]);
    expect(plan.zones).toEqual([
      { id: "zone-1", name: "Sleep zone", rect: { x1: -3, z1: -2, x2: 0, z2: 2 }, purpose: "Sleep zone purpose" },
      { id: "zone-2", name: "Work corner", rect: { x1: 0, z1: -2, x2: 3, z2: 2 }, purpose: "Work corner purpose" },
    ]);
    expect(plan.tasks).toEqual([
      { id: "task-1", role: "designer", zoneId: "zone-1", title: "Furnish the sleep zone", goal: "Sleep zone goal.", mustHave: ["bed"] },
      { id: "task-2", role: "designer", zoneId: "zone-2", title: "Furnish the work corner", goal: "Work corner goal.", mustHave: ["desk", "desk chair"] },
      { id: "task-style", role: "stylist", title: "Style the room", goal: "A rug and a plant.", mustHave: ["rug", "plant"] },
    ]);
    expect(plan.shopping).toBeUndefined();
  });

  it("clamps zones to the room, puts swapped edges in order and snaps a near-wall edge to the wall", () => {
    const plan = normalizePlan(answer([zone("West", -9, -9, 0, 9), zone("East", 2.9, 1.9, 0, -1.95)]), SCENE, BRIEF);
    expect(rects(plan)).toEqual([
      [-3, -2, 0, 2],
      [0, -2, 3, 2],
    ]);
  });

  it("cuts a zone that overlaps an earlier one back to that zone's edge, keeping as much of it as it can", () => {
    const plan = normalizePlan(answer([zone("West", -3, -2, 0.4, 2), zone("East", -0.2, -2, 3, 2)]), SCENE, BRIEF);
    expect(rects(plan)).toEqual([
      [-3, -2, 0.4, 2],
      [0.4, -2, 3, 2],
    ]);
    // Zones that only touch, or overlap by a rounding error, are left as they are.
    expect(rects(normalizePlan(answer([zone("West", -3, -2, 0.02, 2), zone("East", 0, -2, 3, 2)]), SCENE, BRIEF))[1]).toEqual([0, -2, 3, 2]);
  });

  it("drops zones too small to furnish, zones that are not rectangles, and a zone swallowed by an earlier one", () => {
    const plan = normalizePlan(
      answer([zone("West", -3, -2, 0, 2), zone("Sliver", 0, -2, 0.6, 2), zone("No numbers", 0, 0, Number.NaN, 2), "not a zone", zone("Inside west", -2, -1, -1.2, 1), zone("East", 0.6, -2, 3, 2)]),
      SCENE,
      BRIEF,
    );
    expect(plan.zones.map((z) => [z.id, z.name])).toEqual([
      ["zone-1", "West"],
      ["zone-2", "East"],
    ]);
    expect(plan.tasks.map((t) => t.id)).toEqual(["task-1", "task-2", "task-style"]);
    expect(plan.tasks[1]).toMatchObject({ zoneId: "zone-2", title: "Furnish the east", goal: "East goal." });
  });

  it("takes at most three zones", () => {
    const plan = normalizePlan(answer([zone("A", -3, -2, -1.5, 2), zone("B", -1.5, -2, 0, 2), zone("C", 0, -2, 1.5, 2), zone("D", 1.5, -2, 3, 2)]), SCENE, BRIEF);
    expect(plan.zones.map((z) => z.name)).toEqual(["A", "B", "C"]);
    expect(plan.tasks.filter((t) => t.role === "designer")).toHaveLength(3);
  });

  it("gives every zone its own lane name, never one another lane already has", () => {
    const plan = normalizePlan(answer([zone("Stylist", -3, -2, -1, 2), zone("Nook", -1, -2, 1, 2), zone("nook", 1, -2, 3, 2)]), SCENE, BRIEF);
    expect(plan.zones.map((z) => z.name)).toEqual(["Stylist 2", "Nook", "nook 2"]);
    expect(normalizePlan(answer([zone("", -3, -2, 0, 2), zone("   ", 0, -2, 3, 2)]), SCENE, BRIEF).zones.map((z) => z.name)).toEqual(["Zone 1", "Zone 2"]);
  });

  it("a single zone becomes the whole room: a lone designer owns all the floor", () => {
    const plan = normalizePlan(answer([zone("Bed corner", -3, -2, -0.5, 0.5)]), SCENE, BRIEF);
    expect(plan.zones).toEqual([{ id: "zone-1", name: "Bed corner", rect: { x1: -3, z1: -2, x2: 3, z2: 2 }, purpose: "Bed corner purpose" }]);
    expect(plan.tasks[0]).toMatchObject({ zoneId: "zone-1", goal: "Bed corner goal." });
  });

  it.each([
    ["nothing", null],
    ["text", "I would put the bed by the window."],
    ["no zones", answer([])],
    ["only unusable zones", answer([zone("Sliver", 0, 0, 0.3, 0.3)])],
  ])("falls back to one whole-room zone from %s", (_name, raw) => {
    const plan = normalizePlan(raw, SCENE, BRIEF);
    expect(plan.zones).toEqual([{ id: "zone-1", name: "Whole room", rect: { x1: -3, z1: -2, x2: 3, z2: 2 }, purpose: "the whole room" }]);
    expect(plan.tasks.map((t) => [t.id, t.role])).toEqual([
      ["task-1", "designer"],
      ["task-style", "stylist"],
    ]);
    expect(plan.tasks[0].goal).toContain(BRIEF.text);
    expect(plan.tasks[1].goal).not.toBe("");
    expect(plan.palette.length).toBeGreaterThanOrEqual(3);
    expect(plan.concept).not.toBe("");
  });

  it("fallbackPlan is that same one-zone plan", () => {
    expect(fallbackPlan(SCENE, BRIEF)).toEqual(normalizePlan(null, SCENE, BRIEF));
  });

  it("keeps only real colors, five at most, and fills a thin palette up to three", () => {
    const many = normalizePlan(answer([], { palette: ["#111111", { name: "Bad", hex: "red-ish" }, { name: "", hex: "#222222" }, { name: "Twice", hex: "#111111" }, { hex: "#333333" }, { hex: "#444444" }, { hex: "#555555" }, { hex: "#666666" }] }), SCENE, BRIEF);
    expect(many.palette.map((p) => p.hex)).toEqual(["#111111", "#222222", "#333333", "#444444", "#555555"]);
    expect(many.palette.every((p) => p.name !== "")).toBe(true);
    const thin = normalizePlan(answer([], { palette: [{ name: "Ink", hex: "#101820" }] }), SCENE, BRIEF);
    expect(thin.palette).toHaveLength(3);
    expect(thin.palette[0]).toEqual({ name: "Ink", hex: "#101820" });
  });

  it("plans a product only when the brief asks for one, and never above the budget", () => {
    const shopping = { query: "oak desk", maxPrice: 900, forItemName: "desk" };
    const raw = answer([zone("Sleep zone", -3, -2, 0, 2), zone("Work corner", 0, -2, 3, 2)], { shopping });
    expect(normalizePlan(raw, SCENE, BRIEF).shopping).toBeUndefined();
    expect(normalizePlan(raw, SCENE, { ...BRIEF, shop: true }).shopping).toEqual({ query: "oak desk", forItemName: "desk", maxPrice: 900 });
    expect(normalizePlan(raw, SCENE, { ...BRIEF, shop: true, budgetUsd: 400 }).shopping).toEqual({ query: "oak desk", forItemName: "desk", maxPrice: 400 });
    // No cap from the lead: the budget is the cap; neither: no cap.
    expect(normalizePlan({ ...raw, shopping: { ...shopping, maxPrice: 0 } }, SCENE, { ...BRIEF, shop: true, budgetUsd: 250 }).shopping).toEqual({ query: "oak desk", forItemName: "desk", maxPrice: 250 });
    expect(normalizePlan({ ...raw, shopping: { ...shopping, maxPrice: 0 } }, SCENE, { ...BRIEF, shop: true }).shopping).toEqual({ query: "oak desk", forItemName: "desk" });
    // A budget with cents is never rounded up.
    expect(normalizePlan(raw, SCENE, { ...BRIEF, shop: true, budgetUsd: 300.8 }).shopping?.maxPrice).toBe(300.8);
    // ...nor shaved by a cent (19.99 × 100 is 1998.9999999999998 in floating point); a part of a cent is cut off.
    expect(normalizePlan(raw, SCENE, { ...BRIEF, shop: true, budgetUsd: 19.99 }).shopping?.maxPrice).toBe(19.99);
    expect(normalizePlan(raw, SCENE, { ...BRIEF, shop: true, budgetUsd: 19.999 }).shopping?.maxPrice).toBe(19.99);
    expect(normalizePlan(raw, SCENE, { ...BRIEF, shop: true, budgetUsd: 19.989999999 }).shopping?.maxPrice).toBe(19.98);
    // The lead's way of saying "no product".
    expect(normalizePlan(raw.zones && { ...raw, shopping: { query: "", maxPrice: 0, forItemName: "" } }, SCENE, { ...BRIEF, shop: true }).shopping).toBeUndefined();
    expect(normalizePlan({ ...raw, shopping: { query: "a desk", maxPrice: 100, forItemName: "" } }, SCENE, { ...BRIEF, shop: true }).shopping).toBeUndefined();
  });

  it("also reads a plan in the app's own shape (rect on the zone, tasks apart)", () => {
    const plan = normalizePlan(
      {
        concept: "Two halves.",
        palette: [{ name: "Oak", hex: "#b98f62" }],
        zones: [
          { id: "z-sleep", name: "Sleep zone", rect: { x1: -3, z1: -2, x2: 0, z2: 2 }, purpose: "sleeping" },
          { id: "z-work", name: "Work corner", rect: { x1: 0, z1: -2, x2: 3, z2: 2 }, purpose: "working" },
        ],
        tasks: [
          { id: "t9", role: "stylist", title: "Style", goal: "A rug.", mustHave: ["rug"] },
          { id: "t2", role: "designer", zoneId: "z-work", title: "Work", goal: "Desk under the window.", mustHave: ["desk"] },
          { id: "t1", role: "designer", zoneId: "z-sleep", title: "Sleep", goal: "Bed on the north wall.", mustHave: ["bed"] },
        ],
      },
      SCENE,
      BRIEF,
    );
    expect(plan.tasks).toEqual([
      { id: "task-1", role: "designer", zoneId: "zone-1", title: "Furnish the sleep zone", goal: "Bed on the north wall.", mustHave: ["bed"] },
      { id: "task-2", role: "designer", zoneId: "zone-2", title: "Furnish the work corner", goal: "Desk under the window.", mustHave: ["desk"] },
      { id: "task-style", role: "stylist", title: "Style the room", goal: "A rug.", mustHave: ["rug"] },
    ]);
  });

  it("is the same plan when normalized again", () => {
    const once = normalizePlan(answer([zone("Sleep zone", -3.2, -2, 0.3, 2), zone("Work corner", 0, -2, 3, 2)], { shopping: { query: "oak desk", maxPrice: 300, forItemName: "desk" } }), SCENE, { ...BRIEF, shop: true });
    expect(normalizePlan(once, SCENE, { ...BRIEF, shop: true })).toEqual(once);
  });
});

describe("crewRoster", () => {
  it("lists the lanes in working order, designers named and colored by zone", () => {
    const plan = normalizePlan(answer([zone("Sleep zone", -3, -2, 0, 2), zone("Work corner", 0, -2, 3, 2)], { shopping: { query: "oak desk", maxPrice: 300, forItemName: "Desk" } }), SCENE, { ...BRIEF, shop: true });
    expect(crewRoster(plan).map((a) => [a.id, a.name, a.color, a.task])).toEqual([
      ["lead", "Lead designer", LANE_COLORS.lead, "Plan the room"],
      ["designer-1", "Sleep zone", LANE_COLORS.designers[0], "Furnish the sleep zone"],
      ["designer-2", "Work corner", LANE_COLORS.designers[1], "Furnish the work corner"],
      ["shopper", "Shopper", LANE_COLORS.shopper, "Find a real desk"],
      ["stylist", "Stylist", LANE_COLORS.stylist, "Style the room"],
      ["inspector", "Inspector", LANE_COLORS.inspector, "Inspect the room"],
    ]);
    expect(crewRoster(fallbackPlan(SCENE, BRIEF)).map((a) => a.id)).toEqual(["lead", "designer-1", "stylist", "inspector"]);
  });
});

// ---------- tools ----------

const userItem = (id: string, name: string, x: number, z: number): PlacedItem => ({ id, name, position: { x, y: 0, z }, rotationY: 0, dims: { w: 0.5, h: 0.9, d: 0.5 }, color: "#777777", mount: "floor", parts: [], origin: "existing" });
const box = (name: string, x: number, z: number, w = 0.8, d = 0.8) => ({ type: "addShape", preset: "box", name, dims: { w, h: 0.6, d }, color: "#b98f62", placement: { kind: "at", x, z } });

/** A piece of the floor plan as the lead writes it. */
const piece = (name: string, zoneName: string, x: number, z: number, w: number, d: number, extra: Record<string, unknown> = {}) => ({ name, zone: zoneName, x, z, w, d, h: 0.6, rotationDeg: 0, existingId: "", ...extra });
/** A floor plan that passes every check in ROOM: the bed's head on the north wall in the west corner, the desk on the north wall. */
const BED = piece("Bed", "Sleep zone", -2.3, -1.05, 1.4, 1.9);
const DESK = piece("Desk", "Work corner", 1.5, -1.7, 1.2, 0.6);

function crew(opts: { brief?: Partial<CrewBrief>; items?: PlacedItem[]; shopping?: boolean; forItemName?: string; pieces?: unknown[] } = {}) {
  const brief = { ...BRIEF, ...opts.brief };
  const scene: CrewScene = { room: ROOM, items: opts.items ?? [] };
  const plan = normalizePlan(
    answer([zone("Sleep zone", -3, -2, 0, 2), zone("Work corner", 0, -2, 3, 2, { mustHave: ["desk"] })], {
      ...(opts.shopping ? { shopping: { query: "oak desk", maxPrice: 300, forItemName: opts.forItemName ?? "desk" } } : {}),
      ...(opts.pieces ? { pieces: opts.pieces } : {}),
    }),
    scene,
    brief,
  );
  const events: CrewEventBody[] = [];
  const emit = (e: CrewEventBody) => void events.push(e);
  const ws = new Workspace(scene, "metric", { keepExisting: brief.keepExisting, emit });
  // As the orchestrator does once the lead has answered: the room is held to the floor plan from here on.
  if (plan.pieces?.length) ws.setPlan(plan);
  const roster = crewRoster(plan);
  const ctx: CrewContext = { ws, brief, plan, roster, emit };
  const lane = (id: string) => {
    const info = roster.find((a) => a.id === id);
    if (!info) throw new Error(`no lane ${id}`);
    const agent = agentCtx(info, plan);
    ws.registerAgent(agent);
    return agent;
  };
  const lines = (agentId: string) => events.flatMap((e) => (e.type === "agent.tool" && e.agentId === agentId ? [`${e.tool}: ${e.summary}`] : []));
  return { ctx, ws, plan, events, lane, lines };
}

/** Call one of a spec's tools the way a runner does, and read its JSON answer. */
async function use<T = Record<string, unknown>>(spec: AgentSpec, tool: string, args: Record<string, unknown> = {}): Promise<T> {
  const t = spec.tools.find((x) => x.name === tool);
  if (!t) throw new Error(`${spec.agentId} has no tool ${tool}`);
  return JSON.parse(await t.handler(args)) as T;
}

interface Applied {
  results: Array<{ status: string; label: string; note?: string }>;
  skipped: Array<{ type: string; reason: string }>;
  created: Array<{ id: string; name: string }>;
  rejected?: string;
  inbox: Array<{ from: string; text: string }>;
}
interface Checked {
  findings: Array<{ id: string; kind: string; yours: boolean; owner: { id: string; name: string } | null; items: Array<{ id: string; name: string; owner: string }> }>;
  passed: string[];
  inbox: Array<{ from: string; text: string }>;
}

describe("the workers' specs", () => {
  it("designers, the stylist and fix stints share one system prompt and one tool list, so the prompt prefix is cached once", () => {
    const { ctx, lane, plan } = crew();
    const d1 = lane("designer-1");
    const d2 = lane("designer-2");
    const st = lane("stylist");
    const specs = [
      designerSpec(ctx, d1, plan.tasks[0]),
      designerSpec(ctx, d2, plan.tasks[1]),
      stylistSpec(ctx, st, plan.tasks[2]),
      fixSpec(ctx, d2, { instruction: "Move the desk.", findings: [{ id: "overlap:a:b", message: "Desk overlaps Bed by 10 cm" }] }),
      fixSpec(ctx, st, { findings: [] }),
    ];
    const definition = (s: AgentSpec) => s.tools.map((t) => ({ name: t.name, description: t.description, input: Object.fromEntries(Object.entries(t.input).map(([k, v]) => [k, (v as { description?: string }).description])) }));
    for (const s of specs) {
      expect(s.system).toBe(WORKER_SYSTEM);
      expect(definition(s)).toEqual(definition(specs[0]));
      expect(s).toMatchObject(AGENT_LIMITS.worker);
      expect(s.schema).toBeUndefined();
    }
    expect(specs[0].tools.map((t) => t.name)).toEqual(["get_scene", "apply_actions", "check_layout", "send_note"]);
    // Nothing about this run is in the shared system prompt.
    for (const word of [BRIEF.text, "Studio", "Two halves."]) expect(WORKER_SYSTEM).not.toContain(word);
    // What differs is the user turn.
    expect(specs[0].prompt).toContain("Your zone: Sleep zone: x -3 to 0, z -2 to 2");
    expect(specs[1].prompt).toContain("Your zone: Work corner: x 0 to 3, z -2 to 2");
    expect(specs[0].prompt).toContain(BRIEF.text);
    expect(specs[3].prompt).toContain("called back after the inspection");
    expect(specs[3].prompt).toContain("Move the desk.");
    expect(specs[3].prompt).toContain("Desk overlaps Bed by 10 cm");
  });

  it("the lead and the inspector answer in a schema; the lead's one tool tries a floor plan", () => {
    const { ctx, lane } = crew();
    const lead = leadSpec({ brief: BRIEF, scene: SCENE, sceneJson: ctx.ws.sceneJson() });
    expect(lead).toMatchObject({ agentId: "lead", ...AGENT_LIMITS.lead });
    expect(lead.tools.map((t) => t.name)).toEqual(["try_layout"]);
    expect(lead.schema).toBeDefined();
    expect(lead.prompt).toContain(BRIEF.text);
    const inspector = inspectorSpec(ctx, lane("inspector"), 1, 2);
    expect(inspector.tools.map((t) => t.name)).toEqual(["run_checks", "get_scene"]);
    expect(inspector.schema).toBeDefined();
  });
});

describe("the workers' tools", () => {
  it("apply_actions answers with what happened to each action, and the ids of what it made", async () => {
    const { ctx, lane, plan } = crew();
    const spec = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const out = await use<Applied>(spec, "apply_actions", { actions: [box("Bed", -1.5, -1, 1.4, 1.9), { type: "remove", itemId: "item_nope" }] });
    expect(out.results).toEqual([expect.objectContaining({ status: "ok", label: expect.stringContaining("Bed") })]);
    expect(out.created).toEqual([expect.objectContaining({ name: "Bed", id: expect.stringMatching(/^item_/) })]);
    expect(out.skipped).toHaveLength(1);
    expect(out.rejected).toBeUndefined();
    expect(out.inbox).toEqual([]);
  });

  it("a batch that leaves an item outside the zone is rolled back and says where the zone is", async () => {
    const { ctx, ws, lane, plan, events } = crew();
    const spec = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const out = await use<Applied>(spec, "apply_actions", { actions: [box("Bed", -1.5, -1, 1.4, 1.9), box("Wardrobe", 2, 0)] });
    expect(out.rejected).toContain("Wardrobe");
    expect(out.rejected).toContain("Sleep zone (x -3.00 to 0.00, z -2.00 to 2.00)");
    expect(out.created).toEqual([]);
    expect(ws.snapshot().items).toEqual([]);
    expect(events.filter((e) => e.type === "conflict")).toHaveLength(1);
  });

  it("a call where nothing could run still leaves a line in the lane", async () => {
    const { ctx, lane, plan, lines } = crew({ items: [userItem("u1", "Old chair", 2, 1)] });
    const d1 = lane("designer-1");
    const d2 = lane("designer-2");
    const theirs = await use<Applied>(designerSpec(ctx, d2, plan.tasks[1]), "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6)] });
    const out = await use<Applied>(designerSpec(ctx, d1, plan.tasks[0]), "apply_actions", { actions: [{ type: "remove", itemId: theirs.created[0].id }] });
    expect(out.results).toEqual([]);
    expect(out.skipped[0].reason).toContain("Work corner");
    expect(lines("designer-1")).toEqual(["apply_actions: Nothing applied: 1 action skipped"]);
  });

  it("check_layout shows a worker its own business only, and whose each problem is", async () => {
    const { ctx, lane, plan, lines } = crew();
    const d1 = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const d2 = designerSpec(ctx, lane("designer-2"), plan.tasks[1]);
    const st = stylistSpec(ctx, lane("stylist"), plan.tasks[2]);
    // A chest at the foot of the bed, pushed 10 cm into it: its front (south) is open floor.
    await use(d1, "apply_actions", { actions: [box("Bed", -1.5, -1, 1.4, 1.9), box("Chest", -1.5, 0.1, 0.8, 0.5)] });
    await use(d2, "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6)] });

    const mine = await use<Checked>(d1, "check_layout");
    expect(mine.findings.map((f) => f.kind)).toEqual(["overlap"]);
    expect(mine.findings.every((f) => f.yours)).toBe(true);
    expect(mine.findings[0]).toMatchObject({ yours: true, owner: { id: "designer-1", name: "Sleep zone" } });
    expect(mine.findings[0].items.map((i) => [i.name, i.owner])).toEqual(expect.arrayContaining([["Bed", "Sleep zone"], ["Chest", "Sleep zone"]]));
    expect(mine.passed).toContain("Doors clear");

    // The neighbour and the stylist have nothing to do with that overlap.
    expect((await use<Checked>(d2, "check_layout")).findings).toEqual([]);
    // The stylist sees only what is missing from its own list (rug, plant).
    const stylists = (await use<Checked>(st, "check_layout")).findings;
    expect(stylists.map((f) => [f.kind, f.owner?.id])).toEqual([
      ["missing-item", "stylist"],
      ["missing-item", "stylist"],
    ]);
    expect(lines("designer-1").pop()).toBe("check_layout: Checked the layout: 1 issue");
    expect(lines("designer-2").pop()).toBe("check_layout: Checked the layout: all clear");
  });

  it("a door in my zone blocked by a neighbour's item is shown to me too, as theirs to fix", async () => {
    const { ctx, lane, plan } = crew();
    const d1 = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const d2 = designerSpec(ctx, lane("designer-2"), plan.tasks[1]);
    // The door is in the east half (x 1.6 to 2.4 on the south wall). The west designer's long bench stands in the
    // west zone (its middle is at x -0.3) and reaches 20 cm into the floor inside that door.
    const put = await use<Applied>(d1, "apply_actions", { actions: [box("Long bench", -0.3, 1.7, 4.2, 0.3)] });
    expect(put.rejected).toBeUndefined();
    expect(put.created).toHaveLength(1);
    const seen = await use<Checked>(d2, "check_layout");
    // (Its own missing desk is there as well.)
    expect(seen.findings.map((f) => f.kind)).toEqual(["door-blocked", "missing-item"]);
    expect(seen.findings[0]).toMatchObject({ yours: false, owner: { id: "designer-1", name: "Sleep zone" }, items: [{ name: "Long bench", owner: "Sleep zone" }] });
    // Its owner sees it as its own.
    expect((await use<Checked>(d1, "check_layout")).findings.find((f) => f.kind === "door-blocked")).toMatchObject({ yours: true });
  });

  it("send_note reaches a designer or the stylist by id or by lane name, and says why not otherwise", async () => {
    const { ctx, lane, plan, events, lines } = crew();
    const d1Lane = lane("designer-1");
    const d2Lane = lane("designer-2");
    const d1 = designerSpec(ctx, d1Lane, plan.tasks[0]);
    const d2 = designerSpec(ctx, d2Lane, plan.tasks[1]);

    expect(await use(d1, "send_note", { to: "work corner", text: "Is the desk staying on the east wall?" })).toEqual({ delivered: true, to: "Work corner" });
    expect(events.filter((e) => e.type === "agent.note")).toEqual([{ type: "agent.note", agentId: "designer-1", toAgentId: "designer-2", text: "Is the desk staying on the east wall?" }]);
    // The note is in the receiver's next tool answer, once.
    expect((await use<Checked>(d2, "check_layout")).inbox).toEqual([{ from: "Sleep zone", text: "Is the desk staying on the east wall?" }]);
    expect((await use<{ inbox: unknown[] }>(d2, "get_scene")).inbox).toEqual([]);

    // The stylist has not started: the note waits, and the sender's lane says so.
    expect(await use(d1, "send_note", { to: "stylist", text: "Please keep the rug clear of the door." })).toEqual({ delivered: true, to: "Stylist" });
    expect(lines("designer-1")).toContain("send_note: Left a note for Stylist, who starts later");
    expect(events.filter((e) => e.type === "agent.note")).toHaveLength(1);

    const nobody = await use<{ delivered: boolean; reason: string }>(d1, "send_note", { to: "the boss", text: "Hello" });
    expect(nobody.delivered).toBe(false);
    expect(nobody.reason).toContain("Work corner (designer-2)");
    expect(nobody.reason).not.toContain("Sleep zone (designer-1)");
    expect((await use<{ delivered: boolean; reason: string }>(d1, "send_note", { to: "designer-1", text: "Note to self" })).delivered).toBe(false);
    expect((await use<{ reason: string }>(d1, "send_note", { to: "inspector", text: "Looks fine to me" })).reason).toContain("does not change the room");
    expect((await use<{ reason: string }>(d1, "send_note", { to: "designer-2", text: "   " })).reason).toBe("The note is empty.");
  });

  it("get_scene tells a worker who it is, where its zone is, and the room", async () => {
    const { ctx, lane, plan } = crew({ items: [userItem("u1", "Old chair", 2, 1)] });
    const out = await use<{ you: unknown; zone: unknown; map: string; scene: { items: Array<{ name: string; owner?: string }> } }>(designerSpec(ctx, lane("designer-1"), plan.tasks[0]), "get_scene");
    expect(out.you).toEqual({ id: "designer-1", name: "Sleep zone", role: "designer" });
    expect(out.zone).toEqual({ name: "Sleep zone", x1: -3, z1: -2, x2: 0, z2: 2 });
    expect(out.scene.items.map((it) => it.name)).toEqual(["Old chair"]);
    // The floor as a picture, with what stands on it.
    expect(out.map).toBe(floorMap({ room: ROOM, items: [userItem("u1", "Old chair", 2, 1)] }));
    expect(out.map).toContain("Old chair");
    const st = await use<{ zone: unknown }>(stylistSpec(ctx, lane("stylist"), plan.tasks[2]), "get_scene");
    expect(st.zone).toBeNull();
  });
});

describe("the shopper's tools", () => {
  const candidate = (id: string, name: string, price: number, w: number, d: number): ProductCandidate => ({
    id,
    name,
    retailer: "Test shop",
    url: `https://example.com/${id}`,
    price,
    currency: "USD",
    dims: { w, h: 0.75, d },
    dimsSource: "listed",
    colors: [{ name: "Oak", hex: "#b98f62" }],
    style: ["plain"],
    materials: ["oak"],
    mount: "floor",
    parts: [],
  });
  const FOUND = [candidate("c0", "Big oak desk", 450, 1.6, 0.8), candidate("c1", "Small oak desk", 240, 1.2, 0.6)];

  function shop(found: ProductCandidate[] | Error = FOUND) {
    const c = crew({ brief: { shop: true, budgetUsd: 500 }, shopping: true });
    const requests: ProductSearchRequest[] = [];
    const searchProducts = async (req: ProductSearchRequest) => {
      requests.push(req);
      if (found instanceof Error) throw found;
      return { candidates: found, mock: true };
    };
    const designer = designerSpec(c.ctx, c.lane("designer-2"), c.plan.tasks[1]);
    const spec = shopperSpec(c.ctx, c.lane("shopper"), c.plan.shopping!, { searchProducts, signal: new AbortController().signal });
    return { ...c, spec, designer, requests };
  }
  type Listing = { candidates: Array<{ index: number; name: string; price: number; withinCap: boolean; vsPlaceholder?: { widerBy: number; deeperBy: number } }>; notes?: string };

  it("searches once, with the plan's cap and the placeholder's size, and lists candidates against both", async () => {
    const { spec, designer, requests, lines, events } = shop();
    await use(designer, "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6)] });
    const first = await use<Listing>(spec, "search_products", { query: "oak writing desk", maxPrice: 0 });
    expect(requests).toHaveLength(1);
    // The price leads each chip: a lane is narrow, and a long name must not push it off the edge.
    const found = events.find((e) => e.type === "agent.tool" && e.summary === "Found 2 products");
    expect(found?.type === "agent.tool" && found.chips?.map((c) => c.label)).toEqual([expect.stringMatching(/^\$\d+ · Big oak desk$/), expect.stringMatching(/^\$\d+ · Small oak desk$/)]);
    expect(requests[0]).toMatchObject({ query: "oak writing desk", maxPrice: 300, exactFilters: true, room: { width: 6, depth: 4, height: 2.5 }, target: { name: "Desk", mount: "floor", dims: { w: 1.2, d: 0.6 } } });
    expect(first.candidates.map((c) => [c.index, c.name, c.withinCap])).toEqual([
      [0, "Big oak desk", false],
      [1, "Small oak desk", true],
    ]);
    expect(first.candidates[0].vsPlaceholder).toEqual({ widerBy: 0.4, deeperBy: 0.2 });
    // A second call does not search again.
    const second = await use<Listing>(spec, "search_products", { query: "another desk", maxPrice: 100 });
    expect(requests).toHaveLength(1);
    expect(second.candidates).toHaveLength(2);
    expect(second.notes).toContain("used up");
    expect(lines("shopper")).toEqual(['search_products: Searching the web for "oak writing desk" (this takes a few minutes)', "search_products: Found 2 products"]);
  });

  it("never searches above the plan's price cap, whatever the shopper asks for; it may ask for less", async () => {
    const high = shop();
    await use(high.spec, "search_products", { query: "oak desk", maxPrice: 900 });
    expect(high.requests[0].maxPrice).toBe(300);
    const low = shop();
    await use(low.spec, "search_products", { query: "oak desk", maxPrice: 120 });
    expect(low.requests[0].maxPrice).toBe(120);
  });

  it("never places a product that costs more than the client's whole budget", async () => {
    const { spec, designer, ws } = shop([candidate("c0", "Huge oak desk", 650, 1.6, 0.8)]);
    await use(designer, "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6)] });
    await use(spec, "search_products", { query: "oak desk", maxPrice: 300 });
    const out = await use<{ placed: boolean; reason: string }>(spec, "place_product", { index: 0 });
    expect(out.placed).toBe(false);
    expect(out.reason).toContain("whole budget of $500");
    expect(ws.snapshot().items.map((it) => it.name)).toEqual(["Desk"]);
  });

  it("places the chosen product where the placeholder stands, once", async () => {
    const { spec, designer, ws, lines } = shop();
    await use(designer, "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6)] });
    await use(spec, "search_products", { query: "oak desk", maxPrice: 300 });
    const out = await use<{ placed: boolean; product: { name: string; price: number }; replaced: { name: string } }>(spec, "place_product", { index: 1 });
    expect(out).toMatchObject({ placed: true, product: { name: "Small oak desk", price: 240 }, replaced: { name: "Desk" } });
    const items = ws.snapshot().items;
    expect(items.map((it) => it.name)).toEqual(["Small oak desk"]);
    expect(items[0]).toMatchObject({ position: { x: 2, z: -1.5 }, product: { price: 240 } });
    expect(lines("shopper").pop()).toBe("place_product: Placed Small oak desk ($240) in place of Desk");
    expect(await use(spec, "place_product", { index: 0 })).toEqual({ placed: false, reason: "A product is already in the room: one per run." });
    expect(ws.snapshot().items).toHaveLength(1);
  });

  it("does not place anything while the placeholder is missing, or for an index that is not there", async () => {
    const { spec, designer, ws } = shop();
    expect(await use(spec, "place_product", { index: 0 })).toEqual({ placed: false, reason: "There are no search results to place." });
    await use(spec, "search_products", { query: "oak desk", maxPrice: 300 });
    const early = await use<{ placed: boolean; reason: string }>(spec, "place_product", { index: 1 });
    expect(early.placed).toBe(false);
    expect(early.reason).toContain('No item named "desk" is in the room yet');
    expect(ws.snapshot().items).toEqual([]);
    expect((await use<{ placeholder: unknown }>(spec, "get_scene")).placeholder).toBeNull();

    await use(designer, "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6)] });
    expect((await use<{ placeholder: { name: string; owner: string } }>(spec, "get_scene")).placeholder).toMatchObject({ name: "Desk", owner: "Work corner" });
    expect((await use<{ reason: string }>(spec, "place_product", { index: 7 })).reason).toBe("There is no candidate 7: the indexes run from 0 to 1.");
    expect((await use<{ placed: boolean }>(spec, "place_product", { index: 1 })).placed).toBe(true);
  });

  it("a search that fails is told to the shopper, not thrown at the run", async () => {
    const { spec, lines } = shop(new Error("the shop is closed"));
    const out = await use<Listing>(spec, "search_products", { query: "oak desk", maxPrice: 300 });
    expect(out.candidates).toEqual([]);
    expect(out.notes).toContain("the shop is closed");
    expect(lines("shopper").pop()).toContain("The search failed: the shop is closed");
  });
});

describe("the inspector's tools", () => {
  it("run_checks lists every finding with its owner; get_scene says who owns which zone", async () => {
    const { ctx, lane, plan, lines } = crew();
    const d1 = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    lane("designer-2");
    await use(d1, "apply_actions", { actions: [box("Bed", -1.5, -1, 1.4, 1.9), box("Chest", -1.5, 0.1, 0.8, 0.5)] });
    const spec = inspectorSpec(ctx, lane("inspector"), 1, 2);
    const checks = await use<{ findings: Array<{ kind: string; owner: { id: string } | null }>; passed: string[] }>(spec, "run_checks");
    expect(checks.findings.map((f) => [f.kind, f.owner?.id])).toEqual(expect.arrayContaining([["overlap", "designer-1"], ["missing-item", "designer-2"]]));
    expect(lines("inspector")).toEqual([`run_checks: Checked the layout: ${checks.findings.length} issues`]);
    const scene = await use<{ crew: Array<{ id: string }>; zones: Array<{ name: string; designer: string }> }>(spec, "get_scene");
    expect(scene.crew.map((a) => a.id)).toEqual(["designer-1", "designer-2", "stylist"]);
    expect(scene.zones.map((z) => [z.name, z.designer])).toEqual([
      ["Sleep zone", "designer-1"],
      ["Work corner", "designer-2"],
    ]);
  });
});

describe("review fixes", () => {
  it("apply_actions takes actions with fields left out: one short action does not refuse the whole batch", async () => {
    const { ctx, ws, lane, plan } = crew();
    const spec = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const tool = spec.tools.find((t) => t.name === "apply_actions")!;
    const actions = [
      box("Bed", -1.5, -1, 1.4, 1.9),
      { type: "setRoom", patch: { wallColor: "#f1ece3" } },
      { type: "addShape", preset: "box", name: "Stool", placement: { kind: "wall", wall: "west" } },
    ];
    // The runners check the input against this shape before the handler runs (the SDK does the same).
    const parsed = z.object(tool.input).safeParse({ actions });
    expect(parsed.success).toBe(true);
    const out = JSON.parse(await tool.handler(parsed.data as Record<string, unknown>)) as Applied;
    expect(out.created.map((c) => c.name)).toEqual(["Bed", "Stool"]);
    expect(ws.snapshot().room.wallColor).toBe("#f1ece3");
    // Still a list of objects with a type: anything else is refused before it reaches the room.
    expect(z.object(tool.input).safeParse({ actions: ["move the bed"] }).success).toBe(false);
    expect(z.object(tool.input).safeParse({ actions: [{ itemId: "x" }] }).success).toBe(false);
    // The SDK leaves out, without a word, a tool whose input it cannot turn into a JSON schema. (zod's own
    // converter stands in for the SDK's here: no test may load the SDK.) The shapes the model learns the
    // fields from must still be in it.
    const schema = JSON.stringify(z.toJSONSchema(z.object(tool.input)));
    for (const field of ["addShape", "placement", "targetId", "setLighting"]) expect(schema).toContain(field);
  });

  it("the shopper replaces the placeholder the plan named, not a later item that shares its noun", async () => {
    const c = crew({ brief: { shop: true, budgetUsd: 500 }, shopping: true, forItemName: "reading chair" });
    await use(designerSpec(c.ctx, c.lane("designer-1"), c.plan.tasks[0]), "apply_actions", { actions: [box("Bed", -1.5, -1, 1.4, 1.9), box("Reading chair", -2.4, 1.4, 0.8, 0.8)] });
    await use(designerSpec(c.ctx, c.lane("designer-2"), c.plan.tasks[1]), "apply_actions", { actions: [box("Desk", 2, -1.5, 1.2, 0.6), box("Desk chair", 2, -0.8, 0.5, 0.5)] });
    const wing: ProductCandidate = { id: "c0", name: "Wing chair", retailer: "Test shop", url: "https://example.com/c0", price: 300, currency: "USD", dims: { w: 0.82, h: 1, d: 0.96 }, dimsSource: "listed", colors: [], style: [], materials: [], mount: "floor", parts: [] };
    const spec = shopperSpec(c.ctx, c.lane("shopper"), c.plan.shopping!, { searchProducts: async () => ({ candidates: [wing], mock: true }), signal: new AbortController().signal });
    await use(spec, "search_products", { query: "wing chair", maxPrice: 300 });
    const out = await use<{ placed: boolean; replaced: { name: string } }>(spec, "place_product", { index: 0 });
    expect(out).toMatchObject({ placed: true, replaced: { name: "Reading chair" } });
    expect(c.ws.snapshot().items.map((it) => it.name).sort()).toEqual(["Bed", "Desk", "Desk chair", "Wing chair"]);
  });

  it("a worker's roster for send_note lists only the lanes a note can reach", () => {
    const { ctx, lane, plan } = crew({ brief: { shop: true }, shopping: true });
    const prompt = designerSpec(ctx, lane("designer-1"), plan.tasks[0]).prompt;
    expect(prompt).toContain("- Work corner (designer-2)");
    expect(prompt).toContain("- Stylist (stylist)");
    for (const id of ["(lead)", "(shopper)", "(inspector)"]) expect(prompt).not.toContain(id);
  });

  it("tells workers that removing an item leaves what stood on it behind", () => {
    expect(WORKER_SYSTEM).toMatch(/Removing an item does not remove what stands on it/);
    // The chat's reference, which the workers read too, must not say the opposite a page later.
    expect(WORKER_SYSTEM).not.toMatch(/removed WITH it/i);
    expect(WORKER_SYSTEM).toContain("rests on that item and moves and turns WITH it.");
  });
});

// ---------- the floor plan ----------

describe("normalizePieces", () => {
  const ZONES = normalizePlan(answer([zone("Sleep zone", -3, -2, 0, 2), zone("Work corner", 0, -2, 3, 2)]), SCENE, BRIEF).zones;
  const pieces = (raw: unknown, scene: CrewScene = SCENE) => normalizePieces(raw, ZONES, scene);

  it("keeps a good piece as it is, with a stable id and its zone's id", () => {
    expect(pieces([BED, DESK])).toEqual([
      { id: "piece-1", name: "Bed", zoneId: "zone-1", x: -2.3, z: -1.05, w: 1.4, d: 1.9, h: 0.6, rotationDeg: 0 },
      { id: "piece-2", name: "Desk", zoneId: "zone-2", x: 1.5, z: -1.7, w: 1.2, d: 0.6, h: 0.6, rotationDeg: 0 },
    ]);
  });

  it("gives a piece the zone it names (lane name or id, any case), even when it stands in another", () => {
    const out = pieces([piece("Desk", "work corner", -1, 0, 1.2, 0.6), piece("Bed", "ZONE-1", 2, 0, 1.4, 1.9), { ...piece("Chair", "", -1, 1, 0.5, 0.5), zone: undefined, zoneId: "zone-2" }]);
    expect(out.map((p) => [p.name, p.zoneId])).toEqual([
      ["Desk", "zone-2"],
      ["Bed", "zone-1"],
      ["Chair", "zone-2"],
    ]);
  });

  it("gives a piece that names no zone of the plan the zone it stands in", () => {
    const out = pieces([piece("Desk", "Kitchen", 2, 0, 1.2, 0.6), piece("Bed", "", -2, 0, 1.4, 1.9), { name: "Chair", x: 1, z: 1, w: 0.5, d: 0.5, h: 0.9, rotationDeg: 0 }]);
    expect(out.map((p) => [p.name, p.zoneId])).toEqual([
      ["Desk", "zone-2"],
      ["Bed", "zone-1"],
      ["Chair", "zone-2"],
    ]);
  });

  it("clamps a position into the room and a size to what furniture can be, in whole centimeters", () => {
    const [far, small, fine] = pieces([piece("Wall of shelves", "", 99, -99, 9, 9, { h: 99 }), piece("Speck", "", -99, 99, 0.01, 0.01, { h: 0.01 }), piece("Desk", "", 1.23456, -1.98765, 1.20499, 0.6049, { h: 0.7449 })]);
    expect(far).toMatchObject({ x: 3, z: -2, w: 4, d: 4, h: 3 });
    expect(small).toMatchObject({ x: -3, z: 2, w: 0.2, d: 0.2, h: 0.1 });
    expect(fine).toMatchObject({ x: 1.23, z: -1.99, w: 1.2, d: 0.6, h: 0.74 });
  });

  it("gives a piece without a usable size an ordinary one, and drops what has no position", () => {
    const out = pieces(["a bed by the window", null, { name: "Ghost", zone: "", x: Number.NaN, z: 0, w: 1, d: 1, h: 1, rotationDeg: 0 }, { name: "Nowhere", zone: "", x: 1 }, { name: "Stool", zone: "", x: 1, z: 1, w: "wide", h: Number.NaN }]);
    // The ids have no gaps where something was dropped.
    expect(out).toEqual([{ id: "piece-1", name: "Stool", zoneId: "zone-2", x: 1, z: 1, w: 0.6, d: 0.6, h: 0.75, rotationDeg: 0 }]);
    expect(pieces("no list")).toEqual([]);
    expect(pieces(undefined)).toEqual([]);
  });

  it("gives every piece its own name, starting with a capital, and a name to one that has none", () => {
    const out = pieces([piece("desk chair", "", 1, 0, 0.5, 0.5), piece("Desk chair", "", 2, 0, 0.5, 0.5), piece("DESK CHAIR", "", 1, 1, 0.5, 0.5), piece("   ", "", 2, 1, 0.5, 0.5)]);
    expect(out.map((p) => p.name)).toEqual(["Desk chair", "Desk chair 2", "DESK CHAIR 3", "Piece 4"]);
    expect(new Set(out.map((p) => p.name.toLowerCase())).size).toBe(4);
  });

  it("an item already in the room keeps its own name and size, and is one piece only", () => {
    const chair = userItem("u1", "Old chair", 2, 1); // 0.5 wide, 0.5 deep, 0.9 high
    const lamp: PlacedItem = { ...userItem("u2", "Wall lamp", 0, -2), mount: "wall" };
    const vase: PlacedItem = { ...userItem("u3", "Vase", 2, 1), supportId: "u1" };
    const scene: CrewScene = { room: ROOM, items: [chair, lamp, vase] };
    const out = pieces(
      [
        piece("Throne", "Work corner", 1, 0.5, 2, 2, { h: 2, rotationDeg: 90, existingId: " u1 " }),
        piece("Second throne", "Work corner", 2, 0.5, 1, 1, { existingId: "u1" }),
        piece("Lamp", "Sleep zone", -1, -1.9, 0.3, 0.3, { existingId: "u2" }),
        piece("Vase", "Work corner", 2, 1, 0.2, 0.2, { existingId: "u3" }),
        piece("Stool", "Work corner", 2.5, -1, 0.4, 0.4, { existingId: "u_gone" }),
      ],
      scene,
    );
    expect(out).toEqual([
      // Moved and turned as the lead says; named and sized as the item is.
      { id: "piece-1", name: "Old chair", zoneId: "zone-2", x: 1, z: 0.5, w: 0.5, d: 0.5, h: 0.9, rotationDeg: 90, existingId: "u1" },
      // An id that is no item in the room: a new piece, with the size the lead gave it.
      { id: "piece-2", name: "Stool", zoneId: "zone-2", x: 2.5, z: -1, w: 0.4, d: 0.4, h: 0.6, rotationDeg: 0 },
    ]);
  });

  it.each([
    [0, 0],
    [90, 90],
    [-90, -90],
    [180, 180],
    [-180, 180],
    [270, -90],
    [-270, 90],
    [360, 0],
    [450, 90],
    [540, 180],
    [-450, -90],
    [179.6, 180],
    [44.4, 44],
    [Number.NaN, 0],
  ])("a rotation of %s degrees is %s (always from -179 to 180)", (given, want) => {
    const [p] = pieces([piece("Desk", "", 1, 0, 1.2, 0.6, { rotationDeg: given })]);
    expect(p.rotationDeg).toBe(want);
    expect(p.rotationDeg).toBeGreaterThan(-180);
    expect(p.rotationDeg).toBeLessThanOrEqual(180);
  });

  // Rounded before it is wrapped: rounded after, -179.6 came out as -180 and the "-180 is 180" rule never saw it.
  it("a rotation of -179.6 degrees is 180, the same facing as 179.6", () => {
    const turned = (given: number) => pieces([piece("Desk", "", 1, 0, 1.2, 0.6, { rotationDeg: given })])[0].rotationDeg;
    expect(turned(-179.6)).toBe(180);
    expect(turned(-179.6)).toBe(turned(179.6));
    // The same just past the half turn, either way round, and a whole turn further on.
    for (const given of [-180.4, 180.4, -539.6, 539.6]) expect(turned(given), `${given}`).toBe(180);
    expect(turned(-179.4)).toBe(-179);
  });

  it("takes no more pieces than a room can hold", () => {
    const many = Array.from({ length: MAX_PIECES + 6 }, (_, i) => piece(`Stool ${i + 1}`, "", 0, 0, 0.3, 0.3));
    const out = pieces(many);
    expect(out).toHaveLength(MAX_PIECES);
    expect(out[MAX_PIECES - 1]).toMatchObject({ id: `piece-${MAX_PIECES}`, name: `Stool ${MAX_PIECES}` });
  });
});

describe("planRemovals", () => {
  const scene: CrewScene = { room: ROOM, items: [userItem("u1", "Old chair", 2, 1), userItem("u2", "Old crate", -2, 1)] };
  const raw = { removeExistingIds: ["u2", "u_gone", "u2", 7, "u1"] };

  it("takes out the listed items that are in the room, each once, when the client does not keep what is there", () => {
    expect(planRemovals(raw, scene, { ...BRIEF, keepExisting: false })).toEqual(["u2", "u1"]);
  });

  it("is ignored when the client keeps what is in the room", () => {
    expect(planRemovals(raw, scene, { ...BRIEF, keepExisting: true })).toEqual([]);
  });

  it("is nothing when the lead gave no list", () => {
    for (const nothing of [null, "remove the crate", {}, { removeExistingIds: "u1" }]) expect(planRemovals(nothing, scene, { ...BRIEF, keepExisting: false })).toEqual([]);
  });
});

describe("normalizePlan with a floor plan", () => {
  const chair = userItem("u1", "Old chair", 2, 1);
  const scene: CrewScene = { room: ROOM, items: [chair] };
  const raw = answer([zone("Sleep zone", -3, -2, 0, 2, { mustHave: ["queen bed"] }), zone("Work corner", 0, -2, 3, 2, { mustHave: ["desk", "bookshelf"] })], {
    pieces: [BED, piece("Nightstand", "Sleep zone", -1.35, -1.75, 0.45, 0.4), piece("Writing desk", "Work corner", 1.5, -1.7, 1.2, 0.6), piece("Old chair", "Work corner", 2.5, 0.4, 0.5, 0.5, { rotationDeg: -90, existingId: "u1" })],
  });

  it("a designer's must-haves are the new pieces the floor plan gives its zone, whatever the zone listed", () => {
    const plan = normalizePlan(raw, scene, BRIEF);
    expect(plan.pieces?.map((p) => [p.id, p.name, p.zoneId])).toEqual([
      ["piece-1", "Bed", "zone-1"],
      ["piece-2", "Nightstand", "zone-1"],
      ["piece-3", "Writing desk", "zone-2"],
      ["piece-4", "Old chair", "zone-2"],
    ]);
    const mustHave = (id: string) => plan.tasks.find((t) => t.id === id)?.mustHave;
    expect(mustHave("task-1")).toEqual(["Bed", "Nightstand"]);
    // The chair is already in the room: nobody has to build it.
    expect(mustHave("task-2")).toEqual(["Writing desk"]);
    // The stylist's list is not furniture on the floor plan.
    expect(mustHave("task-style")).toEqual(["rug", "plant"]);
  });

  it("without pieces the zones' own lists stand, and the plan has no floor plan", () => {
    const plan = normalizePlan({ ...raw, pieces: [] }, scene, BRIEF);
    expect(plan).not.toHaveProperty("pieces");
    expect(plan.tasks.map((t) => t.mustHave)).toEqual([["queen bed"], ["desk", "bookshelf"], ["rug", "plant"]]);
  });

  it("is the same plan when normalized again", () => {
    const once = normalizePlan(raw, scene, BRIEF);
    expect(normalizePlan(once, scene, BRIEF)).toEqual(once);
  });
});

interface Tried {
  ok: boolean;
  problems: string[];
  floorCoveredPct: number;
  triesLeft: number;
  note?: string;
  zones: Array<{ name: string; x1: number; z1: number; x2: number; z2: number }>;
  map: string;
}

describe("the lead's try_layout tool", () => {
  const ZONES = [
    { name: "Sleep zone", x1: -3, z1: -2, x2: 0, z2: 2 },
    { name: "Work corner", x1: 0, z1: -2, x2: 3, z2: 2 },
  ];
  /** A trunk at the foot of the bed, 35 cm into it. */
  const TRUNK_IN_BED = piece("Trunk", "Sleep zone", -2.3, -0.2, 0.8, 0.5);
  const CLEAN = { zones: ZONES, pieces: [BED, DESK] };
  const CLASH = { zones: ZONES, pieces: [BED, DESK, TRUNK_IN_BED] };

  function lead(opts: { brief?: Partial<CrewBrief>; items?: PlacedItem[] } = {}) {
    const events: CrewEventBody[] = [];
    const scene: CrewScene = { room: ROOM, items: opts.items ?? [] };
    const spec = leadSpec({ brief: { ...BRIEF, ...opts.brief }, scene, sceneJson: JSON.stringify({ items: scene.items.map((it) => it.id) }), emit: (e) => void events.push(e) });
    const drafts = () => events.flatMap((e) => (e.type === "plan.draft" ? [e] : []));
    const lines = () => events.flatMap((e) => (e.type === "agent.tool" ? [e] : []));
    return { spec, scene, events, drafts, lines };
  }

  it("takes a draft in the shape the lead is asked for", () => {
    const tool = lead().spec.tools.find((t) => t.name === "try_layout")!;
    expect(z.object(tool.input).safeParse(CLEAN).success).toBe(true);
    expect(z.object(tool.input).safeParse({ ...CLEAN, removeExistingIds: ["u1"] }).success).toBe(true);
    // A piece without its numbers is refused before it is drawn.
    expect(z.object(tool.input).safeParse({ zones: ZONES, pieces: [{ name: "Bed", zone: "Sleep zone" }] }).success).toBe(false);
  });

  it("a clean draft answers ok, and is shown as a draft with no problems", async () => {
    const { spec, drafts, lines } = lead();
    const out = await use<Tried>(spec, "try_layout", CLEAN);
    expect(out).toMatchObject({ ok: true, problems: [], triesLeft: MAX_PLAN_TRIES - 1, zones: ZONES });
    expect(out.note).toBeUndefined();
    // The bed and the desk on 24 m² of floor.
    expect(out.floorCoveredPct).toBe(14);
    expect(drafts()).toEqual([
      {
        type: "plan.draft",
        agentId: "lead",
        attempt: 1,
        zones: [expect.objectContaining({ id: "zone-1", name: "Sleep zone", rect: { x1: -3, z1: -2, x2: 0, z2: 2 } }), expect.objectContaining({ id: "zone-2", name: "Work corner", rect: { x1: 0, z1: -2, x2: 3, z2: 2 } })],
        pieces: [
          { id: "piece-1", name: "Bed", zoneId: "zone-1", x: -2.3, z: -1.05, w: 1.4, d: 1.9, h: 0.6, rotationDeg: 0 },
          { id: "piece-2", name: "Desk", zoneId: "zone-2", x: 1.5, z: -1.7, w: 1.2, d: 0.6, h: 0.6, rotationDeg: 0 },
        ],
        problems: [],
      },
    ]);
    // One line in the lead's lane, with nothing flagged.
    expect(lines()).toEqual([{ type: "agent.tool", agentId: "lead", tool: "try_layout", summary: expect.any(String) }]);
  });

  it("a draft with two pieces standing in each other answers not ok, names the overlap, and is shown with its problems", async () => {
    const { spec, drafts, lines } = lead();
    const out = await use<Tried>(spec, "try_layout", CLASH);
    expect(out.ok).toBe(false);
    expect(out.problems).toContainEqual(expect.stringContaining("Trunk overlaps Bed"));
    expect(out.triesLeft).toBe(MAX_PLAN_TRIES - 1);
    expect(drafts()).toHaveLength(1);
    expect(drafts()[0]).toMatchObject({ agentId: "lead", attempt: 1, problems: out.problems });
    expect(drafts()[0].pieces.map((p) => p.name)).toEqual(["Bed", "Desk", "Trunk"]);
    // The lane shows what was wrong with it.
    expect(lines()).toHaveLength(1);
    expect(lines()[0].chips).toContainEqual({ status: "failed", label: expect.stringContaining("Trunk overlaps Bed") });
  });

  it("answers with a map of the room as the draft has it, and the lead's first message has the room as it is", async () => {
    const chair = userItem("u1", "Old chair", 2, 0.4);
    const { spec, scene } = lead({ items: [chair] });
    expect(spec.prompt).toContain(floorMap(scene));
    const out = await use<Tried>(spec, "try_layout", CLEAN);
    for (const name of ["Bed", "Desk", "Old chair"]) expect(out.map).toContain(name);
    // The start scene has no bed yet: the map in the answer is of the draft.
    expect(floorMap(scene)).not.toContain("Bed");
    expect(out.map.split("\n").length).toBeGreaterThan(40); // a 4 m deep room at one row per 10 cm
  });

  it("counts the tries, and after the last one tells the lead to answer with what it has", async () => {
    const { spec, drafts } = lead();
    const answers: Tried[] = [];
    for (let i = 0; i < MAX_PLAN_TRIES; i++) answers.push(await use<Tried>(spec, "try_layout", CLASH));
    expect(answers.map((a) => a.triesLeft)).toEqual(Array.from({ length: MAX_PLAN_TRIES }, (_, i) => MAX_PLAN_TRIES - 1 - i));
    expect(answers.slice(0, -1).map((a) => a.note)).toEqual(Array.from({ length: MAX_PLAN_TRIES - 1 }, () => undefined));
    const last = answers[answers.length - 1];
    expect(last.triesLeft).toBe(0);
    expect(last.note).toEqual(expect.stringMatching(/answer/i));
    expect(drafts().map((d) => d.attempt)).toEqual(Array.from({ length: MAX_PLAN_TRIES }, (_, i) => i + 1));
  });

  it("a try past the last one is refused: nothing is tested, drawn or counted", async () => {
    const { spec, drafts } = lead();
    for (let i = 0; i < MAX_PLAN_TRIES; i++) await use<Tried>(spec, "try_layout", CLASH);
    const extra = await use<Tried>(spec, "try_layout", CLEAN);
    expect(extra).toMatchObject({ ok: false, triesLeft: 0, problems: [expect.stringMatching(/no tries left/i)] });
    expect(drafts()).toHaveLength(MAX_PLAN_TRIES);
  });

  it("a last try that is clean needs no such telling", async () => {
    const { spec } = lead();
    let last: Tried | undefined;
    for (let i = 0; i < MAX_PLAN_TRIES; i++) last = await use<Tried>(spec, "try_layout", CLEAN);
    expect(last).toMatchObject({ ok: true, triesLeft: 0 });
    expect(last?.note).toBeUndefined();
  });

  it("a draft without pieces is not a clean plan", async () => {
    const { spec, drafts } = lead();
    const out = await use<Tried>(spec, "try_layout", { zones: ZONES, pieces: [] });
    expect(out.ok).toBe(false);
    expect(out.problems.length).toBeGreaterThan(0);
    expect(drafts()[0]).toMatchObject({ pieces: [], problems: out.problems });
  });

  it("takes an item out of the draft only when the client does not keep what is in the room", async () => {
    const chair = userItem("u1", "Old chair", 2, 0.4);
    const kept = lead({ items: [chair] });
    const refused = await use<Tried>(kept.spec, "try_layout", { ...CLEAN, removeExistingIds: ["u1"] });
    // Told that nothing can be removed, and the chair is still drawn.
    expect(refused.ok).toBe(false);
    expect(refused.problems).toHaveLength(1);
    expect(refused.map).toContain("Old chair");

    const free = lead({ items: [chair], brief: { keepExisting: false } });
    const removed = await use<Tried>(free.spec, "try_layout", { ...CLEAN, removeExistingIds: ["u1"] });
    expect(removed).toMatchObject({ ok: true, problems: [] });
    expect(removed.map).not.toContain("Old chair");
    // An id that is no item in the room is said, not passed over.
    const unknown = await use<Tried>(free.spec, "try_layout", { ...CLEAN, removeExistingIds: ["u_gone"] });
    expect(unknown.ok).toBe(false);
    expect(unknown.problems).toHaveLength(1);
  });

  it("draws an item the draft moves at its planned place", async () => {
    // The chair stands inside the south door; the draft moves it to the east wall, facing west.
    const chair = userItem("u1", "Old chair", 2, 1.5);
    const { spec } = lead({ items: [chair] });
    const left = await use<Tried>(spec, "try_layout", CLEAN);
    expect(left.ok).toBe(false);
    expect(left.problems).toContainEqual(expect.stringContaining("Old chair"));
    const moved = await use<Tried>(spec, "try_layout", { zones: ZONES, pieces: [BED, DESK, piece("Chair", "Work corner", 2.7, 0, 9, 9, { rotationDeg: -90, existingId: "u1" })] });
    expect(moved).toMatchObject({ ok: true, problems: [] });
  });
});

describe("the crew with a floor plan", () => {
  const TEXT = "The bed cannot stand at x -2.3: the radiator is there.";

  it("send_note reaches the lead only when the plan has pieces for it to change", async () => {
    const plain = crew();
    plain.lane("lead");
    const refused = await use<{ delivered: boolean; reason: string }>(designerSpec(plain.ctx, plain.lane("designer-1"), plain.plan.tasks[0]), "send_note", { to: "lead", text: TEXT });
    expect(refused.delivered).toBe(false);
    expect(refused.reason).toContain("Lead designer");
    expect(plain.events.filter((e) => e.type === "agent.note")).toEqual([]);

    const planned = crew({ pieces: [BED, DESK] });
    const lead = planned.lane("lead");
    const d1 = designerSpec(planned.ctx, planned.lane("designer-1"), planned.plan.tasks[0]);
    expect(await use(d1, "send_note", { to: "Lead designer", text: TEXT })).toEqual({ delivered: true, to: "Lead designer" });
    expect(planned.events.filter((e) => e.type === "agent.note")).toEqual([{ type: "agent.note", agentId: "designer-1", toAgentId: "lead", text: TEXT }]);
    // The lead reads it when it is called back.
    const back = leadFixSpec(planned.ctx, lead, { findings: [] });
    expect((await use<{ inbox: unknown[] }>(back, "get_scene")).inbox).toEqual([{ from: "Sleep zone", text: TEXT }]);
    // Still nobody writes to the inspector.
    expect((await use<{ delivered: boolean }>(d1, "send_note", { to: "inspector", text: TEXT })).delivered).toBe(false);
  });

  it("a designer's first message has its pieces, the lead to write to, and the floor map", () => {
    const { ctx, lane, plan } = crew({ pieces: [BED, DESK], items: [userItem("u1", "Old chair", 2, 0.4)] });
    const prompt = designerSpec(ctx, lane("designer-1"), plan.tasks[0]).prompt;
    expect(plan.tasks[0].mustHave).toEqual(["Bed"]);
    expect(prompt).toContain(pieceLine(plan.pieces![0]));
    expect(prompt).toContain("(lead)");
    expect(prompt).toContain(ctx.ws.map());
    expect(ctx.ws.map()).toContain("Old chair");
  });

  it("the lead called back works with the workers' prompt and tools, under its own limits", () => {
    const { ctx, lane, plan } = crew({ pieces: [BED, DESK] });
    const order = { instruction: "Slide the desk 0.5 m east.", findings: [{ id: "overlap:a:b", message: "Desk overlaps Bed by 10 cm" }] };
    const spec = leadFixSpec(ctx, lane("lead"), order, [{ from: "Work corner", text: "The desk has no room for a chair." }]);
    const worker = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const definition = (s: AgentSpec) => s.tools.map((t) => ({ name: t.name, description: t.description, input: Object.keys(t.input) }));
    expect(spec.agentId).toBe("lead");
    // The same cached prefix as every other worker.
    expect(spec.system).toBe(WORKER_SYSTEM);
    expect(definition(spec)).toEqual(definition(worker));
    expect(spec.tools.map((t) => t.name)).toEqual(["get_scene", "apply_actions", "check_layout", "send_note"]);
    expect(spec.schema).toBeUndefined();
    // Not the planning stint's limits, and not a worker's.
    expect(spec).toMatchObject(AGENT_LIMITS.leadFix);
    expect(AGENT_LIMITS.leadFix).not.toEqual(AGENT_LIMITS.worker);
    expect(AGENT_LIMITS.leadFix).not.toEqual(AGENT_LIMITS.lead);
    for (const fact of ["Slide the desk 0.5 m east.", "Desk overlaps Bed by 10 cm", "The desk has no room for a chair.", ctx.ws.map(), pieceLine(plan.pieces![1])]) expect(spec.prompt).toContain(fact);
  });

  it("the lead called back may move a designer's piece, which the neighbouring designer may not; the floor plan follows", async () => {
    const { ctx, ws, lane, plan, events } = crew({ pieces: [BED, DESK] });
    const d1 = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    const d2 = designerSpec(ctx, lane("designer-2"), plan.tasks[1]);
    const lead = leadFixSpec(ctx, lane("lead"), { findings: [] });
    const built = await use<Applied>(d2, "apply_actions", { actions: [box("Desk", 1.5, -1.7, 1.2, 0.6)] });
    const move = { type: "move", itemId: built.created[0].id, placement: { kind: "at", x: 2, z: -1.7 } };

    const neighbour = await use<Applied>(d1, "apply_actions", { actions: [move] });
    expect(neighbour.results).toEqual([]);
    expect(neighbour.skipped).toHaveLength(1);
    expect(ws.snapshot().items[0].position).toMatchObject({ x: 1.5, z: -1.7 });

    const moved = await use<Applied>(lead, "apply_actions", { actions: [move] });
    expect(moved.skipped).toEqual([]);
    expect(moved.results).toEqual([expect.objectContaining({ status: "ok" })]);
    expect(ws.snapshot().items[0].position).toMatchObject({ x: 2, z: -1.7 });
    // What the lead moved is where the plan now has it: the desk is not "off plan" at its new place.
    const plans = events.flatMap((e) => (e.type === "plan" ? [e.plan] : []));
    expect(plans).toHaveLength(1);
    expect(plans[0].pieces?.find((p) => p.name === "Desk")).toMatchObject({ id: "piece-2", x: 2, z: -1.7 });
    const check = await use<Checked>(lead, "check_layout");
    expect(check.findings.filter((f) => f.id.startsWith("off-plan:piece-2"))).toEqual([]);
  });

  it("check_layout holds a designer to its pieces: one finding for a piece not built, none once it stands on its place", async () => {
    const { ctx, lane, plan } = crew({ pieces: [BED, DESK] });
    const d1 = designerSpec(ctx, lane("designer-1"), plan.tasks[0]);
    lane("designer-2");
    const before = await use<Checked>(d1, "check_layout");
    // The bed is on its must-have list too, but a piece of the floor plan is reported once, as off the plan.
    expect(before.findings.map((f) => [f.kind, f.id, f.yours])).toEqual([["off-plan", "off-plan:piece-1:missing", true]]);
    expect(before.passed).not.toContain("Built to the floor plan");

    await use(d1, "apply_actions", { actions: [box("Bed", -2.3, -1.05, 1.4, 1.9)] });
    expect((await use<Checked>(d1, "check_layout")).findings).toEqual([]);

    // Half a meter from its place it is the designer's to put back.
    const scene = await use<{ scene: { items: Array<{ id: string; name: string }> } }>(d1, "get_scene");
    await use(d1, "apply_actions", { actions: [{ type: "move", itemId: scene.scene.items[0].id, placement: { kind: "at", x: -1.8, z: -1.05 } }] });
    const off = await use<Checked>(d1, "check_layout");
    expect(off.findings.map((f) => [f.kind, f.id, f.yours, f.owner?.id])).toEqual([["off-plan", "off-plan:piece-1:place", true, "designer-1"]]);
  });

  it("the inspector is told the lead can fix things when there is a floor plan, and gets the floor map", async () => {
    const { ctx, lane, plan } = crew({ pieces: [BED, DESK] });
    lane("designer-1");
    await use(designerSpec(ctx, lane("designer-2"), plan.tasks[1]), "apply_actions", { actions: [box("Desk", 1.5, -1.7, 1.2, 0.6)] });
    const scene = await use<{ crew: Array<{ id: string }>; map: string }>(inspectorSpec(ctx, lane("inspector"), 1, 2), "get_scene");
    expect(scene.crew.map((a) => a.id)).toEqual(["lead", "designer-1", "designer-2", "stylist"]);
    expect(scene.map).toBe(ctx.ws.map());
    expect(scene.map).toContain("Desk");
  });
});

// ---------- the placement consultant ----------

/** The two halves of ROOM as the lead writes them to try_layout. */
const HALVES = [
  { name: "Sleep zone", x1: -3, z1: -2, x2: 0, z2: 2 },
  { name: "Work corner", x1: 0, z1: -2, x2: 3, z2: 2 },
];
/** The lead's answer with BED and DESK: clean for the code, and two things for the placement rules to notice. */
const FIRST_ANSWER = answer([zone("Sleep zone", -3, -2, 0, 2), zone("Work corner", 0, -2, 3, 2)], { pieces: [BED, DESK] });
const BED_NOTE = "Bed is a double with one long side against a wall: one sleeper climbs over the other";
const DESK_NOTE = "At Desk you sit with your back to the south door";
/** The same room put right: a single bed out of the door's line, the desk on the east wall with the door at the sitter's side. */
const SINGLE = piece("Single bed", "Sleep zone", -2.55, -1.05, 0.9, 1.9);
const DESK_EAST = piece("Desk", "Work corner", 2.7, -1, 1.2, 0.6, { rotationDeg: -90 });
/** A trunk at the foot of the bed, 35 cm into it. */
const TRUNK = piece("Trunk", "Sleep zone", -2.3, -0.2, 0.8, 0.5);

describe("readConsult", () => {
  const change = (n: number, extra: Record<string, unknown> = {}) => ({ piece: `Piece ${n}`, principle: `principle ${n}`, change: `Move piece ${n} to the east wall.`, ...extra });
  const NOTHING = { changes: [], accepted: [], summary: "" };

  it("takes the first three changes, in the consultant's order, and its summary", () => {
    const read = readConsult({ rulings: [], verdict: "revise", changes: [change(1), change(2), change(3), change(4), change(5)], summary: "Mostly good." });
    expect(MAX_CONSULT_CHANGES).toBe(3);
    expect(read).toEqual({ changes: [change(1), change(2), change(3)], accepted: [], summary: "Mostly good." });
  });

  it("drops a change that does not say what to do, and it does not count towards the three", () => {
    const read = readConsult({ changes: [change(1, { change: "   " }), "move the bed", null, change(2), { piece: "Bed", principle: "bed in the door's line" }, change(3), change(4), change(5)] });
    expect(read.changes.map((c) => c.piece)).toEqual(["Piece 2", "Piece 3", "Piece 4"]);
  });

  it("gives a change that names no piece or principle plain words for them", () => {
    expect(readConsult({ changes: [{ change: "Swap the bed and the desk." }] }).changes).toEqual([{ piece: "The layout", principle: "placement", change: "Swap the bed and the desk." }]);
  });

  it("shows an accepted observation with its reason; one without a reason, or one it asked to change, is not shown", () => {
    const read = readConsult({
      rulings: [
        { observation: "Bed is a double with one long side against a wall", ruling: "accept", why: "The window takes the only other wall the bed fits on." },
        { observation: "Desk has its back to the door", ruling: "change", why: "" },
        { observation: "Sofa has no wall behind it", ruling: "accept", why: "   " },
        { observation: "", ruling: "accept", why: "No observation to hang it on." },
        { observation: "Armchair has no wall behind it", ruling: "Accepted", why: "It backs onto the bookshelf." },
        "accept everything",
      ],
      verdict: "revise",
      changes: [change(1)],
      summary: "",
    });
    expect(read.accepted).toEqual([
      "Left as it is: Bed is a double with one long side against a wall. The window takes the only other wall the bed fits on.",
      "Left as it is: Armchair has no wall behind it. It backs onto the bookshelf.",
    ]);
    expect(read.changes).toEqual([change(1)]);
  });

  it("shows at most four accepted observations", () => {
    const rulings = Array.from({ length: 7 }, (_, i) => ({ observation: `Observation ${i + 1}`, ruling: "accept", why: `Reason ${i + 1}.` }));
    expect(readConsult({ rulings }).accepted).toEqual([1, 2, 3, 4].map((n) => `Left as it is: Observation ${n}. Reason ${n}.`));
  });

  it("folds whitespace and cuts what runs on: a change to 400 characters, a piece to 60, a summary to 400", () => {
    const read = readConsult({ changes: [{ piece: "p".repeat(200), principle: "q".repeat(200), change: `  Move\n the   bed. ${"x".repeat(600)}` }], summary: `Calm\n\nand   clear. ${"y".repeat(600)}` });
    expect(read.changes[0].piece).toHaveLength(60);
    expect(read.changes[0].principle).toHaveLength(80);
    expect(read.changes[0].change).toHaveLength(400);
    expect(read.changes[0].change.startsWith("Move the bed. xxx")).toBe(true);
    expect(read.summary).toHaveLength(400);
    expect(read.summary.startsWith("Calm and clear. yyy")).toBe(true);
  });

  it("is nothing at all for what is not the consultant's answer", () => {
    for (const junk of [null, undefined, "good", 7, [], [change(1)], { changes: "none", rulings: 7 }, { changes: { 0: change(1) }, rulings: { 0: { observation: "a", ruling: "accept", why: "b" } } }]) {
      expect(readConsult(junk), JSON.stringify(junk)).toEqual(NOTHING);
    }
  });
});

describe("the placement consultant's spec", () => {
  const consult = (pieces: unknown[], opts: { scene?: CrewScene; brief?: CrewBrief; removed?: string[] } = {}) => {
    const scene = opts.scene ?? SCENE;
    const brief = opts.brief ?? BRIEF;
    const plan = normalizePlan({ ...FIRST_ANSWER, pieces }, scene, brief);
    return { plan, scene, spec: consultantSpec({ brief, scene, plan, removed: opts.removed ?? [] }) };
  };

  it("judges and does not build: no tools, an answer in its own schema, its own lane and limits", () => {
    const { spec } = consult([BED, DESK]);
    expect(spec).toMatchObject({ agentId: "consultant", system: CONSULTANT_SYSTEM, tools: [], ...AGENT_LIMITS.consultant });
    expect(spec.schema).toBe(ConsultSchema);
    expect(consultantInfo()).toEqual({ id: "consultant", role: "consultant", name: "Feng shui consultant", color: LANE_COLORS.consultant, task: "Review the plan: flow and placement" });
    // It is not one of the lanes that build: the roster of a plan never lists it.
    expect(crewRoster(normalizePlan(FIRST_ANSWER, SCENE, BRIEF)).map((a) => a.id)).not.toContain("consultant");
  });

  it("its prompt carries the brief, every piece, the room drawn as the plan has it and what geometry noticed about that room", () => {
    const { spec, plan } = consult([BED, DESK]);
    const drawn = draftScene(SCENE, plan.pieces!, []);
    expect(spec.prompt).toContain(BRIEF.text);
    for (const p of plan.pieces!) expect(spec.prompt).toContain(pieceLine(p));
    // Nobody has built anything: the map is of the draft, with pieces the room does not hold yet.
    expect(SCENE.items).toEqual([]);
    expect(spec.prompt).toContain(floorMap(drawn));
    expect(floorMap(drawn)).toMatch(/^A = Bed\b/m);
    const noticed = placementNotes(drawn).map((n) => n.message);
    expect(noticed).toEqual([BED_NOTE, DESK_NOTE]);
    expect(spec.prompt).toContain(`What simple geometry noticed about this plan:\n- ${BED_NOTE}\n- ${DESK_NOTE}\n`);
  });

  it("says that geometry noticed nothing when it did not", () => {
    const { spec } = consult([SINGLE, DESK_EAST]);
    expect(spec.prompt).toContain("Simple geometry noticed nothing about this plan");
    expect(spec.prompt).not.toContain("What simple geometry noticed");
  });

  it("judges what is already in the room where the plan puts it, and leaves out what the plan takes out", () => {
    // An old sofa in the middle of the floor with nothing behind it, and an old desk whose sitter has the door behind them.
    const oldSofa: PlacedItem = { ...userItem("u_sofa", "Old sofa", -1, 0.5), dims: { w: 1.8, h: 0.8, d: 0.9 } };
    const oldDesk: PlacedItem = { ...userItem("u_desk", "Old desk", 1.5, -1.7), dims: { w: 1.2, h: 0.75, d: 0.6 } };
    const scene: CrewScene = { room: ROOM, items: [oldSofa, oldDesk] };
    const brief = { ...BRIEF, keepExisting: false };
    expect(placementNotes(scene).map((n) => n.message)).toEqual(["Old sofa has no wall behind it", "At Old desk you sit with your back to the south door"]);
    // The plan turns the old desk onto the east wall.
    const pieces = [SINGLE, piece("Old desk", "Work corner", 2.7, -1, 9, 9, { rotationDeg: -90, existingId: "u_desk" })];

    const kept = consult(pieces, { scene, brief });
    expect(kept.spec.prompt).toContain("- Old sofa has no wall behind it");
    expect(kept.spec.prompt).not.toContain("you sit with your back");
    expect(placementCount(scene, { plan: kept.plan, removed: [] })).toBe(1);

    const cleared = consult(pieces, { scene, brief, removed: ["u_sofa"] });
    expect(cleared.spec.prompt).not.toContain("Old sofa");
    expect(cleared.spec.prompt).toContain("Simple geometry noticed nothing about this plan");
    expect(placementCount(scene, { plan: cleared.plan, removed: ["u_sofa"] })).toBe(0);
  });
});

describe("the lead's second pass", () => {
  const CHANGES = [
    { piece: "Desk", principle: "desk with its back to the door", change: "Turn the desk onto the east wall: center x 2.7, z -1, rotation -90." },
    { piece: "Bed", principle: "double with one side shut in", change: "Pull the bed 0.6 m off the west wall." },
  ];
  function second(triesSoFar?: number) {
    const events: CrewEventBody[] = [];
    const drafts: LeadDraft[] = [];
    const spec = leadSpec({ brief: BRIEF, scene: SCENE, sceneJson: '{"items":[]}', emit: (e) => void events.push(e), drafts, review: { answer: FIRST_ANSWER, changes: CHANGES }, ...(triesSoFar === undefined ? {} : { triesSoFar }) });
    const attempts = () => events.flatMap((e) => (e.type === "plan.draft" ? [e.attempt] : []));
    const lines = () => events.flatMap((e) => (e.type === "agent.tool" ? [e.summary] : []));
    return { spec, drafts, attempts, lines };
  }

  it("is told this is its second pass, with its first answer and the consultant's changes in order", () => {
    const { prompt } = second().spec;
    expect(prompt).toContain("This is your second pass.");
    const own = prompt.split("<your_plan>\n")[1].split("\n</your_plan>")[0];
    expect(JSON.parse(own)).toEqual(FIRST_ANSWER);
    expect(prompt).toContain(`1. Desk: ${CHANGES[0].change} (${CHANGES[0].principle})\n2. Bed: ${CHANGES[1].change} (${CHANGES[1].principle})\n`);
    // The brief and the room are there again: the second pass starts from nothing but its prompt.
    expect(prompt).toContain(BRIEF.text);
    expect(prompt).toContain(floorMap(SCENE));
    // The first pass is told none of this.
    const first = leadSpec({ brief: BRIEF, scene: SCENE, sceneJson: '{"items":[]}' }).prompt;
    for (const part of ["second pass", "<your_plan>", CHANGES[0].change]) expect(first).not.toContain(part);
    expect(first).toContain("Draw the floor plan, test it with try_layout until it is clean, then answer with the plan.");
    expect(prompt).not.toContain("Draw the floor plan, test it with try_layout until it is clean, then answer with the plan.");
  });

  it("works under its own limits, with the first pass's system prompt, tool and answer shape", () => {
    const { spec } = second();
    const first = leadSpec({ brief: BRIEF, scene: SCENE, sceneJson: '{"items":[]}' });
    expect(spec).toMatchObject({ agentId: "lead", system: LEAD_SYSTEM, ...AGENT_LIMITS.leadRevise });
    expect(first).toMatchObject({ agentId: "lead", system: LEAD_SYSTEM, ...AGENT_LIMITS.lead });
    expect(AGENT_LIMITS.leadRevise).not.toEqual(AGENT_LIMITS.lead);
    expect(spec.schema).toBe(PlanOutSchema);
    expect(first.schema).toBe(PlanOutSchema);
    expect(spec.tools.map((t) => [t.name, t.description])).toEqual(first.tools.map((t) => [t.name, t.description]));
  });

  it("numbers its tries on from the first pass's, and has three of them", async () => {
    const { spec, drafts, attempts, lines } = second(2);
    const answers: Tried[] = [];
    for (let i = 0; i < MAX_REVISE_TRIES; i++) answers.push(await use<Tried>(spec, "try_layout", { zones: HALVES, pieces: [BED, DESK, TRUNK] }));
    expect(MAX_REVISE_TRIES).toBe(3);
    expect(MAX_REVISE_TRIES).toBeLessThan(MAX_PLAN_TRIES);
    expect(attempts()).toEqual([3, 4, 5]);
    expect(drafts.map((d) => d.attempt)).toEqual([3, 4, 5]);
    expect(lines().map((l) => l.split(":")[0])).toEqual(["Tried floor plan 3", "Tried floor plan 4", "Tried floor plan 5"]);
    expect(answers.map((a) => a.triesLeft)).toEqual([2, 1, 0]);
    // Only the last try that still has problems tells the lead to answer with what it has.
    expect(answers.map((a) => typeof a.note)).toEqual(["undefined", "undefined", "string"]);
    expect(answers[2].note).toMatch(/last try/i);
  });

  it("counts from one when it is not told how many tries came before", async () => {
    const { spec, attempts } = second();
    const out = await use<Tried>(spec, "try_layout", { zones: HALVES, pieces: [BED, DESK] });
    expect(attempts()).toEqual([1]);
    expect(out.triesLeft).toBe(MAX_REVISE_TRIES - 1);
  });
});

describe("try_layout's advice", () => {
  const lead = () => leadSpec({ brief: BRIEF, scene: SCENE, sceneJson: '{"items":[]}' });
  type Advised = Tried & { advice: string[] };

  it("answers with what the placement rules notice about the draft, which does not make a clean draft fail", async () => {
    const out = await use<Advised>(lead(), "try_layout", { zones: HALVES, pieces: [BED, DESK] });
    expect(out).toMatchObject({ ok: true, problems: [] });
    expect(out.advice).toEqual([BED_NOTE, DESK_NOTE]);
  });

  it("is empty for a draft the rules have nothing to say about, and follows the draft from try to try", async () => {
    const spec = lead();
    expect((await use<Advised>(spec, "try_layout", { zones: HALVES, pieces: [BED, DESK] })).advice).toHaveLength(2);
    expect((await use<Advised>(spec, "try_layout", { zones: HALVES, pieces: [BED, DESK_EAST] })).advice).toEqual([BED_NOTE]);
    expect(await use<Advised>(spec, "try_layout", { zones: HALVES, pieces: [SINGLE, DESK_EAST] })).toMatchObject({ ok: true, problems: [], advice: [] });
  });

  it("is about the room the draft describes: what is already there counts, what the draft removes does not", async () => {
    const oldSofa: PlacedItem = { ...userItem("u_sofa", "Old sofa", -1, 0.5), dims: { w: 1.8, h: 0.8, d: 0.9 } };
    const spec = leadSpec({ brief: { ...BRIEF, keepExisting: false }, scene: { room: ROOM, items: [oldSofa] }, sceneJson: '{"items":[]}' });
    expect((await use<Advised>(spec, "try_layout", { zones: HALVES, pieces: [DESK_EAST] })).advice).toEqual(["Old sofa has no wall behind it"]);
    expect((await use<Advised>(spec, "try_layout", { zones: HALVES, pieces: [DESK_EAST], removeExistingIds: ["u_sofa"] })).advice).toEqual([]);
  });
});

describe("settlePlan: the plan a run builds from", () => {
  const CLEAN = FIRST_ANSWER;
  /** The lead's answer after it changed its plan without testing it: the trunk stands in the bed. */
  const CHANGED = { ...FIRST_ANSWER, concept: "The answer's own words.", pieces: [BED, DESK, TRUNK] };
  const draft = (attempt: number, pieces: unknown[], removeExistingIds: string[] = []): LeadDraft => ({ attempt, pieces, removeExistingIds });
  const names = (plan: CrewPlan) => plan.pieces?.map((p) => p.name);

  it("is the lead's answer when the code finds nothing wrong with it, whatever it tried on the way", () => {
    const out = settlePlan(CLEAN, [draft(1, [BED, DESK, TRUNK])], SCENE, BRIEF);
    expect(out).toEqual({ plan: normalizePlan(CLEAN, SCENE, BRIEF), removed: [] });
    expect(out.note).toBeUndefined();
  });

  it("keeps the floor plan that was tested when the answer changed it into one with problems, under the answer's own zones and words", () => {
    const out = settlePlan(CHANGED, [draft(1, [BED, DESK, TRUNK]), draft(2, [BED, DESK])], SCENE, BRIEF);
    expect(names(out.plan)).toEqual(["Bed", "Desk"]);
    expect(out.plan.concept).toBe("The answer's own words.");
    expect(out.plan.zones.map((z) => z.name)).toEqual(["Sleep zone", "Work corner"]);
    // The designers' lists follow the pieces that were kept: nobody is asked for the trunk.
    expect(out.plan.tasks.map((t) => t.mustHave)).toEqual([["Bed"], ["Desk"], ["rug", "plant"]]);
    expect(out.note).toMatch(/^Kept floor plan 2, the one that was tested: the answer changed it and had \d+ problems?$/);
  });

  it("keeps the answer, problems and all, when none of its tries does better", () => {
    for (const drafts of [[], [draft(1, [BED, DESK, TRUNK])]]) {
      const out = settlePlan(CHANGED, drafts, SCENE, BRIEF);
      expect(names(out.plan)).toEqual(["Bed", "Desk", "Trunk"]);
      expect(out.note).toBeUndefined();
    }
  });

  it("of several tries it keeps the one with the fewest problems, and the earlier of two that are level", () => {
    const out = settlePlan(CHANGED, [draft(1, [BED, DESK, TRUNK]), draft(2, [SINGLE, DESK]), draft(3, [BED, DESK_EAST])], SCENE, BRIEF);
    expect(names(out.plan)).toEqual(["Single bed", "Desk"]);
    expect(out.note).toContain("Kept floor plan 2");
  });

  it("an answer that left the floor plan out gets the pieces of its clean try", () => {
    const out = settlePlan({ ...FIRST_ANSWER, pieces: [] }, [draft(1, [BED, DESK, TRUNK]), draft(2, [BED, DESK])], SCENE, BRIEF);
    expect(names(out.plan)).toEqual(["Bed", "Desk"]);
    expect(out.note).toContain("Kept floor plan 2");
    // Without a try to fall back on it is a plan without a floor plan, as the lead gave it.
    expect(settlePlan({ ...FIRST_ANSWER, pieces: [] }, [], SCENE, BRIEF).plan).not.toHaveProperty("pieces");
  });

  it("takes out what the kept try took out, not what the answer said", () => {
    // An old chair stands where the desk is drawn. The clean try removed it; the answer forgot to.
    const scene: CrewScene = { room: ROOM, items: [userItem("u1", "Old chair", 1.5, -1.7)] };
    const brief = { ...BRIEF, keepExisting: false };
    const out = settlePlan(CLEAN, [draft(1, [BED, DESK], ["u1"])], scene, brief);
    expect(out.removed).toEqual(["u1"]);
    expect(out.note).toContain("Kept floor plan 1");
    // An answer that removes it itself needs no rescue.
    expect(settlePlan({ ...CLEAN, removeExistingIds: ["u1"] }, [], scene, brief)).toMatchObject({ removed: ["u1"] });
  });

  it("an answer that is no plan at all is the one-zone plan, whatever was tried", () => {
    for (const nothing of [null, undefined, "a plan"]) {
      const out = settlePlan(nothing, [draft(1, [BED, DESK])], SCENE, BRIEF);
      expect(out).toEqual({ plan: fallbackPlan(SCENE, BRIEF), removed: [] });
    }
  });

  it("a picked style's palette replaces the lead's; without a style, or with one nobody knows, the lead's stands", () => {
    const style = crewStyle("cyberpunk")!;
    const own = [
      { name: "Oak", hex: "#b98f62" },
      { name: "Linen", hex: "#e8e1d4" },
      { name: "Sage", hex: "#7d9a7e" },
    ];
    const styled = settlePlan(CLEAN, [], SCENE, { ...BRIEF, style: "cyberpunk" });
    expect(styled.plan.palette).toEqual(style.palette);
    // A copy: a run that renames a color must not rename it for every later run.
    expect(styled.plan.palette[0]).not.toBe(style.palette[0]);
    expect(settlePlan(CLEAN, [], SCENE, BRIEF).plan.palette).toEqual(own);
    expect(settlePlan(CLEAN, [], SCENE, { ...BRIEF, style: "brutalist-barn" }).plan.palette).toEqual(own);
    // The same when the tested floor plan is what the run builds from, and for a style with more colors than a lead may choose.
    expect(settlePlan(CHANGED, [draft(2, [BED, DESK])], SCENE, { ...BRIEF, style: "cyberpunk" }).plan.palette).toEqual(style.palette);
    expect(settlePlan(CLEAN, [], SCENE, { ...BRIEF, style: "pop" }).plan.palette).toHaveLength(6);
  });
});
