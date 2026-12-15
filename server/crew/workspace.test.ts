import { describe, expect, it } from "vitest";
import type { PlacedItem, ProductCandidate, Room } from "../../src/shared/types";
import type { CrewEventBody, CrewPiece, CrewPlan, CrewZone } from "../../src/shared/crewTypes";
import { Workspace, type AgentCtx } from "./workspace";

/** 6 × 4 m, door on the south wall near the west corner. West half = Sleep zone, east half = Work zone. */
const ROOM: Room = {
  name: "Studio",
  width: 6,
  depth: 4,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#b89874",
  openings: [{ id: "door_1", kind: "door", wall: "south", offset: 0.6, width: 0.8, height: 2.03, sill: 0 }],
};
const WEST: CrewZone = { id: "zone-1", name: "Sleep zone", rect: { x1: -3, z1: -2, x2: 0, z2: 2 }, purpose: "sleep" };
const EAST: CrewZone = { id: "zone-2", name: "Work zone", rect: { x1: 0, z1: -2, x2: 3, z2: 2 }, purpose: "work" };

const D1: AgentCtx = { id: "designer-1", role: "designer", name: "Sleep zone", zone: WEST };
const D2: AgentCtx = { id: "designer-2", role: "designer", name: "Work zone", zone: EAST };
const STYLIST: AgentCtx = { id: "stylist", role: "stylist", name: "Stylist" };
const SHOPPER: AgentCtx = { id: "shopper", role: "shopper", name: "Shopper" };
const INSPECTOR: AgentCtx = { id: "inspector", role: "inspector", name: "Inspector" };
/** The lead owns the floor plan; it is registered when it starts working, like in a run. */
const LEAD: AgentCtx = { id: "lead", role: "lead", name: "Lead designer" };

function userItem(id: string, name: string, x: number, z: number, extra: Partial<PlacedItem> = {}): PlacedItem {
  return { id, name, position: { x, y: 0, z }, rotationY: 0, dims: { w: 0.5, h: 0.9, d: 0.5 }, color: "#777777", mount: "floor", parts: [], origin: "existing", ...extra };
}

/** One "user" chair in each zone. */
const START = (): PlacedItem[] => [userItem("u_west", "Old chair", -2, 1), userItem("u_east", "Old stool", 2, 1)];

function setup(opts: { keepExisting?: boolean; items?: PlacedItem[] } = {}) {
  const events: CrewEventBody[] = [];
  const ws = new Workspace({ room: ROOM, items: opts.items ?? START() }, "metric", { keepExisting: opts.keepExisting ?? true, emit: (e) => events.push(e) });
  for (const a of [D1, D2, STYLIST, SHOPPER, INSPECTOR]) ws.registerAgent(a);
  const types = () => events.map((e) => e.type);
  const of = <T extends CrewEventBody["type"]>(type: T) => events.filter((e): e is Extract<CrewEventBody, { type: T }> => e.type === type);
  const item = (id: string) => ws.snapshot().items.find((it) => it.id === id);
  return { ws, events, types, of, item };
}

const add = (name: string, x: number, z: number, extra: Record<string, unknown> = {}) => ({
  type: "addShape",
  preset: "box",
  name,
  dims: { w: 0.5, h: 0.5, d: 0.5 },
  placement: { kind: "at", x, z },
  ...extra,
});

/** Add one item and return its id. */
function addOne(ws: Workspace, agent: AgentCtx, name: string, x: number, z: number, extra: Record<string, unknown> = {}): string {
  const out = ws.apply(agent, [add(name, x, z, extra)]);
  expect(out.rejected).toBeUndefined();
  expect(out.created).toHaveLength(1);
  return out.created[0].id;
}

function candidate(extra: Partial<ProductCandidate> = {}): ProductCandidate {
  return {
    id: "cand_1",
    name: "MICKE, white, 105x50 cm",
    retailer: "IKEA",
    url: "https://example.com/micke",
    price: 300,
    currency: "USD",
    dims: { w: 1.05, h: 0.75, d: 0.5 },
    dimsSource: "listed",
    colors: [{ name: "white", hex: "#f5f5f5" }],
    style: [],
    materials: [],
    mount: "floor",
    parts: [{ kind: "box", center: { x: 0, y: 0.5, z: 0 }, size: { x: 1, y: 1, z: 1 } }],
    ...extra,
  };
}

describe("applying a batch", () => {
  it("creates items, owns them, and emits the tool line before the scene", () => {
    const { ws, events, of } = setup();
    const out = ws.apply(D1, [add("Bed", -1.5, -1, { ref: "bed" }), { type: "recolor", itemId: "bed", color: "#aa5533" }, { type: "move", itemId: "bed", placement: { kind: "at", x: -1.2, z: -1 } }]);
    expect(out.rejected).toBeUndefined();
    expect(out.skipped).toEqual([]);
    expect(out.results.map((c) => c.status)).toEqual(["ok", "ok", "ok"]);
    expect(out.created).toEqual([{ id: expect.any(String), name: "Bed", x: -1.2, z: -1 }]);
    const id = out.created[0].id;
    expect(ws.ownerOf(id)).toBe("designer-1");
    expect(ws.ownerOf("u_west")).toBe("user");
    expect(ws.snapshot().items.find((it) => it.id === id)).toMatchObject({ name: "Bed", color: "#aa5533" });

    expect(events.map((e) => e.type)).toEqual(["agent.tool", "scene"]);
    expect(of("agent.tool")[0]).toMatchObject({ agentId: "designer-1", tool: "apply_actions", summary: "Applied 3 changes" });
    expect(of("agent.tool")[0].chips).toEqual(out.results);
    expect(of("scene")[0]).toMatchObject({ agentId: "designer-1", touched: [id] });
    expect(of("scene")[0].scene.items.map((it) => it.name)).toEqual(["Old chair", "Old stool", "Bed"]);
  });

  it("accepts { actions: [...] } as well as a bare list, and does nothing for an empty one", () => {
    const { ws, events } = setup();
    expect(ws.apply(D1, { actions: [add("Bed", -1.5, -1)] }).created).toHaveLength(1);
    events.length = 0;
    expect(ws.apply(D1, [])).toEqual({ results: [], skipped: [], created: [], inbox: [] });
    expect(ws.apply(D1, "nonsense")).toEqual({ results: [], skipped: [], created: [], inbox: [] });
    expect(events).toEqual([]);
  });

  it("reports what the sanitizer left out without calling it a conflict", () => {
    const { ws, of } = setup();
    const out = ws.apply(D1, [{ type: "move", itemId: "no-such-item", placement: { kind: "center" } }, add("Bed", -1.5, -1)]);
    expect(out.skipped).toEqual([{ type: "move", reason: expect.stringContaining("no-such-item") }]);
    expect(out.created).toHaveLength(1);
    expect(of("conflict")).toEqual([]);
  });

  it("says when a change was adjusted or failed", () => {
    const { ws, of } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    const out = ws.apply(D1, [{ type: "recolor", itemId: bed, color: "#112233" }, { type: "rotate", itemId: bed, degrees: 90 }, add("Lamp", -1.5, -1)]);
    // The lamp was asked for where the bed stands: the executor keeps it there and says what it overlaps.
    expect(out.results.map((c) => c.status)).toEqual(["ok", "ok", "adjusted"]);
    expect(out.results[2].note).toContain("Bed");
    expect(of("agent.tool")[1].summary).toBe("Applied 3 changes (1 adjusted)");
  });
});

