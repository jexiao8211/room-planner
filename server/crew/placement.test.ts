// What the classic placement rules notice about a room (placement.ts). Each rule is shown on a room that breaks it
// and on the same room put right, so a rule that fired on everything, or on nothing, would fail one of the pair.
import { describe, expect, it } from "vitest";
import type { Opening, PlacedItem, Room } from "../../src/shared/types";
import type { CrewScene } from "../../src/shared/crewTypes";
import { placementNotes, type PlacementRule } from "./placement";

type Wall = Opening["wall"];

/** 4 m wide (x -2 to 2) by 5 m deep (z -2.5 to 2.5) unless a test says otherwise. */
const room = (openings: Opening[], width = 4, depth = 5): Room => ({ name: "Test room", width, depth, height: 2.5, wallColor: "#eeeeee", floorColor: "#bbbbbb", openings });
/** A 0.8 m door whose middle is `offset` meters along its wall (from the west end, or the north end). */
const door = (wall: Wall, offset: number, id = `door_${wall}`): Opening => ({ id, kind: "door", wall, offset, width: 0.8, height: 2, sill: 0 });
/** A 1.2 m window, placed the same way. */
const win = (wall: Wall, offset: number): Opening => ({ id: `win_${wall}`, kind: "window", wall, offset, width: 1.2, height: 1.2, sill: 0.9 });

const rad = (deg: number) => (deg * Math.PI) / 180;
/** A piece on the floor. rotationDeg is the way its front points: 0 south, 90 east, 180 north, -90 west. */
function item(name: string, x: number, z: number, w: number, d: number, rotationDeg = 0, extra: Partial<PlacedItem> = {}): PlacedItem {
  return { id: name.toLowerCase().replace(/\s+/g, "-"), name, position: { x, y: 0, z }, rotationY: rad(rotationDeg), dims: { w, h: 0.7, d }, color: "#999999", mount: "floor", parts: [], origin: "shape", ...extra };
}
/** A single bed, 0.9 × 2.0 m: its front is its foot, its back its head. */
const single = (x: number, z: number, rotationDeg = 0) => item("Single bed", x, z, 0.9, 2, rotationDeg);
/** A double, 1.5 × 2.0 m. */
const double = (x: number, z: number, rotationDeg = 0) => item("Double bed", x, z, 1.5, 2, rotationDeg);
/** A desk, 1.2 × 0.6 m: its front is the side the chair is on. */
const desk = (x: number, z: number, rotationDeg = 0) => item("Desk", x, z, 1.2, 0.6, rotationDeg);
const sofa = (x: number, z: number, rotationDeg = 0) => item("Sofa", x, z, 2, 0.9, rotationDeg);
const armchair = (x: number, z: number, rotationDeg = 0) => item("Armchair", x, z, 0.8, 0.8, rotationDeg);

const scene = (r: Room, ...items: PlacedItem[]): CrewScene => ({ room: r, items });
const rules = (s: CrewScene): PlacementRule[] => placementNotes(s).map((n) => n.rule);

/** The wall a piece's front points at, by rotation. */
const FACES: Array<[number, Wall]> = [
  [0, "south"],
  [90, "east"],
  [180, "north"],
  [-90, "west"],
];
const OPPOSITE: Record<Wall, Wall> = { north: "south", south: "north", east: "west", west: "east" };
const SIDES: Record<Wall, Wall[]> = { north: ["east", "west"], south: ["east", "west"], east: ["north", "south"], west: ["north", "south"] };

describe("a room the rules have nothing to say about", () => {
  it("is quiet for a bed on a solid wall that sees the door, a desk with the door at its side and a sofa against a wall", () => {
    // Door in the south wall near the east corner. Bed head on the north wall in the west half; desk on the east
    // wall, its sitter looking east with the door to the right; sofa against the west wall, facing the room.
    const r = room([door("south", 3.3), win("east", 1.2)]);
    expect(placementNotes(scene(r, single(-1.2, -1.5), desk(1.7, -1.3, -90), sofa(-1.55, 1.4, 90)))).toEqual([]);
  });

  it("is quiet for an empty room, and for things the rules are not about", () => {
    const r = room([door("south", 2)]);
    expect(placementNotes(scene(r))).toEqual([]);
    // A wardrobe, a dining table and its chair, a nightstand: none of them is a bed, a desk or a seat to lounge in.
    expect(placementNotes(scene(r, item("Wardrobe", 0, 0, 1.2, 0.6, 180), item("Dining table", -1, 0, 1.2, 0.8), item("Dining chair", -1, 0.8, 0.45, 0.45, 180), item("Nightstand", 1.5, 1.5, 0.4, 0.4)))).toEqual([]);
  });

  it("does not judge what is hidden, lies flat on the floor or stands on another piece", () => {
    const r = room([door("south", 2)]);
    // Each of these would draw a note as a piece standing on the floor: a bed in the door's line, a floating sofa.
    const inLine = single(0, -1.5);
    expect(rules(scene(r, inLine))).toEqual(["bed-in-line"]);
    expect(rules(scene(r, { ...inLine, hidden: true }))).toEqual([]);
    expect(rules(scene(r, { ...inLine, mount: "wall" }))).toEqual([]);
    expect(rules(scene(r, { ...sofa(-1, 0, 180), supportId: "platform" }))).toEqual([]);
  });
});

