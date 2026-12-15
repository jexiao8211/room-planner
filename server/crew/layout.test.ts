import { describe, expect, it } from "vitest";
import type { PlacedItem, ProductCandidate, Room } from "../../src/shared/types";
import { penetration, runChecks, type CheckContext } from "./checks";
import { LAYOUT_CHECK_NAMES, MAX_COVERAGE, USE_DEPTH, coverageLimit, floorCoverage, pieceKind, runLayoutChecks, sideStrip } from "./layout";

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

/** Which way a piece faces, as its rotation: front to the south is 0. */
const SOUTH = 0;
const EAST = Math.PI / 2;
const NORTH = Math.PI;
const WEST = -Math.PI / 2;
const deg = (d: number) => (d * Math.PI) / 180;

function item(id: string, name: string, x: number, z: number, w: number, d: number, h: number, extra: Partial<PlacedItem> = {}): PlacedItem {
  return { id, name, position: { x, y: 0, z }, rotationY: 0, dims: { w, h, d }, color: "#999999", mount: "floor", parts: [], origin: "shape", ...extra };
}

function product(name: string): ProductCandidate {
  return { id: "p_1", name, retailer: "IKEA", url: "https://example.com/p", price: 100, currency: "USD", dims: { w: 1.05, h: 0.75, d: 0.5 }, dimsSource: "listed", colors: [], style: [], materials: [], mount: "floor", parts: [] };
}

const layout = (items: PlacedItem[], room: Room = BARE, ctx: CheckContext = {}) => runLayoutChecks({ room, items }, ctx);
const ids = (r: { findings: Array<{ id: string }> }) => r.findings.map((f) => f.id);
const of = (r: ReturnType<typeof runLayoutChecks>, kind: string) => r.findings.filter((f) => f.kind === kind);
const kindOf = (name: string, w: number, d: number, h: number, alias?: string) => pieceKind(item("x", name, 0, 0, w, d, h), alias);

/** A furnished bedroom: bed with its head on the north wall, wardrobe on the west wall, desk and chair on the south. */
function goodBedroom(): PlacedItem[] {
  return [
    item("bed", "Queen bed", 0.4, -1, 1.6, 2, 0.6),
    item("ns", "Nightstand", 1.45, -1.8, 0.45, 0.4, 0.5),
    item("lamp", "Table lamp", 1.45, -1.8, 0.25, 0.25, 0.4, { position: { x: 1.45, y: 0.5, z: -1.8 }, supportId: "ns" }),
    item("wardrobe", "Wardrobe", -1.7, -0.3, 1, 0.6, 2, { rotationY: EAST }),
    item("desk", "Desk", 1.2, 1.7, 1.2, 0.6, 0.75, { rotationY: NORTH }),
    item("chair", "Desk chair", 1.2, 1.15, 0.5, 0.5, 0.9, { rotationY: SOUTH }), // pushed up to the desk, facing it
    item("rug", "Rug", 0.4, 0.5, 2.4, 1.6, 0.02),
    item("floorlamp", "Floor lamp", -1.8, -1.8, 0.3, 0.3, 1.6),
    item("art", "Wall art", 1.98, 0, 0.8, 0.04, 0.6, { mount: "wall", position: { x: 1.98, y: 1.4, z: 0 }, rotationY: WEST }),
  ];
}

/** A home office: desk under the window, bookshelf on the east wall, an armchair set diagonally in the south-east corner. */
function goodOffice(): PlacedItem[] {
  return [
    item("desk", "Desk", 0, -1.65, 1.4, 0.7, 0.75),
    item("chair", "Desk chair", 0, -1, 0.5, 0.5, 0.9, { rotationY: NORTH }),
    item("shelf", "Bookshelf", 1.825, 0.2, 1.2, 0.35, 1.8, { rotationY: WEST }),
    item("armchair", "Armchair", 1.4, 1.4, 0.8, 0.8, 0.9, { rotationY: deg(-135) }), // facing the middle of the room
    item("side", "Side table", 0.4, 1.65, 0.45, 0.45, 0.55, { rotationY: deg(20) }),
    item("plant", "Plant", -1.75, -1.75, 0.4, 0.4, 1.2),
    item("rug", "Rug", 0, 0.2, 2, 1.4, 0.02),
  ];
}

