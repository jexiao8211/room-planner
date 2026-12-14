import { describe, expect, it } from "vitest";
import type { PlacedItem, ProductCandidate, Room } from "../../src/shared/types";
import type { CrewFinding, CrewPiece, CrewPlan, CrewScene, CrewZone } from "../../src/shared/crewTypes";
import { runChecks } from "./checks";
import { MAX_COVERAGE, runLayoutChecks } from "./layout";
import { PLAN_COVERAGE, SLOT, amendPieces, checkPlan, draftScene, facing, floorMap, matchPieces, routeFindings, validateDraft, type PlanContext } from "./floorplan";

/** 4 × 4 m, door on the south wall (x -1.8..-1.0). North half = Sleep zone, south half = Work zone. */
const ROOM: Room = {
  name: "Test room",
  width: 4,
  depth: 4,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#b89874",
  openings: [{ id: "door_1", kind: "door", wall: "south", offset: 0.6, width: 0.8, height: 2.03, sill: 0 }],
};
const SLEEP: CrewZone = { id: "zone-1", name: "Sleep zone", rect: { x1: -2, z1: -2, x2: 2, z2: 0 }, purpose: "sleep" };
const WORK: CrewZone = { id: "zone-2", name: "Work zone", rect: { x1: -2, z1: 0, x2: 2, z2: 2 }, purpose: "work" };
const ZONES = [SLEEP, WORK];

const rad = (d: number) => (d * Math.PI) / 180;

function item(id: string, name: string, x: number, z: number, w: number, d: number, h: number, extra: Partial<PlacedItem> = {}): PlacedItem {
  return { id, name, position: { x, y: 0, z }, rotationY: 0, dims: { w, h, d }, color: "#999999", mount: "floor", parts: [], origin: "shape", ...extra };
}

function piece(id: string, name: string, zoneId: string, x: number, z: number, w: number, d: number, h: number, rotationDeg: number, extra: Partial<CrewPiece> = {}): CrewPiece {
  return { id, name, zoneId, x, z, w, d, h, rotationDeg, ...extra };
}

/** The floor plan of a bedroom with a desk: bed head on the north wall, wardrobe on the west wall, desk and chair on the south. */
const BED = piece("piece-1", "Queen bed", "zone-1", 0.4, -1, 1.6, 2, 0.6, 0);
const WARDROBE = piece("piece-2", "Wardrobe", "zone-1", -1.7, -0.5, 1, 0.6, 2, 90);
const DESK = piece("piece-3", "Desk", "zone-2", 1.2, 1.7, 1.2, 0.6, 0.75, 180);
const CHAIR = piece("piece-4", "Desk chair", "zone-2", 1.2, 1.15, 0.5, 0.5, 0.9, 0);
const PIECES = [BED, WARDROBE, DESK, CHAIR];

/** The item a designer builds for a planned piece: in its place, at its size, unless `patch` says otherwise. */
function standing(id: string, p: CrewPiece, patch: { x?: number; z?: number; w?: number; d?: number; rotationDeg?: number; name?: string } = {}, extra: Partial<PlacedItem> = {}): PlacedItem {
  return item(id, patch.name ?? p.name, patch.x ?? p.x, patch.z ?? p.z, patch.w ?? p.w, patch.d ?? p.d, p.h, { rotationY: rad(patch.rotationDeg ?? p.rotationDeg), ...extra });
}

function product(name: string): ProductCandidate {
  return { id: "cand_1", name, retailer: "IKEA", url: "https://example.com/p", price: 120, currency: "USD", dims: { w: 1.5, h: 0.75, d: 0.6 }, dimsSource: "listed", colors: [], style: [], materials: [], mount: "floor", parts: [] };
}

const plan = (pieces: CrewPiece[] = PIECES): CrewPlan => ({ concept: "Calm", palette: [], zones: ZONES, tasks: [], pieces });
/** Owners by item id; anything not listed was in the room before the run. */
const owners = (map: Record<string, string>) => (id: string) => map[id] ?? "user";
const DESIGNER_OF = (zoneId: string) => (zoneId === "zone-1" ? "designer-1" : zoneId === "zone-2" ? "designer-2" : undefined);
const ctxFor = (map: Record<string, string>, aliases: Record<string, string> = {}): PlanContext => ({ ownerOf: owners(map), aliasOf: (id) => aliases[id], designerOf: DESIGNER_OF });

/** The four pieces built as planned: bed and wardrobe by designer-1, desk and chair by designer-2. */
const built = (): PlacedItem[] => [standing("bed", BED), standing("wardrobe", WARDROBE), standing("desk", DESK), standing("chair", CHAIR)];
const BUILT_BY = { bed: "designer-1", wardrobe: "designer-1", desk: "designer-2", chair: "designer-2" };
const scene = (items: PlacedItem[]): CrewScene => ({ room: ROOM, items });
const ids = (findings: CrewFinding[]) => findings.map((f) => f.id);