describe("rule 1: allowed actions", () => {
  it("skips every action type the crew doesn't have, with a reason and a conflict each", () => {
    const { ws, events, of } = setup();
    const before = ws.snapshot();
    const refused = [
      { type: "search", query: "walnut desk" },
      { type: "addCandidate", index: 0 },
      { type: "previewCandidate", index: 0 },
      { type: "select", itemId: "u_west" },
      { type: "camera", preset: "top" },
      { type: "undo" },
      { type: "setHidden", itemId: "u_west", hidden: true },
      { type: "setOpening", op: "remove", openingId: "door_1" },
      { type: "saveVersion", name: "A" },
      { type: "restoreVersion", versionId: "v1" },
      { type: "SEARCH", query: "the model's own spelling" },
    ];
    const out = ws.apply(D1, refused);
    expect(out.results).toEqual([]);
    expect(out.created).toEqual([]);
    expect(out.skipped.map((s) => s.type)).toEqual(refused.map((a) => a.type));
    for (const s of out.skipped) expect(s.reason).toContain("not available to the crew");
    expect(out.skipped[0].reason).toContain("shopper");
    expect(events.map((e) => e.type)).toEqual(refused.map(() => "conflict"));
    expect(of("conflict")[0]).toMatchObject({ agentId: "designer-1", itemIds: [] });
    // Nothing ran: the scene is the very same objects.
    expect(ws.snapshot().room).toBe(before.room);
    expect(ws.snapshot().items).toBe(before.items);
  });

  it("runs the allowed ones next to a refused one", () => {
    const { ws } = setup();
    const out = ws.apply(D1, [{ type: "camera", preset: "top" }, add("Bed", -1.5, -1), { type: "setLighting", mode: "evening" }]);
    expect(out.skipped).toHaveLength(1);
    expect(out.results).toHaveLength(2);
    expect(ws.snapshot().room.lighting).toBe("evening");
  });

  it("setRoom keeps only the wall and floor colors", () => {
    const { ws, of } = setup();
    const out = ws.apply(STYLIST, [{ type: "setRoom", patch: { name: "Loft", width: 9, depth: 9, height: 4, wallColor: "#223344", floorColor: "#554433" } }]);
    expect(out.skipped).toEqual([]);
    expect(out.results).toHaveLength(1);
    expect(ws.snapshot().room).toMatchObject({ name: "Studio", width: 6, depth: 4, height: 2.5, wallColor: "#223344", floorColor: "#554433" });
    // A new wall color re-creates every item object in the planner: none of them was touched.
    expect(of("scene")).toHaveLength(1);
    expect(of("scene")[0].touched).toEqual([]);
  });

  it("setRoom with nothing but a size or a name is refused", () => {
    const { ws, of } = setup();
    const out = ws.apply(D1, [{ type: "setRoom", patch: { width: 9, name: "Loft" } }]);
    expect(out.results).toEqual([]);
    expect(out.skipped).toEqual([{ type: "setRoom", reason: expect.stringContaining("wall and floor colors") }]);
    expect(of("conflict")).toHaveLength(1);
    expect(ws.snapshot().room.width).toBe(6);
  });
});