/** A 5 × 4 m living and dining room: sofa, coffee table and TV stand on the west side, a table with four chairs on the east. */
const LIVING: Room = { ...ROOM, width: 5, openings: [ROOM.openings[0]] };
function goodLivingRoom(): PlacedItem[] {
  return [
    item("sofa", "Sofa", -0.6, -1.55, 2, 0.9, 0.8),
    item("coffee", "Coffee table", -0.6, -0.55, 1, 0.5, 0.4), // 30 cm in front of the sofa
    item("tv", "TV stand", -0.6, 1.775, 1.5, 0.45, 0.5, { rotationY: NORTH }),
    item("table", "Dining table", 1.7, 0, 0.8, 1.2, 0.75),
    item("c_west_a", "Dining chair", 1.075, -0.3, 0.45, 0.45, 0.9, { rotationY: EAST }),
    item("c_west_b", "Dining chair", 1.075, 0.3, 0.45, 0.45, 0.9, { rotationY: EAST }),
    item("c_north", "Dining chair", 1.7, -0.825, 0.45, 0.45, 0.9, { rotationY: SOUTH }),
    item("c_south", "Dining chair", 1.7, 0.825, 0.45, 0.45, 0.9, { rotationY: NORTH }),
    item("rug", "Rug", -0.6, -0.5, 2.4, 1.6, 0.02),
    item("plant", "Plant", 2.25, -1.75, 0.4, 0.4, 1.2),
  ];
}

describe("ordinary good layouts", () => {
  it("a furnished bedroom gets no finding from the layout checks or the ordinary ones", () => {
    const scene = { room: ROOM, items: goodBedroom() };
    const r = runLayoutChecks(scene);
    expect(r.findings).toEqual([]);
    expect(r.passed).toEqual(Object.values(LAYOUT_CHECK_NAMES));
    expect(runChecks(scene).findings).toEqual([]);
  });

  it("a home office with a diagonal armchair in the corner gets none either", () => {
    const scene = { room: ROOM, items: goodOffice() };
    expect(runLayoutChecks(scene).findings).toEqual([]);
    expect(runChecks(scene).findings).toEqual([]);
  });

  it("a living room with a coffee table at the sofa and four chairs at the dining table gets none", () => {
    const scene = { room: LIVING, items: goodLivingRoom() };
    expect(runLayoutChecks(scene).findings).toEqual([]);
    expect(runChecks(scene).findings).toEqual([]);
  });

  // Reported, not fixed here (layout.ts is not this file's to change). Two ordinary arrangements get "use-blocked"
  // errors today; the expectations below are what a quiet check would give.
  it("a bench pushed up to a dining table is how a dining bench is used", () => {
    // Today: "Dining bench has no room to sit down in: Dining table stands within 45 cm of its front" (a bench is
    // read as a sofa, and only a table up to 55 cm high may stand in front of a sofa).
    const items = [item("table", "Dining table", 0, 0, 1.6, 0.8, 0.75), item("bench", "Dining bench", 0, -0.625, 1.4, 0.35, 0.45)];
    expect(of(layout(items), "use-blocked")).toEqual([]);
  });

  it("a 70 cm wide office chair at its desk is a desk chair", () => {
    // Today two errors: the chair is read as a lounge chair (68 cm or wider), so the desk "has no room for someone to
    // sit at it" because of its own chair, and the chair "has no room to sit down in" because of the desk. The same
    // pair with a 60 cm chair gets none.
    const items = [item("desk", "Desk", 0, -1.7, 1.4, 0.6, 0.75), item("chair", "Office chair", 0, -1.05, 0.7, 0.7, 1.1, { rotationY: NORTH })];
    expect(of(layout(items), "use-blocked")).toEqual([]);
  });

  it("a check that found something is left out of `passed`, the others stay in", () => {
    const turned = goodBedroom().map((it) => (it.id === "desk" ? { ...it, position: { x: 0.6, y: 0, z: 0.9 }, rotationY: deg(30) } : it));
    const r = layout(turned.filter((it) => it.id !== "chair"), ROOM);
    expect(ids(r)).toContain("skewed:desk");
    expect(r.passed).not.toContain(LAYOUT_CHECK_NAMES.skewed);
    expect(r.passed).toContain(LAYOUT_CHECK_NAMES.crowded);
  });
});

