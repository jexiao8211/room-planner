import { describe, expect, it } from "vitest";
import type { PlacedItem, ProductCandidate, Room } from "../../src/shared/types";
import type { CrewPlan } from "../../src/shared/crewTypes";
import { CHECK_NAMES, mainNoun, nameMatches, penetration, runChecks, unreachableIds, type CheckContext } from "./checks";

/** 4 × 4 m, door on the south wall (x -1.8..-1.0), window in the middle of the north wall (x -0.6..0.6, sill 0.9). */
const ROOM: Room = {
  name: "Test room",
  width: 4,
  depth: 4,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#b89874",
  openings: [
    { id: "door_1", kind: "door", wall: "south", offset: 0.6, width: 0.8, height: 2.03, sill: 0 },
    { id: "win_1", kind: "window", wall: "north", offset: 2, width: 1.2, height: 1.2, sill: 0.9 },
  ],
};
const BARE: Room = { ...ROOM, openings: [] };

function item(id: string, name: string, x: number, z: number, w: number, d: number, h: number, extra: Partial<PlacedItem> = {}): PlacedItem {
  return { id, name, position: { x, y: 0, z }, rotationY: 0, dims: { w, h, d }, color: "#999999", mount: "floor", parts: [], origin: "shape", ...extra };
}

function product(price: number, name = "MICKE, white, 105x50 cm"): ProductCandidate {
  return { id: `p_${price}`, name, retailer: "IKEA", url: "https://example.com/p", price, currency: "USD", dims: { w: 1.05, h: 0.75, d: 0.5 }, dimsSource: "listed", colors: [], style: [], materials: [], mount: "floor", parts: [] };
}

const kinds = (r: { findings: Array<{ kind: string }> }) => r.findings.map((f) => f.kind);
const of = (r: ReturnType<typeof runChecks>, kind: string) => r.findings.filter((f) => f.kind === kind);
const check = (items: PlacedItem[], ctx: CheckContext = {}, room: Room = BARE) => runChecks({ room, items }, ctx);

/** An ordinary furnished bedroom / office: nothing here should be flagged. */
function goodRoom(): PlacedItem[] {
  return [
    item("bed", "Queen bed", 0.4, -1, 1.6, 2, 0.6),
    item("ns_a", "Nightstand", 1.45, -1.8, 0.45, 0.4, 0.5),
    item("ns_b", "Nightstand", -0.65, -1.8, 0.45, 0.4, 0.5), // in the gap between the bed and the floor lamp
    item("lamp", "Table lamp", 1.45, -1.8, 0.25, 0.25, 0.4, { position: { x: 1.45, y: 0.5, z: -1.8 }, supportId: "ns_a" }),
    item("desk", "Desk", 1.2, 1.7, 1.2, 0.6, 0.75, { rotationY: Math.PI }),
    item("chair", "Desk chair", 1.2, 1.15, 0.5, 0.5, 0.9, { rotationY: Math.PI }), // pushed up to the desk
    item("bin", "Bin", 1.6, 1.7, 0.25, 0.25, 0.3, { supportId: "desk", supportSurfaceY: 0 }), // under the desk
    item("wardrobe", "Wardrobe", -1.7, -0.3, 1, 0.6, 2, { rotationY: Math.PI / 2 }),
    item("rug", "Rug", 0.4, 0.5, 2.4, 1.6, 0.02),
    item("floorlamp", "Floor lamp", -1.75, -1.75, 0.4, 0.4, 1.6),
    item("art", "Wall art", 1.98, 0, 0.8, 0.04, 0.6, { mount: "wall", position: { x: 1.98, y: 1.4, z: 0 }, rotationY: -Math.PI / 2 }),
    item("pendant", "Pendant", 0.4, 0.5, 0.4, 0.4, 0.9, { mount: "ceiling", position: { x: 0.4, y: 1.6, z: 0.5 } }),
  ];
}

