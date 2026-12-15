// Records the bundled sample replay: server/crew/replays/sample.json.
//
//   npx tsx scripts/make-crew-replay.ts
//
// It runs the real orchestrator, workspace, checks and tools, with every agent played by a script (no AI, no
// network) on a small sample bedroom. Time is virtual: pauses advance a clock instead of waiting, so recording
// takes a moment, and the same file comes out every time (ids come from a seeded Math.random). The story it
// plays is what a visitor without a live Claude sees, so it shows the crew at work: a brief with a picked style
// (Japandi), which sets the walls, the floor and every color; the lead drawing a floor plan that the code checks
// turn down, then one that works; the placement consultant reading that plan and asking for one change (the desk
// has its back to the door), and the lead redrawing it; two designers at once, each building its pieces of that
// plan where the lead drew them; a real product taking the place of the planned desk; a stylist who adds small
// things only; and the inspector sending one designer back for the piece it moved 45 cm off the plan.
//
// Nothing was spent recording it. The costs in it (SAMPLE_COST) are example figures, not measurements of a live
// run: they are there so the dock and the result card show where a run's cost appears. The products are examples too.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PlacedItem, ProductCandidate, Room, ShapePart } from "../src/shared/types";
import type { CrewEvent, CrewStartRequest, CrewTrace } from "../src/shared/crewTypes";
import { crewStyle } from "../src/shared/crewStyles";
import { CHECK_NAMES } from "../server/crew/checks";
import { PLAN_COVERAGE, draftScene } from "../server/crew/floorplan";
import { placementNotes } from "../server/crew/placement";
import { LAYOUT_CHECK_NAMES } from "../server/crew/layout";
import { makeTrace } from "../src/shared/crewTrace";
import { eventStamper, runCrew } from "../server/crew/orchestrator";
import { createScriptedRunner, type AgentScript, type CrewScript, type ScriptCall } from "../server/crew/scriptedRunner";

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../server/crew/replays/sample.json");
const RECORDED_AT = "2026-12-12T12:00:00.000Z";

// ---------- virtual time ----------

/**
 * A clock that only moves when everyone is waiting: sleep() queues a wake-up, and once nothing else is running
 * the earliest sleeper is woken with the clock set to its time. Agents that "work at the same time" therefore
 * interleave exactly as their pauses say, whatever the machine's speed.
 */
class VirtualClock {
  now = 0;
  private queue: Array<{ at: number; order: number; wake: () => void }> = [];
  private order = 0;
  private scheduled = false;

  sleep = (ms: number): Promise<void> =>
    new Promise((wake) => {
      this.queue.push({ at: this.now + Math.max(0, ms), order: this.order++, wake });
      this.schedule();
    });

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    // After every promise callback of the current step has run.
    setImmediate(() => {
      this.scheduled = false;
      this.queue.sort((a, b) => a.at - b.at || a.order - b.order);
      const next = this.queue.shift();
      if (!next) return;
      this.now = next.at;
      next.wake();
      if (this.queue.length) this.schedule();
    });
  }
}

/** Seeded Math.random (mulberry32), so item ids are the same on every recording. */
function seedRandom(seed: number): void {
  let a = seed >>> 0;
  Math.random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- the sample room ----------

/** The style the client picked. Its walls, floor and palette are the run's: the lead paints, everyone builds in these colors. */
const STYLE = must(crewStyle("japandi"), "the Japandi style to exist");
const hexOf = (name: string) => must(STYLE.palette.find((c) => c.name.toLowerCase().startsWith(name)), `a ${name} in the style's palette`).hex;
const PALETTE = { oak: hexOf("pale oak"), linen: hexOf("undyed linen"), stone: hexOf("stone grey"), soot: hexOf("soot black") };
/** The plant's leaves, the one color that is not the palette's: a muted green, as the style asks of anything colored. */
const LEAF = "#8a9478";

const box = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color?: string): ShapePart => ({
  kind: "box",
  center: { x: cx, y: cy, z: cz },
  size: { x: sx, y: sy, z: sz },
  ...(color ? { color } : {}),
});
const cyl = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color?: string): ShapePart => ({ ...box(cx, cy, cz, sx, sy, sz, color), kind: "cylinder" });

const ROOM: Room = {
  name: "Bedroom",
  width: 4.2,
  depth: 3.6,
  height: 2.5,
  wallColor: "#ebe6dd",
  floorColor: "#b89874",
  openings: [
    { id: "door_1", kind: "door", wall: "south", offset: 3.3, width: 0.82, height: 2.03, sill: 0 },
    { id: "win_1", kind: "window", wall: "east", offset: 1.0, width: 1.2, height: 1.2, sill: 0.9 },
  ],
};

/** The one thing already in the room: the client's reading chair, left in the middle of the floor. */
const READING_CHAIR: PlacedItem = {
  id: "item_readingchair",
  name: "Reading chair",
  position: { x: -0.4, y: 0, z: 0.7 },
  rotationY: 0,
  dims: { w: 0.75, h: 0.85, d: 0.75 },
  color: "#9a6b4f",
  mount: "floor",
  origin: "existing",
  parts: [box(0, 0.22, 0.04, 1, 0.44, 0.92), box(0, 0.68, -0.38, 1, 0.64, 0.24), box(-0.42, 0.52, 0.06, 0.16, 0.22, 0.86), box(0.42, 0.52, 0.06, 0.16, 0.22, 0.86)],
};

const REQUEST: CrewStartRequest = {
  brief: { text: "A calm bedroom with a small work corner", budgetUsd: 400, shop: true, keepExisting: true, style: STYLE.id },
  scene: { room: ROOM, items: [READING_CHAIR] },
  units: "imperial",
};

/** One piece of the lead's floor plan, as try_layout and the lead's answer take it. */
interface PlanPiece {
  name: string;
  zone: string;
  x: number;
  z: number;
  w: number;
  d: number;
  h: number;
  rotationDeg: number;
  /** The id of the item already in the room that this is; "" for a piece a designer builds. */
  existingId: string;
}
const piece = (name: string, zone: string, x: number, z: number, w: number, d: number, h: number, rotationDeg: number, existingId = ""): PlanPiece => ({ name, zone, x, z, w, d, h, rotationDeg, existingId });

/**
 * The floor plan the room is built to: every piece that stands on the floor. The bed's head is on the north wall
 * with a nightstand flush at each side, the dresser faces its foot from the south wall, the client's reading chair
 * turns into the room from the south-west corner, and the desk stands under the east window with the bookshelf
 * further along that wall. The desk chair stands 15 cm off the desk, so the real desk the shopper finds may be
 * that much deeper than the planned one.
 */
