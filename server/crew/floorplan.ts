// Design crew: the lead's floor plan as code sees it (see CREW-SPEC.md, "Floor plan").
//
// The lead draws every piece of floor furniture in its place before anyone builds. This file turns a draft into a
// room the checks can judge (so a bad plan is caught while it is still numbers), draws the room as text for the
// agents to look at, matches the built room back to the plan, and says who has to act on a finding: the designer
// whose item is off the plan, or the lead when the plan itself is what does not work.
import type { PlacedItem, Room } from "../../src/shared/types";
import type { CrewFinding, CrewPiece, CrewPlan, CrewScene, CrewZone } from "../../src/shared/crewTypes";
import { pointInFootprint } from "../../src/lib/geometry";
import { finding, isCovering, nameMatches, runChecks, standsOnFloor } from "./checks";
import { MAX_COVERAGE, coverageLimit, floorCoverage, outside, pieceKind, runLayoutChecks, sideStrip } from "./layout";

/** A plan stays this far (share of the floor) under the room's limit: the stylist still adds a lamp and a plant. */
export const PLAN_MARGIN = 0.05;
/** The share of the floor a plan may cover in a room where the client keeps nothing. */
export const PLAN_COVERAGE = MAX_COVERAGE - PLAN_MARGIN;
/** How far a built piece may be from its place on the plan: meters off, degrees turned, meters larger per side. */
export const SLOT = { move: 0.2, turnDeg: 12, grow: 0.12 } as const;
/** A piece that matches a plan entry by name but stands farther away than this (m) is not that entry. */
const MATCH_REACH = 1.2;
/** The lane that owns the floor plan. */
export const PLAN_OWNER = "lead";

const m2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const cm = (m: number) => `${Math.max(1, Math.round(m * 100))} cm`;
const rad = (deg: number) => (deg * Math.PI) / 180;
const FACES: Array<[number, string]> = [
  [0, "south"],
  [90, "east"],
  [180, "north"],
  [-90, "west"],
  [-180, "north"],
  [270, "west"],
];

/** "faces north" for a rotation in degrees (the nearest of the four walls, or the angle when it is a diagonal). */
export function facing(deg: number): string {
  // Any angle, as the same one between -180 and 180.
  const at = ((((deg % 360) + 540) % 360) - 180);
  const hit = FACES.find(([d]) => Math.abs(d - at) <= 10);
  return hit ? `faces ${hit[1]}` : `turned to ${Math.round(at)}°`;
}

/** Smallest angle between two rotations, in degrees. */
export const turn = (a: number, b: number) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** A planned piece as the plain box it is until someone builds it. */
export function pieceItem(p: CrewPiece, color = "#b9a58c"): PlacedItem {
  return { id: `plan:${p.id}`, name: p.name, position: { x: p.x, y: 0, z: p.z }, rotationY: rad(p.rotationDeg), dims: { w: p.w, h: p.h, d: p.d }, color, mount: "floor", parts: [], origin: "shape" };
}

/**
 * The room a draft describes: the start scene without `removeIds`, with every existing item the draft lists moved to
 * its planned place (what stands on it comes along), and each new piece as a box.
 */
export function draftScene(start: CrewScene, pieces: CrewPiece[], removeIds: string[] = []): CrewScene {
  const gone = new Set(removeIds);
  let items = start.items.filter((it) => !gone.has(it.id) && !(it.supportId && gone.has(it.supportId)));
  for (const p of pieces) {
    if (!p.existingId) continue;
    const base = items.find((it) => it.id === p.existingId);
    if (!base) continue;
    const dx = p.x - base.position.x;
    const dz = p.z - base.position.z;
    items = items.map((it) => {
      if (it.id === base.id) return { ...it, position: { ...it.position, x: p.x, z: p.z }, rotationY: rad(p.rotationDeg) };
      if (it.supportId === base.id) return { ...it, position: { ...it.position, x: it.position.x + dx, z: it.position.z + dz } };
      return it;
    });
  }
  return { room: start.room, items: [...items, ...pieces.filter((p) => !p.existingId || !start.items.some((it) => it.id === p.existingId)).map((p) => pieceItem(p))] };
}