describe("what kind of piece a name is", () => {
  it("reads everyday names", () => {
    expect(kindOf("Queen bed", 1.6, 2, 0.6)).toBe("bed");
    expect(kindOf("Sofa", 1.8, 0.9, 0.8)).toBe("sofa");
    expect(kindOf("Loveseat", 1.4, 0.9, 0.8)).toBe("sofa");
    expect(kindOf("Armchair", 0.8, 0.8, 0.9)).toBe("lounge");
    expect(kindOf("Desk chair", 0.5, 0.5, 0.9)).toBe("chair");
    expect(kindOf("Dining chair", 0.45, 0.45, 0.9)).toBe("chair");
    expect(kindOf("Desk", 1.2, 0.6, 0.75)).toBe("desk");
    expect(kindOf("Wardrobe", 1, 0.6, 2)).toBe("storage");
    expect(kindOf("Bookshelf", 0.8, 0.3, 1.8)).toBe("storage");
    expect(kindOf("Dresser", 1, 0.5, 0.9)).toBe("storage");
    expect(kindOf("Nightstand", 0.45, 0.4, 0.5)).toBe("small");
    expect(kindOf("Bedside table", 0.45, 0.4, 0.5)).toBe("small");
    expect(kindOf("Floor lamp", 0.3, 0.3, 1.6)).toBe("small");
    expect(kindOf("Plant", 0.4, 0.4, 1)).toBe("small");
    expect(kindOf("Ottoman", 0.6, 0.6, 0.4)).toBe("small");
    expect(kindOf("Bar stool", 0.4, 0.4, 0.75)).toBe("small");
  });

  it("reads product-style names", () => {
    expect(kindOf("Twin Size Platform Bed with Headboard, Solid Wood", 1, 2, 0.9)).toBe("bed");
    // A daybed is sat on from the front like a sofa, not got into from the side like a bed.
    expect(kindOf("Camaflexi Twin Daybed with Trundle", 2, 1, 0.9)).toBe("sofa");
    expect(kindOf("Spencer Accent Chair with Arm", 0.65, 0.65, 0.85)).toBe("lounge");
  });

  it("tells a table people sit at from a side table by its size", () => {
    expect(kindOf("Dining table", 0.6, 0.6, 0.75)).toBe("table");
    expect(kindOf("Side table", 0.45, 0.45, 0.55)).toBe("small");
    expect(kindOf("Coffee table", 1.1, 0.6, 0.4)).toBe("table"); // large, though low
  });

  it("a wide plain chair is a lounge chair, and low small storage is just a small thing", () => {
    expect(kindOf("Chair", 0.75, 0.75, 0.8)).toBe("lounge");
    expect(kindOf("Chair", 0.5, 0.5, 0.9)).toBe("chair");
    expect(kindOf("Cabinet", 0.5, 0.4, 0.5)).toBe("small");
    expect(kindOf("Cabinet", 0.9, 0.4, 0.5)).toBe("storage");
  });

  it("a real product is the placeholder it replaced", () => {
    expect(kindOf("MICKE, white, 105x50 cm", 1.05, 0.5, 0.75)).toBe("small");
    expect(kindOf("MICKE, white, 105x50 cm", 1.05, 0.5, 0.75, "Desk")).toBe("desk");
    // runLayoutChecks asks the context for that name: the product desk's front is checked like any desk's.
    const items = [
      item("micke", "MICKE, white, 105x50 cm", 0, -1.75, 1.05, 0.5, 0.75, { origin: "product", product: product("MICKE, white, 105x50 cm") }),
      item("dresser", "Dresser", 0, -1.1, 1, 0.5, 0.9, { rotationY: NORTH }),
    ];
    expect(ids(layout(items))).not.toContain("use-blocked:micke");
    expect(ids(layout(items, BARE, { aliasOf: (id) => (id === "micke" ? "Desk" : undefined) }))).toContain("use-blocked:micke");
  });
});

