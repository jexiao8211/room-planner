// Design crew: the code checks the inspector runs on a layout (see CREW-SPEC.md). Pure functions on the room and
// its items, no AI. They are tuned to stay quiet on ordinary good layouts (a chair pushed up to a desk, a lamp on
// a nightstand, a rug under the bed): a finding sends an agent back to work, so a false one costs a fix round.
import type { Opening, PlacedItem, Room, WallSide } from "../../src/shared/types";
import type { CrewFinding, CrewFindingKind, CrewPlan, CrewScene, CrewTask, CrewZone } from "../../src/shared/crewTypes";
import { footprintHalfExtents, pointInFootprint } from "../../src/lib/geometry";

export interface CheckContext {
  /** The run's plan: its tasks' `mustHave` lists are checked, and its zones say who can fix a "user" item. */
  plan?: CrewPlan;
  /** The brief's budget for real products, when the user gave one. */
  budgetUsd?: number;
  /** The agent id that owns an item, or "user" (Workspace.ownerOf). Without it findings have no owner. */
  ownerOf?: (itemId: string) => string;
  /** True for an item the crew may not take out (the client keeps it): a room it already fills is not the crew's crowding. */
  kept?: (itemId: string) => boolean;
  /** The agent id that works on a task (for missing items, and for "user" items standing in a designer's zone). */
  taskOwner?: (task: CrewTask) => string | undefined;
  /**
   * Another name an item answers to: the placeholder a real product replaced ("Desk" for "MICKE, white, 105x50"),
   * so the product still counts as the task's desk.
   */
  aliasOf?: (itemId: string) => string | undefined;
}

export interface CheckResult {
  findings: CrewFinding[];
  /** Names of the checks that ran and found nothing ("No overlaps", "Doors clear", ...). */
  passed: string[];
}

/** What `passed` calls each check. */
export const CHECK_NAMES: Record<"overlap" | "door-blocked" | "window-blocked" | "unreachable" | "out-of-room" | "missing-item" | "budget", string> = {
  overlap: "No overlaps",
  "door-blocked": "Doors clear",
  "window-blocked": "Windows clear",
  unreachable: "Everything reachable",
  "out-of-room": "Everything inside the room",
  "missing-item": "Nothing missing",
  budget: "Within budget",
};

/** Two footprints may share this much (m) before it is an overlap: a chair pushed up to a desk touches it. */
export const OVERLAP_SLACK = 0.03;
/** Floor items lower than this (m) are floor coverings (rugs, mats): nothing collides with them (as in the chat). */
export const FLAT_COVERING = 0.05;
/** Floor kept clear in front of a door (m into the room, over the door's width). */
export const DOOR_CLEARANCE = 0.9;
/** How close to a window (m) a tall item counts as standing in front of it, and how far above the sill is tall. */
export const WINDOW_REACH = 0.3;
/** Flood fill: cell size, half of the 0.6 m path a person needs, and how far a person reaches (all m). */
const CELL = 0.1;
const HALF_PATH = 0.3;
const ARM_REACH = 0.6;
/**
 * How much obstacles grow. A cell short of half a path: grown by the full half, a gap of exactly 0.6 m (which the
 * designers are told is enough) would keep a free cell only when it happened to line up with the grid. This way a
 * 0.6 m gap always has one, at the price of sometimes letting a gap between 0.4 and 0.6 m through.
 */
const OBSTACLE_GROW = HALF_PATH - CELL;
/** A footprint may stick this far (m) out of the room before it is a finding. */
const ROOM_SLACK = 0.02;
/** How far into a door's or window's strip of floor (m) an item must reach to count as being in it. */
const STRIP_SLACK = 0.02;

export type Footprint = Pick<PlacedItem, "position" | "dims" | "rotationY">;

const cm = (m: number) => `${Math.max(1, Math.round(m * 100))} cm`;
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

// ---------- geometry ----------

/** The four corners of a footprint on the floor (the item's w × d rectangle, turned by its rotation). */
export function corners(f: Footprint): Array<{ x: number; z: number }> {
  const c = Math.cos(f.rotationY);
  const s = Math.sin(f.rotationY);
  const hw = f.dims.w / 2;
  const hd = f.dims.d / 2;
  return [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ].map(([lx, lz]) => ({ x: f.position.x + lx * c + lz * s, z: f.position.z - lx * s + lz * c }));
}