describe("an ordinary good layout", () => {
  it("passes every check that applies", () => {
    const plan: CrewPlan = {
      concept: "Calm",
      palette: [],
      zones: [],
      tasks: [{ id: "t1", role: "designer", title: "Furnish", goal: "", mustHave: ["queen bed", "2 nightstands", "desk", "desk chair", "wardrobe", "rug"] }],
    };
    const r = runChecks({ room: ROOM, items: goodRoom() }, { plan, budgetUsd: 800 });
    expect(r.findings).toEqual([]);
    expect(r.passed).toEqual(Object.values(CHECK_NAMES));
  });

  it("leaves out of `passed` the checks that had nothing to look at", () => {
    const r = check(goodRoom());
    expect(r.passed).toEqual([CHECK_NAMES.overlap, CHECK_NAMES.unreachable, CHECK_NAMES["out-of-room"]]);
  });
});

describe("overlap", () => {
  const desk = () => item("desk", "Desk", 0, 0, 1.2, 0.6, 0.75);

  it("passes a chair pushed up to a desk, up to the 3 cm rule", () => {
    expect(of(check([desk(), item("chair", "Chair", 0, 0.55, 0.5, 0.5, 0.9)]), "overlap")).toEqual([]); // touching
    expect(of(check([desk(), item("chair", "Chair", 0, 0.525, 0.5, 0.5, 0.9)]), "overlap")).toEqual([]); // 2.5 cm in
    expect(check([desk(), item("chair", "Chair", 0, 0.55, 0.5, 0.5, 0.9)]).passed).toContain("No overlaps");
  });

  it("fails a chair standing 10 cm inside the desk, with the lane of the later item", () => {
    const items = [desk(), item("chair", "Chair", 0, 0.45, 0.5, 0.5, 0.9)];
    const r = check(items, { ownerOf: (id) => (id === "chair" ? "designer-2" : "designer-1") });
    expect(of(r, "overlap")).toEqual([
      { id: "overlap:chair:desk", kind: "overlap", severity: "error", message: "Chair overlaps Desk by 10 cm", itemIds: ["desk", "chair"], ownerAgentId: "designer-2" },
    ]);
    expect(r.passed).not.toContain("No overlaps");
  });

  it("needs more than 3 cm in both axes", () => {
    // 30 cm into the desk along z, but only 2 cm along x: a corner brushing past.
    expect(of(check([desk(), item("box", "Box", 0.83, 0.3, 0.5, 0.6, 0.5)]), "overlap")).toEqual([]);
  });

  it("never flags an item resting on or under another, at any depth of the stack", () => {
    const items = [
      desk(),
      item("monitor", "Monitor", 0, 0, 0.6, 0.2, 0.4, { position: { x: 0, y: 0.75, z: 0 }, supportId: "desk" }),
      item("cam", "Webcam", 0, 0, 0.1, 0.05, 0.05, { position: { x: 0, y: 1.15, z: 0 }, supportId: "monitor" }),
      item("bin", "Bin", 0.3, 0, 0.3, 0.3, 0.3, { supportId: "desk", supportSurfaceY: 0 }),
    ];
    expect(of(check(items), "overlap")).toEqual([]);
  });

  it("still flags two things on the same desk that stand inside each other", () => {
    const items = [
      desk(),
      item("monitor", "Monitor", 0, 0, 0.6, 0.2, 0.4, { position: { x: 0, y: 0.75, z: 0 }, supportId: "desk" }),
      item("lamp", "Desk lamp", 0.2, 0, 0.3, 0.3, 0.5, { position: { x: 0.2, y: 0.75, z: 0 }, supportId: "desk" }),
    ];
    expect(of(check(items), "overlap").map((f) => f.id)).toEqual(["overlap:lamp:monitor"]);
  });

  it("a rug blocks nothing, a hidden item blocks nothing, and one thing above another is no collision", () => {
    const items = [
      item("rug", "Rug", 0, 0, 3, 2, 0.02),
      item("bed", "Bed", 0, 0, 1.6, 2, 0.4),
      item("ghost", "Old sofa", 0, 0, 2, 0.9, 0.8, { hidden: true }),
      // A lamp on a nightstand, leaning over the low bed in plan.
      item("ns", "Nightstand", 1.0, 0, 0.45, 0.4, 0.5),
      item("lamp", "Lamp", 0.85, 0, 0.3, 0.3, 0.4, { position: { x: 0.85, y: 0.5, z: 0 }, supportId: "ns" }),
    ];
    expect(of(check(items), "overlap")).toEqual([]);
  });

  it("tests turned items as the rectangles they are, not their bounding boxes", () => {
    const bed = item("bed", "Bed", 0, 0, 1.6, 2, 0.6);
    // Diagonal armchair off the bed's corner: bounding boxes share 7 cm × 7 cm, the shapes are 30 cm apart.
    const armchair = item("chair", "Armchair", 1.3, 1.5, 0.8, 0.8, 0.9, { rotationY: Math.PI / 4 });
    expect(penetration(bed, armchair)).toBeLessThan(0);
    expect(of(check([bed, armchair]), "overlap")).toEqual([]);
    // Pushed into the corner of the bed it is a real overlap.
    expect(of(check([bed, { ...armchair, position: { x: 0.95, y: 0, z: 1.15 } }]), "overlap")).toHaveLength(1);
  });

  it("keeps the finding's id when the items come in another order", () => {
    const a = desk();
    const b = item("chair", "Chair", 0, 0.4, 0.5, 0.5, 0.9);
    expect(check([a, b]).findings[0].id).toBe(check([b, a]).findings[0].id);
  });
});