describe("the strip of floor beside a piece", () => {
  const bed = item("bed", "Bed", 0, 0, 1, 2, 0.6);

  it("front is the way the piece faces: south at rotation 0, east at 90 degrees", () => {
    const south = sideStrip(bed, "front", 0.5);
    expect(south.position.x).toBeCloseTo(0);
    expect(south.position.z).toBeCloseTo(1.25);
    expect(south.dims).toMatchObject({ w: 1, d: 0.5 });
    const east = sideStrip({ ...bed, rotationY: EAST }, "front", 0.5);
    expect(east.position.x).toBeCloseTo(1.25);
    expect(east.position.z).toBeCloseTo(0);
    const back = sideStrip(bed, "back", 0.5);
    expect(back.position.z).toBeCloseTo(-1.25);
  });

  it("left and right run along the piece's long sides and touch it without overlapping it", () => {
    const left = sideStrip(bed, "left", 0.4);
    const right = sideStrip(bed, "right", 0.4);
    expect(left.position.x).toBeCloseTo(-0.7);
    expect(right.position.x).toBeCloseTo(0.7);
    expect(left.dims).toMatchObject({ w: 0.4, d: 2 });
    expect(penetration(left, bed)).toBeCloseTo(0);
    expect(penetration(right, bed)).toBeCloseTo(0);
  });
});

describe("use-blocked: storage needs its front free", () => {
  // Wardrobe on the west wall, doors to the east: the floor it opens onto is x -1.4..-0.9.
  const wardrobe = () => item("wardrobe", "Wardrobe", -1.7, 0, 1, 0.6, 2, { rotationY: EAST });

  it("fires when a bed stands 10 cm from the wardrobe's doors, and names the bed", () => {
    const r = layout([wardrobe(), item("bed", "Bed", -0.8, 0, 1, 2, 0.6, { rotationY: NORTH })]);
    const f = r.findings.find((x) => x.id === "use-blocked:wardrobe");
    expect(f).toMatchObject({ kind: "use-blocked", severity: "error", itemIds: ["wardrobe", "bed"] });
    expect(r.passed).not.toContain(LAYOUT_CHECK_NAMES["use-blocked"]);
  });

  it("stays quiet when the bed leaves the full depth free", () => {
    const bedX = -1.4 + USE_DEPTH.storage + 0.5; // the bed's west edge exactly at the end of the strip
    expect(of(layout([wardrobe(), item("bed", "Bed", bedX, 0, 1, 2, 0.6, { rotationY: NORTH })]), "use-blocked")).toEqual([]);
  });

  it("a small plant in front of the doors is fine, a 60 cm planter is not", () => {
    expect(ids(layout([wardrobe(), item("plant", "Plant", -1.15, 0, 0.4, 0.4, 1)]))).not.toContain("use-blocked:wardrobe");
    expect(ids(layout([wardrobe(), item("plant", "Planter", -1.05, 0, 0.6, 0.6, 1)]))).toContain("use-blocked:wardrobe");
  });

  it("a chair in front of the doors gets pulled away: not a block", () => {
    expect(ids(layout([wardrobe(), item("chair", "Chair", -1.1, 0, 0.5, 0.5, 0.9, { rotationY: EAST })]))).not.toContain("use-blocked:wardrobe");
  });

  it("fires when the wardrobe's doors face a wall 20 cm away", () => {
    const facingWall = item("wardrobe", "Wardrobe", -1.5, 0, 1, 0.6, 2, { rotationY: WEST });
    expect(layout([facingWall]).findings.find((f) => f.id === "use-blocked:wardrobe")).toMatchObject({ itemIds: ["wardrobe"] });
    expect(of(layout([wardrobe()]), "use-blocked")).toEqual([]);
  });

  it("goes to the lane of the piece that stands in the way", () => {
    const items = [wardrobe(), item("bed", "Bed", -0.8, 0, 1, 2, 0.6, { rotationY: NORTH })];
    const r = layout(items, BARE, { ownerOf: (id) => (id === "bed" ? "designer-1" : "designer-2") });
    expect(r.findings.find((f) => f.id === "use-blocked:wardrobe")?.ownerAgentId).toBe("designer-1");
  });
});

describe("use-blocked: a bed needs one long side free", () => {
  // Bed in the north-west corner, head to the north: the west wall runs along one long side.
  const bed = () => item("bed", "Twin bed", -1.5, -1, 1, 2, 0.6);

  it("fires with the wall on one side and a desk 10 cm from the other", () => {
    const r = layout([bed(), item("desk", "Desk", -0.6, -1, 1.2, 0.6, 0.75, { rotationY: EAST })]);
    expect(r.findings.find((f) => f.id === "use-blocked:bed")).toMatchObject({ kind: "use-blocked", severity: "error", itemIds: ["bed", "desk"] });
  });

  it("stays quiet with a nightstand on that side instead", () => {
    expect(of(layout([bed(), item("ns", "Nightstand", -0.75, -1.8, 0.45, 0.4, 0.5)]), "use-blocked")).toEqual([]);
  });

  it("stays quiet when the desk stands the full depth away", () => {
    const deskX = -1 + USE_DEPTH.bed + 0.3;
    expect(ids(layout([bed(), item("desk", "Desk", deskX, -1, 1.2, 0.6, 0.75, { rotationY: EAST })]))).not.toContain("use-blocked:bed");
  });

  it("a wall on one side alone is how a bed stands in a corner", () => {
    expect(of(layout([bed()]), "use-blocked")).toEqual([]);
  });
});