/**
 * How deep two footprints reach into each other (m): the shortest push that separates them, 0 or less when they
 * don't overlap. For rectangles square to the room this is the smaller of the x and z overlaps, so "more than
 * 3 cm" means more than 3 cm in both axes. Turned items are tested as the rectangles they are (separating axes),
 * not by their bounding boxes: an armchair set diagonally in a corner doesn't "overlap" the bed beside it.
 */
export function penetration(a: Footprint, b: Footprint): number {
  const ca = corners(a);
  const cb = corners(b);
  let least = Infinity;
  for (const f of [a, b]) {
    const c = Math.cos(f.rotationY);
    const s = Math.sin(f.rotationY);
    for (const axis of [
      { x: c, z: -s },
      { x: s, z: c },
    ]) {
      const pa = ca.map((p) => p.x * axis.x + p.z * axis.z);
      const pb = cb.map((p) => p.x * axis.x + p.z * axis.z);
      const shared = Math.min(Math.max(...pa), Math.max(...pb)) - Math.max(Math.min(...pa), Math.min(...pb));
      if (shared <= 0) return shared;
      least = Math.min(least, shared);
    }
  }
  return least;
}

/** The strip of floor in front of a door or window: its width along the wall, `depth` into the room. */
export function floorInFront(o: Opening, room: Room, depth: number): Footprint {
  const alongX = o.wall === "north" || o.wall === "south";
  const along = (alongX ? -room.width / 2 : -room.depth / 2) + o.offset;
  const inward = (alongX ? room.depth : room.width) / 2 - depth / 2;
  const sign = o.wall === "north" || o.wall === "west" ? -1 : 1;
  return {
    position: alongX ? { x: along, y: 0, z: sign * inward } : { x: sign * inward, y: 0, z: along },
    dims: alongX ? { w: o.width, h: 0, d: depth } : { w: depth, h: 0, d: o.width },
    rotationY: 0,
  };
}

const WALL_WORD: Record<WallSide, string> = { north: "north", south: "south", east: "east", west: "west" };

// ---------- which items a check looks at ----------

const isFloor = (it: PlacedItem) => it.mount === "floor" && !it.hidden;
/** A rug or mat: the floor, as far as everything else is concerned. */
export const isCovering = (it: PlacedItem) => it.mount === "floor" && !it.supportId && it.dims.h < FLAT_COVERING;
/** Stands on the floor itself (not on or under another item) and is more than a floor covering. */
export const standsOnFloor = (it: PlacedItem) => isFloor(it) && !it.supportId && !isCovering(it);

/** True when `a` rests on `b` (directly or through other items): a monitor on a desk, a bin under it. */
export function restsOn(a: PlacedItem, b: PlacedItem, byId: Map<string, PlacedItem>): boolean {
  const seen = new Set<string>();
  for (let cur: PlacedItem | undefined = a; cur?.supportId && !seen.has(cur.id); cur = byId.get(cur.supportId)) {
    if (cur.supportId === b.id) return true;
    seen.add(cur.id);
  }
  return false;
}

/** Light seating a person pulls out of the way (a desk chair, a stool): it doesn't close a path. */
const SEATING = /\b(?:arm\s*chairs?|chairs?|stools?|ottomans?|poufs?|pouffes?|seats?)\b/i;
export const isLightSeating = (it: PlacedItem) => SEATING.test(it.name) && Math.max(it.dims.w, it.dims.d) <= 0.9;

// ---------- owners ----------

const inRect = (p: { x: number; z: number }, z: CrewZone) => p.x >= z.rect.x1 && p.x <= z.rect.x2 && p.z >= z.rect.z1 && p.z <= z.rect.z2;

/**
 * The lane that should fix a finding about these items (in order of preference): the first item's owner that is
 * an agent; else, for a "user" item, the designer whose zone it stands in (the one agent allowed to move it).
 */