describe("door-blocked", () => {
  it("passes furniture beside the clearance and a rug in the doorway", () => {
    const items = [item("dresser", "Dresser", -0.5, 1.7, 0.9, 0.5, 0.8), item("mat", "Door mat", -1.4, 1.7, 0.7, 0.5, 0.02)];
    const r = check(items, {}, ROOM);
    expect(of(r, "door-blocked")).toEqual([]);
    expect(r.passed).toContain("Doors clear");
  });

  it("fails a floor item inside the door's width × 0.9 m", () => {
    const r = check([item("box", "Storage box", -1.4, 1.5, 0.5, 0.5, 0.5)], { ownerOf: () => "designer-1" }, ROOM);
    expect(of(r, "door-blocked")).toEqual([
      expect.objectContaining({ id: "door-blocked:door_1:box", severity: "error", itemIds: ["box"], ownerAgentId: "designer-1" }),
    ]);
    expect(of(r, "door-blocked")[0].message).toContain("south door");
    expect(r.passed).not.toContain("Doors clear");
  });

  it("measures the clearance from the door's own wall", () => {
    const west: Room = { ...ROOM, openings: [{ id: "d", kind: "door", wall: "west", offset: 2, width: 0.8, height: 2, sill: 0 }] };
    expect(kinds(check([item("a", "Box", -1.5, 0, 0.5, 0.5, 0.5)], {}, west))).toContain("door-blocked");
    expect(kinds(check([item("a", "Box", -0.8, 0, 0.5, 0.5, 0.5)], {}, west))).not.toContain("door-blocked"); // 0.95 m in
    expect(kinds(check([item("a", "Box", -1.5, 0.7, 0.5, 0.5, 0.5)], {}, west))).not.toContain("door-blocked"); // beside it
  });
});