describe("use-blocked: a sofa or lounge chair needs room in front", () => {
  // Sofa on the north wall, facing south: its front edge is at z -1.1.
  const sofa = () => item("sofa", "Sofa", 0, -1.55, 1.8, 0.9, 0.8);

  it("fires when a wardrobe stands 30 cm in front of the sofa", () => {
    const r = layout([sofa(), item("wardrobe", "Wardrobe", 0, -0.5, 1, 0.6, 2, { rotationY: NORTH })]);
    expect(r.findings.find((f) => f.id === "use-blocked:sofa")).toMatchObject({ itemIds: ["sofa", "wardrobe"] });
  });

  it("stays quiet for a low coffee table in the same place", () => {
    expect(of(layout([sofa(), item("table", "Coffee table", 0, -0.5, 1, 0.6, 0.4)]), "use-blocked")).toEqual([]);
  });

  it("fires when the coffee table is 5 cm from the sofa: no room for legs; a footstool there is fine", () => {
    const close = -1.1 + 0.05 + 0.3; // the table's near edge 5 cm from the sofa's front
    const r = layout([sofa(), item("table", "Coffee table", 0, close, 1, 0.6, 0.4)]);
    expect(r.findings.find((f) => f.id === "use-blocked:sofa")).toMatchObject({ itemIds: ["sofa", "table"] });
    expect(of(layout([sofa(), item("table", "Coffee table", 0, -1.1 + USE_DEPTH.legs + 0.3, 1, 0.6, 0.4)]), "use-blocked")).toEqual([]);
    expect(of(layout([sofa(), item("ottoman", "Ottoman", 0, close, 1, 0.6, 0.4)]), "use-blocked")).toEqual([]);
  });

  it("an armchair facing a bookshelf 15 cm away fires, 40 cm away does not", () => {
    const armchair = (z: number) => item("armchair", "Armchair", 0, z, 0.8, 0.8, 0.9, { rotationY: NORTH });
    const shelf = item("shelf", "Bookshelf", 0, -1.85, 1, 0.3, 1.8);
    expect(ids(layout([shelf, armchair(-1.15)]))).toContain("use-blocked:armchair");
    expect(ids(layout([shelf, armchair(-1.7 + USE_DEPTH.lounge + 0.4)]))).not.toContain("use-blocked:armchair");
  });
});

describe("use-blocked: a desk needs room to sit at it", () => {
  // Desk on the north wall, facing south: its front edge is at z -1.4.
  const desk = () => item("desk", "Desk", 0, -1.7, 1.2, 0.6, 0.75);

  it("fires when a dresser stands where the chair goes", () => {
    const r = layout([desk(), item("dresser", "Dresser", 0, -1, 1, 0.5, 0.9, { rotationY: SOUTH })]);
    expect(r.findings.find((f) => f.id === "use-blocked:desk")).toMatchObject({ itemIds: ["desk", "dresser"] });
  });

  it("stays quiet for the desk's own chair in the same place", () => {
    expect(of(layout([desk(), item("chair", "Desk chair", 0, -1.15, 0.5, 0.5, 0.9, { rotationY: NORTH })]), "use-blocked")).toEqual([]);
  });

  it("stays quiet when the dresser stands the full depth away", () => {
    const z = -1.4 + USE_DEPTH.desk + 0.25;
    expect(ids(layout([desk(), item("dresser", "Dresser", 0, z, 1, 0.5, 0.9, { rotationY: SOUTH })]))).not.toContain("use-blocked:desk");
  });
});