const PIECES: PlanPiece[] = [
  piece("Bed", "Sleep zone", -0.65, -0.8, 1.4, 2.0, 0.9, 0),
  piece("West nightstand", "Sleep zone", -1.56, -1.6, 0.42, 0.4, 0.55, 0),
  piece("East nightstand", "Sleep zone", 0.26, -1.6, 0.42, 0.4, 0.55, 0),
  piece("Dresser", "Sleep zone", -0.45, 1.57, 1.0, 0.45, 0.8, 180),
  piece(READING_CHAIR.name, "Sleep zone", -1.5, 1.2, READING_CHAIR.dims.w, READING_CHAIR.dims.d, READING_CHAIR.dims.h, 135, READING_CHAIR.id),
  piece("Desk", "Work corner", 1.8, -0.8, 1.2, 0.6, 0.75, -90),
  piece("Desk chair", "Work corner", 1.1, -0.8, 0.5, 0.5, 0.9, 90),
  piece("Bookshelf", "Work corner", 1.95, 0.6, 0.8, 0.3, 0.9, -90),
];
const planned = (name: string) => must(PIECES.find((p) => p.name === name), `a piece called ${name} on the floor plan`);

/**
 * The floor plan the lead first answers with: the same room with the desk on the north wall beside the bed and
 * its chair behind it. The code checks pass it. Whoever sits there has the door behind them, which is what the
 * placement consultant asks the lead to change.
 */
const SECOND_TRY: PlanPiece[] = PIECES.map((p) => (p.name === "Desk" ? { ...p, x: 1.45, z: -1.5, rotationDeg: 0 } : p.name === "Desk chair" ? { ...p, x: 1.45, z: -0.8, rotationDeg: 180 } : p));

/**
 * The lead's first try: that plan with the dresser on the west wall beside the bed, where its drawers open
 * into the bed and it shuts the west nightstand in. The code checks say so, and the dresser moves.
 */
const FIRST_TRY: PlanPiece[] = SECOND_TRY.map((p) => (p.name === "Dresser" ? { ...p, x: -1.87, z: -0.5, rotationDeg: 90 } : p));

/** What the consultant is told about the first answer, and what it asks for. One change, the one the plan needs. */
const DESK_NOTE = "At Desk you sit with your back to the south door";
const CONSULT = {
  rulings: [{ observation: DESK_NOTE, ruling: "change", why: "" }],
  verdict: "revise",
  changes: [
    {
      piece: "Desk",
      principle: "desk with its back to the door",
      change: `Turn the desk onto the east wall under the window: center x ${planned("Desk").x}, z ${planned("Desk").z}, rotation ${planned("Desk").rotationDeg}, with its chair on the room side at x ${planned("Desk chair").x}, z ${planned("Desk chair").z}. The door is then at the sitter's side, in view.`,
    },
  ],
  summary: "The bed sits well: a solid wall behind the head, the door in view and out of its line. One thing to change: at the desk you sit with your back to the door.",
};

const PLAN = {
  concept: "A calm Japandi bedroom, low and pale: a double bed on the north wall with a nightstand each side and the dresser facing its foot, and a compact oak desk under the east window, where the work corner gets the daylight and nobody sits with their back to the door.",
  // The style's palette, exactly as given.
  palette: STYLE.palette.map((c) => ({ ...c })),
  zones: [
    {
      name: "Sleep zone",
      purpose: "Sleeping and clothes storage.",
      x1: -2.1,
      z1: -1.8,
      x2: 0.6,
      z2: 1.8,
      goal: "Build the 1.4 × 2.0 m double bed with its headboard on the north wall (a queen leaves no walkway), a nightstand flush at each side of the head, and the dresser on the south wall facing the foot of the bed. The client's reading chair has been moved out of the middle into the south-west corner, turned toward the room: leave it there.",
      mustHave: ["Bed", "West nightstand", "East nightstand", "Dresser"],
    },
    {
      name: "Work corner",
      purpose: "A small desk by the window.",
      x1: 0.6,
      z1: -1.8,
      x2: 2.1,
      z2: 1.8,
      goal: "Build the 1.2 m desk against the east wall centered under the window, with its chair on the room side, and the low bookshelf on the same wall south of the desk, low enough that the desk stays in view from the door. Keep the floor inside the door clear.",
      mustHave: ["Desk", "Desk chair", "Bookshelf"],
    },
  ],
  stylist: {
    goal: "Lay a flat stone-grey rug under the lower half of the bed, reaching half a meter past its foot and sides. Hang one ink print in a thin black frame over the headboard. A lamp on each nightstand and on the desk, with warm, low bedside light. One plant, and only one, in the south-east corner beside the door, clear of the floor inside it. Leave every surface nearly empty.",
    mustHave: ["rug", "wall art", "plant"],
  },
  shopping: { query: "oak writing desk with drawer, Scandinavian, about 120 cm wide", maxPrice: 300, forItemName: "Desk" },
  pieces: PIECES,
  removeExistingIds: [],
};

/** The lead's first answer: the plan with the desk still on the north wall. */
const FIRST_PLAN = {
  ...PLAN,
  concept: "A calm Japandi bedroom, low and pale: a double bed on the north wall with a nightstand each side and the dresser facing its foot, and a compact oak desk on the north wall beside it, clear of the window.",
  zones: PLAN.zones.map((z) =>
    z.name === "Work corner"
      ? { ...z, goal: "Build the 1.2 m desk against the north wall east of the bed, with its chair behind it, and the low bookshelf on the east wall south of the window. Keep the floor inside the door clear." }
      : z,
  ),
  pieces: SECOND_TRY,
};

/**
 * Example costs per stint (USD), so the recording shows where a run's cost appears. Illustrative only: no live run
 * was measured for them.
 */
const SAMPLE_COST = { lead: 0.06, consultant: 0.04, revise: 0.03, designer: 0.18, stylist: 0.14, shopper: 0.22, inspector: 0.09, fix: 0.07 };

