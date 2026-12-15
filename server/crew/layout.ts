// Design crew: checks on how a room works as a whole (see CREW-SPEC.md, "Layout checks"). The checks in checks.ts
// catch what is plainly wrong (two things in the same place, a blocked door). These catch a room that passes all of
// those and is still badly laid out: a wardrobe that cannot open because a bed stands at its doors, a chair that
// cannot be pulled out, a bed nobody can get into, furniture turned at a stray angle, a route squeezed between two
// zones, a floor that is mostly furniture. Pure functions, no AI; tuned to stay quiet on ordinary good layouts.
import type { PlacedItem, Room } from "../../src/shared/types";
import type { CrewFinding, CrewScene } from "../../src/shared/crewTypes";
import { type CheckContext, type Footprint, corners, finding, isCovering, isLightSeating, laneFor, mainNoun, penetration, restsOn, standsOnFloor, unreachableIds } from "./checks";

/** What a piece is, as far as its use goes. */
export type PieceKind = "bed" | "sofa" | "lounge" | "chair" | "desk" | "table" | "storage" | "small";

const STORAGE = new Set(["wardrobe", "dresser", "bookshelf", "cabinet", "shelf", "tvstand", "chest", "sideboard", "credenza", "cupboard", "locker", "hutch", "drawer", "console"]);
/** A chair that goes with a desk or table, however wide it is. */
const WORK_SEAT = /\b(?:office|desk|task|dining|gaming|swivel|side)\b/i;
const LOUNGE_NAME = /\b(?:arm\s*chair|accent|reading|lounge|club|wing|rocking|rocker|recliner|easy)\b/i;
const SMALL_SEAT = /\b(?:ottomans?|poufs?|pouffes?|stools?|footstools?)\b/i;

/** Clear floor (m) a piece needs on its use side. */
export const USE_DEPTH = { storage: 0.5, bed: 0.45, sofa: 0.45, lounge: 0.4, desk: 0.65, chairBack: 0.35, legs: 0.25 } as const;
/** A piece reaches this far (m) into a strip of floor before it counts as standing in it. */
const IN_STRIP = 0.08;
/** Furniture footprints over this share of the floor make a room crowded. */
export const MAX_COVERAGE = 0.42;
/** What the crew may add (share of the floor) on top of furniture the client keeps, when that alone nears the limit. */
const KEPT_HEADROOM = 0.1;
/** Obstacle growth for the roomy-path flood fill: a route narrower than about 0.75 m does not pass. */
const ROOMY_GROW = 0.3;
/** Degrees off the walls before a piece counts as turned at a stray angle. */
const SKEW_DEG = 4;

const cm = (m: number) => `${Math.max(1, Math.round(m * 100))} cm`;

/** The kind of a piece, read from its name (and for a real product, from the placeholder it replaced). */
export function pieceKind(it: PlacedItem, alias?: string): PieceKind {
  const name = alias ?? it.name;
  const noun = mainNoun(name) || mainNoun(it.name);
  const big = Math.max(it.dims.w, it.dims.d);
  // A slim bench is pushed up to a table or stands at the foot of a bed: nobody needs floor in front of it.
  if (noun === "bench") return it.dims.d > 0.45 && it.dims.w > 0.45 ? "sofa" : "small";
  if (noun === "sofabed" || noun.endsWith("sofa")) return "sofa";
  if (noun.endsWith("bed") || noun === "mattress") return "bed";
  if (SMALL_SEAT.test(name)) return "small";
  if (noun.endsWith("chair") || noun === "seat") return LOUNGE_NAME.test(name) || (!WORK_SEAT.test(name) && Math.min(it.dims.w, it.dims.d) >= 0.68) ? "lounge" : "chair";
  if (noun.endsWith("desk") || noun === "workstation" || noun === "vanity") return "desk";
  if (noun === "nightstand") return "small";
  // Dining and work height, or simply large, is a table people sit at; a side, accent or small coffee table is not.
  if (noun.endsWith("table")) return it.dims.h >= 0.65 || big > 0.7 ? "table" : "small";
  if (STORAGE.has(noun)) return it.dims.h >= 0.6 || big >= 0.8 ? "storage" : "small";
  return "small";
}