describe("bed-in-line: a bed in the straight line of the door", () => {
  // Door in the middle of the south wall (x -0.4 to 0.4); the bed's head on the north wall opposite.
  const r = room([door("south", 2)]);

  it("fires when the bed's foot points straight at the door, and names the bed and the door's wall", () => {
    const notes = placementNotes(scene(r, single(0, -1.5)));
    expect(notes).toEqual([{ rule: "bed-in-line", itemId: "single-bed", message: expect.stringContaining("Single bed") }]);
    expect(notes[0].message).toContain("south door");
  });

  it("is quiet once the bed is shifted out of the door's line", () => {
    expect(rules(scene(r, single(-1.2, -1.5)))).toEqual([]);
  });

  it("a bed that only clips the line by a hand's width is out of it; one that reaches well into it is in", () => {
    // The bed is 0.9 m wide and the door's line ends at x -0.4: 10 cm of bed in the line, then 30 cm.
    expect(rules(scene(r, single(-0.75, -1.5)))).toEqual([]);
    expect(rules(scene(r, single(-0.55, -1.5)))).toEqual(["bed-in-line"]);
  });

  it("counts a bed whose side lies in the line of a door in a side wall", () => {
    // Door in the west wall, 1.5 m from the north end (z -1.4 to -0.6): whoever walks in walks at the bed's side.
    expect(rules(scene(room([door("west", 1.5)]), single(0.5, -1.5)))).toEqual(["bed-in-line"]);
    // The same door 4 m along the wall, past the bed's foot.
    expect(rules(scene(room([door("west", 4)]), single(0.5, -1.5)))).toEqual([]);
  });
});

describe("bed-no-view: the door cannot be seen from the bed", () => {
  it("fires when the door is in the wall behind the head, and is quiet when it is in the wall the foot points at", () => {
    // Head on the north wall in the west half; the door in the same wall further east.
    const notes = placementNotes(scene(room([door("north", 3.3)]), single(-1.2, -1.5)));
    expect(notes.map((n) => n.rule)).toEqual(["bed-no-view"]);
    expect(notes[0]).toMatchObject({ itemId: "single-bed", message: expect.stringContaining("north door") });
    expect(rules(scene(room([door("south", 3.3)]), single(-1.2, -1.5)))).toEqual([]);
  });

  it("a door in a side wall counts as out of view when it is level with the pillow, not when it is further down the bed", () => {
    // Head at z -2.5. East door with its middle at z -2.1 (beside the pillow), then at z -1.3 (beside the sleeper's
    // waist). Either way the door opens onto the bed's side, which is the other rule's to say.
    expect(rules(scene(room([door("east", 0.4)]), single(-1.2, -1.5)))).toEqual(["bed-in-line", "bed-no-view"]);
    expect(rules(scene(room([door("east", 1.2)]), single(-1.2, -1.5)))).toEqual(["bed-in-line"]);
  });

  it.each(FACES)("with the bed's foot pointing %s° (%s) the door behind the head fires and the door at the foot does not", (deg, faces) => {
    // A 5 × 5 m room, the bed off the walls' middles so it is in no door's line.
    const [fx, fz] = [Math.sin(rad(deg)), Math.cos(rad(deg))];
    // Head against the wall behind it, shifted 1.5 m sideways from the room's middle.
    const bed = single(-fx * 1.5 + fz * 1.5, -fz * 1.5 + fx * 1.5, deg);
    const at = (wall: Wall) => rules(scene(room([door(wall, 2.5)], 5, 5), bed));
    expect(at(OPPOSITE[faces])).toEqual(["bed-no-view"]);
    expect(at(faces)).toEqual([]);
  });
});