const inZone = (p: { x: number; z: number }, z: CrewZone, slack = 0.1) => p.x >= z.rect.x1 - slack && p.x <= z.rect.x2 + slack && p.z >= z.rect.z1 - slack && p.z <= z.rect.z2 + slack;

/**
 * Everything the code checks say about a draft floor plan, as plain sentences (empty = the plan is clean): the
 * ordinary checks and the layout checks on the room the draft describes, plus what only a plan can get wrong.
 */
export function validateDraft(start: CrewScene, zones: CrewZone[], pieces: CrewPiece[], removeIds: string[] = [], keepExisting = false): { problems: string[]; scene: CrewScene; coverage: number } {
  const scene = draftScene(start, pieces, removeIds);
  const kept = keepExisting ? (id: string) => start.items.some((it) => it.id === id) : undefined;
  const problems: string[] = [];
  for (const p of pieces) {
    const zone = zones.find((z) => z.id === p.zoneId);
    if (!zone) problems.push(`${p.name} names a zone that is not in the plan`);
    else if (!inZone(p, zone)) problems.push(`${p.name} is planned at x ${m2(p.x)}, z ${m2(p.z)}, outside its zone ${zone.name} (x ${m2(zone.rect.x1)} to ${m2(zone.rect.x2)}, z ${m2(zone.rect.z1)} to ${m2(zone.rect.z2)}): its designer cannot place it there`);
    if (p.existingId && removeIds.includes(p.existingId)) problems.push(`${p.name} is both a piece of the plan and in removeExistingIds: keep it or remove it, not both`);
    if (p.existingId && !start.items.some((it) => it.id === p.existingId)) problems.push(`${p.name} names existingId "${p.existingId}", which is not an item in the room`);
    // Tall storage and a bed's head stand against a wall; anywhere else they cut the room in two.
    const item = scene.items.find((it) => it.id === (p.existingId ?? `plan:${p.id}`));
    const kind = item ? pieceKind(item) : "small";
    if (item && (kind === "storage" || kind === "bed") && outside(sideStrip(item, "back", 0.15), scene.room) <= 0.02) {
      problems.push(`${p.name} stands free in the room: put its back flat against a wall (at rotation ${Math.round(p.rotationDeg)} its back points ${facing(p.rotationDeg + 180).replace("faces ", "")})`);
    }
  }
  const names = new Map<string, number>();
  // Only pieces still to be built need a name of their own (a designer's new item finds its place by it). What is
  // in the room keeps the name it has, and two of the client's nightstands are both "Nightstand".
  for (const p of pieces) if (!p.existingId) names.set(p.name.toLowerCase(), (names.get(p.name.toLowerCase()) ?? 0) + 1);
  for (const [name, n] of names) if (n > 1) problems.push(`${n} pieces are called "${name}": give each its own name ("North dining chair", "South dining chair")`);
  for (const f of runChecks(scene).findings) problems.push(f.message);
  const layout = runLayoutChecks(scene, { kept }).findings;
  for (const f of layout) problems.push(f.message);
  const coverage = floorCoverage(scene);
  const limit = coverageLimit(scene, kept) - PLAN_MARGIN;
  if (coverage > limit && !layout.some((f) => f.kind === "crowded")) {
    problems.push(`The plan puts furniture on ${Math.round(coverage * 100)}% of the floor. Stay under ${Math.round(limit * 100)}% (the stylist still adds a lamp and a plant): choose smaller pieces, or leave out the piece the brief needs least`);
  }
  return { problems, scene, coverage };
}

// ---------- the room as text ----------

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * The floor seen from above, as text: one character per 10 cm, north at the top. Furniture is drawn as letters with
 * a legend; "." is free floor, ":" is the floor to keep clear inside a door. The walls show doors as "=" and
 * windows as "~". Agents read this the way a person glances at a plan: what is next to what, and where the gaps are.
 */