type Side = "front" | "back" | "left" | "right";

/** The strip of floor `depth` deep along one side of a piece (front = the way it faces; left and right as seen from above with the front down). */
export function sideStrip(it: Footprint, side: Side, depth: number): Footprint {
  const c = Math.cos(it.rotationY);
  const s = Math.sin(it.rotationY);
  // Local +z (the front) is (s, c) in the room; local +x is (c, -s).
  const along = side === "front" || side === "back";
  const sign = side === "front" || side === "right" ? 1 : -1;
  const reach = (along ? it.dims.d : it.dims.w) / 2 + depth / 2;
  const dx = along ? s : c;
  const dz = along ? c : -s;
  return {
    position: { x: it.position.x + sign * reach * dx, y: 0, z: it.position.z + sign * reach * dz },
    dims: along ? { w: it.dims.w, h: 0, d: depth } : { w: depth, h: 0, d: it.dims.d },
    rotationY: it.rotationY,
  };
}

/** How far (m) a footprint sticks out of the room. */
export function outside(f: Footprint, room: Room): number {
  return Math.max(...corners(f).map((p) => Math.max(Math.abs(p.x) - room.width / 2, Math.abs(p.z) - room.depth / 2)));
}

interface Piece {
  it: PlacedItem;
  kind: PieceKind;
}

/** What stands in a strip of floor: the pieces reaching into it, and whether a wall cuts it short. */
function inStrip(strip: Footprint, self: PlacedItem, pieces: Piece[], room: Room, byId: Map<string, PlacedItem>, exempt: (p: Piece) => boolean): { blockers: Piece[]; wall: boolean } {
  const blockers = pieces.filter((p) => p.it.id !== self.id && !restsOn(p.it, self, byId) && !exempt(p) && penetration(strip, p.it) > IN_STRIP);
  return { blockers, wall: outside(strip, room) > IN_STRIP };
}

const names = (ps: Piece[]) => ps.map((p) => p.it.name).join(" and ");
const what = (r: { blockers: Piece[]; wall: boolean }) => (r.blockers.length ? names(r.blockers) : "the wall");