describe("bed-under-window: the head under a window", () => {
  // The door in the south wall, out of the bed's line and in the sleeper's view.
  const south = door("south", 3.3);

  it("fires when the head stands under a window, and is quiet when the same wall's window is beside the bed", () => {
    // Bed x -1.65 to -0.75. North window at x -1.8 to -0.6, then at x 0.4 to 1.6.
    const notes = placementNotes(scene(room([south, win("north", 0.8)]), single(-1.2, -1.5)));
    expect(notes.map((n) => n.rule)).toEqual(["bed-under-window"]);
    expect(notes[0].message).toContain("north window");
    expect(rules(scene(room([south, win("north", 3)]), single(-1.2, -1.5)))).toEqual([]);
  });

  it("is quiet for a bed with its long side along a window wall: the head is on a solid wall", () => {
    // Single bed against the west wall, head on the north wall; the window is in the west wall beside it.
    expect(rules(scene(room([south, win("west", 1.5)]), single(-1.55, -1.5)))).toEqual([]);
  });

  it.each(FACES)("with the foot pointing %s° (%s) it is the wall behind the head that counts", (deg, faces) => {
    const [fx, fz] = [Math.sin(rad(deg)), Math.cos(rad(deg))];
    // Head against the middle of the wall behind it, in a 5 × 5 m room without a door.
    const bed = single(-fx * 1.5, -fz * 1.5, deg);
    const withWindowIn = (wall: Wall) => rules(scene(room([win(wall, 2.5)], 5, 5), bed));
    expect(withWindowIn(OPPOSITE[faces])).toEqual(["bed-under-window"]);
    for (const wall of [faces, ...SIDES[faces]]) expect(withWindowIn(wall), `window in the ${wall} wall`).toEqual([]);
  });
});

describe("bed-one-sided: a double with a long side against a wall", () => {
  const r = room([door("south", 3.3)]);

  it("fires for a double pushed against a side wall, and is quiet when both long sides are open", () => {
    const notes = placementNotes(scene(r, double(-1.25, -1.5)));
    expect(notes.map((n) => n.rule)).toEqual(["bed-one-sided"]);
    expect(notes[0]).toMatchObject({ itemId: "double-bed", message: expect.stringContaining("Double bed") });
    // Half a meter of floor on the wall side is enough to get in.
    expect(rules(scene(r, double(-0.75, -1.5)))).toEqual([]);
    expect(rules(scene(room([door("south", 3.6)]), double(0, -1.5)))).toEqual([]);
  });

  it("counts either long side: against the east wall is the same", () => {
    expect(rules(scene(room([door("south", 0.7)]), double(1.25, -1.5)))).toEqual(["bed-one-sided"]);
  });

  it("a single against a wall is fine: one sleeper needs one side", () => {
    expect(rules(scene(r, single(-1.55, -1.5)))).toEqual([]);
  });
});

describe("desk-back-to-door: the sitter's back to the door", () => {
  it("fires for a desk on the wall opposite the door, and names the desk and the door's wall", () => {
    // The desk's back on the north wall: the sitter looks north, and the door is in the south wall behind them.
    const notes = placementNotes(scene(room([door("south", 2)]), desk(0, -2.2)));
    expect(notes).toEqual([{ rule: "desk-back-to-door", itemId: "desk", message: "At Desk you sit with your back to the south door" }]);
  });

  it("is quiet for the same desk with the door at the sitter's side, or in front", () => {
    // Door in the west wall level with the sitter; then in the desk's own wall, beside it.
    expect(rules(scene(room([door("west", 0.9)]), desk(0, -2.2)))).toEqual([]);
    expect(rules(scene(room([door("north", 3.4)]), desk(0, -2.2)))).toEqual([]);
    // Turned round to look at the south door across the room.
    expect(rules(scene(room([door("south", 2)]), desk(0, 0, 180)))).toEqual([]);
  });

  it.each(FACES)("with the desk's front pointing %s° (%s) only the door behind the sitter fires", (deg, faces) => {
    // A desk in the middle of a 5 × 5 m room, a door in the middle of one wall at a time. The sitter is on the
    // side the front points to and looks the other way: the door behind them is the one in the wall the front faces.
    const at = (wall: Wall) => placementNotes(scene(room([door(wall, 2.5)], 5, 5), desk(0, 0, deg)));
    expect(at(faces)).toEqual([{ rule: "desk-back-to-door", itemId: "desk", message: `At Desk you sit with your back to the ${faces} door` }]);
    expect(at(OPPOSITE[faces])).toEqual([]);
    for (const side of SIDES[faces]) expect(at(side), `door in the ${side} wall`).toEqual([]);
  });

  it("judges a desk against each door of the room", () => {
    // One door behind the sitter, one at their side: one note, about the one behind.
    const notes = placementNotes(scene(room([door("south", 2), door("west", 0.9)]), desk(0, -2.2)));
    expect(notes.map((n) => n.message)).toEqual(["At Desk you sit with your back to the south door"]);
    // Both behind: a door in the south wall at each end.
    expect(rules(scene(room([door("south", 1.4, "door_a"), door("south", 2.6, "door_b")]), desk(0, -2.2)))).toEqual(["desk-back-to-door", "desk-back-to-door"]);
  });
});