describe("use-blocked: a chair at a table needs room behind it", () => {
  // Chair on the north side of the table, facing it, its back to the north wall (z -2).
  const set = (gapBehind: number) => {
    const back = -2 + gapBehind;
    return [item("table", "Dining table", 0, back + 0.45 + 0.4, 0.8, 0.8, 0.75), item("chair", "Dining chair", 0, back + 0.225, 0.45, 0.45, 0.9, { rotationY: SOUTH })];
  };

  it("fires when the chair's back is 10 cm from the wall", () => {
    const f = layout(set(0.1)).findings.find((x) => x.id === "use-blocked:chair");
    expect(f).toMatchObject({ kind: "use-blocked", severity: "error", itemIds: ["chair"] });
  });

  it("stays quiet with 40 cm behind it", () => {
    expect(of(layout(set(0.4)), "use-blocked")).toEqual([]);
  });

  it("fires when a cabinet stands right behind the chair, not when the table itself is all that is near", () => {
    const [table, chair] = set(1);
    const cabinet = item("cabinet", "Cabinet", 0, chair.position.z - 0.225 - 0.1 - 0.2, 1, 0.4, 0.9, { rotationY: NORTH });
    expect(layout([table, chair, cabinet]).findings.find((f) => f.id === "use-blocked:chair")).toMatchObject({ itemIds: ["chair", "cabinet"] });
    expect(ids(layout([table, chair]))).not.toContain("use-blocked:chair");
  });

  it("the same goes for a desk chair pushed up to a desk in front of a bed", () => {
    const desk = item("desk", "Desk", 0, -1.7, 1.2, 0.6, 0.75);
    const chair = item("chair", "Desk chair", 0, -1.15, 0.5, 0.5, 0.9, { rotationY: NORTH });
    const bed = (z: number) => item("bed", "Bed", 0, z, 1, 2, 0.6, { rotationY: EAST }); // lying east-west: 2 m along x, 1 m along z
    expect(ids(layout([desk, chair, bed(-0.3)]))).toContain("use-blocked:chair"); // 10 cm behind the chair
    expect(ids(layout([desk, chair, bed(-0.9 + USE_DEPTH.chairBack + 0.5)]))).not.toContain("use-blocked:chair");
  });
});

describe("use-blocked: a chair on its own must not face a wall", () => {
  it("fires for a chair 15 cm from the wall it faces, not for the same chair turned round", () => {
    const chair = (rotationY: number) => item("chair", "Chair", 0, -1.6, 0.5, 0.5, 0.9, { rotationY });
    expect(layout([chair(NORTH)]).findings.find((f) => f.id === "use-blocked:chair")).toMatchObject({ itemIds: ["chair"] });
    expect(of(layout([chair(SOUTH)]), "use-blocked")).toEqual([]);
  });

  it("fires for a chair facing the side of a wardrobe", () => {
    const chair = item("chair", "Chair", 0, 0, 0.5, 0.5, 0.9, { rotationY: EAST });
    const wardrobe = (x: number) => item("wardrobe", "Wardrobe", x, 0, 1, 0.6, 2, { rotationY: SOUTH });
    expect(ids(layout([chair, wardrobe(0.85)]))).toContain("use-blocked:chair"); // 10 cm in front of the chair
    expect(ids(layout([chair, wardrobe(1.2)]))).not.toContain("use-blocked:chair");
  });
});

describe("skewed", () => {
  it("warns about a desk turned 30 degrees off the walls", () => {
    const r = layout([item("desk", "Desk", 0, 0, 1.2, 0.6, 0.75, { rotationY: deg(30) })]);
    expect(r.findings.find((f) => f.id === "skewed:desk")).toMatchObject({ kind: "skewed", severity: "warn", itemIds: ["desk"] });
    expect(r.passed).not.toContain(LAYOUT_CHECK_NAMES.skewed);
  });

  it("stays quiet for the same desk square to the room, at any of the four turns, and within a few degrees", () => {
    for (const d of [0, 90, 180, -90, 3, 87]) {
      expect(of(layout([item("desk", "Desk", 0, 0, 1.2, 0.6, 0.75, { rotationY: deg(d) })]), "skewed"), `${d} degrees`).toEqual([]);
    }
  });

  it("an armchair at 45 degrees in a corner is a choice", () => {
    // North-west corner, facing south-east into the room.
    const r = layout([item("armchair", "Armchair", -1.4, -1.4, 0.8, 0.8, 0.9, { rotationY: deg(45) })]);
    expect(r.findings).toEqual([]);
  });

  it("the same armchair at 45 degrees in the middle of the room, or at 30 degrees in the corner, is not", () => {
    expect(ids(layout([item("armchair", "Armchair", 0, 0, 0.8, 0.8, 0.9, { rotationY: deg(45) })]))).toContain("skewed:armchair");
    expect(ids(layout([item("armchair", "Armchair", -1.4, -1.4, 0.8, 0.8, 0.9, { rotationY: deg(30) })]))).toContain("skewed:armchair");
  });

  it("a bed set diagonally in a corner is still flagged: only seats and small things get the corner", () => {
    expect(ids(layout([item("bed", "Bed", -0.9, -0.9, 1, 2, 0.6, { rotationY: deg(45) })]))).toContain("skewed:bed");
  });

  it("a small round side table looks the same at any angle", () => {
    for (const d of [10, 30, 45, 77]) {
      expect(of(layout([item("side", "Side table", 0, 0, 0.45, 0.45, 0.55, { rotationY: deg(d) })]), "skewed"), `${d} degrees`).toEqual([]);
    }
  });
});