export function laneFor(items: PlacedItem[], ctx: CheckContext): string | undefined {
  if (!ctx.ownerOf) return undefined;
  for (const it of items) {
    const owner = ctx.ownerOf(it.id);
    if (owner && owner !== "user") return owner;
  }
  for (const it of items) {
    const zone = ctx.plan?.zones.find((z) => inRect(it.position, z));
    const task = zone && ctx.plan?.tasks.find((t) => t.role === "designer" && t.zoneId === zone.id);
    const agent = task && ctx.taskOwner?.(task);
    if (agent) return agent;
  }
  return undefined;
}

export function finding(kind: CrewFindingKind, severity: CrewFinding["severity"], key: string[], message: string, items: PlacedItem[], owner: string | undefined): CrewFinding {
  // The same problem keeps its id from round to round (kind + what it is about), so a fix can be told from a repeat.
  const out: CrewFinding = { id: [kind, ...key].join(":"), kind, severity, message, itemIds: items.map((it) => it.id) };
  if (owner) out.ownerAgentId = owner;
  return out;
}

// ---------- the checks ----------

function checkOverlaps(items: PlacedItem[], ctx: CheckContext): CrewFinding[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const list = items.filter((it) => isFloor(it) && !isCovering(it));
  const out: CrewFinding[] = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (restsOn(a, b, byId) || restsOn(b, a, byId)) continue;
      // One above the other without touching (a lamp on the nightstand next to a low bed) is not a collision.
      if (a.position.y >= b.position.y + b.dims.h - 1e-6 || b.position.y >= a.position.y + a.dims.h - 1e-6) continue;
      const depth = penetration(a, b);
      if (depth <= OVERLAP_SLACK) continue;
      // The later item is the one that was put into the earlier one's space: its lane moves first.
      out.push(finding("overlap", "error", [a.id, b.id].sort(), `${b.name} overlaps ${a.name} by ${cm(depth)}`, [a, b], laneFor([b, a], ctx)));
    }
  }
  return out;
}

function checkDoors(room: Room, items: PlacedItem[], ctx: CheckContext): CrewFinding[] {
  const out: CrewFinding[] = [];
  for (const door of room.openings.filter((o) => o.kind === "door")) {
    const clear = floorInFront(door, room, DOOR_CLEARANCE);
    for (const it of items.filter(standsOnFloor)) {
      if (penetration(it, clear) <= STRIP_SLACK) continue;
      const message = `${it.name} stands in front of the ${WALL_WORD[door.wall]} door: keep ${cm(DOOR_CLEARANCE)} clear inside it`;
      out.push(finding("door-blocked", "error", [door.id, it.id], message, [it], laneFor([it], ctx)));
    }
  }
  return out;
}

function checkWindows(room: Room, items: PlacedItem[], ctx: CheckContext): CrewFinding[] {
  const out: CrewFinding[] = [];
  for (const win of room.openings.filter((o) => o.kind === "window")) {
    const strip = floorInFront(win, room, WINDOW_REACH);
    const alongX = win.wall === "north" || win.wall === "south";
    const center = alongX ? strip.position.x : strip.position.z;
    // A slim thing beside the glass (a floor lamp, a plant) is ordinary: only what covers a real part of it counts.
    const covers = Math.max(0.3, win.width / 3);
    for (const it of items.filter(standsOnFloor)) {
      if (it.dims.h <= win.sill + WINDOW_REACH || penetration(it, strip) <= STRIP_SLACK) continue;
      const { hx, hz } = footprintHalfExtents(it.dims, it.rotationY);
      const at = alongX ? it.position.x : it.position.z;
      const half = alongX ? hx : hz;
      const shared = Math.min(at + half, center + win.width / 2) - Math.max(at - half, center - win.width / 2);
      if (shared <= covers + 1e-6) continue;
      const message = `${it.name} stands in front of the ${WALL_WORD[win.wall]} window and covers ${cm(shared)} of it`;
      out.push(finding("window-blocked", "warn", [win.id, it.id], message, [it], laneFor([it], ctx)));
    }
  }
  return out;
}