describe("window-blocked", () => {
  it("passes a desk under the window, a slim floor lamp at it and a tall bookcase away from it", () => {
    const items = [
      item("desk", "Desk", 0.5, -1.7, 1.2, 0.6, 0.75),
      item("lamp", "Floor lamp", -0.4, -1.8, 0.4, 0.4, 1.6), // right at the glass, a third of its width
      item("case", "Bookcase", -1.5, -1.8, 0.8, 0.35, 1.9),
    ];
    const r = check(items, {}, ROOM);
    expect(of(r, "window-blocked")).toEqual([]);
    expect(r.passed).toContain("Windows clear");
  });

  it("warns about a wardrobe in front of the window", () => {
    const r = check([item("w", "Wardrobe", 0, -1.7, 1, 0.6, 2)], { ownerOf: () => "user" }, ROOM);
    const found = of(r, "window-blocked");
    expect(found).toEqual([expect.objectContaining({ id: "window-blocked:win_1:w", severity: "warn", itemIds: ["w"] })]);
    expect(found[0].ownerAgentId).toBeUndefined(); // a "user" item outside every zone has no lane
    expect(r.passed).not.toContain("Windows clear");
  });

  it("does not warn when the tall item stands more than 0.3 m into the room", () => {
    expect(of(check([item("w", "Wardrobe", 0, -1.35, 1, 0.6, 2)], {}, ROOM), "window-blocked")).toEqual([]);
  });
});

describe("unreachable", () => {
  it("passes a nightstand in the corner beside the bed and a desk with its chair pushed in", () => {
    const r = check(goodRoom(), {}, ROOM);
    expect(of(r, "unreachable")).toEqual([]);
    expect(r.passed).toContain("Everything reachable");
  });

  it("a chair in front of a desk in a nook does not close the desk off: seating gets pulled out", () => {
    const nook = (inFront: PlacedItem) => [
      item("left", "Cabinet", -0.9, -1.5, 0.6, 1, 2),
      item("right", "Cabinet", 0.9, -1.5, 0.6, 1, 2),
      item("desk", "Desk", 0, -1.7, 1.2, 0.6, 0.75),
      inFront,
    ];
    expect(of(check(nook(item("chair", "Desk chair", 0, -1.15, 0.5, 0.5, 0.9))), "unreachable")).toEqual([]);
    // A crate of the same size in the same spot does close it off.
    expect(of(check(nook(item("crate", "Crate", 0, -1.15, 0.5, 0.5, 0.9))), "unreachable").map((f) => f.id)).toEqual(["unreachable:desk"]);
  });

  it("warns about an item walled in behind others", () => {
    const items = [
      item("a", "Wardrobe", 1.2, -1.4, 0.6, 1.2, 2),
      item("b", "Bookcase", 1.75, -1.1, 0.5, 0.6, 1.8),
      item("plant", "Plant", 1.75, -1.75, 0.4, 0.4, 1),
    ];
    const r = check(items, { ownerOf: (id) => (id === "plant" ? "stylist" : "designer-1") }, ROOM);
    expect(of(r, "unreachable")).toEqual([expect.objectContaining({ id: "unreachable:plant", severity: "warn", itemIds: ["plant"], ownerAgentId: "stylist" })]);
    expect(r.passed).not.toContain("Everything reachable");
  });

  it("starts from the middle of a room without a door", () => {
    const items = [item("a", "Wardrobe", 1.2, -1.4, 0.6, 1.2, 2), item("b", "Bookcase", 1.75, -1.1, 0.5, 0.6, 1.8), item("plant", "Plant", 1.75, -1.75, 0.4, 0.4, 1)];
    const found = of(check(items), "unreachable");
    expect(found.map((f) => f.id)).toEqual(["unreachable:plant"]);
    expect(found[0].message).toContain("middle of the room");
  });

  it("one blocked door does not make the whole room unreachable", () => {
    const items = [item("crate", "Crate", -1.4, 1.55, 0.8, 0.9, 1), item("bed", "Bed", 1, -1, 1.6, 2, 0.6)];
    const r = check(items, {}, ROOM);
    expect(kinds(r)).toContain("door-blocked");
    expect(of(r, "unreachable")).toEqual([]);
  });

  it("skips rugs, stacked items and hidden items", () => {
    const items = [
      item("a", "Wardrobe", 1.2, -1.4, 0.6, 1.2, 2),
      item("b", "Bookcase", 1.75, -1.1, 0.5, 0.6, 1.8),
      item("mat", "Mat", 1.75, -1.75, 0.4, 0.4, 0.02),
      item("vase", "Vase", 1.75, -1.1, 0.2, 0.2, 0.3, { position: { x: 1.75, y: 1.8, z: -1.1 }, supportId: "b" }),
      item("old", "Old plant", 1.75, -1.75, 0.4, 0.4, 1, { hidden: true }),
    ];
    expect(of(check(items, {}, ROOM), "unreachable")).toEqual([]);
  });
});