describe("rule 2: ownership", () => {
  const OWNER_ONLY = (id: string): Array<Record<string, unknown>> => [
    { type: "move", itemId: id, placement: { kind: "at", x: 1, z: 1 } },
    { type: "rotate", itemId: id, degrees: 90 },
    { type: "resize", itemId: id, dims: { w: 1 } },
    { type: "remove", itemId: id },
    { type: "duplicate", itemId: id },
    { type: "setMount", itemId: id, mount: "wall" },
    { type: "setHeight", itemId: id, bottom: 1 },
    { type: "hang", itemId: id },
  ];
  const LOOK = (id: string): Array<Record<string, unknown>> => [
    { type: "recolor", itemId: id, color: "#123456" },
    { type: "rename", itemId: id, name: "Renamed" },
    { type: "setLight", itemId: id, on: true },
  ];

  it("refuses each owner-only change to another agent's item, naming the owner", () => {
    for (const action of OWNER_ONLY("BED")) {
      const { ws, events, of } = setup();
      const bed = addOne(ws, D1, "Bed", -1.5, -1);
      const before = ws.snapshot();
      events.length = 0;
      const out = ws.apply(D2, [{ ...action, itemId: bed }]);
      expect(out.results, String(action.type)).toEqual([]);
      expect(out.skipped, String(action.type)).toEqual([{ type: action.type, reason: `"Bed" is Sleep zone's item: send Sleep zone a note instead` }]);
      expect(events.map((e) => e.type)).toEqual(["conflict"]);
      expect(of("conflict")[0]).toMatchObject({ agentId: "designer-2", itemIds: [bed], message: expect.stringContaining("Sleep zone") });
      expect(ws.snapshot().items).toBe(before.items);
    }
  });

  it("lets the owner make each of those changes", () => {
    for (const action of OWNER_ONLY("BED")) {
      const { ws } = setup();
      const bed = addOne(ws, D1, "Bed", -1.5, -1);
      const placed = action.type === "move" ? { ...action, placement: { kind: "at", x: -1, z: 1 } } : action;
      const out = ws.apply(D1, [{ ...placed, itemId: bed }]);
      // It reached the executor (which has its own say: only a wall item has a height to set).
      expect(out.skipped, String(action.type)).toEqual([]);
      expect(out.results, String(action.type)).toHaveLength(1);
      if (action.type !== "setHeight") expect(out.results[0].status, String(action.type)).not.toBe("failed");
    }
  });

  it("recolor, rename and setLight: the owner or the stylist, nobody else", () => {
    for (const action of LOOK("BED")) {
      const { ws, of } = setup();
      const bed = addOne(ws, D1, "Bed", -1.5, -1);
      const other = ws.apply(D2, [{ ...action, itemId: bed }]);
      expect(other.skipped, String(action.type)).toEqual([{ type: action.type, reason: expect.stringContaining("Sleep zone's item") }]);
      expect(of("conflict")).toHaveLength(1);
      expect(ws.apply(STYLIST, [{ ...action, itemId: bed }]).results.map((c) => c.status), String(action.type)).toEqual(["ok"]);
      expect(ws.apply(D1, [{ ...action, itemId: bed }]).skipped, String(action.type)).toEqual([]);
    }
  });

  it("the stylist cannot move, resize or remove another agent's item", () => {
    const { ws } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    const out = ws.apply(STYLIST, OWNER_ONLY(bed));
    expect(out.results).toEqual([]);
    expect(out.skipped).toHaveLength(8);
    expect(ws.ownerOf(bed)).toBe("designer-1");
  });

  it("a designer may move and turn a \"user\" item inside its zone, or pull one into it, and nothing else", () => {
    const { ws, item } = setup();
    const mine = ws.apply(D1, [
      { type: "move", itemId: "u_west", placement: { kind: "at", x: -1, z: 0 } },
      { type: "rotate", itemId: "u_west", degrees: 90 },
    ]);
    expect(mine.skipped).toEqual([]);
    expect(mine.results.map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(item("u_west")!.position).toMatchObject({ x: -1, z: 0 });
    expect(ws.ownerOf("u_west")).toBe("user"); // moving it does not make it the designer's

    // Turning one that stands in another zone, or moving it somewhere outside the own zone, rolls the call back.
    const turned = ws.apply(D1, [{ type: "rotate", itemId: "u_east", degrees: 90 }]);
    expect(turned.rejected).toContain("outside");
    const elsewhere = ws.apply(D1, [{ type: "move", itemId: "u_east", placement: { kind: "at", x: 2, z: -1 } }]);
    expect(elsewhere.rejected).toContain("outside");
    expect(item("u_east")!.position).toMatchObject({ x: 2, z: 1 });
    expect(item("u_east")!.rotationY).toBe(0);

    // Pulling it into the own zone (and turning it there, in the same call) is allowed.
    const pulled = ws.apply(D1, [
      { type: "move", itemId: "u_east", placement: { kind: "at", x: -1, z: -1 } },
      { type: "rotate", itemId: "u_east", degrees: 90 },
    ]);
    expect(pulled.skipped).toEqual([]);
    expect(pulled.rejected).toBeUndefined();
    expect(item("u_east")!.position).toMatchObject({ x: -1, z: -1 });
    expect(ws.ownerOf("u_east")).toBe("user");

    const stylist = ws.apply(STYLIST, [{ type: "move", itemId: "u_west", placement: { kind: "at", x: 1, z: -1 } }]);
    expect(stylist.skipped).toHaveLength(1);
  });

  it("\"user\" items are never removed or resized (or re-mounted, hung, copied) while keepExisting is true", () => {
    const { ws, of, item } = setup({ keepExisting: true });
    // (The removal comes last: to the sanitizer an item is gone once the answer removes it.)
    const out = ws.apply(D1, [
      { type: "resize", itemId: "u_west", dims: { w: 2 } },
      { type: "setMount", itemId: "u_west", mount: "wall" },
      { type: "hang", itemId: "u_west" },
      { type: "duplicate", itemId: "u_west" },
      { type: "remove", itemId: "u_west" },
    ]);
    expect(out.results).toEqual([]);
    expect(out.skipped.map((s) => s.type)).toEqual(["resize", "setMount", "hang", "duplicate", "remove"]);
    expect(out.skipped[0].reason).toContain("not resized");
    expect(out.skipped[4].reason).toBe(`"Old chair" was in the room before the crew started and stays as it is: it can be moved or turned, not removed`);
    expect(of("conflict")).toHaveLength(5);
    expect(item("u_west")).toMatchObject({ dims: { w: 0.5 }, mount: "floor" });
  });

  it("with keepExisting false the zone's designer may remove a \"user\" item; another designer still may not", () => {
    const { ws, item } = setup({ keepExisting: false });
    expect(ws.apply(D2, [{ type: "remove", itemId: "u_west" }]).skipped).toHaveLength(1);
    const resized = ws.apply(D1, [{ type: "resize", itemId: "u_west", dims: { w: 0.8 } }]);
    expect(resized.results.map((c) => c.status)).toEqual(["ok"]);
    expect(item("u_west")!.dims.w).toBe(0.8);
    const removed = ws.apply(D1, [{ type: "remove", itemId: "u_west" }]);
    expect(removed.results.map((c) => c.status)).toEqual(["ok"]);
    expect(item("u_west")).toBeUndefined();
  });

  it("the stylist may restyle a \"user\" item; a designer may not, even in its zone", () => {
    const { ws, item } = setup();
    expect(ws.apply(D1, [{ type: "recolor", itemId: "u_west", color: "#123456" }]).skipped).toEqual([
      { type: "recolor", reason: expect.stringContaining("only the stylist may restyle it") },
    ]);
    expect(ws.apply(STYLIST, [{ type: "recolor", itemId: "u_west", color: "#123456" }]).results.map((c) => c.status)).toEqual(["ok"]);
    expect(item("u_west")!.color).toBe("#123456");
  });

  it("the inspector never edits", () => {
    const { ws, events, of } = setup();
    const before = ws.snapshot();
    const out = ws.apply(INSPECTOR, [add("Sticker", 0, 0), { type: "remove", itemId: "u_west" }, { type: "setLighting", mode: "night" }]);
    expect(out.results).toEqual([]);
    expect(out.skipped.map((s) => s.type)).toEqual(["addShape", "remove", "setLighting"]);
    for (const s of out.skipped) expect(s.reason).toContain("inspector never edits");
    expect(events.map((e) => e.type)).toEqual(["conflict"]);
    expect(of("conflict")[0].agentId).toBe("inspector");
    expect(ws.snapshot().items).toBe(before.items);
    expect(ws.placeCandidate(INSPECTOR, 0).skipped).toHaveLength(1);
  });

  it("an item made earlier in the same batch is the agent's own (by ref or by its new name)", () => {
    const { ws } = setup();
    const out = ws.apply(D2, [
      add("Desk", 1.5, -1.5, { ref: "desk1", dims: { w: 1.2, h: 0.75, d: 0.6 } }),
      { type: "move", itemId: "desk1", placement: { kind: "at", x: 1.5, z: -1 } },
      { type: "recolor", itemId: "desk1", color: "#663300" },
      add("Monitor", 1.5, -1, { dims: { w: 0.5, h: 0.4, d: 0.1 }, placement: { kind: "onTop", targetId: "desk1" } }),
      { type: "rename", itemId: "Monitor", name: "Screen" },
    ]);
    expect(out.skipped).toEqual([]);
    expect(out.results.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(out.created.map((c) => c.name).sort()).toEqual(["Desk", "Screen"]);
    for (const c of out.created) expect(ws.ownerOf(c.id)).toBe("designer-2");
  });

  it("a refused copy does not hand its ref to the original", () => {
    const { ws, item } = setup();
    const desk = addOne(ws, D1, "Desk", -1.5, -1);
    // The copy is refused, so nothing is called "desk" in this batch: the move must not fall back to D1's "Desk".
    const out = ws.apply(D2, [
      { type: "duplicate", itemId: desk, ref: "desk" },
      { type: "move", itemId: "desk", placement: { kind: "at", x: 1.5, z: 0 } },
      { type: "remove", itemId: "desk" },
    ]);
    expect(item(desk)!.position).toMatchObject({ x: -1.5, z: -1 });
    expect(out.results).toEqual([]);
    expect(out.skipped.map((s) => s.type)).toEqual(["duplicate", "move", "remove"]);
    expect(ws.snapshot().items.filter((it) => it.name.startsWith("Desk"))).toHaveLength(1);
  });

  it("a real product is never resized, not even by its owner", () => {
    const { ws, item } = setup();
    ws.setCandidates([candidate()]);
    const placed = ws.placeCandidate(SHOPPER, 0);
    const id = placed.created[0].id;
    expect(ws.ownerOf(id)).toBe("shopper");
    const out = ws.apply(SHOPPER, [{ type: "resize", itemId: id, dims: { w: 2 } }]);
    expect(out.skipped).toEqual([{ type: "resize", reason: expect.stringContaining("real product") }]);
    expect(item(id)!.dims.w).toBe(1.05);
  });
});

describe("rule 3: zones", () => {
  it("rolls the whole batch back when a floor item lands outside the designer's zone", () => {
    const { ws, events, of } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    const before = ws.snapshot();
    const json = ws.sceneJson();
    events.length = 0;

    const out = ws.apply(D1, [add("Nightstand", -2.5, -1.5), add("Desk", 1.5, 1), { type: "recolor", itemId: bed, color: "#000000" }]);
    expect(out.rejected).toContain("Nothing was applied");
    expect(out.rejected).toContain("Desk at x 1.50, z 1.00");
    expect(out.rejected).toContain("Sleep zone (x -3.00 to 0.00, z -2.00 to 2.00)");
    expect(out.rejected).not.toContain("Nightstand");
    expect(out.results).toEqual([]);
    expect(out.created).toEqual([]);

    // The state is the one from before the call: the same objects, not a copy that looks alike.
    expect(ws.snapshot().room).toBe(before.room);
    expect(ws.snapshot().items).toBe(before.items);
    expect(ws.sceneJson()).toBe(json);
    // No scene change was announced: only the refusal.
    expect(events.map((e) => e.type)).toEqual(["conflict"]);
    expect(of("conflict")[0]).toMatchObject({ agentId: "designer-1", itemIds: [], message: "Rolled back a batch: Desk landed outside Sleep zone" });

    // The same batch with the desk inside goes through.
    const again = ws.apply(D1, [add("Nightstand", -2.5, -1.5), add("Desk", -0.5, 1), { type: "recolor", itemId: bed, color: "#000000" }]);
    expect(again.rejected).toBeUndefined();
    expect(again.created.map((c) => c.name)).toEqual(["Nightstand", "Desk"]);
  });

  it("rolls back a move of an existing item out of the zone, and names it in the conflict", () => {
    const { ws, events, of, item } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    events.length = 0;
    const out = ws.apply(D1, [{ type: "move", itemId: bed, placement: { kind: "at", x: 1, z: 0 } }]);
    expect(out.rejected).toContain("Bed at x 1.00, z 0.00");
    expect(item(bed)!.position).toMatchObject({ x: -1.5, z: -1 });
    expect(events.map((e) => e.type)).toEqual(["conflict"]);
    expect(of("conflict")[0].itemIds).toEqual([bed]);
    // A "user" item the designer may move must stay in the zone too.
    expect(ws.apply(D1, [{ type: "move", itemId: "u_west", placement: { kind: "at", x: 2, z: -1 } }]).rejected).toContain("Old chair");
    expect(item("u_west")!.position).toMatchObject({ x: -2, z: 1 });
  });

  it("allows 10 cm of tolerance at the zone's edge", () => {
    const { ws } = setup();
    expect(ws.apply(D1, [add("Plant", 0.08, -1)]).rejected).toBeUndefined();
    expect(ws.apply(D1, [add("Plant 2", 0.15, 0)]).rejected).toContain("Plant 2");
  });

  it("has no zone rule for wall and ceiling items, the stylist or the shopper", () => {
    const { ws } = setup();
    const out = ws.apply(D1, [
      { type: "addShape", preset: "frame", name: "Wall art", placement: { kind: "wall", wall: "east" } },
      { type: "addShape", preset: "pendant", name: "Pendant", placement: { kind: "at", x: 2, z: 0 } },
    ]);
    expect(out.rejected).toBeUndefined();
    expect(out.created).toHaveLength(2);
    expect(ws.apply(STYLIST, [add("Rug", 1.5, 0, { dims: { w: 2, h: 0.02, d: 1.4 } }), add("Plant", -2.5, -1.5)]).rejected).toBeUndefined();
    ws.setCandidates([candidate()]);
    expect(ws.placeCandidate(SHOPPER, 0).rejected).toBeUndefined();
  });

  it("judges something on another item by what it stands on", () => {
    const { ws } = setup();
    const desk = addOne(ws, D2, "Desk", 0.4, 0, { dims: { w: 1.6, h: 0.75, d: 0.7 } });
    // The lamp's own center is just across the line (x -0.3); the desk it stands on is in the zone.
    const ok = ws.apply(D2, [add("Lamp", -0.3, 0, { dims: { w: 0.2, h: 0.4, d: 0.2 }, placement: { kind: "onTop", targetId: desk } }), { type: "move", itemId: "Lamp", placement: { kind: "at", x: -0.3, z: 0 } }]);
    expect(ok.rejected).toBeUndefined();
    // Another designer putting its lamp on that desk is outside its own zone.
    const no = ws.apply(D1, [add("Vase", 0.4, 0, { dims: { w: 0.2, h: 0.3, d: 0.2 }, placement: { kind: "onTop", targetId: desk } })]);
    expect(no.rejected).toContain("Vase on Desk");
  });
});

describe("touched ids", () => {
  it("lists what a batch created or changed, and nothing else", () => {
    const { ws, of } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    const stand = addOne(ws, D1, "Nightstand", -2.5, -1.5);
    expect(of("scene").map((e) => e.touched)).toEqual([[bed], [stand]]);

    ws.apply(D1, [{ type: "move", itemId: bed, placement: { kind: "at", x: -1, z: -1 } }]);
    expect(of("scene")[2].touched).toEqual([bed]);

    const out = ws.apply(D1, [add("Lamp", -2.5, -1.5, { dims: { w: 0.2, h: 0.4, d: 0.2 }, placement: { kind: "onTop", targetId: stand } }), { type: "recolor", itemId: stand, color: "#332211" }]);
    expect(new Set(of("scene")[3].touched)).toEqual(new Set([out.created[0].id, stand]));

    ws.apply(D1, [{ type: "remove", itemId: bed }]);
    expect(of("scene")[4].touched).toEqual([]);
    expect(of("scene")[4].scene.items.some((it) => it.id === bed)).toBe(false);
    expect(ws.ownerOf(bed)).toBe("user"); // forgotten: the id no longer exists
  });

  it("carrying a stack touches what moved with it", () => {
    const { ws, of } = setup();
    const desk = addOne(ws, D2, "Desk", 1.5, -1, { dims: { w: 1.2, h: 0.75, d: 0.6 } });
    const lamp = addOne(ws, STYLIST, "Lamp", 1.5, -1, { dims: { w: 0.2, h: 0.4, d: 0.2 }, placement: { kind: "onTop", targetId: desk } });
    ws.apply(D2, [{ type: "move", itemId: desk, placement: { kind: "at", x: 2, z: 0 } }]);
    const last = of("scene").at(-1)!;
    expect(new Set(last.touched)).toEqual(new Set([desk, lamp]));
    expect(ws.ownerOf(lamp)).toBe("stylist");
  });

  it("emits no scene when every action failed, but still shows what was tried", () => {
    const { ws, events, of } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    events.length = 0;
    // Only a wall item has a height to set: the executor says so, and nothing changes.
    const out = ws.apply(D1, [{ type: "setHeight", itemId: bed, bottom: 1 }]);
    expect(out.results).toEqual([expect.objectContaining({ status: "failed", note: expect.any(String) })]);
    expect(out.created).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["agent.tool"]);
    expect(of("agent.tool")[0]).toMatchObject({ summary: "1 change failed", chips: out.results });
  });
});

describe("notes", () => {
  it("are announced, delivered once with the recipient's next call, and never again", () => {
    const { ws, events } = setup();
    expect(ws.postNote(D1, "stylist", "  The bed is oak:\n keep the rug warm. ")).toBe(true);
    expect(ws.postNote(D2, "Stylist", "Desk is on the east wall.")).toBe(true); // by lane name, any case
    expect(events).toEqual([
      { type: "agent.note", agentId: "designer-1", toAgentId: "stylist", text: "The bed is oak: keep the rug warm." },
      { type: "agent.note", agentId: "designer-2", toAgentId: "stylist", text: "Desk is on the east wall." },
    ]);
    expect(ws.apply(D1, []).inbox).toEqual([]); // not the sender's
    const first = ws.apply(STYLIST, []);
    expect(first.inbox).toEqual([
      { from: "Sleep zone", text: "The bed is oak: keep the rug warm." },
      { from: "Work zone", text: "Desk is on the east wall." },
    ]);
    expect(ws.apply(STYLIST, []).inbox).toEqual([]);
    expect(ws.takeInbox("stylist")).toEqual([]);
  });

  it("come with a rolled-back batch and with takeInbox too", () => {
    const { ws } = setup();
    ws.postNote(STYLIST, "designer-1", "Leave room for a rug.");
    const out = ws.apply(D1, [add("Desk", 2, 0)]);
    expect(out.rejected).toBeDefined();
    expect(out.inbox).toEqual([{ from: "Stylist", text: "Leave room for a rug." }]);
    ws.postNote(STYLIST, "designer-1", "Second note.");
    expect(ws.takeInbox("designer-1")).toEqual([{ from: "Stylist", text: "Second note." }]);
    expect(ws.apply(D1, []).inbox).toEqual([]);
  });

  it("a note to an agent nobody registered yet is held until it registers", () => {
    const events: CrewEventBody[] = [];
    const ws = new Workspace({ room: ROOM, items: [] }, "metric", { keepExisting: true, emit: (e) => events.push(e) });
    expect(ws.postNote(D1, "Stylist", "Warm tones please.")).toBe(false);
    expect(ws.postNote(D1, "stylist", "")).toBe(false); // nothing to say
    expect(events).toEqual([]);
    ws.registerAgent(STYLIST);
    expect(events).toEqual([{ type: "agent.note", agentId: "designer-1", toAgentId: "stylist", text: "Warm tones please." }]);
    expect(ws.apply(STYLIST, []).inbox).toEqual([{ from: "Sleep zone", text: "Warm tones please." }]);
  });
});

describe("placeCandidate", () => {
  it("replaces a placeholder in place, for the placeholder's lane", () => {
    const { ws, events, of, item } = setup();
    const made = ws.apply(D2, [
      add("Desk", 1.5, -1.5, { ref: "d", dims: { w: 1.2, h: 0.75, d: 0.6 } }),
      add("Monitor", 1.5, -1.5, { dims: { w: 0.5, h: 0.4, d: 0.1 }, placement: { kind: "onTop", targetId: "d" } }),
    ]);
    const desk = made.created.find((c) => c.name === "Desk")!;
    const monitor = made.created.find((c) => c.name === "Monitor")!;
    ws.setCandidates([candidate({ id: "other", name: "Other desk" }), candidate()]);
    events.length = 0;

    const out = ws.placeCandidate(SHOPPER, 1, desk.id);
    expect(out.results).toEqual([expect.objectContaining({ status: "ok", label: "Replaced Desk with MICKE, white, 105x50 cm" })]);
    expect(out.created).toEqual([{ id: expect.any(String), name: "MICKE, white, 105x50 cm", x: desk.x, z: desk.z }]);
    const product = item(out.created[0].id)!;
    expect(product).toMatchObject({ origin: "product", dims: { w: 1.05, h: 0.75, d: 0.5 }, product: { price: 300 } });
    expect(item(desk.id)).toBeUndefined();
    expect(item(monitor.id)!.supportId).toBe(product.id);

    // The lane that placed the placeholder can still move it; the tool line is the orchestrator's.
    expect(ws.ownerOf(product.id)).toBe("designer-2");
    expect(events.map((e) => e.type)).toEqual(["scene"]);
    expect(of("scene")[0].agentId).toBe("shopper");
    expect(of("scene")[0].touched).toContain(product.id);
    expect(JSON.parse(ws.sceneJson()).items.find((it: { id: string }) => it.id === product.id).owner).toBe("Work zone");

    // It is still the task's "desk" for the missing-item check, though its name no longer says so.
    const plan: CrewPlan = { concept: "", palette: [], zones: [WEST, EAST], tasks: [{ id: "t2", role: "designer", zoneId: "zone-2", title: "Work", goal: "", mustHave: ["desk", "bookshelf"] }] };
    const missing = ws.check(plan).findings.filter((f) => f.kind === "missing-item");
    expect(missing.map((f) => [f.id, f.ownerAgentId])).toEqual([["missing-item:t2:bookshelf", "designer-2"]]);
  });

  it("finds the placeholder by name, and adds a new item without one", () => {
    const { ws, item } = setup();
    addOne(ws, D2, "Desk", 1.5, -1.5);
    ws.setCandidates([candidate()]);
    const swapped = ws.placeCandidate(SHOPPER, 0, "desk");
    expect(swapped.results[0].label).toContain("Replaced Desk");
    const added = ws.placeCandidate(SHOPPER, 0);
    expect(added.results.map((c) => c.status)).not.toContain("failed");
    expect(added.created).toHaveLength(1);
    expect(ws.ownerOf(added.created[0].id)).toBe("shopper");
    expect(item(added.created[0].id)!.origin).toBe("product");
  });

  it("fails in words for a bad index or an unknown placeholder, and changes nothing", () => {
    const { ws, events } = setup();
    const before = ws.snapshot();
    expect(ws.placeCandidate(SHOPPER, 0).results).toEqual([{ status: "failed", label: "Place product", note: "there are no search results yet" }]);
    ws.setCandidates([candidate()]);
    expect(ws.placeCandidate(SHOPPER, 3).results[0]).toMatchObject({ status: "failed", note: expect.stringContaining("only 1 result") });
    expect(ws.placeCandidate(SHOPPER, 0.5).results[0].status).toBe("failed");
    expect(ws.placeCandidate(SHOPPER, 0, "no-such-item").results[0]).toMatchObject({ status: "failed", note: expect.stringContaining("no-such-item") });
    expect(events).toEqual([]);
    expect(ws.snapshot().items).toBe(before.items);
  });

  it("does not replace a \"user\" item while keepExisting is true", () => {
    const kept = setup({ keepExisting: true });
    kept.ws.setCandidates([candidate()]);
    const out = kept.ws.placeCandidate(SHOPPER, 0, "u_east");
    expect(out.results).toEqual([]);
    expect(out.skipped).toEqual([{ type: "addCandidate", reason: expect.stringContaining("add the product as a new item") }]);
    expect(kept.of("conflict")[0].itemIds).toEqual(["u_east"]);
    expect(kept.item("u_east")).toBeDefined();

    const free = setup({ keepExisting: false });
    free.ws.setCandidates([candidate()]);
    const swapped = free.ws.placeCandidate(SHOPPER, 0, "u_east");
    expect(free.item("u_east")).toBeUndefined();
    expect(free.ws.ownerOf(swapped.created[0].id)).toBe("shopper"); // a "user" item has no lane to inherit
  });
});

describe("sceneJson and check", () => {
  it("lists every item with its owner's lane name, the same way each time", () => {
    const { ws } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1);
    const scene = JSON.parse(ws.sceneJson());
    expect(scene.room).toMatchObject({ width: 6, depth: 4 });
    expect(scene.items.map((it: { id: string; owner: string }) => [it.id, it.owner])).toEqual([
      ["u_west", "user"],
      ["u_east", "user"],
      [bed, "Sleep zone"],
    ]);
    expect(scene.now).toBeUndefined();
    expect(ws.sceneJson()).toBe(ws.sceneJson());
  });

  it("runs the code checks with owners: an overlap goes to the lane of the item that was put there", () => {
    const { ws } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1, { dims: { w: 1.6, h: 0.6, d: 2 } });
    const out = ws.apply(STYLIST, [add("Plant", -1.5, -1, { dims: { w: 0.4, h: 1, d: 0.4 } })]);
    const plant = out.created[0].id;
    const r = ws.check(undefined, 500);
    const overlap = r.findings.filter((f) => f.kind === "overlap");
    expect(overlap).toEqual([expect.objectContaining({ id: `overlap:${[bed, plant].sort().join(":")}`, ownerAgentId: "stylist" })]);
    expect(r.passed).toContain("Within budget");
    expect(r.passed).not.toContain("Nothing missing"); // no plan given
  });

  it("runs the layout checks too: a planter at a wardrobe's doors goes to the lane that put it there", () => {
    const { ws } = setup({ items: [] });
    // Wardrobe on the north wall, doors to the south; the stylist's planter stands 5 cm in front of them.
    const wardrobe = addOne(ws, D1, "Wardrobe", -1.5, -1.7, { dims: { w: 1, h: 2, d: 0.6 } });
    const r = ws.check();
    expect(r.findings).toEqual([]);
    expect(r.passed).toEqual(expect.arrayContaining(["Every piece can be used", "Roomy walkways", "Pieces square to the room", "Open floor left"]));
    const planter = addOne(ws, STYLIST, "Planter", -1.5, -1.05, { dims: { w: 0.6, h: 0.9, d: 0.6 } });
    const blocked = ws.check();
    expect(blocked.findings).toEqual([expect.objectContaining({ id: `use-blocked:${wardrobe}`, kind: "use-blocked", itemIds: [wardrobe, planter], ownerAgentId: "stylist" })]);
    expect(blocked.passed).not.toContain("Every piece can be used");
  });

  it("does not call a room crowded for what the client keeps, only when nothing has to stay", () => {
    // Two platforms that fill 40% of the floor; the crew adds a bed (47% in all).
    const full = () => [userItem("u_a", "Platform", -1.5, -0.8, { dims: { w: 2.4, h: 0.4, d: 2 } }), userItem("u_b", "Platform", 1.5, -0.8, { dims: { w: 2.4, h: 0.4, d: 2 } })];
    const crowded = (keepExisting: boolean) => {
      const { ws } = setup({ keepExisting, items: full() });
      addOne(ws, STYLIST, "Bed", 0, 1.4, { dims: { w: 1.6, h: 0.5, d: 1 } });
      return ws.check().findings.filter((f) => f.kind === "crowded");
    };
    expect(crowded(true)).toEqual([]);
    expect(crowded(false)).toHaveLength(1);
  });

  it("sends a finding about a \"user\" item to the designer of the zone it stands in", () => {
    const { ws } = setup({ items: [userItem("u_door", "Old trunk", -2.4, 1.6, { dims: { w: 0.6, h: 0.5, d: 0.5 } })] });
    const plan: CrewPlan = {
      concept: "",
      palette: [],
      zones: [WEST, EAST],
      tasks: [
        { id: "t1", role: "designer", zoneId: "zone-1", title: "Sleep", goal: "", mustHave: [] },
        { id: "t2", role: "designer", zoneId: "zone-2", title: "Work", goal: "", mustHave: [] },
      ],
    };
    const blocked = ws.check(plan).findings.filter((f) => f.kind === "door-blocked");
    expect(blocked).toEqual([expect.objectContaining({ itemIds: ["u_door"], ownerAgentId: "designer-1" })]);
  });
});