/** What the canned product search "finds". Fictional listings on example.com, as in the app's demo catalog. */
const CANDIDATES: ProductCandidate[] = [
  {
    id: "sample_desk_solid",
    name: "Solid oak writing desk, 120 cm",
    retailer: "Sample catalog",
    url: "https://example.com/sample/solid-oak-writing-desk",
    price: 389,
    currency: "USD",
    dims: { w: 1.2, h: 0.75, d: 0.6 },
    dimsSource: "listed",
    dimsText: "120 x 60 x 75 cm",
    colors: [{ name: "Natural oak", hex: "#b9905f" }],
    style: ["Scandinavian"],
    materials: ["solid oak"],
    mount: "floor",
    parts: [box(0, 0.97, 0, 1, 0.06, 1), box(-0.46, 0.47, 0, 0.05, 0.94, 0.9), box(0.46, 0.47, 0, 0.05, 0.94, 0.9)],
    summary: "Solid oak top on panel legs.",
  },
  {
    id: "sample_desk_drawer",
    name: "Oak writing desk with drawer",
    retailer: "Sample catalog",
    url: "https://example.com/sample/oak-writing-desk-with-drawer",
    price: 259,
    currency: "USD",
    dims: { w: 1.2, h: 0.74, d: 0.7 },
    dimsSource: "listed",
    dimsText: "120 x 70 x 74 cm",
    colors: [{ name: "Oak veneer", hex: "#b58d5f" }],
    style: ["Scandinavian", "minimal"],
    materials: ["oak veneer", "steel"],
    mount: "floor",
    parts: [
      box(0, 0.97, 0, 1, 0.06, 1),
      box(0.28, 0.85, 0, 0.38, 0.18, 0.9, "#a47e52"),
      box(-0.46, 0.47, -0.42, 0.05, 0.94, 0.08, "#3f3f3f"),
      box(-0.46, 0.47, 0.42, 0.05, 0.94, 0.08, "#3f3f3f"),
      box(0.46, 0.47, -0.42, 0.05, 0.94, 0.08, "#3f3f3f"),
      box(0.46, 0.47, 0.42, 0.05, 0.94, 0.08, "#3f3f3f"),
    ],
    summary: "Oak veneer top with one drawer on slim steel legs; 10 cm deeper than a standard desk.",
  },
  {
    id: "sample_desk_walnut",
    name: "Walnut desk with shelf, 140 cm",
    retailer: "Sample catalog",
    url: "https://example.com/sample/walnut-desk-with-shelf",
    price: 279,
    currency: "USD",
    dims: { w: 1.4, h: 0.76, d: 0.7 },
    dimsSource: "estimated",
    colors: [{ name: "Walnut", hex: "#6b4a34" }],
    style: ["mid-century"],
    materials: ["walnut veneer"],
    mount: "floor",
    parts: [box(0, 0.97, 0, 1, 0.06, 1), box(-0.46, 0.47, 0, 0.05, 0.94, 0.9), box(0.46, 0.47, 0, 0.05, 0.94, 0.9), box(0, 0.3, -0.3, 0.86, 0.04, 0.3)],
    summary: "Wide walnut desk with a low shelf.",
  },
];

// ---------- shapes the crew places ----------

type Action = Record<string, unknown>;
const at = (x: number, z: number) => ({ kind: "at", x, z });
const wall = (side: "north" | "south" | "east" | "west", along: number) => ({ kind: "wall", wall: side, along });
const onTop = (targetId: string) => ({ kind: "onTop", targetId, level: "top" });

const BED_PARTS = [
  box(0, 0.15, 0, 1, 0.3, 1, PALETTE.oak),
  box(0, 0.45, 0.02, 0.96, 0.3, 0.94, PALETTE.linen),
  box(0, 0.5, -0.475, 1, 1, 0.05, PALETTE.oak),
  box(-0.23, 0.65, -0.33, 0.38, 0.1, 0.18, "#f4efe6"),
  box(0.23, 0.65, -0.33, 0.38, 0.1, 0.18, "#f4efe6"),
  box(0, 0.615, 0.3, 0.98, 0.03, 0.3, PALETTE.stone),
];
const NIGHTSTAND_PARTS = [
  box(0, 0.62, 0, 1, 0.76, 1),
  box(-0.42, 0.12, -0.4, 0.1, 0.24, 0.12),
  box(0.42, 0.12, -0.4, 0.1, 0.24, 0.12),
  box(-0.42, 0.12, 0.4, 0.1, 0.24, 0.12),
  box(0.42, 0.12, 0.4, 0.1, 0.24, 0.12),
];
const DRESSER_PARTS = [box(0, 0.54, 0, 1, 0.84, 1), box(0, 0.98, 0, 1, 0.04, 1, PALETTE.soot), box(-0.44, 0.06, 0, 0.08, 0.12, 0.84, PALETTE.soot), box(0.44, 0.06, 0, 0.08, 0.12, 0.84, PALETTE.soot)];
const DESK_CHAIR_PARTS = [box(0, 0.5, 0, 1, 0.09, 1), box(0, 0.78, -0.44, 0.92, 0.44, 0.12), cyl(0, 0.25, 0, 0.12, 0.42, 0.12, PALETTE.soot), cyl(0, 0.03, 0, 0.9, 0.06, 0.9, PALETTE.soot)];
const BOOKSHELF_PARTS = [
  box(-0.47, 0.5, 0, 0.06, 1, 1),
  box(0.47, 0.5, 0, 0.06, 1, 1),
  box(0, 0.015, 0, 0.9, 0.03, 1),
  box(0, 0.34, 0, 0.9, 0.025, 1),
  box(0, 0.67, 0, 0.9, 0.025, 1),
  box(0, 0.985, 0, 0.9, 0.03, 1),
];
const PLANT_PARTS: ShapePart[] = [cyl(0, 0.14, 0, 0.62, 0.28, 0.62), { kind: "sphere", center: { x: 0, y: 0.64, z: 0 }, size: { x: 1, y: 0.72, z: 1 }, color: LEAF }];
// A thin black frame, undyed paper, one stroke of ink.
const ART_PARTS = [box(0, 0.5, 0, 1, 1, 1), box(0, 0.5, 0.2, 0.92, 0.88, 0.6, PALETTE.linen), box(-0.08, 0.42, 0.3, 0.4, 0.42, 0.5, PALETTE.soot)];

const shape = (name: string, dims: { w: number; h: number; d: number }, color: string, parts: ShapePart[], placement: unknown, ref?: string): Action => ({
  type: "addShape",
  ...(ref ? { ref } : {}),
  name,
  dims,
  color,
  mount: "floor",
  parts,
  placement,
});
const move = (itemId: string, placement: unknown): Action => ({ type: "move", itemId, placement });

/**
 * A piece of the floor plan as its designer builds it: the shape at the planned center with the planned size, then
 * turned to the planned facing.
 *
 * That recipe does not land a piece that only fits against its wall once it is turned (here the desk and the
 * bookshelf, sideways on the east wall): the planner keeps an item inside the room as it stands when it is added,
 * still facing south, so it is pushed in from the wall before the turn, and a move written after the turn in the
 * same call runs before it (executeActions' runOrder). Such a piece is put against its wall instead, which sets it
 * flush and turns it to face the room: for a piece planned flush to that wall, the same center and facing.
 */
function build(p: PlanPiece, color: string, look: { parts: ShapePart[] } | { preset: string }): Action[] {
  const ref = p.name.toLowerCase().replace(/[^a-z]+/g, "-");
  const shapeOf = { type: "addShape", ref, name: p.name, dims: { w: p.w, h: p.h, d: p.d }, color, mount: "floor", ...look };
  const fitsUnturned = Math.abs(p.x) + p.w / 2 <= ROOM.width / 2 + 1e-9 && Math.abs(p.z) + p.d / 2 <= ROOM.depth / 2 + 1e-9;
  if (fitsUnturned) return [{ ...shapeOf, placement: at(p.x, p.z) }, ...(p.rotationDeg !== 0 ? [{ type: "rotate", itemId: ref, degrees: p.rotationDeg, relative: false }] : [])];
  must(p.rotationDeg === -90 && Math.abs(p.x + p.d / 2 - ROOM.width / 2) < 0.011, `${p.name} to be planned with its back flat on the east wall`);
  return [{ ...shapeOf, placement: wall("east", (p.z + ROOM.depth / 2) / ROOM.depth) }];
}

// ---------- reading what the tools answer ----------