describe("out-of-room", () => {
  it("passes items inside, flush against a wall, or 1 cm over", () => {
    const items = [item("a", "Sofa", 0, 1.55, 2, 0.9, 0.8), item("b", "Shelf", 1.81, 0, 0.4, 1, 1.8)];
    const r = check(items);
    expect(of(r, "out-of-room")).toEqual([]);
    expect(r.passed).toContain("Everything inside the room");
  });

  it("fails a footprint more than 2 cm outside, turned items included", () => {
    const r = check([item("a", "Sofa", 0, 1.65, 2, 0.9, 0.8), item("b", "Bench", 1.7, 0, 1.2, 0.4, 0.5, { rotationY: Math.PI / 2 }), item("c", "Bench", 1.7, -1, 0.4, 1.2, 0.5, { rotationY: Math.PI / 2 })], {
      ownerOf: () => "designer-1",
    });
    // a: 10 cm past the south wall. b: turned, 0.4 wide along x, inside. c: turned, 1.2 long along x, 30 cm out.
    expect(of(r, "out-of-room").map((f) => [f.id, f.severity, f.ownerAgentId])).toEqual([
      ["out-of-room:a", "error", "designer-1"],
      ["out-of-room:c", "error", "designer-1"],
    ]);
    expect(of(r, "out-of-room")[0].message).toBe("Sofa sticks 10 cm out of the room");
  });
});