/** Cells of the floor grid inside a footprint grown by `margin`: calls `visit` with each cell's index. */
function eachCellNear(f: Footprint, margin: number, grid: Grid, visit: (index: number) => void): void {
  const { hx, hz } = footprintHalfExtents({ w: f.dims.w + 2 * margin, h: 0, d: f.dims.d + 2 * margin }, f.rotationY);
  const i0 = Math.max(0, Math.floor((f.position.x - hx - grid.x0) / grid.cw));
  const i1 = Math.min(grid.nx - 1, Math.floor((f.position.x + hx - grid.x0) / grid.cw));
  const j0 = Math.max(0, Math.floor((f.position.z - hz - grid.z0) / grid.cd));
  const j1 = Math.min(grid.nz - 1, Math.floor((f.position.z + hz - grid.z0) / grid.cd));
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      if (pointInFootprint({ x: grid.x0 + (i + 0.5) * grid.cw, z: grid.z0 + (j + 0.5) * grid.cd }, f, margin)) visit(j * grid.nx + i);
    }
  }
}

interface Grid {
  nx: number;
  nz: number;
  /** Cell size along x and z (about CELL; the room is divided evenly). */
  cw: number;
  cd: number;
  x0: number;
  z0: number;
}

/**
 * Ids of the floor items a person can't get next to. The floor is a grid; every obstacle is grown by about half a
 * path width (OBSTACLE_GROW), so a free cell is a spot where a person's middle fits; a flood fill from just inside each door (the room's
 * middle when there is none) marks the cells that can be walked to; an item is reachable when one of them is
 * within arm's reach of it. Walls are not grown: a nightstand in the corner beside the bed is fine.
 */