export function floorMap(scene: CrewScene): string {
  const { room } = scene;
  const cell = 0.1;
  const nx = Math.max(1, Math.round(room.width / cell));
  const nz = Math.max(1, Math.round(room.depth / cell));
  const cw = room.width / nx;
  const cd = room.depth / nz;
  const pieces = scene.items.filter((it) => standsOnFloor(it) && !isCovering(it)).slice(0, LETTERS.length);
  const doors = room.openings.filter((o) => o.kind === "door");
  const wallChar = (wall: Room["openings"][number]["wall"], at: number): string => {
    const hit = room.openings.find((o) => o.wall === wall && Math.abs(at - ((wall === "north" || wall === "south" ? -room.width / 2 : -room.depth / 2) + o.offset)) <= o.width / 2);
    return hit ? (hit.kind === "door" ? "=" : "~") : "#";
  };
  const inDoorStrip = (x: number, z: number) =>
    doors.some((o) => {
      const alongX = o.wall === "north" || o.wall === "south";
      const c = (alongX ? -room.width / 2 : -room.depth / 2) + o.offset;
      const along = alongX ? x : z;
      const into = o.wall === "north" ? z + room.depth / 2 : o.wall === "south" ? room.depth / 2 - z : o.wall === "west" ? x + room.width / 2 : room.width / 2 - x;
      return Math.abs(along - c) <= o.width / 2 && into <= 0.9;
    });
  const rows: string[] = [];
  const xs = Array.from({ length: nx }, (_, i) => -room.width / 2 + (i + 0.5) * cw);
  rows.push(`#${xs.map((x) => wallChar("north", x)).join("")}#`);
  for (let j = 0; j < nz; j++) {
    const z = -room.depth / 2 + (j + 0.5) * cd;
    let row = wallChar("west", z);
    for (const x of xs) {
      const k = pieces.findIndex((it) => pointInFootprint({ x, z }, it, 0));
      row += k >= 0 ? LETTERS[k] : inDoorStrip(x, z) ? ":" : ".";
    }
    rows.push(`${row}${wallChar("east", z)}${j % 5 === 0 ? `  z ${m2(z)}` : ""}`);
  }
  rows.push(`#${xs.map((x) => wallChar("south", x)).join("")}#`);
  const legend = pieces.map((it, k) => `${LETTERS[k]} = ${it.name} (${m2(it.dims.w)} × ${m2(it.dims.d)} m, ${facing(Math.round((it.rotationY * 180) / Math.PI))})`);
  const rugs = scene.items.filter((it) => !it.hidden && isCovering(it)).map((it) => it.name);
  return [
    `Floor map, north at the top: one character is 10 cm. x runs ${m2(-room.width / 2)} (left) to ${m2(room.width / 2)} (right); z runs ${m2(-room.depth / 2)} (top) to ${m2(room.depth / 2)} (bottom).`,
    `"." free floor, ":" keep clear inside a door, "#" wall, "=" door, "~" window.`,
    ...rows,
    ...legend,
    ...(rugs.length ? [`Not drawn (flat on the floor): ${rugs.join(", ")}.`] : []),
  ].join("\n");
}

// ---------- the built room against the plan ----------

export interface PlanContext {
  /** The agent id that owns an item, or "user". */
  ownerOf: (itemId: string) => string;
  /** The placeholder a real product replaced, so it still counts as the plan's "Desk". */
  aliasOf?: (itemId: string) => string | undefined;
  /** The designer of a zone. */
  designerOf: (zoneId: string) => string | undefined;
}

/**
 * Which item is which piece of the plan. An existing item the plan moved is itself; a new piece is the nearest
 * crew-made item with that name's noun (closest pairs first, each item used once).
 */
export function matchPieces(pieces: CrewPiece[], scene: CrewScene, ctx: Pick<PlanContext, "ownerOf" | "aliasOf">): Map<string, PlacedItem> {
  const out = new Map<string, PlacedItem>();
  const used = new Set<string>();
  for (const p of pieces) {
    const it = p.existingId ? scene.items.find((x) => x.id === p.existingId) : undefined;
    if (it) {
      out.set(p.id, it);
      used.add(it.id);
    }
  }
  const made = scene.items.filter((it) => standsOnFloor(it) && !isCovering(it) && ctx.ownerOf(it.id) !== "user");
  const pairs: Array<{ p: CrewPiece; it: PlacedItem; d: number }> = [];
  for (const p of pieces) {
    if (out.has(p.id)) continue;
    for (const it of made) {
      const alias = ctx.aliasOf?.(it.id);
      const same = it.name.trim().toLowerCase() === p.name.trim().toLowerCase() || (!!alias && alias.trim().toLowerCase() === p.name.trim().toLowerCase());
      if (!same && !nameMatches(p.name, it.name, !!it.product) && !(alias && nameMatches(p.name, alias))) continue;
      const d = Math.hypot(it.position.x - p.x, it.position.z - p.z);
      // The piece with exactly the planned name wins over a same-noun neighbour at the same distance.
      if (d <= MATCH_REACH) pairs.push({ p, it, d: same ? d - 0.01 : d });
    }
  }
  pairs.sort((a, b) => a.d - b.d);
  for (const { p, it } of pairs) {
    if (out.has(p.id) || used.has(it.id)) continue;
    out.set(p.id, it);
    used.add(it.id);
  }
  return out;
}