describe("missing-item", () => {
  it("matches on the main noun", () => {
    expect(mainNoun("queen bed")).toBe("bed");
    expect(mainNoun("2 nightstands")).toBe("nightstand");
    expect(mainNoun("Desk lamp")).toBe("lamp");
    expect(mainNoun("Chair for the desk")).toBe("chair");
    expect(mainNoun("Desk (120 cm, oak)")).toBe("desk");
    const yes: Array<[string, string]> = [
      ["queen bed", "Queen bed"],
      ["queen bed", "Bed"],
      ["desk", "Standing desk"],
      ["nightstand", "Bedside table"],
      ["2 nightstands", "Nightstand 2"],
      ["sofa bed", "Daybed"],
      ["sofa", "Sofa bed"],
      ["bed", "Daybed"],
      ["bookshelf", "Bookcase"],
      ["rug", "Area rug"],
      ["armchair", "Reading chair"],
      ["floor lamp", "Arc floor lamp"],
      ["wall art", "Framed print"],
      ["desk", "MICKE desk, white, 105x50 cm"],
    ];
    for (const [want, have] of yes) expect(nameMatches(want, have), `${want} / ${have}`).toBe(true);
    const no: Array<[string, string]> = [
      ["desk", "Desk lamp"],
      ["desk", "Desk chair"],
      ["bed", "Bedside table"],
      ["tv", "TV stand"],
      ["wardrobe", "Dresser"],
    ];
    for (const [want, have] of no) expect(nameMatches(want, have), `${want} / ${have}`).toBe(false);
    // A real product's name is a brand line: any of its words may be the noun.
    expect(nameMatches("desk", "LINNMON desk combination white 100x60")).toBe(false);
    expect(nameMatches("desk", "LINNMON desk combination white 100x60", true)).toBe(true);
  });

  const plan = (mustHave: string[]): CrewPlan => ({
    concept: "",
    palette: [],
    zones: [{ id: "z1", name: "Sleep zone", rect: { x1: -2, z1: -2, x2: 2, z2: 2 }, purpose: "" }],
    tasks: [{ id: "t1", role: "designer", zoneId: "z1", title: "Furnish the sleep zone", goal: "", mustHave }],
  });

  it("passes when every must-have is in the room", () => {
    const r = check([item("a", "Bed", 0, 0, 1.6, 2, 0.6), item("b", "Night stand", 1.2, -0.8, 0.4, 0.4, 0.5)], { plan: plan(["queen bed", "nightstand"]) });
    expect(of(r, "missing-item")).toEqual([]);
    expect(r.passed).toContain("Nothing missing");
  });

  it("warns per missing name, for the lane that has the task", () => {
    const r = check([item("a", "Bed", 0, 0, 1.6, 2, 0.6), item("l", "Desk lamp", 1.5, 1.5, 0.3, 0.3, 0.5), item("h", "Desk", -1.5, 1.5, 1, 0.5, 0.75, { hidden: true })], {
      plan: plan(["queen bed", "desk", "desk and chair"]),
      taskOwner: (t) => (t.id === "t1" ? "designer-1" : undefined),
    });
    expect(of(r, "missing-item")).toEqual([
      expect.objectContaining({ id: "missing-item:t1:desk", severity: "warn", itemIds: [], ownerAgentId: "designer-1" }),
      expect.objectContaining({ id: "missing-item:t1:desk-and-chair", severity: "warn", ownerAgentId: "designer-1" }),
    ]);
    expect(r.passed).not.toContain("Nothing missing");
  });

  it("a product that replaced a placeholder still counts under the placeholder's name", () => {
    const swapped = item("p", "MALM, high, white stained oak veneer", 0, 0, 1.6, 2, 1, { origin: "product", product: product(350, "MALM, high, white stained oak veneer") });
    expect(kinds(check([swapped], { plan: plan(["queen bed"]) }))).toContain("missing-item");
    expect(kinds(check([swapped], { plan: plan(["queen bed"]), aliasOf: (id) => (id === "p" ? "Bed" : undefined) }))).not.toContain("missing-item");
  });
});

describe("budget", () => {
  const priced = (id: string, x: number, price: number) => item(id, `Product ${id}`, x, 0, 0.5, 0.5, 0.5, { origin: "product", product: product(price) });

  it("passes when the products fit the budget, and is left out without a budget", () => {
    const items = [priced("a", -1, 300), priced("b", 1, 400), item("c", "Box", 0, 1.5, 0.5, 0.5, 0.5)];
    const r = check(items, { budgetUsd: 800 });
    expect(of(r, "budget")).toEqual([]);
    expect(r.passed).toContain("Within budget");
    expect(check(items).passed).not.toContain("Within budget");
  });

  it("fails when the sum of product prices is over, pointing at the dearest product's lane", () => {
    const r = check([priced("a", -1, 300), priced("b", 1, 600)], { budgetUsd: 800, ownerOf: (id) => (id === "b" ? "shopper" : "designer-1") });
    expect(of(r, "budget")).toEqual([
      {
        id: "budget",
        kind: "budget",
        severity: "error",
        message: "The products the crew added add up to $900: $100 over the $800 budget",
        itemIds: ["b", "a"],
        ownerAgentId: "shopper",
      },
    ]);
    expect(r.passed).not.toContain("Within budget");
  });
});