export function unreachableIds(room: Room, items: PlacedItem[], grow = OBSTACLE_GROW, wallGrow = 0): Set<string> {
  const nx = Math.max(1, Math.round(room.width / CELL));
  const nz = Math.max(1, Math.round(room.depth / CELL));
  const grid: Grid = { nx, nz, cw: room.width / nx, cd: room.depth / nz, x0: -room.width / 2, z0: -room.depth / 2 };
  const targets = items.filter(standsOnFloor);
  const blocked = new Uint8Array(nx * nz);
  for (const it of targets) if (!isLightSeating(it)) eachCellNear(it, grow, grid, (k) => (blocked[k] = 1));
  // For a roomy route the walls count like furniture: a person's middle stays `wallGrow` off them too.
  if (wallGrow > 0) {
    for (let k = 0; k < blocked.length; k++) {
      const x = grid.x0 + ((k % nx) + 0.5) * grid.cw;
      const z = grid.z0 + (Math.floor(k / nx) + 0.5) * grid.cd;
      if (room.width / 2 - Math.abs(x) < wallGrow || room.depth / 2 - Math.abs(z) < wallGrow) blocked[k] = 1;
    }
  }

  /** The free cell nearest a point: a wardrobe right inside one door must not make the whole room unreachable. */
  const freeCellNear = (p: { x: number; z: number }): number => {
    let best = -1;
    let bestD = Infinity;
    for (let k = 0; k < blocked.length; k++) {
      if (blocked[k]) continue;
      const d = Math.hypot(grid.x0 + ((k % nx) + 0.5) * grid.cw - p.x, grid.z0 + (Math.floor(k / nx) + 0.5) * grid.cd - p.z);
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    }
    return best;
  };
  const doors = room.openings.filter((o) => o.kind === "door");
  const starts = doors.length ? doors.map((d) => floorInFront(d, room, 2 * HALF_PATH).position) : [{ x: 0, z: 0 }];

  const reached = new Uint8Array(nx * nz);
  const queue: number[] = [];
  for (const p of starts) {
    const k = freeCellNear(p);
    if (k >= 0 && !reached[k]) {
      reached[k] = 1;
      queue.push(k);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const k = queue[head];
    const i = k % nx;
    const next = [i > 0 ? k - 1 : -1, i < nx - 1 ? k + 1 : -1, k - nx, k + nx];
    for (const n of next) {
      if (n < 0 || n >= reached.length || blocked[n] || reached[n]) continue;
      reached[n] = 1;
      queue.push(n);
    }
  }

  const out = new Set<string>();
  for (const it of targets) {
    let ok = false;
    eachCellNear(it, ARM_REACH + wallGrow, grid, (k) => {
      if (reached[k]) ok = true;
    });
    if (!ok) out.add(it.id);
  }
  return out;
}

function checkReachable(room: Room, items: PlacedItem[], ctx: CheckContext): CrewFinding[] {
  const ids = unreachableIds(room, items);
  const hasDoor = room.openings.some((o) => o.kind === "door");
  return items
    .filter((it) => ids.has(it.id))
    .map((it) => {
      const message = `${it.name} can't be reached: there is no ${cm(2 * HALF_PATH)} wide path to it from the ${hasDoor ? "door" : "middle of the room"}`;
      return finding("unreachable", "warn", [it.id], message, [it], laneFor([it], ctx));
    });
}

function checkInsideRoom(room: Room, items: PlacedItem[], ctx: CheckContext): CrewFinding[] {
  const out: CrewFinding[] = [];
  // Wall items are kept flush on their wall by the planner; what can stick out is a footprint on the floor plan.
  for (const it of items.filter((x) => !x.hidden && x.mount !== "wall")) {
    const { hx, hz } = footprintHalfExtents(it.dims, it.rotationY);
    const over = Math.max(Math.abs(it.position.x) + hx - room.width / 2, Math.abs(it.position.z) + hz - room.depth / 2);
    if (over <= ROOM_SLACK) continue;
    out.push(finding("out-of-room", "error", [it.id], `${it.name} sticks ${cm(over)} out of the room`, [it], laneFor([it], ctx)));
  }
  return out;
}

// ---------- missing items (by name) ----------

/** Other words for the same piece, rewritten to one word before the main noun is read. */
const SAME_THING: Array<[RegExp, string]> = [
  [/\b(?:bed\s*side|night)\s*(?:tables?|stands?)\b/g, "nightstand"],
  [/\bbed\s+frames?\b/g, "bed"],
  [/\bchests?\s+of\s+drawers\b/g, "dresser"],
  [/\b(?:book\s*(?:shelf|shelves|cases?)|shelving\s+units?)\b/g, "bookshelf"],
  [/\b(?:sofa\s*beds?|sleeper\s+sofas?|pull[\s-]*out\s+(?:sofas?|couch(?:es)?)|day\s*beds?|futons?)\b/g, "sofabed"],
  [/\b(?:couch(?:es)?|love\s*seats?|settees?|sectionals?)\b/g, "sofa"],
  [/\b(?:arm\s*chairs?|recliners?|loungers?|rockers?)\b/g, "chair"],
  [/\b(?:armoires?|closets?)\b/g, "wardrobe"],
  [/\b(?:tv|television|media)\s+(?:stands?|consoles?|units?|benche?s?)\b/g, "tvstand"],
  [/\b(?:televisions?|tvs)\b/g, "tv"],
  [/\b(?:lights?|pendants?|sconces?|lanterns?|chandeliers?)\b/g, "lamp"],
  [/\b(?:carpets?|runners?)\b/g, "rug"],
  [/\b(?:art\s*works?|paintings?|posters?|prints?|pictures?|photos?|frames?|canvas(?:es)?)\b/g, "art"],
  [/\b(?:drapes|draperies|drapery|blinds?)\b/g, "curtain"],
  [/\b(?:shelves|shelving)\b/g, "shelf"],
];
/** Words after these describe the piece ("chair for the desk", "lamp with a brass base"): the noun comes before. */
const AFTER_NOUN = /\s(?:with|for|in|on|of|by|at|near|under|from|to|beside|next|about|around|approx\.?|approximately|roughly|[-\u2013\u2014])\s.*$/;
const UNIT_WORDS = new Set(["cm", "mm", "in", "inch", "inches", "ft", "x", "w", "d", "h"]);

function singular(w: string): string {
  if (w.length > 3 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(?:ch|sh|ss|x)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  return w;
}

/** The words of a name that say what it is, in order: lower case, singular, sizes and asides dropped. */
function nameWords(name: string): string[] {
  let s = ` ${name.toLowerCase()} `.replace(/\([^)]*\)/g, " ").replace(/[,;:|].*$/, " ");
  for (const [re, word] of SAME_THING) s = s.replace(re, word);
  s = s.replace(AFTER_NOUN, " ");
  return s
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !/\d/.test(w) && !UNIT_WORDS.has(w))
    .map(singular);
}

/** A name's main noun: its last word ("queen bed" → "bed", "Desk lamp" → "lamp", "2 nightstands" → "nightstand"). */
export function mainNoun(name: string): string {
  const words = nameWords(name);
  return words[words.length - 1] ?? "";
}