/** Findings of kind "off-plan": a planned piece that is missing, misplaced, turned or too big, and furniture nobody planned. */
export function checkPlan(plan: CrewPlan, scene: CrewScene, ctx: PlanContext): { findings: CrewFinding[]; matched: Map<string, PlacedItem> } {
  const pieces = plan.pieces ?? [];
  const matched = matchPieces(pieces, scene, ctx);
  const findings: CrewFinding[] = [];
  for (const p of pieces) {
    const designer = ctx.designerOf(p.zoneId);
    const it = matched.get(p.id);
    const place = `x ${m2(p.x)}, z ${m2(p.z)}`;
    if (!it) {
      // An existing item that is gone was removed on purpose (or by the user's own plan): nothing to build.
      if (!p.existingId) findings.push(finding("off-plan", "error", [p.id, "missing"], `${p.name} is on the floor plan (${m2(p.w)} × ${m2(p.d)} m at ${place}, ${facing(p.rotationDeg)}) and has not been placed`, [], designer));
      continue;
    }
    const off = Math.hypot(it.position.x - p.x, it.position.z - p.z);
    const deg = (it.rotationY * 180) / Math.PI;
    const wrong: string[] = [];
    if (off > SLOT.move) wrong.push(`stands ${cm(off)} from its place on the floor plan (${place})`);
    if (turn(deg, p.rotationDeg) > SLOT.turnDeg) wrong.push(`is turned to ${Math.round(deg)}° where the plan has ${Math.round(p.rotationDeg)}° (${facing(p.rotationDeg)})`);
    if (!it.product && !p.existingId && (it.dims.w > p.w + SLOT.grow || it.dims.d > p.d + SLOT.grow)) wrong.push(`is ${m2(it.dims.w)} × ${m2(it.dims.d)} m where the plan has ${m2(p.w)} × ${m2(p.d)} m`);
    if (wrong.length) findings.push(finding("off-plan", "error", [p.id, "place"], `${it.name} ${wrong.join(" and ")}: put it as planned, or send the lead a note saying why it cannot be`, [it], designer));
  }
  // Furniture a designer or the stylist added on their own: the plan's open floor is not theirs to fill.
  const planned = new Set([...matched.values()].map((it) => it.id));
  for (const it of scene.items) {
    const owner = ctx.ownerOf(it.id);
    if (owner === "user" || owner === PLAN_OWNER || planned.has(it.id) || !standsOnFloor(it) || isCovering(it)) continue;
    const kind = pieceKind(it, ctx.aliasOf?.(it.id));
    if (kind === "small" && it.dims.w * it.dims.d <= 0.3) continue;
    findings.push(finding("off-plan", "error", [it.id, "extra"], `${it.name} is not on the floor plan: take it out, or send the lead a note asking for a place for it`, [it], owner));
  }
  return { findings, matched };
}

/** Kinds of finding that are about where things stand (as opposed to what is missing or what it costs). */
const PLACEMENT_KINDS = new Set<CrewFinding["kind"]>(["overlap", "door-blocked", "window-blocked", "unreachable", "use-blocked", "tight-path", "skewed", "crowded"]);

/**
 * Who acts on each finding when the run has a floor plan. A piece standing where the plan put it is not its
 * designer's mistake, and its designer may not move it far: a finding about such pieces goes to the lead, who can
 * move anything and whose moves change the plan. A finding that involves something off the plan or outside it (a
 * designer's stray piece, the stylist's lamp) goes to that item's owner, who can simply move it.
 */