describe("seat-back-to-door and seat-floating: where a sofa or an armchair stands", () => {
  const r = room([door("south", 2)]);

  it("a sofa in the middle of the room with its back to the door draws both notes", () => {
    const notes = placementNotes(scene(r, sofa(0, 0.5, 180)));
    expect(notes).toEqual([
      { rule: "seat-back-to-door", itemId: "sofa", message: "Sofa has its back to the south door" },
      { rule: "seat-floating", itemId: "sofa", message: "Sofa has no wall behind it" },
    ]);
  });

  it("turned to face the door it still has nothing behind it; against the far wall, facing the door, it draws nothing", () => {
    expect(rules(scene(r, sofa(0, 0.5, 0)))).toEqual(["seat-floating"]);
    expect(rules(scene(r, sofa(0, -2.05, 0)))).toEqual([]);
  });

  it("a wall within arm's reach behind the seat is a wall behind it; further off is not", () => {
    // The sofa is 0.9 m deep. Its back 30 cm from the north wall, then 60 cm.
    expect(rules(scene(r, sofa(0, -1.75, 0)))).toEqual([]);
    expect(rules(scene(r, sofa(0, -1.45, 0)))).toEqual(["seat-floating"]);
  });

  it("a seat against a side wall with the door at its side is fine", () => {
    expect(rules(scene(r, sofa(-1.55, 0, 90)))).toEqual([]);
    expect(rules(scene(r, armchair(1.6, -1, -90)))).toEqual([]);
  });

  it("an armchair set diagonally into a corner has the walls behind it", () => {
    // In the north-west corner, turned to look into the room (south-east).
    expect(rules(scene(r, armchair(-1.4, -1.9, 45)))).toEqual([]);
  });

  it("a desk chair and a dining chair are not seats to lounge in: the rules leave them alone", () => {
    expect(rules(scene(r, item("Desk chair", 0, 0.5, 0.5, 0.5, 180), item("Dining chair", 1, 0.5, 0.45, 0.45, 180)))).toEqual([]);
  });

  // Reported, not fixed here (placement.ts is not this file's to change). A sofa that divides a studio, its back
  // against a sideboard as deep as a wall is to lean on, is what the consultant's own principle asks for ("backs to a
  // wall or to a solid piece"). The rule looks only at the room's walls, so it says "Sofa has no wall behind it".
  it("a sofa backed by a solid piece is not floating", () => {
    const studio = room([door("east", 2.5)], 6, 5);
    const sideboard = item("Sideboard", 0, 0.7, 2, 0.45, 0, { dims: { w: 2, h: 0.8, d: 0.45 } });
    expect(rules(scene(studio, sofa(0, 0, 180), sideboard))).toEqual([]);
  });

  // Reported, not fixed here. A bench deeper than 45 cm counts as a sofa (layout.ts pieceKind), so a dining bench at
  // its table in the middle of the room is told it "has no wall behind it", like a sofa left floating.
  it("a dining bench at its table is not a seat left floating", () => {
    const table = item("Dining table", 0, 0, 1.6, 0.9, 0, { dims: { w: 1.6, h: 0.75, d: 0.9 } });
    expect(rules(scene(r, table, item("Dining bench", 0, -0.75, 1.4, 0.5, 0)))).toEqual([]);
  });
});

describe("a room with no door", () => {
  const r = room([]);

  it("has nothing to say about lines of sight: the door rules are quiet for every piece", () => {
    expect(rules(scene(r, single(0, -1.5), desk(1.4, 2.2, 180), sofa(-1.55, 1, 90)))).toEqual([]);
    expect(rules(scene(room([win("east", 2.5)]), single(0, -1.5), desk(1.4, 2.2, 180)))).toEqual([]);
  });

  it("still notices what is about the walls and windows alone", () => {
    expect(rules(scene(room([win("north", 0.8)]), double(-1.25, -1.5), sofa(0.8, 1, 0)))).toEqual(["bed-under-window", "bed-one-sided", "seat-floating"]);
  });
});

describe("a room with several things wrong", () => {
  it("lists every note, piece by piece in the order the pieces are in the room", () => {
    // A double against the west wall under the north window, its foot towards the south door two meters east of
    // its line; a desk on the north wall; an armchair in the middle with its back to the door.
    const r = room([door("south", 2), win("north", 0.8)]);
    const notes = placementNotes(scene(r, double(-1.25, -1.5), desk(1.2, -2.2), armchair(0.2, 0.6, 180)));
    expect(notes.map((n) => [n.itemId, n.rule])).toEqual([
      ["double-bed", "bed-under-window"],
      ["double-bed", "bed-one-sided"],
      ["desk", "desk-back-to-door"],
      ["armchair", "seat-back-to-door"],
      ["armchair", "seat-floating"],
    ]);
    // Every note is one plain sentence that starts with what it is about.
    for (const n of notes) expect(n.message).toMatch(/^(The head of |From |At )?(Double bed|Desk|Armchair)\b/);
  });
});