describe("the room a draft describes", () => {
  const start = (): CrewScene =>
    scene([
      item("u_desk", "Old desk", -1, 0.5, 1.2, 0.6, 0.75),
      item("u_lamp", "Desk lamp", -1.3, 0.5, 0.2, 0.2, 0.4, { position: { x: -1.3, y: 0.75, z: 0.5 }, supportId: "u_desk" }),
      item("u_chair", "Old chair", 0, 0, 0.5, 0.5, 0.9),
    ]);

  it("draws each new piece as a plain box in its place, and leaves the room it started from alone", () => {
    const from = start();
    const out = draftScene(from, [WARDROBE]);
    expect(out.room).toBe(ROOM);
    expect(out.items.map((it) => it.id)).toEqual(["u_desk", "u_lamp", "u_chair", "plan:piece-2"]);
    const box = out.items[3];
    expect(box).toMatchObject({ name: "Wardrobe", position: { x: -1.7, y: 0, z: -0.5 }, dims: { w: 1, h: 2, d: 0.6 }, mount: "floor" });
    expect(box.rotationY).toBeCloseTo(Math.PI / 2);
    expect(from.items).toHaveLength(3);
    expect(from.items[0].position).toEqual({ x: -1, y: 0, z: 0.5 });
  });

  it("moves an existing item the draft lists to its planned place, with what stands on it", () => {
    const out = draftScene(start(), [piece("piece-1", "Old desk", "zone-2", 1.2, 1.7, 1.2, 0.6, 0.75, 180, { existingId: "u_desk" })]);
    expect(out.items.map((it) => it.id)).toEqual(["u_desk", "u_lamp", "u_chair"]); // moved, not drawn a second time
    const desk = out.items[0];
    expect(desk.position).toEqual({ x: 1.2, y: 0, z: 1.7 });
    expect(desk.rotationY).toBeCloseTo(Math.PI);
    // The lamp was 0.3 m west of the desk's middle and is carried the same 2.2 m east and 1.2 m south.
    const lamp = out.items[1];
    expect(lamp.position.x).toBeCloseTo(0.9);
    expect(lamp.position.z).toBeCloseTo(1.7);
    expect(lamp.position.y).toBe(0.75);
    expect(lamp.supportId).toBe("u_desk");
  });

  it("keeps an existing item's own size: the plan places it, it does not resize it", () => {
    const out = draftScene(start(), [piece("piece-1", "Old desk", "zone-2", 1.2, 1.7, 2, 1, 0.75, 180, { existingId: "u_desk" })]);
    expect(out.items[0].dims).toEqual({ w: 1.2, h: 0.75, d: 0.6 });
  });

  it("takes out what the draft removes, and what stood on it", () => {
    expect(draftScene(start(), [], ["u_chair"]).items.map((it) => it.id)).toEqual(["u_desk", "u_lamp"]);
    expect(draftScene(start(), [], ["u_desk"]).items.map((it) => it.id)).toEqual(["u_chair"]);
    expect(draftScene(start(), [WARDROBE], ["u_desk", "u_chair"]).items.map((it) => it.id)).toEqual(["plan:piece-2"]);
  });

  it("a piece naming an existing item the room does not have is drawn as a new box", () => {
    const out = draftScene(start(), [piece("piece-9", "Bench", "zone-1", 0, -1.8, 1.2, 0.4, 0.45, 0, { existingId: "no-such-item" })]);
    expect(out.items.map((it) => it.id)).toEqual(["u_desk", "u_lamp", "u_chair", "plan:piece-9"]);
  });
});