describe("placements that cannot be used", () => {
  it("does not add an item whose placement target is gone (a desk the shopper swapped for a product)", () => {
    const { ws, events } = setup();
    const desk = addOne(ws, D2, "Desk", 2.5, -1, { dims: { w: 1.2, h: 0.75, d: 0.6 } });
    ws.setCandidates([candidate()]);
    expect(ws.placeCandidate(SHOPPER, 0, desk).created).toHaveLength(1);
    const count = ws.snapshot().items.length;
    events.length = 0;

    const out = ws.apply(STYLIST, [{ type: "addShape", preset: "tablelamp", name: "Desk lamp", placement: { kind: "onTop", targetId: desk, level: "top" } }]);
    expect(out.results).toEqual([]);
    expect(out.created).toEqual([]);
    expect(out.skipped).toEqual([{ type: "addShape", reason: expect.stringContaining(desk) }]);
    expect(out.skipped[0].reason).toContain("get_scene");
    expect(ws.snapshot().items).toHaveLength(count);
    expect(events.filter((e) => e.type === "scene")).toEqual([]);
  });

  it("a ref from an earlier call is not an id: the item is skipped with the reason, not dropped in the middle of the room", () => {
    const { ws } = setup();
    expect(ws.apply(D2, [add("Desk", 2.5, -1, { ref: "desk1" })]).created).toHaveLength(1);
    const out = ws.apply(D2, [{ type: "addShape", preset: "box", name: "Desk chair", dims: { w: 0.5, h: 0.9, d: 0.5 }, placement: { kind: "nextTo", targetId: "desk1", side: "front", gap: 0.05 } }]);
    expect(out.created).toEqual([]);
    expect(out.skipped).toEqual([{ type: "addShape", reason: expect.stringContaining('"desk1"') }]);
    expect(ws.snapshot().items.some((it) => it.name === "Desk chair")).toBe(false);
  });

  it("the rest of the batch still applies: no rollback that hides the cause", () => {
    const { ws } = setup();
    const out = ws.apply(D1, [
      add("Dresser", -2, -1.5),
      { type: "addShape", preset: "box", name: "Nightstand", dims: { w: 0.4, h: 0.5, d: 0.4 }, placement: { kind: "nextTo", targetId: "bed1", side: "right", gap: 0.05 } },
    ]);
    expect(out.rejected).toBeUndefined();
    expect(out.created.map((c) => c.name)).toEqual(["Dresser"]);
    expect(out.skipped).toEqual([{ type: "addShape", reason: expect.stringContaining('"bed1"') }]);
  });

  it("what was to stand on or beside a skipped item is skipped with it", () => {
    const { ws } = setup();
    const out = ws.apply(D1, [
      { type: "addShape", preset: "box", ref: "ns", name: "Nightstand", dims: { w: 0.4, h: 0.5, d: 0.4 }, placement: { kind: "nextTo", targetId: "ghost", side: "right", gap: 0.05 } },
      { type: "addShape", preset: "tablelamp", name: "Lamp", placement: { kind: "onTop", targetId: "ns", level: "top" } },
      { type: "recolor", itemId: "ns", color: "#112233" },
    ]);
    expect(out.created).toEqual([]);
    expect(out.results).toEqual([]);
    expect(out.skipped.map((s) => s.type)).toEqual(["addShape", "addShape", "recolor"]);
    expect(ws.snapshot().items).toHaveLength(2);
  });
});