describe("owners", () => {
  it("sends a finding about a \"user\" item to the designer whose zone it stands in", () => {
    const plan: CrewPlan = {
      concept: "",
      palette: [],
      zones: [
        { id: "z1", name: "West", rect: { x1: -2, z1: -2, x2: 0, z2: 2 }, purpose: "" },
        { id: "z2", name: "East", rect: { x1: 0, z1: -2, x2: 2, z2: 2 }, purpose: "" },
      ],
      tasks: [
        { id: "t1", role: "designer", zoneId: "z1", title: "West", goal: "", mustHave: [] },
        { id: "t2", role: "designer", zoneId: "z2", title: "East", goal: "", mustHave: [] },
      ],
    };
    const ctx: CheckContext = { plan, ownerOf: () => "user", taskOwner: (t) => (t.zoneId === "z1" ? "designer-1" : "designer-2") };
    const r = check([item("a", "Old sofa", 1, 1.65, 1.6, 0.9, 0.8)], ctx);
    expect(of(r, "out-of-room")[0].ownerAgentId).toBe("designer-2");
  });
});

describe("review fixes", () => {
  /** Door in the middle of the south wall; a bed from the west wall and a wardrobe from the east leave one gap to the desk behind them. */
  const HALL: Room = { ...ROOM, openings: [{ id: "door_1", kind: "door", wall: "south", offset: 2, width: 0.8, height: 2.03, sill: 0 }] };
  const split = (gap: number, at: number): PlacedItem[] => {
    const west = at - gap / 2;
    const east = at + gap / 2;
    return [
      item("bed", "Bed", (-2 + west) / 2, 0, west + 2, 1, 0.6),
      item("wardrobe", "Wardrobe", (east + 2) / 2, 0, 2 - east, 1, 2),
      item("desk", "Desk", 0, -1.7, 1.2, 0.6, 0.75),
    ];
  };

  it("a 0.6 m gap between two pieces is a path, wherever it falls on the grid", () => {
    for (const [gap, at] of [
      [0.6, 0],
      [0.6, 0.03],
      [0.6, 0.05],
      [0.62, 0],
      [0.62, 0.03],
      [0.65, 0],
      [0.7, 0],
    ]) {
      expect(of(check(split(gap, at), {}, HALL), "unreachable").map((f) => `${f.id} at gap ${gap}, x ${at}`)).toEqual([]);
    }
  });

  it("a 0.3 m gap is still no path", () => {
    for (const at of [0, 0.03, 0.05]) expect(of(check(split(0.3, at), {}, HALL), "unreachable").map((f) => f.id)).toEqual(["unreachable:desk"]);
  });

  it("asked for a roomier route, the same 0.6 m gap is no way through and a 0.9 m gap is", () => {
    // The layout checks grow every obstacle by 0.3 m instead of 0.2 m to find walkways that are a squeeze.
    expect([...unreachableIds(HALL, split(0.6, 0))]).toEqual([]);
    expect([...unreachableIds(HALL, split(0.6, 0), 0.3)]).toEqual(["desk"]);
    expect([...unreachableIds(HALL, split(0.9, 0), 0.3)]).toEqual([]);
  });

  it("the budget is about what the crew bought: a product that was already in the room does not count", () => {
    const sofa = item("u_sofa", "KIVIK sofa", 1, 0, 0.5, 0.5, 0.5, { origin: "product", product: product(900) });
    const desk = item("p_desk", "Oak desk", -1, 0, 0.5, 0.5, 0.5, { origin: "product", product: product(300) });
    const ownerOf = (id: string) => (id === "u_sofa" ? "user" : "shopper");
    const kept = check([sofa, desk], { budgetUsd: 800, ownerOf });
    expect(of(kept, "budget")).toEqual([]);
    expect(kept.passed).toContain("Within budget");
    // The crew's own purchases still count, and only they are named.
    const over = check([sofa, { ...desk, product: product(850) }], { budgetUsd: 800, ownerOf });
    expect(of(over, "budget")).toEqual([expect.objectContaining({ message: "The products the crew added add up to $850: $50 over the $800 budget", itemIds: ["p_desk"], ownerAgentId: "shopper" })]);
  });
});