describe("what the checks say about a draft", () => {
  const EMPTY = scene([]);
  const swap = (id: string, patch: Partial<CrewPiece>) => PIECES.map((p) => (p.id === id ? { ...p, ...patch } : p));

  it("lets two things already in the room share a name: only pieces still to be built need their own", () => {
    const stands = [item("n1", "Nightstand", -0.7, -1.75, 0.45, 0.4, 0.5), item("n2", "Nightstand", 1.5, -1.75, 0.45, 0.4, 0.5)];
    const kept = stands.map((it, i) => piece(`piece-${i + 1}`, it.name, "zone-1", it.position.x, it.position.z, 0.45, 0.4, 0.5, 0, { existingId: it.id }));
    const sameName = (problems: string[]) => problems.filter((p) => /are called/.test(p));
    expect(sameName(validateDraft(scene(stands), ZONES, kept).problems)).toEqual([]);
    const fresh = kept.map((p) => piece(p.id, p.name, p.zoneId, p.x, p.z, p.w, p.d, p.h, p.rotationDeg));
    expect(sameName(validateDraft(EMPTY, ZONES, fresh).problems)).toHaveLength(1);
  });

  it("refuses a draft that both places and removes the same item", () => {
    const chair = item("c1", "Old chair", 1.5, 1, 0.5, 0.5, 0.9);
    const both = [piece("piece-1", chair.name, "zone-2", 1.5, 1, 0.5, 0.5, 0.9, 0, { existingId: chair.id })];
    expect(validateDraft(scene([chair]), ZONES, both, [chair.id]).problems.join(" ")).toContain("both a piece of the plan and in removeExistingIds");
    expect(validateDraft(scene([chair]), ZONES, both).problems.join(" ")).not.toContain("removeExistingIds");
  });

  it("names the wall for any angle, also one past a full turn", () => {
    expect(facing(360)).toBe(facing(0));
    expect(facing(540)).toBe(facing(180));
    expect(facing(405)).toBe("turned to 45°");
  });

  it("a clean plan gives no problems, the room it describes and how much floor it covers", () => {
    const r = validateDraft(EMPTY, ZONES, PIECES);
    expect(r.problems).toEqual([]);
    expect(r.scene.items.map((it) => it.name)).toEqual(["Queen bed", "Wardrobe", "Desk", "Desk chair"]);
    expect(r.coverage).toBeCloseTo((3.2 + 0.6 + 0.72 + 0.25) / 16);
  });

  it("two pieces in the same place give a problem that names both", () => {
    const r = validateDraft(EMPTY, ZONES, swap("piece-4", { z: 1.45 })); // the chair 30 cm inside the desk
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("Desk chair");
    expect(r.problems[0]).toContain("Desk by");
  });

  it("a plan that cannot be used gives the layout checks' problems: a bed at the wardrobe's doors, a desk at a stray angle", () => {
    const blocked = validateDraft(EMPTY, ZONES, swap("piece-1", { x: -0.3 })); // the bed 20 cm from the wardrobe's front
    expect(blocked.problems.some((p) => p.includes("Wardrobe") && p.includes("Queen bed"))).toBe(true);
    const skewed = validateDraft(EMPTY, ZONES, [BED, WARDROBE, { ...DESK, x: 0.8, z: 1.2, rotationDeg: 150 }]);
    expect(skewed.problems.some((p) => p.includes("Desk") && p.includes("30"))).toBe(true);
  });

  it("a piece planned outside its zone gives a problem that names the piece and the zone", () => {
    const r = validateDraft(EMPTY, ZONES, swap("piece-3", { zoneId: "zone-1" })); // the desk stands in the south half
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("Desk");
    expect(r.problems[0]).toContain("Sleep zone");
  });

  it("allows a piece 10 cm over its zone's edge, and says so when the zone it names does not exist", () => {
    const tight = (z1: number) => [SLEEP, { ...WORK, rect: { ...WORK.rect, z1 } }];
    expect(validateDraft(EMPTY, tight(1.2), PIECES).problems).toEqual([]); // the chair's middle is 5 cm outside
    expect(validateDraft(EMPTY, tight(1.4), PIECES).problems.some((p) => p.includes("Desk chair") && p.includes("Work zone"))).toBe(true);
    const nowhere = validateDraft(EMPTY, ZONES, swap("piece-4", { zoneId: "zone-7" }));
    expect(nowhere.problems).toHaveLength(1);
    expect(nowhere.problems[0]).toContain("Desk chair");
  });

  it("storage standing free in the room gives a problem; 10 cm off the wall is still against it", () => {
    const free = validateDraft(EMPTY, ZONES, swap("piece-2", { x: -1.2 })); // the wardrobe's back 50 cm off the west wall
    expect(free.problems).toHaveLength(1);
    expect(free.problems[0]).toContain("Wardrobe");
    expect(validateDraft(EMPTY, ZONES, swap("piece-2", { x: -1.6 })).problems).toEqual([]);
  });

  it("a bed with its head off the wall gives a problem too", () => {
    const r = validateDraft(EMPTY, ZONES, swap("piece-1", { z: -0.6 }));
    expect(r.problems.some((p) => p.includes("Queen bed"))).toBe(true);
  });

  it("two pieces with the same name give a problem; the same two with their own names do not", () => {
    const stands = (left: string, right: string) => [...PIECES, piece("piece-5", left, "zone-1", -0.65, -1.8, 0.45, 0.4, 0.5, 0), piece("piece-6", right, "zone-1", 1.45, -1.8, 0.45, 0.4, 0.5, 0)];
    expect(validateDraft(EMPTY, ZONES, stands("Left nightstand", "Right nightstand")).problems).toEqual([]);
    const same = validateDraft(EMPTY, ZONES, stands("Nightstand", "nightstand"));
    expect(same.problems).toHaveLength(1);
    expect(same.problems[0].toLowerCase()).toContain("nightstand");
    expect(same.problems[0]).toContain("2");
  });

  it("a plan that covers more than PLAN_COVERAGE of the floor gives a problem, before the room itself counts as crowded", () => {
    // A king bed and a 1.8 m wardrobe: everything still works, but too little floor is left for the stylist.
    const big = PIECES.map((p) => (p.id === "piece-1" ? { ...p, name: "King bed", x: 0.6, z: -0.95, w: 2, d: 2.1 } : p.id === "piece-2" ? { ...p, z: -1.1, w: 1.8 } : p));
    const r = validateDraft(EMPTY, ZONES, big);
    expect(r.coverage).toBeGreaterThan(PLAN_COVERAGE);
    expect(r.coverage).toBeLessThan(MAX_COVERAGE);
    expect(runLayoutChecks(r.scene).findings).toEqual([]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain(`${Math.round(r.coverage * 100)}%`);
    expect(r.problems[0]).toContain(`${Math.round(PLAN_COVERAGE * 100)}%`);
  });

  it("where the client keeps the furniture, the plan may add a little to a room that is already full", () => {
    // A king bed, a sofa and a long wardrobe that stay: 44% of the floor before the crew adds anything.
    const full = scene([
      item("u_bed", "King bed", 0.6, -0.95, 2, 2.1, 0.6),
      item("u_wardrobe", "Wardrobe", -1.7, -1.1, 1.8, 0.6, 2, { rotationY: Math.PI / 2 }),
      item("u_sofa", "Sofa", 0.9, 1.55, 2, 0.9, 0.8, { rotationY: Math.PI }),
    ]);
    const stand = [piece("piece-1", "Nightstand", "zone-1", -0.65, -1.8, 0.45, 0.4, 0.5, 0)];
    const aboutFloor = (r: ReturnType<typeof validateDraft>) => r.problems.filter((p) => p.includes(`${Math.round(r.coverage * 100)}%`));
    const strict = validateDraft(full, ZONES, stand);
    expect(strict.coverage).toBeGreaterThan(MAX_COVERAGE);
    expect(aboutFloor(strict)).toHaveLength(1);
    expect(aboutFloor(validateDraft(full, ZONES, stand, [], true))).toEqual([]);
    // The allowance is small: a second sofa on top of what is kept is still too much.
    const sofa = [piece("piece-1", "Loveseat", "zone-2", -0.9, 0.6, 1.6, 0.9, 0.8, 0)];
    expect(aboutFloor(validateDraft(full, ZONES, sofa, [], true))).toHaveLength(1);
  });

  it("judges the room with the existing furniture in it, after the draft's removals", () => {
    const withArmchair = scene([item("u_arm", "Old armchair", 0.4, -1, 0.8, 0.8, 0.9)]); // where the bed is planned
    const kept = validateDraft(withArmchair, ZONES, PIECES);
    expect(kept.problems.some((p) => p.includes("Old armchair") && p.includes("Queen bed"))).toBe(true);
    expect(validateDraft(withArmchair, ZONES, PIECES, ["u_arm"]).problems).toEqual([]);
  });

  it("an existing item the draft moves is judged where the draft puts it", () => {
    // The user's wardrobe stands in front of the door; the plan moves it to the west wall.
    const blocked = scene([item("u_wardrobe", "Wardrobe", -1.4, 1.6, 1, 0.6, 2, { rotationY: Math.PI })]);
    const others = PIECES.filter((p) => p.id !== "piece-2");
    expect(validateDraft(blocked, ZONES, others).problems.some((p) => p.includes("Wardrobe") && p.includes("door"))).toBe(true);
    expect(validateDraft(blocked, ZONES, [...others, { ...WARDROBE, existingId: "u_wardrobe" }]).problems).toEqual([]);
  });

  it("a piece that names an existing item the room does not have gives a problem with that id", () => {
    const r = validateDraft(EMPTY, ZONES, swap("piece-2", { existingId: "item_gone" }));
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain("item_gone");
  });
});

describe("the room as text", () => {
  /** 3 × 2 m: door on the east wall (z 0.1..0.9), window on the north wall (x -1.0..0.0). */
  const SMALL: Room = {
    ...ROOM,
    width: 3,
    depth: 2,
    openings: [
      { id: "door_1", kind: "door", wall: "east", offset: 1.5, width: 0.8, height: 2.03, sill: 0 },
      { id: "win_1", kind: "window", wall: "north", offset: 1, width: 1, height: 1.2, sill: 0.9 },
    ],
  };
  const items = (): PlacedItem[] => [
    item("desk", "Desk", -0.9, 0.55, 1, 0.5, 0.75), // x -1.4..-0.4, z 0.3..0.8
    item("lamp", "Desk lamp", -0.9, 0.55, 0.2, 0.2, 0.4, { position: { x: -0.9, y: 0.75, z: 0.55 }, supportId: "desk" }),
    item("rug", "Rug", 0, 0, 2, 1, 0.02),
    item("shelf", "Bookshelf", 1.3, -0.6, 0.8, 0.4, 1.8, { rotationY: rad(-90) }), // turned: x 1.1..1.5, z -1.0..-0.2
  ];
  const text = floorMap({ room: SMALL, items: items() });
  const lines = text.split("\n");
  /** The drawing itself: the lines that start with a wall, without the z labels at the end of some. */
  const rows = lines.filter((l) => /^[#=~]/.test(l)).map((l) => l.replace(/\s+z .*$/, ""));
  /** The character at cell (i, j): i counts 10 cm columns from the west wall, j rows from the north wall. */
  const cell = (i: number, j: number) => rows[j + 1][i + 1];

  it("is one character per 10 cm inside a frame of walls", () => {
    expect(rows).toHaveLength(20 + 2);
    for (const row of rows) expect(row).toHaveLength(30 + 2);
    expect(lines[0]).toContain("-1.50");
    expect(lines[0]).toContain("1.50");
    expect(lines[0]).toContain("-1.00");
  });

  it("says every fifth row where it is along z", () => {
    const raw = lines.filter((l) => /^[#=~]/.test(l));
    expect(raw[1]).toMatch(/z -0\.95$/);
    expect(raw[6]).toMatch(/z -0\.45$/);
    expect(raw[2]).not.toMatch(/z /);
  });

  it("draws a piece's letter where it stands and free floor around it", () => {
    for (let i = 1; i <= 10; i++) for (let j = 13; j <= 17; j++) expect(cell(i, j), `desk at ${i},${j}`).toBe("A");
    expect(cell(0, 15)).toBe("."); // west of the desk
    expect(cell(11, 15)).toBe("."); // east of it
    expect(cell(5, 12)).toBe("."); // north of it
    expect(cell(5, 18)).toBe("."); // south of it
    expect(rows.join("").split("A")).toHaveLength(10 * 5 + 1);
  });

  it("draws a turned piece as it stands, not as its unturned box", () => {
    for (let i = 26; i <= 29; i++) for (let j = 0; j <= 7; j++) expect(cell(i, j), `shelf at ${i},${j}`).toBe("B");
    expect(cell(24, 4)).toBe("."); // where the shelf would reach if it faced south
    expect(rows.join("").split("B")).toHaveLength(4 * 8 + 1);
  });

  it("marks the door and the window on the wall they are in, and nowhere else", () => {
    const north = rows[0];
    const south = rows[rows.length - 1];
    expect(north).toBe(`#${"#".repeat(5)}${"~".repeat(10)}${"#".repeat(15)}#`);
    expect(south).toBe("#".repeat(32));
    const east = rows.slice(1, -1).map((r) => r[r.length - 1]).join("");
    const west = rows.slice(1, -1).map((r) => r[0]).join("");
    expect(east).toBe(`${"#".repeat(11)}${"=".repeat(8)}#`);
    expect(west).toBe("#".repeat(20));
  });

  it("marks the floor to keep clear inside the door", () => {
    expect(cell(25, 15)).toBe(":"); // 45 cm inside the door
    expect(cell(21, 15)).toBe(":"); // 85 cm inside
    expect(cell(20, 15)).toBe("."); // 95 cm inside
    expect(cell(25, 9)).toBe("."); // beside the door, not in front of it
  });

  it("lists each drawn piece with its letter, size and the way it faces", () => {
    const legend = lines.filter((l) => /^[A-Za-z] = /.test(l));
    expect(legend).toHaveLength(2);
    expect(legend[0]).toMatch(/^A = Desk\b/);
    expect(legend[0]).toContain("1.00");
    expect(legend[0]).toContain("0.50");
    expect(legend[0]).toContain(facing(0));
    expect(legend[1]).toMatch(/^B = Bookshelf\b/);
    expect(legend[1]).toContain(facing(-90));
  });

  it("does not draw a rug or what stands on a piece, and names the rug below the legend", () => {
    expect(cell(15, 10)).toBe("."); // the middle of the rug
    expect(text).not.toContain("Desk lamp");
    expect(lines[lines.length - 1]).toContain("Rug");
    expect(floorMap({ room: SMALL, items: items().filter((it) => it.id !== "rug") })).not.toContain("Rug");
  });

  it("says which wall a rotation faces", () => {
    expect(facing(0)).toContain("south");
    expect(facing(90)).toContain("east");
    expect(facing(180)).toContain("north");
    expect(facing(-180)).toContain("north");
    expect(facing(-90)).toContain("west");
    expect(facing(45)).toContain("45");
    expect(facing(45)).not.toMatch(/north|south|east|west/);
  });
});

describe("which item is which piece of the plan", () => {
  // Two chairs 0.8 m apart at a small table: each built chair is within reach of both places.
  const NORTH_CHAIR = piece("piece-1", "North dining chair", "zone-1", 0, -0.4, 0.45, 0.45, 0.9, 0);
  const SOUTH_CHAIR = piece("piece-2", "South dining chair", "zone-2", 0, 0.4, 0.45, 0.45, 0.9, 180);
  const chair = (id: string, x: number, z: number, name = "Dining chair") => item(id, name, x, z, 0.45, 0.45, 0.9);
  const crew = { ownerOf: () => "designer-1" };

  it("gives each piece the nearest item with its noun", () => {
    // Listed south first: the match goes by distance, not by order.
    const m = matchPieces([NORTH_CHAIR, SOUTH_CHAIR], scene([chair("c_south", 0.1, 0.5), chair("c_north", 0, -0.5)]), crew);
    expect(m.get("piece-1")?.id).toBe("c_north");
    expect(m.get("piece-2")?.id).toBe("c_south");
  });

  it("uses each item once: the closest pair is made first, the other piece takes what is left", () => {
    const a = piece("piece-1", "Chair", "zone-1", 0, 0, 0.45, 0.45, 0.9, 0);
    const b = piece("piece-2", "Chair", "zone-1", 0.3, 0, 0.45, 0.45, 0.9, 0);
    // "near" is the nearest chair to both places (10 cm and 20 cm); "far" is 70 cm from the second.
    const m = matchPieces([a, b], scene([chair("near", 0.1, 0), chair("far", 1, 0)]), crew);
    expect(m.get("piece-1")?.id).toBe("near");
    expect(m.get("piece-2")?.id).toBe("far");
    expect(new Set([...m.values()].map((it) => it.id)).size).toBe(2);
  });

  it("does not match by a different noun, or an item far from the piece's place", () => {
    const m = matchPieces([NORTH_CHAIR], scene([item("desk", "Desk", 0, -0.4, 1.2, 0.6, 0.75), chair("c_far", 0, 1.1)]), crew); // 1.5 m off
    expect(m.size).toBe(0);
    expect(matchPieces([NORTH_CHAIR], scene([chair("c_near", 0, 0.6)]), crew).get("piece-1")?.id).toBe("c_near"); // 1 m off: still that chair
  });

  it("prefers the item with exactly the planned name over a same-noun neighbour at the same distance", () => {
    const p = piece("piece-1", "Desk chair", "zone-2", 0, 0, 0.5, 0.5, 0.9, 0);
    const m = matchPieces([p], scene([chair("plain", 0.3, 0, "Chair"), chair("exact", -0.3, 0, "Desk chair")]), crew);
    expect(m.get("piece-1")?.id).toBe("exact");
  });

  it("an existing item the plan placed is itself, wherever it stands now and whatever it is called", () => {
    const p = piece("piece-1", "Desk", "zone-2", 1.2, 1.7, 1.2, 0.6, 0.75, 180, { existingId: "u_table" });
    const m = matchPieces([p], scene([item("u_table", "Old writing table", -1.2, -1.5, 1.2, 0.6, 0.75), item("d_desk", "Desk", 1.2, 1.7, 1.2, 0.6, 0.75)]), { ownerOf: owners({ d_desk: "designer-2" }) });
    expect(m.get("piece-1")?.id).toBe("u_table");
  });

  it("never takes furniture that was in the room for a new piece", () => {
    const sceneWithOld = scene([item("u_desk", "Desk", 1.2, 1.7, 1.2, 0.6, 0.75)]); // exactly where the new desk is planned
    expect(matchPieces([DESK], sceneWithOld, { ownerOf: owners({}) }).size).toBe(0);
    expect(matchPieces([DESK], sceneWithOld, { ownerOf: owners({ u_desk: "designer-2" }) }).get("piece-3")?.id).toBe("u_desk");
  });

  it("matches a real product through the name of the placeholder it replaced", () => {
    const micke = item("micke", "MICKE, white, 105x50 cm", 1.2, 1.7, 1.05, 0.5, 0.75, { origin: "product", product: product("MICKE, white, 105x50 cm") });
    const ownerOf = owners({ micke: "designer-2" });
    expect(matchPieces([DESK], scene([micke]), { ownerOf }).size).toBe(0);
    expect(matchPieces([DESK], scene([micke]), { ownerOf, aliasOf: (id) => (id === "micke" ? "Desk" : undefined) }).get("piece-3")?.id).toBe("micke");
  });

  it("matches a real product whose own name says what it is, wherever in the name", () => {
    const bed = item("p_bed", "Twin Size Platform Bed with Headboard, Solid Wood", 0.4, -1, 1, 2, 0.9, { origin: "product", product: product("Twin Size Platform Bed with Headboard, Solid Wood") });
    expect(matchPieces([BED], scene([bed]), { ownerOf: owners({ p_bed: "designer-1" }) }).get("piece-1")?.id).toBe("p_bed");
    // A brand line ends in a color or a size, not in the noun: for a product any of its words may be the noun.
    const micke = item("p_desk", "MICKE desk white 105x50", 1.2, 1.7, 1.05, 0.5, 0.75, { origin: "product", product: product("MICKE desk white 105x50") });
    const ownerOf = owners({ p_desk: "designer-2" });
    expect(matchPieces([DESK], scene([micke]), { ownerOf }).get("piece-3")?.id).toBe("p_desk");
    expect(matchPieces([DESK], scene([{ ...micke, origin: "shape", product: undefined }]), { ownerOf }).size).toBe(0);
  });

  it("ignores rugs and what stands on another piece", () => {
    const p = piece("piece-1", "Lamp", "zone-2", 1.2, 1.7, 0.3, 0.3, 1.5, 0);
    const onDesk = item("lamp", "Lamp", 1.2, 1.7, 0.2, 0.2, 0.4, { position: { x: 1.2, y: 0.75, z: 1.7 }, supportId: "desk" });
    expect(matchPieces([p], scene([onDesk]), crew).size).toBe(0);
    expect(matchPieces([p], scene([{ ...onDesk, supportId: undefined, position: { x: 1.2, y: 0, z: 1.7 } }]), crew).size).toBe(1);
  });
});

describe("off-plan: the built room against the floor plan", () => {
  const check = (items: PlacedItem[], by: Record<string, string> = BUILT_BY, aliases: Record<string, string> = {}, pieces: CrewPiece[] = PIECES) => checkPlan(plan(pieces), scene(items), ctxFor(by, aliases));
  const withDesk = (patch: Parameters<typeof standing>[2]) => built().map((it) => (it.id === "desk" ? standing("desk", DESK, patch) : it));

  it("finds nothing when every piece stands as planned, and says which item is which piece", () => {
    const r = check(built());
    expect(r.findings).toEqual([]);
    expect([...r.matched].map(([pieceId, it]) => [pieceId, it.id])).toEqual([
      ["piece-1", "bed"],
      ["piece-2", "wardrobe"],
      ["piece-3", "desk"],
      ["piece-4", "chair"],
    ]);
  });

  it("reports a planned piece nobody placed, to the designer of its zone, with where it goes", () => {
    const r = check(built().filter((it) => it.id !== "desk"));
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ id: "off-plan:piece-3:missing", kind: "off-plan", severity: "error", itemIds: [], ownerAgentId: "designer-2" });
    for (const fact of ["Desk", "1.20", "1.70", "0.60"]) expect(r.findings[0].message).toContain(fact);
  });

  it("reports a piece standing 0.5 m from its place; 15 cm off is close enough", () => {
    const r = check(withDesk({ x: DESK.x - 0.5 }));
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ id: "off-plan:piece-3:place", kind: "off-plan", severity: "error", itemIds: ["desk"], ownerAgentId: "designer-2" });
    expect(SLOT.move).toBeGreaterThan(0.15);
    expect(check(withDesk({ x: DESK.x - 0.15 })).findings).toEqual([]);
  });

  it("reports a piece turned 90 degrees; 10 degrees is close enough, and -180 is the same as 180", () => {
    expect(ids(check(withDesk({ rotationDeg: 90 })).findings)).toEqual(["off-plan:piece-3:place"]);
    expect(check(withDesk({ rotationDeg: 170 })).findings).toEqual([]);
    expect(check(withDesk({ rotationDeg: -180 })).findings).toEqual([]);
    expect(check(withDesk({ rotationDeg: 540 })).findings).toEqual([]);
  });

  it("reports a piece built 0.3 m wider or deeper than planned; 10 cm more, or smaller, is fine", () => {
    expect(ids(check(withDesk({ w: DESK.w + 0.3 })).findings)).toEqual(["off-plan:piece-3:place"]);
    expect(ids(check(withDesk({ d: DESK.d + 0.3, z: DESK.z - 0.15 })).findings)).toEqual(["off-plan:piece-3:place"]);
    expect(check(withDesk({ w: DESK.w + 0.1 })).findings).toEqual([]);
    expect(check(withDesk({ w: DESK.w - 0.3 })).findings).toEqual([]);
  });

  it("a real product is exempt from the size rule, not from standing in its place", () => {
    const micke = (x: number) => standing("desk", DESK, { name: "MICKE, white, 150x60 cm", w: DESK.w + 0.3, x }, { origin: "product", product: product("MICKE, white, 150x60 cm") });
    const others = built().filter((it) => it.id !== "desk");
    expect(check([...others, micke(DESK.x)], BUILT_BY, { desk: "Desk" }).findings).toEqual([]);
    expect(ids(check([...others, micke(DESK.x - 0.5)], BUILT_BY, { desk: "Desk" }).findings)).toEqual(["off-plan:piece-3:place"]);
  });

  it("flags furniture a designer added that is not on the plan, for that designer", () => {
    const extra = item("guest", "Guest chair", -0.5, 0.8, 0.5, 0.5, 0.9);
    const r = check([...built(), extra], { ...BUILT_BY, guest: "designer-1" });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ id: "off-plan:guest:extra", kind: "off-plan", severity: "error", itemIds: ["guest"], ownerAgentId: "designer-1" });
  });

  it("does not flag the stylist's small plant or lamp, a rug, or a lamp on the desk", () => {
    const styling = [
      item("plant", "Plant", -1.75, 1.75, 0.4, 0.4, 1),
      item("floorlamp", "Floor lamp", 1.8, -0.3, 0.3, 0.3, 1.6),
      item("rug", "Rug", 0, 0.6, 2, 1.2, 0.02),
      item("lamp", "Desk lamp", DESK.x, DESK.z, 0.2, 0.2, 0.4, { position: { x: DESK.x, y: 0.75, z: DESK.z }, supportId: "desk" }),
    ];
    expect(check([...built(), ...styling], { ...BUILT_BY, plant: "stylist", floorlamp: "stylist", rug: "stylist", lamp: "stylist" }).findings).toEqual([]);
  });

  it("flags a bench the stylist added: furniture is the plan's to place", () => {
    const bench = item("bench", "Bench", -0.3, 0.9, 1.2, 0.4, 0.45);
    expect(check([...built(), bench], { ...BUILT_BY, bench: "stylist" }).findings).toEqual([expect.objectContaining({ id: "off-plan:bench:extra", ownerAgentId: "stylist" })]);
  });

  it("does not flag what was in the room before the run, or what the lead added", () => {
    const sofa = item("sofa", "Sofa", -0.5, 0.8, 1.6, 0.8, 0.8);
    expect(check([...built(), sofa]).findings).toEqual([]); // nobody's: the user's
    expect(check([...built(), sofa], { ...BUILT_BY, sofa: "lead" }).findings).toEqual([]);
    expect(ids(check([...built(), sofa], { ...BUILT_BY, sofa: "designer-2" }).findings)).toEqual(["off-plan:sofa:extra"]);
  });

  it("holds an existing item the plan placed to its place, not to a size, and lets it be gone", () => {
    const kept = { ...WARDROBE, existingId: "u_wardrobe" };
    const pieces = [BED, kept, DESK, CHAIR];
    const others = built().filter((it) => it.id !== "wardrobe");
    const old = (patch: Parameters<typeof standing>[2]) => standing("u_wardrobe", WARDROBE, { name: "Old armoire", ...patch });
    const by = { bed: "designer-1", desk: "designer-2", chair: "designer-2" };
    expect(check([...others, old({ w: 1.5 })], by, {}, pieces).findings).toEqual([]);
    expect(check([...others, old({ z: WARDROBE.z + 0.5 })], by, {}, pieces).findings).toEqual([expect.objectContaining({ id: "off-plan:piece-2:place", itemIds: ["u_wardrobe"], ownerAgentId: "designer-1" })]);
    expect(check(others, by, {}, pieces).findings).toEqual([]);
  });

  it("finds nothing to hold the room to when the plan has no pieces", () => {
    const r = checkPlan({ concept: "", palette: [], zones: ZONES, tasks: [] }, scene([]), ctxFor({}));
    expect(r.findings).toEqual([]);
    expect(r.matched.size).toBe(0);
  });
});