describe("names are not ids", () => {
  it("a ref spelled like a kept item's name never reaches that item", () => {
    const lamp = userItem("u_lamp", "Lamp", -2, -1, { color: "#777777" });
    const { ws } = setup({ keepExisting: true, items: [lamp] });
    const desk = addOne(ws, D2, "Desk", 2, 0, { dims: { w: 1.2, h: 0.75, d: 0.6 } });
    // The later move of the desk makes the executor run the lamp's addShape after the actions on its ref.
    ws.apply(D2, [
      { type: "addShape", preset: "tablelamp", name: "Desk lamp", ref: "lamp", placement: { kind: "onTop", targetId: desk, level: "top" } },
      { type: "recolor", itemId: "lamp", color: "#ff0000" },
      { type: "remove", itemId: "lamp" },
      { type: "move", itemId: desk, placement: { kind: "wall", wall: "east", along: 0.5 } },
    ]);
    expect(ws.snapshot().items.find((it) => it.id === "u_lamp")).toMatchObject({ name: "Lamp", color: "#777777" });
  });
});

describe("rule 3: zones, by a change of mount", () => {
  it("rolls back a wall item outside the zone that is stood on the floor", () => {
    const { ws, item } = setup();
    const out = ws.apply(D1, [{ type: "addShape", preset: "box", name: "Shelf", mount: "wall", dims: { w: 0.8, h: 0.3, d: 0.25 }, placement: { kind: "wall", wall: "east", along: 0.5 } }]);
    expect(out.rejected).toBeUndefined();
    const shelf = out.created[0].id;
    expect(item(shelf)).toMatchObject({ mount: "wall" });

    const down = ws.apply(D1, [{ type: "setMount", itemId: shelf, mount: "floor" }]);
    expect(down.rejected).toContain("Shelf");
    expect(item(shelf)).toMatchObject({ mount: "wall" });
  });
});

