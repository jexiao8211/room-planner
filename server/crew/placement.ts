// What the classic placement rules (the "command position" family that feng shui and most interior design guides
// share) have to say about a room. Pure geometry, no AI, and advice rather than a check: a room can break one of
// these for a good reason, so nothing here fails a run. The placement consultant reads these observations with the
// floor plan and decides what is worth changing.
import type { Opening, PlacedItem, Room } from "../../src/shared/types";
import type { CrewScene } from "../../src/shared/crewTypes";
import { corners, penetration, standsOnFloor } from "./checks";
import { outside, pieceKind, sideStrip } from "./layout";

export type PlacementRule = "bed-in-line" | "bed-no-view" | "bed-under-window" | "bed-one-sided" | "desk-back-to-door" | "seat-back-to-door" | "seat-floating";

export interface PlacementNote {
  rule: PlacementRule;
  itemId: string;
  /** One plain sentence: what is so, not what to do about it. */
  message: string;
}

interface Point {
  x: number;
  z: number;
}

const dot = (a: Point, b: Point) => a.x * b.x + a.z * b.z;
const toward = (from: Point, to: Point): Point => {
  const d = { x: to.x - from.x, z: to.z - from.z };
  const len = Math.hypot(d.x, d.z) || 1;
  return { x: d.x / len, z: d.z / len };
};

/** How far along its wall an opening runs, and where its middle is on the room's edge. */
function onWall(o: Opening, room: Room): { axis: "x" | "z"; from: number; to: number; middle: Point } {
  const alongX = o.wall === "north" || o.wall === "south";
  const center = (alongX ? -room.width / 2 : -room.depth / 2) + o.offset;
  const middle =
    o.wall === "north" ? { x: center, z: -room.depth / 2 } : o.wall === "south" ? { x: center, z: room.depth / 2 } : o.wall === "west" ? { x: -room.width / 2, z: center } : { x: room.width / 2, z: center };
  return { axis: alongX ? "x" : "z", from: center - o.width / 2, to: center + o.width / 2, middle };
}

/** The stretch a piece covers along one axis of the room. */
function reach(it: PlacedItem, axis: "x" | "z"): [number, number] {
  const at = corners(it).map((p) => p[axis]);
  return [Math.min(...at), Math.max(...at)];
}

const shared = (a: [number, number], from: number, to: number) => Math.min(a[1], to) - Math.max(a[0], from);

/** The wall a piece's back points at. */
function backWall(front: Point): Opening["wall"] {
  if (Math.abs(front.x) > Math.abs(front.z)) return front.x > 0 ? "west" : "east";
  return front.z > 0 ? "north" : "south";
}

/** How tall (m) a piece has to be to back a seat: a sideboard or a shelf does, a footstool does not. */
const BACKING_HEIGHT = 0.6;
const SEAT_AT_TABLE = /\b(?:bench|stool)\b/i;

/** A double is wide enough for two, who each want their own side. */
const DOUBLE_WIDTH = 1.3;

/**
 * The placement observations for a room: where a bed, a desk or a seat stands badly towards the door, a window or
 * the walls. Empty when the rules have nothing to say.
 */
export function placementNotes(scene: CrewScene): PlacementNote[] {
  const { room } = scene;
  const doors = room.openings.filter((o) => o.kind === "door").map((o) => ({ id: o.id, wall: o.wall, ...onWall(o, room) }));
  const windows = room.openings.filter((o) => o.kind === "window").map((o) => ({ wall: o.wall, ...onWall(o, room) }));
  const out: PlacementNote[] = [];
  const add = (rule: PlacementRule, it: PlacedItem, message: string) => out.push({ rule, itemId: it.id, message });

  for (const it of scene.items.filter(standsOnFloor)) {
    const kind = pieceKind(it);
    // The way the piece faces (its front), as a direction in the room.
    const front = { x: Math.sin(it.rotationY), z: Math.cos(it.rotationY) };
    const center = { x: it.position.x, z: it.position.z };

    if (kind === "bed") {
      const head = { x: center.x - (front.x * it.dims.d) / 2, z: center.z - (front.z * it.dims.d) / 2 };
      for (const d of doors) {
        if (shared(reach(it, d.axis), d.from, d.to) > 0.2) add("bed-in-line", it, `${it.name} lies in the straight line of the ${d.wall} door: whoever walks in walks at the bed`);
        if (dot(front, toward(head, d.middle)) < 0.15) add("bed-no-view", it, `From ${it.name} the ${d.wall} door is behind the head: nobody lying there sees who comes in`);
      }
      const wall = backWall(front);
      if (outside(sideStrip(it, "back", 0.15), room) > 0.02) {
        const axis = wall === "north" || wall === "south" ? "x" : "z";
        if (windows.some((w) => w.wall === wall && shared(reach(it, axis), w.from, w.to) > 0.3)) add("bed-under-window", it, `The head of ${it.name} is under the ${wall} window: no solid wall behind the sleeper, and a draught`);
      }
      if (it.dims.w >= DOUBLE_WIDTH && (["left", "right"] as const).some((side) => outside(sideStrip(it, side, 0.45), room) > 0.08)) {
        add("bed-one-sided", it, `${it.name} is a double with one long side against a wall: one sleeper climbs over the other`);
      }
    } else if (kind === "desk") {
      // The sitter is at the desk's front, looking across it.
      const seat = { x: center.x + front.x * (it.dims.d / 2 + 0.3), z: center.z + front.z * (it.dims.d / 2 + 0.3) };
      const looks = { x: -front.x, z: -front.z };
      for (const d of doors) {
        if (dot(looks, toward(seat, d.middle)) < -0.5) add("desk-back-to-door", it, `At ${it.name} you sit with your back to the ${d.wall} door`);
      }
    } else if (kind === "sofa" || kind === "lounge") {
      for (const d of doors) {
        if (dot(front, toward(center, d.middle)) < -0.7) add("seat-back-to-door", it, `${it.name} has its back to the ${d.wall} door`);
      }
      // A bench or stool belongs to a table and has no back to shelter; a solid piece behind a seat backs it as a wall does.
      const behind = sideStrip(it, "back", 0.4);
      const backed = scene.items.some((o) => o.id !== it.id && standsOnFloor(o) && o.dims.h >= BACKING_HEIGHT && penetration(behind, o) > 0.05);
      if (!SEAT_AT_TABLE.test(it.name) && !backed && outside(behind, room) <= 0.02) add("seat-floating", it, `${it.name} has no wall behind it`);
    }
  }
  return out;
}