describe("who acts on a finding when there is a floor plan", () => {
  const route = (findings: CrewFinding[], pieces: CrewPiece[], items: PlacedItem[], by: Record<string, string>) => {
    const p = plan(pieces);
    const s = scene(items);
    const ctx = ctxFor(by);
    return routeFindings(findings, p, s, checkPlan(p, s, ctx).matched, ctx);
  };

  it("sends an overlap of two pieces that stand where the plan put them to the lead", () => {
    // The plan itself is wrong: the desk is drawn 10 cm into the foot of the bed.
    const desk = { ...DESK, x: 0.6, z: 0.2 };
    const items = [standing("bed", BED), standing("desk", desk)];
    const by = { bed: "designer-1", desk: "designer-2" };
    const found = runChecks(scene(items), { ownerOf: owners(by) }).findings.filter((f) => f.kind === "overlap");
    expect(found.map((f) => f.ownerAgentId)).toEqual(["designer-2"]); // what the check alone would say
    expect(route(found, [BED, desk], items, by)).toEqual([{ ...found[0], ownerAgentId: "lead" }]);
  });

  it("counts a piece within the placing tolerance as standing on the plan", () => {
    const desk = { ...DESK, x: 0.6, z: 0.2 };
    const items = [standing("bed", BED), standing("desk", desk, { x: 0.6 + 0.15 })];
    const by = { bed: "designer-1", desk: "designer-2" };
    const found = runChecks(scene(items), { ownerOf: owners(by) }).findings.filter((f) => f.kind === "overlap");
    expect(found).toHaveLength(1);
    expect(route(found, [BED, desk], items, by)[0].ownerAgentId).toBe("lead");
  });

  it("sends the stylist's lamp blocking a wardrobe to the stylist", () => {
    const items = [standing("wardrobe", WARDROBE), item("arc", "Arc floor lamp", -1.1, -0.5, 0.5, 0.5, 1.9)];
    const by = { wardrobe: "designer-1", arc: "stylist" };
    const found = runLayoutChecks(scene(items)).findings.filter((f) => f.id === "use-blocked:wardrobe");
    expect(found).toHaveLength(1);
    expect(found[0].ownerAgentId).toBeUndefined();
    expect(route(found, [WARDROBE], items, by)).toEqual([{ ...found[0], ownerAgentId: "stylist" }]);
    // The same wardrobe blocked by another piece of the plan is the lead's.
    const bed = { ...BED, x: -0.3 };
    const planned = [standing("wardrobe", WARDROBE), standing("bed", bed)];
    const blocked = runLayoutChecks(scene(planned)).findings.filter((f) => f.id === "use-blocked:wardrobe");
    expect(blocked).toHaveLength(1);
    expect(route(blocked, [WARDROBE, bed], planned, { wardrobe: "designer-1", bed: "designer-1" })[0].ownerAgentId).toBe("lead");
  });

  it("with two things off the plan, the one named last (the one standing in the way) moves", () => {
    // The wardrobe was built 0.5 m south of its place, and the stylist's lamp stands at its doors.
    const items = [standing("wardrobe", WARDROBE, { z: WARDROBE.z + 0.5 }), item("arc", "Arc floor lamp", -1.1, 0, 0.5, 0.5, 1.9)];
    const found = runLayoutChecks(scene(items)).findings.filter((f) => f.id === "use-blocked:wardrobe");
    expect(found.map((f) => f.itemIds)).toEqual([["wardrobe", "arc"]]);
    expect(route(found, [WARDROBE], items, { wardrobe: "designer-1", arc: "stylist" })[0].ownerAgentId).toBe("stylist");
  });

  it("sends an overlap caused by a designer's piece standing off its place to that designer", () => {
    // The desk is planned clear of the bed and was built 0.9 m north of its place, into the bed.
    const desk = { ...DESK, x: 0.6, z: 1.1 };
    const items = [standing("desk", desk, { z: 0.2 }), standing("bed", BED)];
    const by = { bed: "designer-1", desk: "designer-2" };
    const found = runChecks(scene(items), { ownerOf: owners(by) }).findings.filter((f) => f.kind === "overlap");
    expect(found.map((f) => f.ownerAgentId)).toEqual(["designer-1"]); // the later item's lane, were there no plan
    expect(route(found, [BED, desk], items, by)[0].ownerAgentId).toBe("designer-2");
  });

  it("sends a finding about furniture that was in the room to the lead", () => {
    const sofa = item("u_sofa", "Sofa", -1.4, 1.5, 0.9, 0.8, 0.8); // the user's, in front of the door
    const found = runChecks(scene([sofa]), { ownerOf: owners({}) }).findings.filter((f) => f.kind === "door-blocked");
    expect(found).toHaveLength(1);
    expect(route(found, PIECES, [sofa], {})[0].ownerAgentId).toBe("lead");
  });

  it("leaves missing-item, budget and off-plan findings with whoever they were for", () => {
    const items = built();
    const others: CrewFinding[] = [
      { id: "missing-item:t3:rug", kind: "missing-item", severity: "warn", message: '"rug" is missing', itemIds: [], ownerAgentId: "stylist" },
      { id: "budget", kind: "budget", severity: "error", message: "Over budget", itemIds: ["desk"], ownerAgentId: "shopper" },
      { id: "off-plan:piece-3:place", kind: "off-plan", severity: "error", message: "Desk is off its place", itemIds: ["desk"], ownerAgentId: "designer-2" },
      { id: "review:1", kind: "review", severity: "warn", message: "The room feels cold", itemIds: ["bed"], ownerAgentId: "stylist" },
    ];
    expect(route(others, PIECES, items, BUILT_BY)).toEqual(others);
    // The same items in a finding about where things stand do go to the lead.
    const placed: CrewFinding = { id: "unreachable:desk", kind: "unreachable", severity: "warn", message: "Desk can't be reached", itemIds: ["desk"], ownerAgentId: "designer-2" };
    expect(route([placed], PIECES, items, BUILT_BY)[0].ownerAgentId).toBe("lead");
  });
});