describe("tight-path", () => {
  /** 4 × 5 m, door in the middle of the south wall. A bookshelf and a wardrobe stand in a row across the room; the bed is behind them. */
  const LONG: Room = { ...ROOM, depth: 5, openings: [{ id: "door_1", kind: "door", wall: "south", offset: 2, width: 0.8, height: 2.03, sill: 0 }] };
  const behindARow = (gap: number): PlacedItem[] => {
    const wardrobeW = 2 - (-0.3 + gap);
    return [
      item("bed", "Bed", 0, -1.5, 1.6, 2, 0.6),
      item("shelf", "Bookshelf", -1.15, 0.8, 1.7, 0.4, 1.8), // x -2..-0.3
      item("wardrobe", "Wardrobe", 2 - wardrobeW / 2, 0.8, wardrobeW, 0.6, 2), // from the gap to the east wall
    ];
  };

  it("warns when the only way to the bed is a 0.5 m gap", () => {
    const scene = { room: LONG, items: behindARow(0.5) };
    const r = runLayoutChecks(scene);
    expect(r.findings.find((f) => f.id === "tight-path:bed")).toMatchObject({ kind: "tight-path", severity: "warn", itemIds: ["bed"] });
    expect(of(r, "tight-path")).toHaveLength(1); // the two pieces of the row are on the door's side
    expect(r.passed).not.toContain(LAYOUT_CHECK_NAMES["tight-path"]);
    // A squeeze, not a dead end: the ordinary check still finds a way through.
    expect(runChecks(scene).findings.filter((f) => f.kind === "unreachable")).toEqual([]);
  });

  // Reported, not fixed here: the same squeeze between a piece and a WALL is not seen. One bookshelf from the west
  // wall that leaves 0.5 m (or 0.4 m) to the east wall gets no finding, because walls are not grown the way pieces
  // are; only at 0.3 m does "tight-path" fire.
  it("warns when the only way to the bed is a 0.5 m gap between a piece and the wall", () => {
    const items = [item("bed", "Bed", 0, -1.5, 1.6, 2, 0.6), item("shelf", "Bookshelf", -0.25, 0.8, 3.5, 0.4, 1.8)];
    expect(ids(layout(items, LONG))).toContain("tight-path:bed");
  });

  it("stays quiet when the gap is 0.8 m", () => {
    const r = layout(behindARow(0.8), LONG);
    expect(of(r, "tight-path")).toEqual([]);
    expect(r.passed).toContain(LAYOUT_CHECK_NAMES["tight-path"]);
  });

  it("leaves a bed that cannot be reached at all to the ordinary check", () => {
    const scene = { room: LONG, items: behindARow(0.2) };
    expect(of(runLayoutChecks(scene), "tight-path")).toEqual([]);
    expect(runChecks(scene).findings.filter((f) => f.kind === "unreachable").map((f) => f.itemIds)).toEqual([["bed"]]);
  });

  it("never asks for a roomy route to a chair or a small thing", () => {
    const items = [...behindARow(0.5).filter((it) => it.id !== "bed"), item("chair", "Chair", 0, -1.5, 0.5, 0.5, 0.9), item("ns", "Nightstand", 1, -1.5, 0.45, 0.4, 0.5)];
    expect(of(layout(items, LONG), "tight-path")).toEqual([]);
  });
});