interface SceneItem {
  id: string;
  name: string;
  owner: string;
  product?: unknown;
}
interface Applied {
  results: Array<{ status: string; label: string; note?: string }>;
  skipped: Array<{ type: string; reason: string }>;
  created: Array<{ id: string; name: string; x: number; z: number }>;
  rejected?: string;
  inbox: Array<{ from: string; text: string }>;
}
interface Tried {
  ok: boolean;
  problems: string[];
  floorCoveredPct: number;
  /** What the placement rules notice about the draft: advice, not a reason to turn it down. */
  advice: string[];
}
interface Checked {
  findings: Array<{ id: string; kind: string; message: string; owner: { id: string; name: string } | null; yours?: boolean; items: Array<{ id: string; name: string }> }>;
  inbox?: Array<{ from: string; text: string }>;
}

const parse = <T>(text: string): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`a tool did not answer with JSON: ${text.slice(0, 200)}`);
  }
};
function must<T>(value: T | undefined | null | false, what: string): T {
  if (!value) throw new Error(`the sample script expected ${what}`);
  return value;
}

/** One recording of the sample run: its events and the last scene. */
async function record(): Promise<CrewTrace> {
  seedRandom(20261212);
  const clock = new VirtualClock();
  const events: CrewEvent[] = [];
  const stamp = eventStamper(() => clock.now);

  /** Wait until `secs` seconds into the run (the pauses are what gives the recording its rhythm). */
  const until = (call: ScriptCall, secs: number) => call.wait(Math.max(0, secs * 1000 - clock.now));
  const apply = async (call: ScriptCall, actions: Action[]) => parse<Applied>(await call("apply_actions", { actions }));
  const items = async (call: ScriptCall) => parse<{ scene: { items: SceneItem[] } }>(await call("get_scene")).scene.items;
  /** Every item with where it stands, as get_scene's own JSON has it. */
  const sceneOf = async (call: ScriptCall) => parse<{ scene: { items: Array<{ name: string; position: { x: number; z: number } }> } }>(await call("get_scene")).scene.items.map((it) => ({ name: it.name, x: it.position.x, z: it.position.z }));
  const idOf = (list: Array<{ id: string; name: string }>, name: string | RegExp) =>
    must(list.find((it) => (typeof name === "string" ? it.name === name : name.test(it.name))), `an item called ${name}`).id;

  /** How many times each lane has been started: its first stint is its task, a later one is a call back. */
  const stints = new Map<string, number>();
  /** Seconds into the run right now: a part that starts when another ends times itself from here. */
  const nowSecs = () => clock.now / 1000;
  /** Every piece of a batch stands where the floor plan has it (to the centimeter). */
  const mustBeAsPlanned = (created: Applied["created"], names: string[]) => {
    must(created.length === names.length, `${names.join(", ")} to be placed`);
    for (const name of names) {
      const p = planned(name);
      const made = must(created.find((c) => c.name === name), `${name} to be placed`);
      must(Math.abs(made.x - p.x) < 0.011 && Math.abs(made.z - p.z) < 0.011, `${name} at x ${p.x}, z ${p.z} as planned (it is at x ${made.x}, z ${made.z})`);
    }
  };

  const zones = PLAN.zones.map(({ name, x1, z1, x2, z2 }) => ({ name, x1, z1, x2, z2 }));

  // Lead: a first floor plan the checks turn down, a second one that is clean, then the plan as its answer. The
  // consultant then asks for one change, and the lead comes back to redraw the plan (its second stint).
  const lead: AgentScript = async (spec, hooks, call) => {
    must(spec.schema && spec.tools.some((t) => t.name === "try_layout"), "the lead only to plan: nothing in this story sends the layout back to it");
    if ((stints.get("lead") ?? 0) > 1) return revisePlan(spec, hooks, call);
    must(spec.prompt.includes(`The client picked a style: ${STYLE.label}`), "the lead to be told the client's style");
    await until(call, 1.8);
    hooks.onText?.("Japandi: low, pale, little on show. The bed goes on the north wall and the desk beside it on the same wall, clear of the window. First try: the dresser on the west wall, beside the bed.");
    await until(call, 3.4);
    const first = parse<Tried>(await call("try_layout", { zones, pieces: FIRST_TRY }));
    must(!first.ok && first.problems.some((p) => p.includes("Dresser")), `the first floor plan to be turned down over the dresser (${first.problems.join("; ") || "no problems"})`);
    await until(call, 5.2);
    hooks.onText?.("The dresser does not work there: its drawers open into the bed, and it shuts the west nightstand in. It goes on the south wall instead, facing the foot of the bed.");
    await until(call, 6.8);
    const second = parse<Tried>(await call("try_layout", { zones, pieces: SECOND_TRY }));
    must(second.ok && second.problems.length === 0, `the second floor plan to be clean (${second.problems.join("; ")})`);
    must(second.floorCoveredPct < PLAN_COVERAGE * 100, `the floor plan to leave open floor (${second.floorCoveredPct}% covered)`);
    // The code has nothing against it; the placement rules notice one thing, which is the consultant's to weigh.
    must(second.advice.join("; ") === DESK_NOTE, `the second floor plan to draw one placement note, the desk's (${second.advice.join("; ") || "none"})`);
    await until(call, 8.2);
    return { structured: FIRST_PLAN };
  };

  // The lead's second pass: the one change the consultant asked for, tried, and the plan again.
  const revisePlan: AgentScript = async (spec, hooks, call) => {
    const asked = CONSULT.changes[0];
    must(spec.prompt.includes("This is your second pass") && spec.prompt.includes(`1. ${asked.piece}: ${asked.change} (${asked.principle})`), "the lead's second pass to be given the consultant's change");
    const t0 = nowSecs();
    await until(call, t0 + 1.4);
    hooks.onText?.("True: on the north wall whoever works there has the door behind them. The desk turns onto the east wall under the window, its chair on the room side: daylight from the front, the door at the sitter's side.");
    await until(call, t0 + 3.0);
    const third = parse<Tried>(await call("try_layout", { zones, pieces: PIECES }));
    must(third.ok && third.problems.length === 0, `the redrawn floor plan to be clean (${third.problems.join("; ")})`);
    must(third.advice.length === 0, `the redrawn floor plan to draw no placement note (${third.advice.join("; ")})`);
    must(third.floorCoveredPct < PLAN_COVERAGE * 100, `the redrawn floor plan to leave open floor (${third.floorCoveredPct}% covered)`);
    await until(call, t0 + 4.4);
    return { structured: PLAN, costUsd: SAMPLE_COST.revise };
  };

  // Placement consultant: reads the lead's first answer, with what the placement rules noticed about it, and
  // asks for the one change that answers it. It has no tools: its answer is its whole part.
  const consultant: AgentScript = async (spec, _hooks, call) => {
    must(spec.tools.length === 0, "the consultant to have no tools");
    must(spec.prompt.includes(`- ${DESK_NOTE}`) && !spec.prompt.includes("- Bed "), "the consultant to be told one thing about the plan: the desk has its back to the door");
    await until(call, nowSecs() + 4.2);
    return { structured: CONSULT };
  };

  // Sleep zone: the bed and both nightstands where the plan has them, then the dresser. A piece built under its
  // planned name stands on its planned place wherever the designer put it, so the mistake of this story comes
  // after: the designer slides the dresser to the middle of the south wall "to center it", 45 cm east of its
  // place, and finishes without checking. The inspection finds it and calls the designer back.
  const sleepZone: AgentScript = async (_spec, hooks, call) => {
    if ((stints.get("designer-1") ?? 0) > 1) return fixDresser(hooks, call);
    const t0 = nowSecs();
    await until(call, t0 + 1.6);
    hooks.onText?.("Bed on the north wall where the plan has it, with a nightstand flush at each side of the head.");
    await until(call, t0 + 3.4);
    const first = await apply(call, [
      ...build(planned("Bed"), PALETTE.linen, { parts: BED_PARTS }),
      ...build(planned("West nightstand"), PALETTE.oak, { parts: NIGHTSTAND_PARTS }),
      ...build(planned("East nightstand"), PALETTE.oak, { parts: NIGHTSTAND_PARTS }),
    ]);
    must(!first.rejected, "the bed and both nightstands not to be rolled back");
    mustBeAsPlanned(first.created, ["Bed", "West nightstand", "East nightstand"]);
    await until(call, t0 + 5.2);
    hooks.onText?.("The dresser goes on the south wall, facing the foot of the bed.");
    await until(call, t0 + 6.8);
    const dresser = planned("Dresser");
    const second = await apply(call, build(dresser, PALETTE.oak, { parts: DRESSER_PARTS }));
    mustBeAsPlanned(second.created, ["Dresser"]);
    await until(call, t0 + 8.0);
    hooks.onText?.("Centered on the south wall it looks tidier.");
    await until(call, t0 + 8.9);
    // "along 0.5" is the middle of the south wall, x 0: the plan has the dresser at x -0.45.
    const third = await apply(call, [move(idOf(second.created, dresser.name), wall("south", 0.5))]);
    must(third.results[0]?.status === "ok", "the dresser to move along the south wall");
    const moved = must((await sceneOf(call)).find((it) => it.name === dresser.name), "the dresser to be in the room");
    must(Math.abs(Math.hypot(moved.x - dresser.x, moved.z - dresser.z) - 0.45) < 0.02, `the dresser to stand 45 cm off its place (it is at x ${moved.x}, z ${moved.z})`);
    await until(call, t0 + 10.8);
    return { text: "Bed with a nightstand each side on the north wall, and the dresser on the south wall facing its foot." };
  };

  const fixDresser = async (hooks: Parameters<AgentScript>[1], call: ScriptCall) => {
    const t0 = nowSecs();
    const dresser = planned("Dresser");
    await until(call, t0 + 1.6);
    hooks.onText?.("I slid the dresser to the middle of the south wall. The plan has it 45 cm further west, in line with the bed.");
    await until(call, t0 + 3.4);
    const id = idOf(await items(call), dresser.name);
    await until(call, t0 + 5.9);
    const moved = await apply(call, [move(id, at(dresser.x, dresser.z))]);
    must(moved.results[0]?.status === "ok", "the dresser to move to its place");
    await until(call, t0 + 8.2);
    must(parse<Checked>(await call("check_layout")).findings.length === 0, "the dresser fix to check out clean");
    await until(call, t0 + 9.4);
    return { text: "Moved the dresser 45 cm west to its place on the floor plan, in line with the foot of the bed.", costUsd: SAMPLE_COST.fix };
  };

  // Work corner: the desk and its chair, then the bookshelf, each at its planned center; a laptop on the desk; and
  // a check of its own that comes back clean.
  const workCorner: AgentScript = async (_spec, hooks, call) => {
    must((stints.get("designer-2") ?? 0) === 1, "the work corner not to be called back");
    const t0 = nowSecs();
    await until(call, t0 + 2.4);
    hooks.onText?.("Desk under the east window so the light comes from the front, with its chair on the room side.");
    await until(call, t0 + 4.6);
    // The desk preset's own silhouette. (Named exactly as the plan has it: the shopper's product takes its place.)
    const first = await apply(call, [...build(planned("Desk"), PALETTE.oak, { preset: "desk" }), ...build(planned("Desk chair"), PALETTE.linen, { parts: DESK_CHAIR_PARTS })]);
    must(!first.rejected, "the desk and its chair not to be rolled back");
    mustBeAsPlanned(first.created, ["Desk", "Desk chair"]);
    const deskId = idOf(first.created, "Desk");
    await until(call, t0 + 6.0);
    hooks.onText?.("The bookshelf goes further along the east wall, low enough that the desk stays in view from the door.");
    await until(call, t0 + 7.4);
    // (Low on purpose: at 1.8 m it would stand between the default camera and the desk, the one real product.)
    const second = await apply(call, build(planned("Bookshelf"), PALETTE.oak, { parts: BOOKSHELF_PARTS }));
    mustBeAsPlanned(second.created, ["Bookshelf"]);
    await until(call, t0 + 11.0);
    const third = await apply(call, [shape("Laptop", { w: 0.33, h: 0.02, d: 0.23 }, PALETTE.stone, [box(0, 0.5, 0, 1, 1, 1)], onTop(deskId))]);
    must(third.created.length === 1, "the laptop to be put on the desk");
    await until(call, t0 + 15.0);
    must(parse<Checked>(await call("check_layout")).findings.length === 0, "the work corner to check out clean");
    await until(call, t0 + 18.6);
    return { text: "Desk under the window with its chair, and the bookshelf further along the wall, all where the floor plan has them." };
  };

  // Shopper: one slow search, then the product goes where the planned desk stands.
  const shopper: AgentScript = async (_spec, hooks, call) => {
    const t0 = nowSecs();
    await until(call, t0 + 1.4);
    hooks.onText?.("Looking for an oak writing desk under $300, about 120 cm wide.");
    await until(call, t0 + 3.0);
    const found = parse<{ candidates: Array<{ index: number; name: string; withinCap?: boolean; dims: { w: number; d: number } }> }>(
      await call("search_products", { query: PLAN.shopping.query, maxPrice: PLAN.shopping.maxPrice }),
    );
    // Inside the cap, then the smaller footprint.
    const pick = must([...found.candidates].filter((c) => c.withinCap).sort((a, b) => a.dims.w * a.dims.d - b.dims.w * b.dims.d)[0], "a desk inside the price cap");
    await until(call, nowSecs() + 1.1);
    hooks.onText?.("The solid oak desk is over the cap. Of the two that fit the budget, the oak one with a drawer is the smaller: as wide as the planned desk and 10 cm deeper, which the gap to the chair allows.");
    await until(call, nowSecs() + 1.2);
    await call("get_scene");
    await until(call, nowSecs() + 1.5);
    const placed = parse<{ placed: boolean; reason?: string }>(await call("place_product", { index: pick.index }));
    must(placed.placed, `the product to be placed (${placed.reason ?? "no reason given"})`);
    await until(call, nowSecs() + 1.3);
    return { text: "Placed the oak writing desk with drawer ($259) where the planned desk stood: inside the $300 cap, same width, 10 cm deeper." };
  };

  // Stylist: small things only. Rug, art and a plant, then the lamps. (The walls and the floor are the style's:
  // the lead painted them before anyone built.)
  const stylist: AgentScript = async (_spec, hooks, call) => {
    const t0 = nowSecs();
    await until(call, t0 + 1.8);
    hooks.onText?.("The furniture stays where the plan has it, and the surfaces stay nearly empty. A flat stone-grey rug under the foot of the bed, one ink print in a thin black frame over the headboard and a single plant in the corner by the door. Then light: a lamp on each nightstand and on the desk.");
    await until(call, t0 + 3.9);
    const bed = planned("Bed");
    const first = await apply(call, [
      shape("Rug", { w: 2.4, h: 0.02, d: 1.4 }, PALETTE.stone, [box(0, 0.5, 0, 1, 1, 1)], at(bed.x, -0.05)),
      { type: "addShape", ref: "art", preset: "frame", name: "Wall art", dims: { w: 0.9, h: 0.6, d: 0.04 }, color: PALETTE.soot, mount: "wall", parts: ART_PARTS, placement: wall("north", (bed.x + ROOM.width / 2) / ROOM.width) },
      { type: "setHeight", itemId: "art", bottom: 1.15 },
      shape("Plant", { w: 0.4, h: 1.1, d: 0.4 }, PALETTE.stone, PLANT_PARTS, at(1.87, 1.55)),
    ]);
    must(first.created.length === 3, "the rug, the art and the plant to be placed");
    await until(call, t0 + 8.2);
    const list = await items(call);
    const nightstands = list.filter((it) => /nightstand$/i.test(it.name)).map((it) => it.id);
    must(nightstands.length === 2, "two nightstands");
    // By now the shopper's product stands where the planned desk stood.
    const desk = must(list.find((it) => it.product), "the product desk to be in before the lamps").id;
    await until(call, t0 + 10.4);
    const lamp = (name: string, target: string, ref: string, color = PALETTE.linen): Action => ({ type: "addShape", ref, preset: "tablelamp", name, color, placement: onTop(target) });
    const warm = (itemId: string): Action => ({ type: "setLight", itemId, on: "on", intensity: 0.55, color: "#ffd8a8" });
    const second = await apply(call, [lamp("Bedside lamp", nightstands[0], "l1"), lamp("Bedside lamp", nightstands[1], "l2"), lamp("Desk lamp", desk, "l3", PALETTE.soot), warm("l1"), warm("l2")]);
    must(second.created.length === 3, "three lamps");
    await until(call, t0 + 12.8);
    must(parse<Checked>(await call("check_layout")).findings.length === 0, "the stylist's own items to check out clean");
    await until(call, t0 + 14.0);
    return { text: "A stone-grey rug under the foot of the bed, an ink print over the headboard, three lamps and one plant by the door." };
  };

  const inspector: AgentScript = async (_spec, _hooks, call) => {
    const t0 = nowSecs();
    await until(call, t0 + 1.9);
    const checks = parse<Checked>(await call("run_checks"));
    await until(call, t0 + 4.3);
    await call("get_scene");
    await until(call, t0 + 6.8);
    if (!checks.findings.length) {
      return { structured: { verdict: "pass", assignments: [], notes: "Everything checks out: the room is built to the floor plan, nothing overlaps, the door and the window are clear, and every piece can be reached and used." } };
    }
    must((stints.get("inspector") ?? 0) === 1, "only the first inspection to find something");
    const f = must(checks.findings.length === 1 && checks.findings[0], `exactly one finding in the first inspection (${checks.findings.map((x) => x.message).join("; ")})`);
    must(f.kind === "off-plan" && f.owner?.id === "designer-1" && f.items[0]?.name === "Dresser", "the finding to be the sleep zone's dresser off the floor plan");
    const dresser = planned("Dresser");
    return {
      structured: {
        verdict: "fix",
        assignments: [
          {
            agentId: f.owner!.id,
            instruction: `The Dresser stands in the middle of the south wall, 45 cm east of its place on the floor plan. Move it to x ${dresser.x}, z ${dresser.z}, so it lines up with the foot of the bed again.`,
            findingIds: [f.id],
          },
        ],
        notes: "The layout works: the walkways are clear, the door opens freely and every piece can be used. One thing goes back: the dresser stands 45 cm off its place on the floor plan.",
      },
    };
  };

  /** A lane's time is the clock time it took, the slow product search inside a tool call included; its cost is an example figure. */
  const timed =
    (part: AgentScript, costUsd: number): AgentScript =>
    async (spec, hooks, call) => {
      stints.set(spec.agentId, (stints.get(spec.agentId) ?? 0) + 1);
      const t0 = clock.now;
      const out = await part(spec, hooks, call);
      return { costUsd, ...out, secs: (clock.now - t0) / 1000 };
    };
  const script: CrewScript = {
    lead: timed(lead, SAMPLE_COST.lead),
    consultant: timed(consultant, SAMPLE_COST.consultant),
    "designer-1": timed(sleepZone, SAMPLE_COST.designer),
    "designer-2": timed(workCorner, SAMPLE_COST.designer),
    shopper: timed(shopper, SAMPLE_COST.shopper),
    stylist: timed(stylist, SAMPLE_COST.stylist),
    inspector: timed(inspector, SAMPLE_COST.inspector),
  };
  const runner = createScriptedRunner(script, { costUsd: 0, sleep: (ms) => clock.sleep(ms) });
  const searchProducts = async () => {
    await clock.sleep(18_200);
    return { candidates: CANDIDATES, mock: true, notes: "Sample listings recorded with this replay (links go to example.com)." };
  };

  await runCrew(REQUEST, "sample", { runner, searchProducts, now: () => clock.now }, (e) => events.push(stamp(e)), new AbortController().signal);
  return makeTrace({ id: "sample", req: REQUEST, events, source: "scripted", recordedAt: RECORDED_AT });
}