export function routeFindings(findings: CrewFinding[], plan: CrewPlan, scene: CrewScene, matched: Map<string, PlacedItem>, ctx: Pick<PlanContext, "ownerOf">): CrewFinding[] {
  const pieces = plan.pieces ?? [];
  const pieceOf = new Map<string, CrewPiece>();
  for (const p of pieces) {
    const it = matched.get(p.id);
    if (it) pieceOf.set(it.id, p);
  }
  const byId = new Map(scene.items.map((it) => [it.id, it]));
  const onPlan = (it: PlacedItem) => {
    const p = pieceOf.get(it.id);
    return !!p && Math.hypot(it.position.x - p.x, it.position.z - p.z) <= SLOT.move;
  };
  return findings.map((f) => {
    if (!PLACEMENT_KINDS.has(f.kind)) return f;
    const items = f.itemIds.map((id) => byId.get(id)).filter((it): it is PlacedItem => !!it);
    // Last named first: the checks list the piece that stands in the way after the one it blocks.
    const loose = [...items].reverse().find((it) => {
      const owner = ctx.ownerOf(it.id);
      return owner !== "user" && owner !== PLAN_OWNER && !onPlan(it);
    });
    return { ...f, ownerAgentId: loose ? ctx.ownerOf(loose.id) : PLAN_OWNER };
  });
}

/**
 * The plan after the lead changed the room: each piece follows the item that stood for it (moved, turned, resized),
 * a piece whose item the lead removed is dropped, and furniture the lead added becomes a piece of the zone it stands
 * in. Returns null when nothing about the plan changed.
 */
export function amendPieces(plan: CrewPlan, before: Map<string, PlacedItem>, after: CrewScene, created: PlacedItem[]): CrewPiece[] | null {
  const pieces = plan.pieces ?? [];
  const now = new Map(after.items.map((it) => [it.id, it]));
  let changed = false;
  const out: CrewPiece[] = [];
  const r = (n: number) => Math.round(n * 100) / 100;
  for (const p of pieces) {
    const was = before.get(p.id);
    if (!was) {
      out.push(p);
      continue;
    }
    const it = now.get(was.id);
    if (!it) {
      changed = true;
      continue;
    }
    // Left alone in this batch: the piece stays as drawn, even when its item stands off it (that is its builder's to fix).
    if (it.position.x === was.position.x && it.position.z === was.position.z && it.rotationY === was.rotationY && it.dims.w === was.dims.w && it.dims.d === was.dims.d && it.dims.h === was.dims.h) {
      out.push(p);
      continue;
    }
    const next: CrewPiece = { ...p, x: r(it.position.x), z: r(it.position.z), w: r(it.dims.w), d: r(it.dims.d), h: r(it.dims.h), rotationDeg: Math.round((it.rotationY * 180) / Math.PI) };
    // Stood on its place, give or take the centimeter the walls push a flush piece in: the plan stays as drawn.
    if (Math.abs(next.x - p.x) <= 0.02 && Math.abs(next.z - p.z) <= 0.02 && next.rotationDeg === p.rotationDeg && next.w === p.w && next.d === p.d && next.h === p.h) {
      out.push(p);
      continue;
    }
    const zone = plan.zones.find((z) => inZone(next, z, 0));
    if (zone) next.zoneId = zone.id;
    if (JSON.stringify(next) !== JSON.stringify(p)) changed = true;
    out.push(next);
  }
  let n = pieces.reduce((max, p) => Math.max(max, Number(p.id.replace(/\D+/g, "")) || 0), 0);
  for (const it of created) {
    if (!standsOnFloor(it) || isCovering(it) || (pieceKind(it) === "small" && it.dims.w * it.dims.d <= 0.3)) continue;
    const zone = plan.zones.find((z) => inZone(it.position, z, 0)) ?? plan.zones[0];
    if (!zone) continue;
    out.push({ id: `piece-${++n}`, name: it.name, zoneId: zone.id, x: r(it.position.x), z: r(it.position.z), w: r(it.dims.w), d: r(it.dims.d), h: r(it.dims.h), rotationDeg: Math.round((it.rotationY * 180) / Math.PI) });
    changed = true;
  }
  return changed ? out : null;
}