/** `have` is a `want`, or a kind of one written as one word ("daybed" is a "bed", "armchair" a "chair"). */
const isA = (have: string, want: string) => have === want || (want.length >= 3 && have.endsWith(want)) || (have === "sofabed" && want === "sofa");

/**
 * Whether an item called `itemName` is the `want` a task asks for, by main noun: "queen bed" is met by "Queen bed"
 * or "Bed", "desk" is not met by "Desk lamp". A real product's name is a brand line ("MICKE desk white 105x50"),
 * so with `product` any of its words may be the noun.
 */
export function nameMatches(want: string, itemName: string, product = false): boolean {
  const noun = mainNoun(want);
  if (!noun) return true; // nothing checkable was asked for
  if (isA(mainNoun(itemName), noun)) return true;
  return product && nameWords(itemName).some((w) => isA(w, noun));
}

function checkMissing(items: PlacedItem[], ctx: CheckContext): CrewFinding[] {
  const out: CrewFinding[] = [];
  const present = items.filter((it) => !it.hidden);
  for (const task of ctx.plan?.tasks ?? []) {
    for (const want of task.mustHave ?? []) {
      if (typeof want !== "string" || !want.trim()) continue;
      // "desk and chair" asks for two things.
      const needs = want.split(/\s+(?:and|&|\+)\s+|\s*\/\s*/).filter((w) => w.trim());
      const met = needs.every((need) =>
        present.some((it) => {
          const alias = ctx.aliasOf?.(it.id);
          return nameMatches(need, it.name, !!it.product) || (!!alias && nameMatches(need, alias));
        }),
      );
      if (met) continue;
      const slug = want.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const message = `"${want.trim()}" is missing: "${task.title}" asked for one and no item in the room has that name`;
      out.push(finding("missing-item", "warn", [task.id, slug], message, [], ctx.taskOwner?.(task)));
    }
  }
  return out;
}

function checkBudget(items: PlacedItem[], budgetUsd: number, ctx: CheckContext): CrewFinding[] {
  // The budget is for what the crew buys. A product that was in the room before the run is not the crew's to
  // remove, so counting it would be an error nobody can clear.
  const priced = items
    .filter((it) => typeof it.product?.price === "number" && Number.isFinite(it.product.price) && it.product.price > 0 && ctx.ownerOf?.(it.id) !== "user")
    .sort((a, b) => b.product!.price! - a.product!.price!);
  const total = priced.reduce((sum, it) => sum + it.product!.price!, 0);
  if (total <= budgetUsd + 0.005) return [];
  const message = `The products the crew added add up to ${usd(total)}: ${usd(total - budgetUsd)} over the ${usd(budgetUsd)} budget`;
  return [finding("budget", "error", [], message, priced, laneFor(priced, ctx))];
}

/**
 * Run every code check on a scene. A check that has nothing to look at (no door, no plan, no budget) is left out
 * of `passed` instead of being reported as passed.
 */
export function runChecks(scene: CrewScene, ctx: CheckContext = {}): CheckResult {
  const { room, items } = scene;
  const findings: CrewFinding[] = [];
  const passed: string[] = [];
  const run = (kind: keyof typeof CHECK_NAMES, applies: boolean, check: () => CrewFinding[]) => {
    if (!applies) return;
    const found = check();
    if (found.length) findings.push(...found);
    else passed.push(CHECK_NAMES[kind]);
  };
  const budget = ctx.budgetUsd;
  run("overlap", true, () => checkOverlaps(items, ctx));
  run("door-blocked", room.openings.some((o) => o.kind === "door"), () => checkDoors(room, items, ctx));
  run("window-blocked", room.openings.some((o) => o.kind === "window"), () => checkWindows(room, items, ctx));
  run("unreachable", true, () => checkReachable(room, items, ctx));
  run("out-of-room", true, () => checkInsideRoom(room, items, ctx));
  run("missing-item", !!ctx.plan?.tasks.some((t) => t.mustHave?.length), () => checkMissing(items, ctx));
  run("budget", typeof budget === "number" && Number.isFinite(budget) && budget > 0, () => checkBudget(items, budget!, ctx));
  return { findings, passed };
}