// ---------- checks on the recording ----------

function verify(trace: CrewTrace): string[] {
  const { events } = trace;
  const problems: string[] = [];
  const expect = (ok: unknown, what: string) => {
    if (!ok) problems.push(what);
  };
  events.forEach((e, i) => {
    expect(e.seq === i + 1, `seq ${e.seq} at position ${i + 1}`);
    expect(i === 0 || e.t >= events[i - 1].t, `t goes back at seq ${e.seq}`);
  });
  const of = <T extends CrewEvent["type"]>(type: T) => events.filter((e): e is Extract<CrewEvent, { type: T }> => e.type === type);
  const finished = of("run.finished");
  const last = events[events.length - 1];
  expect(finished.length === 1 && last?.type === "run.finished", "exactly one run.finished, as the last event");
  expect(finished[0]?.status === "done", `run status ${finished[0]?.status}`);
  expect(finished[0]?.findingsOpen === 0, `${finished[0]?.findingsOpen} findings open at the end`);
  expect(last && last.t >= 45_000 && last.t <= 80_000, `the run takes ${last ? last.t / 1000 : "?"} s (wanted 45 to 80)`);
  expect(of("error").length === 0, "an error event");

  // The lead: a floor plan the checks turn down, one that is clean, and after the consultant's change a third.
  const drafts = of("plan.draft");
  expect(drafts.length === 3 && drafts.every((d, i) => d.agentId === "lead" && d.attempt === i + 1), `${drafts.length} floor plans tried (wanted 3, by the lead, numbered 1 to 3)`);
  expect(drafts[0]?.problems.some((p) => p.includes("Dresser")), "the first floor plan to be turned down over the dresser");
  expect(drafts[1]?.problems.length === 0, "the second floor plan to be clean");
  expect(drafts[2]?.problems.length === 0, "the third floor plan to be clean");
  expect(drafts.every((d) => d.pieces.length === PIECES.length && d.zones.length === PLAN.zones.length), "every tried floor plan to hold all the pieces and both zones");
  const plans = of("plan");
  expect(plans.length === 1, `${plans.length} plan events (wanted 1: the plan is sent once, after the consultant and the lead's second pass)`);
  const pieces = plans[0]?.plan.pieces ?? [];
  expect(pieces.length === PIECES.length && PIECES.every((p) => pieces.some((q) => q.name === p.name && q.x === p.x && q.z === p.z && q.rotationDeg === p.rotationDeg)), "the plan to hold every piece of the floor plan where the lead drew it");
  expect(pieces.filter((p) => p.existingId).map((p) => p.existingId).join() === READING_CHAIR.id, "the reading chair to be on the plan as the item it is");
  expect(JSON.stringify(drafts[2]?.pieces) === JSON.stringify(pieces), "the plan's pieces to be the ones of the third try, the redrawn one");
  expect(plans[0]?.plan.shopping?.forItemName === "Desk", "the product to be for the planned desk");

  // The consultant: one change, true of the plan it read. What the placement rules say about each clean try is
  // worked out here again, from the recording alone.
  const noticed = (d: (typeof drafts)[number] | undefined) => (d ? placementNotes(draftScene(trace.start, d.pieces, [])) : []);
  expect(noticed(drafts[1]).map((n) => n.message).join("; ") === DESK_NOTE, `the lead's first answer to draw one placement note, the desk's back to the door (${noticed(drafts[1]).map((n) => n.message).join("; ") || "none"})`);
  expect(noticed(drafts[2]).length === 0, `the redrawn floor plan to draw no placement note (${noticed(drafts[2]).map((n) => n.message).join("; ")})`);
  const started = of("agent.started");
  const ended = of("agent.finished");
  expect(started.slice(0, 3).map((a) => `${a.agent.id}: ${a.agent.task}`).join("; ") === "lead: Plan the room; consultant: Review the plan: flow and placement; lead: Revise the floor plan", "the run to open with the lead, the consultant, and the lead again to revise");
  expect(started.filter((a) => a.agent.id === "lead").length === 2, "the lead to work twice, both times on the plan: nothing sends the layout back to it later");
  expect(started.filter((a) => a.agent.id === "consultant").length === 1, "the consultant to work once");
  expect(ended[1]?.agentId === "consultant" && ended[1].summary === "Asked the lead for 1 change", `the consultant to ask for one change (${ended[1]?.summary})`);
  expect(ended[2]?.agentId === "lead" && ended[2].summary === "Revised the floor plan: 1 placement note before, 0 now", `the lead's second pass to answer the consultant's note (${ended[2]?.summary})`);
  expect(plans[0] && ended[2] && plans[0].seq > ended[2].seq, "the plan to be sent after the lead's second pass");
  expect(of("phase").find((p) => p.phase === "build")?.t! <= 20_000, "the building to start within 20 s");

  expect(of("conflict").length === 0, `${of("conflict").length} conflicts (wanted none: everyone builds in its own zone)`);
  const notes = of("agent.note");
  expect(
    notes.length === 2 && notes[0].agentId === "consultant" && notes[0].toAgentId === "lead" && notes[0].text.startsWith("Desk (desk with its back to the door): ") && notes[1].agentId === "inspector" && notes[1].toAgentId === "designer-1",
    `${notes.length} notes (wanted the consultant's to the lead about the desk, then the inspector's to the sleep zone)`,
  );

  // The style: the lead paints the walls and the floor before anyone builds, the plan has the style's palette, and
  // every shape the crew makes is in one of its colors.
  expect(trace.brief.style === STYLE.id, `the brief to pick the ${STYLE.label} style`);
  expect(JSON.stringify(plans[0]?.plan.palette) === JSON.stringify(STYLE.palette), "the plan's palette to be the style's");
  const firstScene = of("scene")[0];
  expect(firstScene?.agentId === "lead" && firstScene.scene.room.wallColor === STYLE.wallColor && firstScene.scene.room.floorColor === STYLE.floorColor, "the first change to the room to be the lead painting it in the style's colors");
  expect(firstScene && plans[0] && firstScene.seq > plans[0].seq && firstScene.t <= (of("phase").find((p) => p.phase === "build")?.t ?? -1), "the room to be painted after the plan and before the building");
  const lastRoom = of("scene").at(-1)?.scene;
  expect(lastRoom?.room.wallColor === STYLE.wallColor && lastRoom.room.floorColor === STYLE.floorColor, "the room to keep the style's walls and floor to the end");
  const hexes = new Set(STYLE.palette.map((c) => c.hex));
  const offPalette = (lastRoom?.items ?? []).filter((it) => it.origin !== "existing" && !it.product && !hexes.has(it.color));
  expect(offPalette.length === 0, `every shape the crew made to be in a color of the style's palette (not: ${offPalette.map((it) => `${it.name} ${it.color}`).join(", ")})`);

  // The inspection: one piece off the floor plan, fixed by its designer, then all clear.
  const checks = of("check");
  expect(checks.length === 3, `${checks.length} check events (wanted 3)`);
  // (Matched on what the finding is about, not on its sentence: the wording of the checks may change.)
  const found = checks[0]?.findings ?? [];
  const dresser = planned("Dresser");
  const offBy = (it: PlacedItem) => Math.hypot(it.position.x - dresser.x, it.position.z - dresser.z);
  const dressers = of("scene").flatMap((s) => (s.t <= (checks[0]?.t ?? 0) ? s.scene.items.filter((it) => it.name === dresser.name) : []));
  const built = dressers.at(-1);
  expect(dressers[0] && offBy(dressers[0]) < 0.011, "the dresser to be built on its place");
  expect(built && Math.abs(offBy(built) - 0.45) < 0.02, "the dresser to stand 45 cm off its place when the inspection starts");
  expect(
    found.length === 1 && found[0].kind === "off-plan" && found[0].ownerAgentId === "designer-1" && found[0].id.endsWith(":place") && found[0].itemIds.join() === built?.id,
    "the first inspection to find the dresser off the floor plan, as the sleep zone's to fix, and nothing else",
  );
  expect(checks.slice(1).every((c) => c.findings.length === 0), "no findings after the fix");
  const passed = checks[checks.length - 1]?.passed ?? [];
  for (const name of ["Built to the floor plan", ...Object.values(LAYOUT_CHECK_NAMES), CHECK_NAMES.overlap, CHECK_NAMES["door-blocked"], CHECK_NAMES["missing-item"], CHECK_NAMES.budget]) {
    expect(passed.includes(name), `the last check to pass "${name}"`);
  }
  const fixes = of("agent.started").filter((a) => a.agent.task.startsWith("Fix "));
  expect(fixes.length === 1 && fixes[0].agent.id === "designer-1", "exactly one fix stint, the sleep zone's");
  expect(of("agent.finished").every((a) => a.status === "done"), "every lane to end as done");
  const lanes = new Set(of("agent.started").map((a) => a.agent.id));
  expect([...lanes].join() === "lead,consultant,designer-1,designer-2,shopper,stylist,inspector", `the lanes to be the lead, the consultant, two designers, the shopper, the stylist and the inspector (${[...lanes].join()})`);

  // Designers really work at the same time: their scene changes alternate.
  const scenes = of("scene");
  const builders = scenes.map((s) => s.agentId).filter((id) => id === "designer-1" || id === "designer-2");
  expect(builders.some((id, i) => i > 1 && id === "designer-1" && builders[i - 1] === "designer-2" && builders.slice(0, i - 1).includes("designer-1")), "the designers' changes to interleave");
  // The e2e takes its "crew at work" picture once seven items have been added and then looks at the work corner's
  // lane while it is still working: that lane has to go on for a good while after the seventh item.
  const seventh = scenes.find((s) => s.scene.items.length >= trace.start.items.length + 7);
  const workCornerEnds = of("agent.finished").find((a) => a.agentId === "designer-2");
  expect(seventh && workCornerEnds && workCornerEnds.t - seventh.t >= 10_000, "the work corner to keep working for 10 s after the seventh item is in");

  // The finished room: every piece of the floor plan stands on its place (the real desk, deeper than the planned
  // one, within the 5 cm that keeps its back on the wall), and what was added besides is small.
  const end = scenes[scenes.length - 1]?.scene ?? trace.start;
  const products = end.items.filter((it) => it.product);
  expect(products.length === 1 && !end.items.some((it) => it.name === "Desk"), "one real product, standing in for the planned desk");
  for (const p of PIECES) {
    const it = p.name === "Desk" ? products[0] : end.items.find((x) => x.name === p.name);
    const off = it ? Math.hypot(it.position.x - p.x, it.position.z - p.z) : Infinity;
    expect(off <= (it?.product ? 0.051 : 0.011), `${p.name} to stand on its place on the floor plan (it is ${off.toFixed(2)} m off)`);
    expect(it && Math.abs(Math.round((it.rotationY * 180) / Math.PI) - p.rotationDeg) % 360 === 0, `${p.name} to face the way the floor plan has it`);
  }
  const extras = end.items.filter((it) => it.mount === "floor" && !it.supportId && it.dims.h >= 0.05 && it !== products[0] && !PIECES.some((p) => p.name === it.name));
  expect(extras.map((it) => it.name).join() === "Plant", `only a plant on the floor besides the floor plan (found: ${extras.map((it) => it.name).join(", ") || "nothing"})`);
  return problems;
}