describe("crowded", () => {
  const AREA = BARE.width * BARE.depth;
  const pieces = (): PlacedItem[] => [
    item("bed", "Queen bed", 0.4, -1, 1.6, 2, 0.6), // 3.2 m²
    item("sofa", "Sofa", 0, 1.55, 2, 0.9, 0.8, { rotationY: NORTH }), // 1.8 m²
    item("wardrobe", "Wardrobe", -1.7, -1.1, 1.8, 0.6, 2, { rotationY: EAST }), // 1.08 m²
  ];
  const desk = () => item("desk", "Desk", 1.65, 0.5, 1.4, 0.7, 0.75, { rotationY: WEST }); // 0.98 m²

  it("warns when furniture covers more of the floor than MAX_COVERAGE", () => {
    const scene = { room: BARE, items: [...pieces(), desk()] };
    expect(floorCoverage(scene)).toBeCloseTo(7.06 / AREA);
    expect(floorCoverage(scene)).toBeGreaterThan(MAX_COVERAGE);
    const r = runLayoutChecks(scene);
    expect(of(r, "crowded")).toEqual([expect.objectContaining({ id: "crowded", kind: "crowded", severity: "warn", itemIds: [] })]);
    expect(r.passed).not.toContain(LAYOUT_CHECK_NAMES.crowded);
  });

  it("stays quiet below it", () => {
    const scene = { room: BARE, items: pieces() };
    expect(floorCoverage(scene)).toBeCloseTo(6.08 / AREA);
    expect(floorCoverage(scene)).toBeLessThan(MAX_COVERAGE);
    const r = runLayoutChecks(scene);
    expect(of(r, "crowded")).toEqual([]);
    expect(r.passed).toContain(LAYOUT_CHECK_NAMES.crowded);
  });

  it("furniture the client keeps raises the limit: the crew gets a little floor on top of a room that was already full", () => {
    const scene = { room: BARE, items: [...pieces(), desk()] }; // 44% of the floor
    const keptIds = (list: string[]) => (id: string) => list.includes(id);
    // Bed, sofa and wardrobe were in the room and stay (38%): the limit is what they cover plus a tenth of the floor.
    const kept = keptIds(["bed", "sofa", "wardrobe"]);
    expect(coverageLimit(scene)).toBe(MAX_COVERAGE);
    expect(coverageLimit(scene, kept)).toBeCloseTo(6.08 / AREA + 0.1);
    expect(of(runLayoutChecks(scene, { kept }), "crowded")).toEqual([]);
    expect(of(runLayoutChecks(scene), "crowded")).toHaveLength(1);
    // Keeping one small piece changes nothing: the ordinary limit is the floor.
    const onlyDesk = keptIds(["desk"]);
    expect(coverageLimit(scene, onlyDesk)).toBe(MAX_COVERAGE);
    expect(of(runLayoutChecks(scene, { kept: onlyDesk }), "crowded")).toHaveLength(1);
    // And the headroom is a tenth, not a licence: two more desks on top of the kept pieces are too much.
    const more = { room: BARE, items: [...scene.items, { ...desk(), id: "desk2" }, { ...desk(), id: "desk3" }] };
    expect(of(runLayoutChecks(more, { kept }), "crowded")).toHaveLength(1);
  });

  it("rugs never count, nor what stands on another piece, nor wall items, nor hidden ones", () => {
    const extras = [
      item("rug", "Rug", 0, 0, 3.5, 3.5, 0.02),
      item("tv", "TV", -1.7, -1.1, 1.2, 0.3, 0.7, { position: { x: -1.7, y: 2, z: -1.1 }, supportId: "wardrobe" }),
      item("art", "Wall art", 1.98, 0, 1.5, 0.04, 1, { mount: "wall", position: { x: 1.98, y: 1.2, z: 0 }, rotationY: WEST }),
      item("ghost", "Old table", 0, 0, 2, 1, 0.75, { hidden: true }),
    ];
    const scene = { room: BARE, items: [...pieces(), ...extras] };
    expect(floorCoverage(scene)).toBeCloseTo(6.08 / AREA);
    expect(of(runLayoutChecks(scene), "crowded")).toEqual([]);
  });

  it("a rug is no obstacle to using a piece either", () => {
    const wardrobe = item("wardrobe", "Wardrobe", -1.7, 0, 1, 0.6, 2, { rotationY: EAST });
    expect(layout([wardrobe, item("rug", "Rug", -0.9, 0, 1.6, 1.6, 0.02)]).findings).toEqual([]);
  });
});