function checkUse(room: Room, pieces: Piece[], byId: Map<string, PlacedItem>, ctx: CheckContext): CrewFinding[] {
  const out: CrewFinding[] = [];
  const add = (p: Piece, message: string, blockers: Piece[]) => {
    // The piece that stands in the way moves when it is an agent's; otherwise the blocked piece's lane.
    out.push(finding("use-blocked", "error", [p.it.id], message, [p.it, ...blockers.map((b) => b.it)], laneFor([...blockers.map((b) => b.it), p.it], ctx)));
  };
  const lowTable = (p: Piece) => p.kind === "small" || (p.kind === "table" && p.it.dims.h <= 0.55);
  // A coffee table in front of a seat is fine at arm's length, not against the sitter's shins. A footstool belongs there.
  const footstool = (p: Piece) => /\b(?:ottoman|footstool|pouf|pouffe)\b/i.test(p.it.name);
  const seatFront = (it: PlacedItem, depth: number) => {
    const r = inStrip(sideStrip(it, "front", depth), it, pieces, room, byId, lowTable);
    if (r.blockers.length || r.wall) return { ...r, depth };
    return { ...inStrip(sideStrip(it, "front", USE_DEPTH.legs), it, pieces, room, byId, footstool), depth: USE_DEPTH.legs };
  };
  for (const p of pieces) {
    const it = p.it;
    if (p.kind === "storage") {
      const r = inStrip(sideStrip(it, "front", USE_DEPTH.storage), it, pieces, room, byId, (b) => isLightSeating(b.it) || (b.kind === "small" && Math.max(b.it.dims.w, b.it.dims.d) <= 0.45));
      if (r.blockers.length || r.wall) add(p, `${it.name} cannot be opened: ${what(r)} ${r.blockers.length > 1 ? "stand" : "stands"} within ${cm(USE_DEPTH.storage)} of its front`, r.blockers);
    } else if (p.kind === "bed") {
      // A nightstand, a lamp or a plant beside the head is how a bed is used, not what blocks it.
      const beside = (b: Piece) => b.kind === "small";
      const left = inStrip(sideStrip(it, "left", USE_DEPTH.bed), it, pieces, room, byId, beside);
      const right = inStrip(sideStrip(it, "right", USE_DEPTH.bed), it, pieces, room, byId, beside);
      const shut = (r: typeof left) => r.blockers.length > 0 || r.wall;
      if (shut(left) && shut(right)) add(p, `Nobody can get into ${it.name}: ${what(left)} on one long side and ${what(right)} on the other leave less than ${cm(USE_DEPTH.bed)} on both`, [...left.blockers, ...right.blockers]);
    } else if (p.kind === "sofa" || p.kind === "lounge") {
      const r = seatFront(it, p.kind === "sofa" ? USE_DEPTH.sofa : USE_DEPTH.lounge);
      if (r.blockers.length || r.wall) add(p, `${it.name} has no room to sit down in: ${what(r)} ${r.blockers.length > 1 ? "stand" : "stands"} within ${cm(r.depth)} of its front`, r.blockers);
    } else if (p.kind === "desk") {
      const r = inStrip(sideStrip(it, "front", USE_DEPTH.desk), it, pieces, room, byId, (b) => b.kind === "chair" || b.kind === "small");
      if (r.blockers.length || r.wall) add(p, `${it.name} has no room for someone to sit at it: ${what(r)} ${r.blockers.length > 1 ? "stand" : "stands"} within ${cm(USE_DEPTH.desk)} of its front`, r.blockers);
    } else if (p.kind === "chair") {
      // A chair is used at a table or desk when one stands right in front of it; then it needs room behind to pull out.
      const front = sideStrip(it, "front", 0.3);
      const at = pieces.find((b) => (b.kind === "table" || b.kind === "desk") && penetration(front, b.it) > 0.02);
      if (at) {
        const r = inStrip(sideStrip(it, "back", USE_DEPTH.chairBack), it, pieces, room, byId, (b) => b.it.id === at.it.id);
        if (r.blockers.length || r.wall) add(p, `${it.name} cannot be pulled out from ${at.it.name}: ${what(r)} ${r.blockers.length > 1 ? "are" : "is"} within ${cm(USE_DEPTH.chairBack)} behind it`, r.blockers);
      } else {
        const r = seatFront(it, 0.3);
        if (r.blockers.length || r.wall) add(p, `${it.name} faces ${what(r)} from less than ${cm(r.depth)}: nobody can sit on it`, r.blockers);
      }
    }
  }
  return out;
}

function checkSkew(room: Room, pieces: Piece[], ctx: CheckContext): CrewFinding[] {
  const out: CrewFinding[] = [];
  for (const p of pieces) {
    const it = p.it;
    // A small square or round thing looks the same at any angle.
    if (Math.max(it.dims.w, it.dims.d) <= 0.6 && Math.abs(it.dims.w - it.dims.d) < 0.1) continue;
    if (/\b(?:round|circular)\b/i.test(it.name) && Math.abs(it.dims.w - it.dims.d) < 0.1) continue;
    const deg = (((it.rotationY * 180) / Math.PI) % 90 + 90) % 90;
    const off = Math.min(deg, 90 - deg);
    if (off <= SKEW_DEG) continue;
    // A seat set diagonally across a corner is a choice, when it really is in the corner.
    const nearWalls = (room.width / 2 - Math.abs(it.position.x) < 1.2 ? 1 : 0) + (room.depth / 2 - Math.abs(it.position.z) < 1.2 ? 1 : 0);
    if (Math.abs(off - 45) <= 12 && nearWalls === 2 && (p.kind === "lounge" || p.kind === "chair" || p.kind === "small")) continue;
    out.push(finding("skewed", "warn", [it.id], `${it.name} is turned ${Math.round(off)}° off the walls: square it up, or set it at 45° in a corner`, [it], laneFor([it], ctx)));
  }
  return out;
}