/** The last scene as a table and a small top-down map, to judge the layout by eye. */
function describeScene(trace: CrewTrace): string {
  const scene = [...trace.events].reverse().find((e): e is Extract<CrewEvent, { type: "scene" }> => e.type === "scene")?.scene ?? trace.start;
  const lines = scene.items.map((it) => {
    const deg = Math.round((it.rotationY * 180) / Math.PI);
    const at = `${it.position.x.toFixed(2)}, ${it.position.z.toFixed(2)}, y ${it.position.y.toFixed(2)}`;
    return `  ${it.name.padEnd(30)} ${`${it.dims.w} × ${it.dims.h} × ${it.dims.d}`.padEnd(20)} at ${at.padEnd(24)} ${String(deg).padStart(4)}°  ${it.mount}${it.supportId ? " (on something)" : ""}${it.product ? " (product)" : ""}`;
  });
  const cell = 0.1;
  const cols = Math.round(scene.room.width / cell);
  const rows = Math.round(scene.room.depth / cell);
  const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => "."));
  scene.items
    .filter((it) => it.mount === "floor" && !it.supportId)
    .forEach((it, i) => {
      const mark = it.dims.h < 0.05 ? ":" : String.fromCharCode(65 + i);
      const c = Math.cos(it.rotationY);
      const s = Math.sin(it.rotationY);
      for (let r = 0; r < rows; r++) {
        for (let k = 0; k < cols; k++) {
          const dx = -scene.room.width / 2 + (k + 0.5) * cell - it.position.x;
          const dz = -scene.room.depth / 2 + (r + 0.5) * cell - it.position.z;
          const lx = dx * c - dz * s;
          const lz = dx * s + dz * c;
          if (Math.abs(lx) <= it.dims.w / 2 && Math.abs(lz) <= it.dims.d / 2 && (mark !== ":" || grid[r][k] === ".")) grid[r][k] = mark;
        }
      }
    });
  const legend = scene.items.filter((it) => it.mount === "floor" && !it.supportId).map((it, i) => `${it.dims.h < 0.05 ? ":" : String.fromCharCode(65 + i)} ${it.name}`);
  return [`Final room (${scene.room.width} × ${scene.room.depth} m, walls ${scene.room.wallColor}), north at the top:`, ...lines, "", ...grid.map((row) => `  ${row.join("")}`), `  ${legend.join(", ")}`].join("\n");
}

/** One event per line: still plain JSON, and a diff of a re-recording stays readable. */
function serialize(trace: CrewTrace): string {
  const { events, ...head } = trace;
  return `${JSON.stringify(head).slice(0, -1)},"events":[\n${events.map((e) => JSON.stringify(e)).join(",\n")}\n]}\n`;
}

async function main(): Promise<void> {
  const realRandom = Math.random;
  const first = serialize(await record());
  const second = serialize(await record());
  Math.random = realRandom;
  const trace = JSON.parse(first) as CrewTrace;
  const problems = verify(trace);
  if (first !== second) problems.push("two recordings differ: the sample is not deterministic");
  console.log(describeScene(trace));
  const end = trace.events[trace.events.length - 1];
  console.log(`\n${trace.events.length} events over ${(end.t / 1000).toFixed(1)} s; ${Buffer.byteLength(first)} bytes.`);
  if (end.type === "run.finished") console.log(`Summary: ${end.summary}`);
  if (problems.length) {
    console.error(`\nNot written: the recording is not the story it should be:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    if (process.argv.includes("--events")) for (const e of trace.events) console.error(JSON.stringify(e.type === "scene" ? { ...e, scene: "…" } : e));
    process.exit(1);
  }
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, first);
  console.log(`Wrote ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