describe("the plan after the lead changed the room", () => {
  const before = () => new Map(built().map((it, k) => [PIECES[k].id, it]));
  const after = (change: (it: PlacedItem) => PlacedItem | null) => scene(built().flatMap((it) => change(it) ?? []));

  it("is unchanged (null) when every piece's item is where it was", () => {
    expect(amendPieces(plan(), before(), scene(built()), [])).toBeNull();
  });

  it("moves a piece to where its item stands now, and leaves the others and the plan it was given alone", () => {
    const p = plan();
    const out = amendPieces(p, before(), after((it) => (it.id === "desk" ? { ...it, position: { x: 0.3, y: 0, z: 1.6 } } : it)), []);
    expect(out).toHaveLength(4);
    expect(out![2]).toEqual({ ...DESK, x: 0.3, z: 1.6 });
    expect([out![0], out![1], out![3]]).toEqual([BED, WARDROBE, CHAIR]);
    expect(p.pieces).toEqual(PIECES);
  });

  it("keeps the plan as drawn when a piece's item ends within 2 cm of its place, turned and sized as drawn", () => {
    // The walls push a flush piece in by a centimeter as it is placed: the lead standing a piece on its place must
    // not redraw the plan around that centimeter.
    const nudged = after((it) => (it.id === "wardrobe" ? { ...it, position: { x: WARDROBE.x + 0.01, y: 0, z: WARDROBE.z - 0.01 } } : it));
    expect(amendPieces(plan(), before(), nudged, [])).toBeNull();
    // The same when another piece of the batch really moved: the nudged one is still the plan's own.
    const both = after((it) => (it.id === "wardrobe" ? { ...it, position: { x: WARDROBE.x + 0.01, y: 0, z: WARDROBE.z } } : it.id === "desk" ? { ...it, position: { x: 0.3, y: 0, z: 1.6 } } : it));
    const out = amendPieces(plan(), before(), both, []);
    expect(out![1]).toBe(WARDROBE);
    expect(out![2]).toEqual({ ...DESK, x: 0.3, z: 1.6 });
  });

  it("a piece moved 5 cm is moved on the plan too, along either axis", () => {
    const alongX = amendPieces(plan(), before(), after((it) => (it.id === "wardrobe" ? { ...it, position: { x: WARDROBE.x + 0.05, y: 0, z: WARDROBE.z } } : it)), []);
    expect(alongX![1]).toEqual({ ...WARDROBE, x: -1.65 });
    const alongZ = amendPieces(plan(), before(), after((it) => (it.id === "wardrobe" ? { ...it, position: { x: WARDROBE.x, y: 0, z: WARDROBE.z - 0.05 } } : it)), []);
    expect(alongZ![1]).toEqual({ ...WARDROBE, z: -0.55 });
  });

  it("a piece nudged a centimeter is still amended when it was also turned or resized", () => {
    const at = { x: WARDROBE.x + 0.01, y: 0, z: WARDROBE.z };
    const turned = amendPieces(plan(), before(), after((it) => (it.id === "wardrobe" ? { ...it, position: at, rotationY: Math.PI } : it)), []);
    expect(turned![1]).toEqual({ ...WARDROBE, x: -1.69, rotationDeg: 180 });
    const wider = amendPieces(plan(), before(), after((it) => (it.id === "wardrobe" ? { ...it, position: at, dims: { ...it.dims, w: 1.2 } } : it)), []);
    expect(wider![1]).toEqual({ ...WARDROBE, x: -1.69, w: 1.2 });
  });

  it("follows a turn and a new size", () => {
    const out = amendPieces(plan(), before(), after((it) => (it.id === "wardrobe" ? { ...it, rotationY: Math.PI, dims: { w: 1.4, h: 1.8, d: 0.55 } } : it)), []);
    expect(out![1]).toEqual({ ...WARDROBE, rotationDeg: 180, w: 1.4, h: 1.8, d: 0.55 });
  });

  it("puts a piece moved across the room into the zone it now stands in", () => {
    const out = amendPieces(plan(), before(), after((it) => (it.id === "wardrobe" ? { ...it, position: { x: -1.7, y: 0, z: 0.6 } } : it)), []);
    expect(out![1]).toMatchObject({ id: "piece-2", zoneId: "zone-2", x: -1.7, z: 0.6 });
  });

  it("drops a piece whose item the lead removed", () => {
    const out = amendPieces(plan(), before(), after((it) => (it.id === "chair" ? null : it)), []);
    expect(out).toEqual([BED, WARDROBE, DESK]);
  });

  it("keeps a piece nobody has built yet as it is", () => {
    const some = new Map([...before()].filter(([id]) => id !== "piece-3"));
    const moved = after((it) => (it.id === "desk" ? null : it.id === "bed" ? { ...it, position: { x: 0.2, y: 0, z: -1 } } : it));
    const out = amendPieces(plan(), some, moved, []);
    expect(out).toHaveLength(4);
    expect(out![2]).toEqual(DESK);
    expect(out![0]).toMatchObject({ id: "piece-1", x: 0.2 });
  });

  it("makes furniture the lead added a new piece of the zone it stands in", () => {
    const sofa = item("sofa", "Loveseat", -0.6, 1.55, 1.4, 0.8, 0.8, { rotationY: Math.PI });
    const out = amendPieces(plan(), before(), scene([...built(), sofa]), [sofa]);
    expect(out).toHaveLength(5);
    expect(out!.slice(0, 4)).toEqual(PIECES);
    expect(out![4]).toEqual({ id: "piece-5", name: "Loveseat", zoneId: "zone-2", x: -0.6, z: 1.55, w: 1.4, d: 0.8, h: 0.8, rotationDeg: 180 });
  });

  it("does not make a piece of a plant, a rug or a lamp on a desk the lead added", () => {
    const small = [
      item("plant", "Plant", -1.75, 1.75, 0.4, 0.4, 1),
      item("rug", "Rug", 0, 0.6, 2, 1.2, 0.02),
      item("lamp", "Desk lamp", DESK.x, DESK.z, 0.2, 0.2, 0.4, { position: { x: DESK.x, y: 0.75, z: DESK.z }, supportId: "desk" }),
    ];
    expect(amendPieces(plan(), before(), scene([...built(), ...small]), small)).toBeNull();
  });

  // Reported, not fixed here (floorplan.ts is not this file's to change): a piece follows its item even when the lead
  // did not touch that item. Input: the desk was built 0.5 m west of its place (an "off-plan" finding for its
  // designer) and the lead's batch changed something else or nothing. Output today: the desk's piece moves to
  // x 0.70, so the plan now agrees with the misplaced desk and the finding is gone. Expected: null.
  it("does not adopt a designer's misplaced piece when the lead did not touch it", () => {
    const off = built().map((it) => (it.id === "desk" ? standing("desk", DESK, { x: DESK.x - 0.5 }) : it));
    const was = new Map(off.map((it, k) => [PIECES[k].id, it]));
    expect(amendPieces(plan(), was, scene(off), [])).toBeNull();
  });
});