function checkPaths(room: Room, items: PlacedItem[], pieces: Piece[], ctx: CheckContext): CrewFinding[] {
  const hard = unreachableIds(room, items);
  const roomy = unreachableIds(room, items, ROOMY_GROW, ROOMY_GROW);
  return pieces
    .filter((p) => p.kind !== "small" && p.kind !== "chair" && roomy.has(p.it.id) && !hard.has(p.it.id))
    .map((p) => finding("tight-path", "warn", [p.it.id], `The only way to ${p.it.name} is a squeeze: no route to it from the door is 75 cm wide`, [p.it], laneFor([p.it], ctx)));
}

/** Share of the floor under furniture (rugs and things standing on other things not counted). */
export function floorCoverage(scene: CrewScene): number {
  const area = scene.items.filter(standsOnFloor).reduce((sum, it) => sum + it.dims.w * it.dims.d, 0);
  return area / Math.max(0.01, scene.room.width * scene.room.depth);
}

/**
 * The share of the floor the crew may fill. Furniture the client keeps is not the crew's to take out, so a room
 * that it already fills leaves the crew a little on top instead of none.
 */
export function coverageLimit(scene: CrewScene, kept?: (itemId: string) => boolean): number {
  if (!kept) return MAX_COVERAGE;
  return Math.max(MAX_COVERAGE, floorCoverage({ room: scene.room, items: scene.items.filter((it) => kept(it.id)) }) + KEPT_HEADROOM);
}

function checkCoverage(scene: CrewScene, ctx: CheckContext): CrewFinding[] {
  const share = floorCoverage(scene);
  const limit = coverageLimit(scene, ctx.kept);
  if (share <= limit) return [];
  const n = scene.items.filter(standsOnFloor).length;
  return [finding("crowded", "warn", [], `Furniture covers ${Math.round(share * 100)}% of the floor (${n} pieces): over ${Math.round(limit * 100)}% a room has no open floor left. Smaller pieces or one piece fewer`, [], undefined)];
}

/** What `passed` calls each layout check. */
export const LAYOUT_CHECK_NAMES = {
  "use-blocked": "Every piece can be used",
  "tight-path": "Roomy walkways",
  skewed: "Pieces square to the room",
  crowded: "Open floor left",
} as const;

/** The layout checks on a scene: findings, and the names of the checks that found nothing. */
export function runLayoutChecks(scene: CrewScene, ctx: CheckContext = {}): { findings: CrewFinding[]; passed: string[] } {
  const { room, items } = scene;
  const byId = new Map(items.map((it) => [it.id, it]));
  const pieces: Piece[] = items.filter((it) => standsOnFloor(it) && !isCovering(it)).map((it) => ({ it, kind: pieceKind(it, ctx.aliasOf?.(it.id)) }));
  const findings: CrewFinding[] = [];
  const passed: string[] = [];
  const run = (kind: keyof typeof LAYOUT_CHECK_NAMES, found: CrewFinding[]) => {
    if (found.length) findings.push(...found);
    else passed.push(LAYOUT_CHECK_NAMES[kind]);
  };
  run("use-blocked", checkUse(room, pieces, byId, ctx));
  run("tight-path", checkPaths(room, items, pieces, ctx));
  run("skewed", checkSkew(room, pieces, ctx));
  run("crowded", checkCoverage(scene, ctx));
  return { findings, passed };
}