describe("units", () => {
  it("agents always work in meters, whatever units the user reads the plan in", () => {
    const events: CrewEventBody[] = [];
    const ws = new Workspace({ room: ROOM, items: [] }, "imperial", { keepExisting: true, emit: (e) => events.push(e) });
    ws.registerAgent(STYLIST);
    const bed = { type: "addShape", preset: "box", name: "Bed", dims: { w: 1.4, h: 0.6, d: 2 }, placement: { kind: "wall", wall: "north", along: 0.5 } };
    ws.apply(STYLIST, [bed]);
    // The second one cannot stand in the first: the app shifts it and says by how much.
    const out = ws.apply(STYLIST, [{ ...bed, name: "Second bed" }]);
    expect(out.results[0].status).toBe("adjusted");
    expect(out.results[0].note).toMatch(/\d m\b/);
    expect(out.results[0].note).not.toMatch(/['"]/);
    expect(ws.sceneJson()).not.toContain("imperial");
  });
});

describe("the lead", () => {
  it("may move, turn, resize and remove another agent's item, in any zone", () => {
    const { ws, of, item } = setup();
    const bed = addOne(ws, D1, "Bed", -1.5, -1, { dims: { w: 1.6, h: 0.6, d: 2 } });
    const out = ws.apply(LEAD, [
      { type: "move", itemId: bed, placement: { kind: "at", x: 1.5, z: -0.8 } }, // out of the Sleep zone, into the Work zone
      { type: "rotate", itemId: bed, degrees: 90, relative: false },
      { type: "resize", itemId: bed, dims: { w: 1.4 } },
    ]);
    expect(out.skipped).toEqual([]);
    expect(out.rejected).toBeUndefined();
    expect(out.results.map((c) => c.status)).toEqual(["ok", "ok", "ok"]);
    expect(of("conflict")).toEqual([]);
    expect(item(bed)!.position.x).toBeCloseTo(1.5);
    expect(item(bed)!.position.z).toBeCloseTo(-0.8);
    expect(item(bed)!.rotationY).toBeCloseTo(Math.PI / 2);
    expect(item(bed)!.dims.w).toBe(1.4);
    expect(ws.ownerOf(bed)).toBe("designer-1"); // still its designer's to restyle and fix

    const removed = ws.apply(LEAD, [{ type: "remove", itemId: bed }]);
    expect(removed.skipped).toEqual([]);
    expect(removed.results.map((c) => c.status)).toEqual(["ok"]);
    expect(item(bed)).toBeUndefined();
  });

  it("may move and turn a \"user\" item but not resize or remove it while keepExisting is true", () => {
    const { ws, of, item } = setup({ keepExisting: true });
    const moved = ws.apply(LEAD, [
      { type: "move", itemId: "u_west", placement: { kind: "at", x: 1, z: -1 } },
      { type: "rotate", itemId: "u_west", degrees: 90, relative: false },
    ]);
    expect(moved.skipped).toEqual([]);
    expect(moved.results.map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(item("u_west")!.position).toMatchObject({ x: 1, z: -1 });
    expect(item("u_west")!.rotationY).toBeCloseTo(Math.PI / 2);
    expect(ws.ownerOf("u_west")).toBe("user");

    const out = ws.apply(LEAD, [
      { type: "resize", itemId: "u_west", dims: { w: 2 } },
      { type: "remove", itemId: "u_west" },
    ]);
    expect(out.results).toEqual([]);
    expect(out.skipped.map((s) => s.type)).toEqual(["resize", "remove"]);
    for (const s of out.skipped) expect(s.reason).toContain("Old chair");
    expect(of("conflict").map((c) => [c.agentId, c.itemIds])).toEqual([
      ["lead", ["u_west"]],
      ["lead", ["u_west"]],
    ]);
    expect(item("u_west")).toMatchObject({ dims: { w: 0.5 } });
  });

  it("may remove a \"user\" item when nothing has to stay", () => {
    const { ws, item } = setup({ keepExisting: false });
    const out = ws.apply(LEAD, [{ type: "remove", itemId: "u_east" }]);
    expect(out.skipped).toEqual([]);
    expect(out.results.map((c) => c.status)).toEqual(["ok"]);
    expect(item("u_east")).toBeUndefined();
  });
});

describe("the floor plan", () => {
  const piece = (id: string, name: string, zoneId: string, x: number, z: number, w: number, d: number, h: number, rotationDeg: number): CrewPiece => ({ id, name, zoneId, x, z, w, d, h, rotationDeg });
  const BED = piece("piece-1", "Bed", "zone-1", -1.5, -1, 1.6, 2, 0.6, 0);
  const DESK = piece("piece-2", "Desk", "zone-2", 1.5, -1.7, 1.2, 0.6, 0.75, 0);
  const CHAIR = piece("piece-3", "Desk chair", "zone-2", 1.5, -1.15, 0.5, 0.5, 0.9, 180);
  const floorPlan = (pieces: CrewPiece[] | undefined, tasks: CrewPlan["tasks"] = []): CrewPlan => ({ concept: "", palette: [], zones: [WEST, EAST], tasks, ...(pieces ? { pieces } : {}) });

  /** An empty room with the lead registered; `build` places a planned piece the way its designer would. */
  function planned() {
    const s = setup({ items: [] });
    s.ws.registerAgent(LEAD);
    const build = (agent: AgentCtx, p: CrewPiece, at: { x?: number; z?: number } = {}): string => {
      const out = s.ws.apply(agent, [
        { type: "addShape", preset: "box", ref: "it", name: p.name, dims: { w: p.w, h: p.h, d: p.d }, placement: { kind: "at", x: at.x ?? p.x, z: at.z ?? p.z } },
        { type: "rotate", itemId: "it", degrees: p.rotationDeg, relative: false },
      ]);
      expect(out.rejected).toBeUndefined();
      expect(out.created).toHaveLength(1);
      // A piece its designer then shoves off its place (the app stood it on it when it was made).
      if (at.x !== undefined || at.z !== undefined) s.ws.apply(agent, [{ type: "move", itemId: out.created[0].id, placement: { kind: "at", x: at.x ?? p.x, z: at.z ?? p.z } }]);
      return out.created[0].id;
    };
    return { ...s, build };
  }

  it("stands a designer's new piece that carries a planned name on its place, turned as drawn, wherever it was put", () => {
    const { ws } = planned();
    // Flush against the east wall and turned to face west: placed before it is turned, it would be pushed off the wall.
    const wardrobe: CrewPiece = { id: "piece-1", name: "Wardrobe", zoneId: EAST.id, x: ROOM.width / 2 - 0.3, z: 0, w: 1.2, d: 0.6, h: 2, rotationDeg: -90 };
    ws.setPlan(floorPlan([wardrobe]));
    const made = ws.apply(D2, [{ type: "addShape", preset: "box", name: "wardrobe", dims: { w: 1.2, h: 2, d: 0.6 }, placement: { kind: "at", x: 0.5, z: 1 } }]).created[0];
    const it = ws.snapshot().items.find((x) => x.id === made.id)!;
    expect(it.position.x).toBeCloseTo(wardrobe.x, 2);
    expect(it.position.z).toBeCloseTo(wardrobe.z, 2);
    expect(Math.round((it.rotationY * 180) / Math.PI)).toBe(-90);
    expect(ws.check(floorPlan([wardrobe])).findings.filter((f) => f.kind === "off-plan")).toEqual([]);
  });

  it("leaves a new piece where its designer put it when the plan does not name it, or names it for another zone", () => {
    const { ws } = planned();
    const wardrobe: CrewPiece = { id: "piece-1", name: "Wardrobe", zoneId: EAST.id, x: ROOM.width / 2 - 0.3, z: 0, w: 1.2, d: 0.6, h: 2, rotationDeg: -90 };
    ws.setPlan(floorPlan([wardrobe]));
    const at = (id: string) => ws.snapshot().items.find((x) => x.id === id)!.position;
    const other = ws.apply(D2, [{ type: "addShape", preset: "box", name: "Shelf", dims: { w: 0.8, h: 1, d: 0.3 }, placement: { kind: "at", x: 0.6, z: 1 } }]).created[0];
    expect(at(other.id)).toMatchObject({ x: 0.6, z: 1 });
    const neighbour = ws.apply(D1, [{ type: "addShape", preset: "box", name: "Wardrobe", dims: { w: 1.2, h: 2, d: 0.6 }, placement: { kind: "at", x: -1, z: 1 } }]).created[0];
    expect(at(neighbour.id)).toMatchObject({ x: -1, z: 1 });
  });

  it("check() says the room is built to the floor plan when every piece stands in its place", () => {
    const { ws, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    build(D1, BED);
    build(D2, DESK);
    build(D2, CHAIR);
    const r = ws.check(plan);
    expect(r.findings).toEqual([]);
    expect(r.passed).toContain("Built to the floor plan");
    // Without a floor plan there is nothing to be built to.
    expect(ws.check(floorPlan(undefined)).passed).not.toContain("Built to the floor plan");
  });

  it("check() reports a planned piece nobody placed as off-plan, for the designer of its zone", () => {
    const { ws, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    build(D1, BED);
    build(D2, DESK);
    const r = ws.check(plan);
    expect(r.findings.filter((f) => f.kind === "off-plan")).toEqual([expect.objectContaining({ id: "off-plan:piece-3:missing", severity: "error", ownerAgentId: "designer-2" })]);
    expect(r.passed).not.toContain("Built to the floor plan");
  });

  it("check() reports a piece its designer put 0.5 m from its place, and furniture nobody planned", () => {
    const { ws, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    build(D1, BED, { z: BED.z + 0.5 });
    build(D2, DESK);
    build(D2, CHAIR);
    const bench = addOne(ws, D1, "Bench", -1.5, 1.6, { dims: { w: 1.2, h: 0.45, d: 0.4 } });
    const offPlan = ws.check(plan).findings.filter((f) => f.kind === "off-plan");
    expect(offPlan.map((f) => [f.id, f.ownerAgentId])).toEqual([
      ["off-plan:piece-1:place", "designer-1"],
      [`off-plan:${bench}:extra`, "designer-1"],
    ]);
  });

  it("check() sends an overlap of two pieces standing where the plan put them to the lead", () => {
    // The plan draws the desk 10 cm into the side of the bed: neither designer did anything wrong.
    const bed = { ...BED, x: -0.7 };
    const desk = { ...DESK, x: 0.6 };
    const { ws, build } = planned();
    const plan = floorPlan([bed, desk]);
    ws.setPlan(plan);
    const bedId = build(D1, bed);
    const deskId = build(D2, desk);
    const overlapId = `overlap:${[bedId, deskId].sort().join(":")}`;
    expect(ws.check(plan).findings.filter((f) => f.kind === "overlap")).toEqual([expect.objectContaining({ id: overlapId, ownerAgentId: "lead" })]);
    expect(ws.check(plan).findings.filter((f) => f.kind === "off-plan")).toEqual([]);
    // The same room without a floor plan: the lane of the item that was put there second.
    expect(ws.check(floorPlan(undefined)).findings.filter((f) => f.kind === "overlap")).toEqual([expect.objectContaining({ id: overlapId, ownerAgentId: "designer-2" })]);
  });

  it("check() drops a designer's missing-item findings when there is a floor plan, and keeps the stylist's", () => {
    const tasks: CrewPlan["tasks"] = [
      { id: "t1", role: "designer", zoneId: "zone-1", title: "Sleep", goal: "", mustHave: ["bed", "nightstand"] },
      { id: "t2", role: "designer", zoneId: "zone-2", title: "Work", goal: "", mustHave: ["desk", "bookshelf"] },
      { id: "t3", role: "stylist", title: "Style", goal: "", mustHave: ["rug"] },
    ];
    const { ws, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR], tasks);
    ws.setPlan(plan);
    build(D1, BED);
    build(D2, DESK);
    build(D2, CHAIR);
    const missing = (p: CrewPlan) => ws.check(p).findings.filter((f) => f.kind === "missing-item").map((f) => [f.id, f.ownerAgentId]);
    expect(missing(plan)).toEqual([["missing-item:t3:rug", "stylist"]]);
    expect(ws.check(plan).passed).not.toContain("Nothing missing");
    // Without a floor plan the designers' must-haves are checked by name as before.
    expect(missing(floorPlan(undefined, tasks))).toEqual([
      ["missing-item:t1:nightstand", "designer-1"],
      ["missing-item:t2:bookshelf", "designer-2"],
      ["missing-item:t3:rug", "stylist"],
    ]);
    // With only the designers' must-haves open, nothing is missing as far as that check goes.
    const designersOnly = floorPlan([BED, DESK, CHAIR], tasks.slice(0, 2));
    expect(missing(designersOnly)).toEqual([]);
    expect(ws.check(designersOnly).passed.filter((name) => name === "Nothing missing")).toEqual(["Nothing missing"]);
  });

  it("a lead move of a planned piece re-emits the plan with the piece's new place", () => {
    const { ws, events, of, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    const bed = build(D1, BED);
    build(D2, DESK);
    build(D2, CHAIR);
    events.length = 0;

    const out = ws.apply(LEAD, [{ type: "move", itemId: bed, placement: { kind: "at", x: -1.1, z: -0.8 } }]);
    expect(out.results.map((c) => c.status)).toEqual(["ok"]);
    expect(events.map((e) => e.type)).toEqual(["agent.tool", "plan", "scene"]);
    const sent = of("plan")[0].plan;
    expect(sent.pieces).toHaveLength(3);
    expect(sent.pieces![0]).toMatchObject({ id: "piece-1", name: "Bed", zoneId: "zone-1", w: 1.6, d: 2, rotationDeg: 0 });
    expect(sent.pieces![0].x).toBeCloseTo(-1.1);
    expect(sent.pieces![0].z).toBeCloseTo(-0.8);
    expect(sent.pieces!.slice(1)).toEqual([DESK, CHAIR]);
    expect(sent.zones).toEqual([WEST, EAST]);
    // The plan the checks hold the room to has moved with it: the bed is not off-plan where the lead put it.
    const r = ws.check(plan);
    expect(r.findings.filter((f) => f.kind === "off-plan")).toEqual([]);
    expect(r.passed).toContain("Built to the floor plan");
  });

  it("a designer's move of its piece changes the room, not the plan", () => {
    const { ws, events, of, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    const bed = build(D1, BED);
    build(D2, DESK);
    build(D2, CHAIR);
    events.length = 0;
    ws.apply(D1, [{ type: "move", itemId: bed, placement: { kind: "at", x: -1.1, z: -0.5 } }]);
    expect(events.map((e) => e.type)).toEqual(["agent.tool", "scene"]);
    expect(of("plan")).toEqual([]);
    expect(plan.pieces).toEqual([BED, DESK, CHAIR]);
    expect(ws.check(plan).findings.filter((f) => f.kind === "off-plan").map((f) => f.id)).toEqual(["off-plan:piece-1:place"]);
  });

  it("a lead change that leaves every piece where it was does not re-emit the plan", () => {
    const { ws, events, of, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    const bed = build(D1, BED);
    build(D2, DESK);
    build(D2, CHAIR);
    events.length = 0;
    expect(ws.apply(LEAD, [{ type: "recolor", itemId: bed, color: "#334455" }]).results.map((c) => c.status)).toEqual(["ok"]);
    expect(of("plan")).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["agent.tool", "scene"]);
  });

  it("without setPlan a lead move re-emits nothing", () => {
    const { ws, of, build } = planned();
    const bed = build(D1, BED);
    ws.apply(LEAD, [{ type: "move", itemId: bed, placement: { kind: "at", x: -1.1, z: -0.8 } }]);
    expect(of("plan")).toEqual([]);
  });

  it("a piece the lead removes leaves the plan, and furniture the lead adds joins it", () => {
    const { ws, of, build } = planned();
    const plan = floorPlan([BED, DESK, CHAIR]);
    ws.setPlan(plan);
    build(D1, BED);
    build(D2, DESK);
    const chair = build(D2, CHAIR);

    ws.apply(LEAD, [{ type: "remove", itemId: chair }]);
    expect(of("plan").at(-1)!.plan.pieces!.map((p) => p.id)).toEqual(["piece-1", "piece-2"]);
    expect(ws.check(plan).findings.filter((f) => f.kind === "off-plan")).toEqual([]); // not "missing": it was taken off the plan

    const sofa = ws.apply(LEAD, [{ type: "addShape", preset: "box", name: "Sofa", dims: { w: 1.6, h: 0.8, d: 0.8 }, placement: { kind: "at", x: 1.5, z: 1.5 } }]);
    expect(sofa.created).toHaveLength(1);
    const pieces = of("plan").at(-1)!.plan.pieces!;
    expect(pieces.map((p) => p.name)).toEqual(["Bed", "Desk", "Sofa"]);
    expect(pieces[2]).toMatchObject({ zoneId: "zone-2", w: 1.6, d: 0.8, h: 0.8 });
    expect(pieces[2].x).toBeCloseTo(1.5);
    expect(pieces[2].z).toBeCloseTo(1.5);
    expect(new Set(pieces.map((p) => p.id)).size).toBe(3);
    expect(ws.ownerOf(sofa.created[0].id)).toBe("lead");
    expect(ws.check(plan).findings.filter((f) => f.kind === "off-plan")).toEqual([]);
  });

  it("map() draws the room as it stands now", () => {
    const { ws, build } = planned();
    expect(ws.map()).not.toContain("A = ");
    build(D1, BED);
    expect(ws.map()).toMatch(/^A = Bed\b/m);
  });
});

describe("a planned place outside the designer's own zone", () => {
  it("does not cost the designer its batch: the piece stays where the designer put it", () => {
    const { ws } = setup({ items: [] });
    // A plan that kept an "outside its zone" problem: the Sleep zone's bookshelf is drawn in the Work zone.
    const pieces: CrewPiece[] = [{ id: "piece-1", name: "Bookshelf", zoneId: WEST.id, x: 0.4, z: -1.8, w: 0.8, d: 0.3, h: 1.8, rotationDeg: 0 }];
    const plan: CrewPlan = { concept: "", palette: [], zones: [WEST, EAST], tasks: [], pieces };
    ws.setPlan(plan);
    const out = ws.apply(D1, [{ type: "addShape", name: "Bookshelf", dims: { w: 0.8, h: 1.8, d: 0.3 }, color: "#888888", placement: { kind: "at", x: -0.5, z: -1.8 } }]);
    expect(out.rejected).toBeUndefined();
    const items = ws.snapshot().items;
    expect(items.map((it) => it.name)).toEqual(["Bookshelf"]);
    expect(items[0].position.x).toBeCloseTo(-0.5, 2);
  });
});

describe("limits of one call", () => {
  it("stands every new piece on its planned place, also the thirteenth of one batch", () => {
    const { ws } = setup({ items: [] });
    const spots = Array.from({ length: 13 }, (_, i) => ({ x: -2.7 + 0.45 * (i % 6), z: -1.6 + 0.6 * Math.floor(i / 6) }));
    const pieces: CrewPiece[] = spots.map((p, i) => ({ id: `piece-${i + 1}`, name: `Stool ${i + 1}`, zoneId: WEST.id, x: p.x, z: p.z, w: 0.3, d: 0.3, h: 0.45, rotationDeg: 90 }));
    ws.setPlan({ concept: "", palette: [], zones: [WEST, EAST], tasks: [], pieces });
    // The designer puts each one 20 cm south of its place, unturned.
    const out = ws.apply(D1, pieces.map((p) => ({ type: "addShape", name: p.name, dims: { w: 0.3, h: 0.45, d: 0.3 }, color: "#888888", placement: { kind: "at", x: p.x, z: p.z + 0.2 } })));
    expect(out.rejected).toBeUndefined();
    const last = ws.snapshot().items.find((it) => it.name === "Stool 13")!;
    expect(last.position.x).toBeCloseTo(spots[12].x, 2);
    expect(last.position.z).toBeCloseTo(spots[12].z, 2);
  });

  it("does not say nothing is missing while a planned piece is", () => {
    const { ws } = setup({ items: [] });
    const pieces: CrewPiece[] = [{ id: "piece-1", name: "Bed", zoneId: WEST.id, x: -1.5, z: -1, w: 1.4, d: 2, h: 0.5, rotationDeg: 0 }];
    const plan: CrewPlan = { concept: "", palette: [], zones: [WEST, EAST], tasks: [{ id: "t1", role: "designer", zoneId: WEST.id, title: "Sleep", goal: "", mustHave: ["bed"] }], pieces };
    const r = ws.check(plan);
    expect(r.findings.map((f) => f.id)).toContain("off-plan:piece-1:missing");
    expect(r.passed).not.toContain("Nothing missing");
  });

  it("does not say nothing is missing when only the client's own piece carries the missing one's name", () => {
    // The client keeps a desk; the plan draws a second, new one, and nobody has built it.
    const { ws } = setup({ items: [userItem("u_desk", "Desk", -1.5, 1.2, { dims: { w: 1.2, h: 0.75, d: 0.6 } })] });
    const pieces: CrewPiece[] = [{ id: "piece-1", name: "Desk", zoneId: EAST.id, x: 1.5, z: -1.2, w: 1.2, d: 0.6, h: 0.75, rotationDeg: 0 }];
    const plan: CrewPlan = { concept: "", palette: [], zones: [WEST, EAST], tasks: [{ id: "t1", role: "designer", zoneId: EAST.id, title: "Work", goal: "", mustHave: ["desk"] }], pieces };
    const r = ws.check(plan);
    expect(r.findings.map((f) => f.id)).toContain("off-plan:piece-1:missing");
    expect(r.passed).not.toContain("Nothing missing");
  });
});
