// Design crew: what each agent is (see CREW-SPEC.md). For every role this file builds the AgentSpec a runner plays:
// the system prompt, the user turn, the tools bound to the shared Workspace, and the caps. It also holds the shapes
// of the structured answers (the lead's plan, the placement consultant's review, the inspector's verdict) and
// normalizePlan, which turns whatever the lead returned into a plan the run can rely on.
import { z } from "zod";
import type { PlacedItem, ProductCandidate, ProductSearchRequest, Room } from "../../src/shared/types";
import type { CrewAgentInfo, CrewBrief, CrewEventBody, CrewFinding, CrewPiece, CrewPlan, CrewRect, CrewScene, CrewShoppingItem, CrewTask, CrewZone } from "../../src/shared/crewTypes";
import type { AiProvider } from "../provider";
import { normalizeHex } from "../sanitize";
import { ChatActionOutSchema } from "../schemas";
import { nameMatches } from "./checks";
import { crewStyle } from "../../src/shared/crewStyles";
import { draftScene, floorMap, validateDraft } from "./floorplan";
import { placementNotes } from "./placement";
import {
  CONSULTANT_SYSTEM,
  INSPECTOR_SYSTEM,
  INSPECTOR_TOOL_TEXT,
  LEAD_SYSTEM,
  LEAD_TOOL_TEXT,
  leadFixPrompt,
  SHOPPER_SYSTEM,
  SHOPPER_TOOL_TEXT,
  WORKER_SYSTEM,
  WORKER_TOOL_TEXT,
  consultantPrompt,
  designerPrompt,
  fixPrompt,
  inspectorPrompt,
  leadPrompt,
  shopperPrompt,
  stylistPrompt,
  type FixOrder,
  type LeadReview,
  type RosterEntry,
} from "./prompts";
import { LANE_COLORS } from "../../src/shared/crewLanes";
import { errorText, type AgentSpec, type CrewTool } from "./runner";
import { ZONE_TOLERANCE, type AgentCtx, type Workspace } from "./workspace";

// ---------- lanes and caps ----------

export const MAX_ZONES = LANE_COLORS.designers.length;

/**
 * Per-agent caps (CREW-SPEC.md). The lead decides the whole layout, so it thinks hardest and has turns for a few
 * tries of its floor plan plus the turn its structured answer takes; a lead cut off at its limit costs the run its
 * plan. "leadFix" is the lead called back to rework the layout.
 */
export const AGENT_LIMITS = {
  lead: { effort: "high", maxTurns: 12, budgetUsd: 2 },
  leadFix: { effort: "medium", maxTurns: 10, budgetUsd: 1 },
  leadRevise: { effort: "medium", maxTurns: 8, budgetUsd: 1 },
  consultant: { effort: "low", maxTurns: 3, budgetUsd: 0.5 },
  worker: { effort: "low", maxTurns: 12, budgetUsd: 0.6 },
  shopper: { effort: "low", maxTurns: 6, budgetUsd: 0.4 },
  inspector: { effort: "medium", maxTurns: 6, budgetUsd: 0.6 },
} as const satisfies Record<string, Pick<AgentSpec, "effort" | "maxTurns" | "budgetUsd">>;
/** How many floor plans the lead may try before it has to answer with its best one. */
export const MAX_PLAN_TRIES = 6;
/** The same, for the pass that takes in the placement consultant's changes. */
export const MAX_REVISE_TRIES = 3;
/** How many changes the placement consultant may ask for. */
export const MAX_CONSULT_CHANGES = 3;

/** What every agent of a run shares: the scene, the plan, who is on the crew, and where lane lines go. */
export interface CrewContext {
  ws: Workspace;
  brief: CrewBrief;
  plan: CrewPlan;
  /** Everyone on this run's crew, started or not (notes are addressed against it). */
  roster: CrewAgentInfo[];
  emit: (e: CrewEventBody) => void;
}

const rosterEntries = (roster: CrewAgentInfo[]): RosterEntry[] => roster.map((a) => ({ id: a.id, name: a.name, role: a.role }));

const clip = (text: unknown, max: number) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
/** As clip, but a text that is too long ends at its last whole sentence (the client reads the concept in the result). */
export function clipSentences(text: unknown, max: number): string {
  const all = String(text ?? "").replace(/\s+/g, " ").trim();
  if (all.length <= max) return all;
  const cut = all.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > max / 3 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:]$/, "")}…`;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const json = (v: unknown) => JSON.stringify(v);

function inRect(p: { x: number; z: number }, rect: CrewRect, slack = ZONE_TOLERANCE): boolean {
  return p.x >= rect.x1 - slack && p.x <= rect.x2 + slack && p.z >= rect.z1 - slack && p.z <= rect.z2 + slack;
}

// ---------- structured answers ----------
// Loose on purpose, like the chat's output schemas (server/schemas.ts): no bounds, no enums, nothing optional or
// nullable. A strict schema would throw the lead's whole plan away over one odd value; normalizePlan clamps instead.

/** The lead's answer. Zones carry their designer's brief, so "one designer task per zone" holds by shape. */
export const PlanOutSchema = z.object({
  concept: z.string().describe("One or two sentences: the idea of the room"),
  palette: z.array(z.object({ name: z.string().describe("Short name saying what the color is for"), hex: z.string().describe("#rrggbb") })).describe("3 to 5 colors"),
  zones: z
    .array(
      z.object({
        name: z.string().describe('Lane title, unique: "Sleep zone", "Work corner"'),
        purpose: z.string().describe("A few words: what this part of the room is for"),
        x1: z.number().describe("West edge, meters, room coordinates"),
        z1: z.number().describe("North edge"),
        x2: z.number().describe("East edge (x2 > x1)"),
        z2: z.number().describe("South edge (z2 > z1)"),
        goal: z.string().describe("Two to four sentences the zone's designer can act on"),
        mustHave: z.array(z.string()).describe('2 to 5 furniture names with the noun last: "queen bed", "desk chair"'),
      }),
    )
    .describe("1 to 3 rectangles that tile the floor without overlapping"),
  pieces: z
    .array(
      z.object({
        name: z.string().describe('What the item is called, noun last and unique: "Twin bed", "Desk chair", "North dining chair"'),
        zone: z.string().describe("Name of the zone whose designer builds it"),
        x: z.number().describe("Center, meters, west to east"),
        z: z.number().describe("Center, meters, north to south"),
        w: z.number().describe("Width in meters (across its front)"),
        d: z.number().describe("Depth in meters (front to back)"),
        h: z.number().describe("Height in meters"),
        rotationDeg: z.number().describe("Which way its front points: 0 south, 90 east, 180 north, -90 west"),
        existingId: z.string().describe('The id of an item already in the room that this is (moved here); "" for a new piece'),
      }),
    )
    .describe("The floor plan: every piece of furniture that stands on the floor, exactly as the last clean try_layout had it"),
  removeExistingIds: z.array(z.string()).describe("Ids of items already in the room to take out; empty when the client keeps what is there"),
  stylist: z.object({
    goal: z.string().describe("Two to four sentences: rug, lamps, art, plant, colors, lighting mood"),
    mustHave: z.array(z.string()).describe('Usually "rug", "wall art", "plant" and the lamps wanted'),
  }),
  shopping: z
    .object({
      query: z.string().describe('What to search for; "" when no product is wanted'),
      maxPrice: z.number().describe("Price cap in USD; 0 when no product is wanted"),
      forItemName: z.string().describe('The mustHave name of the placeholder the product replaces; "" when none'),
    })
    .describe("One real product for the room's hero piece, only when the client asked for it"),
});

/** The placement consultant's answer. */
export const ConsultSchema = z.object({
  rulings: z
    .array(
      z.object({
        observation: z.string().describe("The observation, in a few words"),
        ruling: z.string().describe('"change" when you ask for a move that answers it, "accept" when it stays'),
        why: z.string().describe("For accept: what in this room makes every fix impossible or worse, concretely. For change: empty"),
      }),
    )
    .describe("One ruling per observation you were given; empty when there were none"),
  verdict: z.string().describe('"good" when nothing should change, otherwise "revise"'),
  changes: z
    .array(
      z.object({
        piece: z.string().describe("The piece to move, named exactly as in the plan"),
        principle: z.string().describe('Which principle, in three to six plain words: "bed in the door\'s line"'),
        change: z.string().describe("What to do: the wall, the center x and z and the rotation you propose"),
      }),
    )
    .describe("Zero to three changes, most important first; empty when the verdict is good"),
  summary: z.string().describe("One or two plain sentences for the client about how the plan sits"),
});

/** What the consultant asked for, cut to what the lead can take: at most three changes that say what to do. */
export function readConsult(structured: unknown): { changes: LeadReview["changes"]; accepted: string[]; summary: string } {
  const src = isObj(structured) ? structured : {};
  const changes: LeadReview["changes"] = [];
  for (const c of list(src.changes)) {
    if (!isObj(c)) continue;
    const change = clip(c.change, 400);
    if (!change || changes.length >= MAX_CONSULT_CHANGES) continue;
    changes.push({ piece: clip(c.piece, 60) || "The layout", principle: clip(c.principle, 80) || "placement", change });
  }
  // What it looked at and left: the lane shows the reason, so an accepted observation is a ruling and not a miss.
  const accepted: string[] = [];
  for (const r of list(src.rulings)) {
    if (!isObj(r) || accepted.length >= 4 || !/accept/i.test(String(r.ruling ?? ""))) continue;
    const what = clip(r.observation, 120);
    const why = clip(r.why, 240);
    if (what && why) accepted.push(`Left as it is: ${what}. ${why}`);
  }
  return { changes, accepted, summary: clip(src.summary, 400) };
}

/** The inspector's answer. An assignment without findingIds is a problem of the inspector's own. */
export const VerdictSchema = z.object({
  verdict: z.string().describe('"pass" when nothing needs fixing, otherwise "fix"'),
  assignments: z
    .array(
      z.object({
        agentId: z.string().describe('Id of the crew member who fixes it: "designer-1", "stylist"'),
        instruction: z.string().describe("What to do, concretely: names, directions, distances"),
        findingIds: z.array(z.string()).describe("Ids of the code findings this covers; empty for a problem of your own"),
      }),
    )
    .describe("One entry per crew member with something to fix; empty when the verdict is pass"),
  notes: z.string().describe("One or two sentences for the client about the state of the room"),
});
export type Verdict = z.infer<typeof VerdictSchema>;

// ---------- the plan ----------

/** Zones narrower than this (m) in either direction are dropped: nothing stands in them with a walkway. */
export const MIN_ZONE_SIDE = 1;
/** A zone edge this close (m) to a wall is meant to be at the wall. */
const SNAP = 0.15;
/** Lane names a zone may not take: they are other lanes, or the word for the room's own items. */
const TAKEN_NAMES = ["user", "lead", "lead designer", "consultant", "feng shui consultant", "stylist", "shopper", "inspector"];
const DEFAULT_PALETTE = [
  { name: "Warm white", hex: "#f1ece3" },
  { name: "Natural oak", hex: "#b98f62" },
  { name: "Soft grey", hex: "#a9adb0" },
  { name: "Sage accent", hex: "#7d9a7e" },
];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function names(v: unknown, max: number): string[] {
  const out: string[] = [];
  for (const raw of list(v)) {
    const name = typeof raw === "string" ? clip(raw, 60) : "";
    if (name && !out.some((n) => n.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out.slice(0, max);
}

const area = (r: CrewRect) => Math.max(0, r.x2 - r.x1) * Math.max(0, r.z2 - r.z1);
const tiny = (r: CrewRect) => r.x2 - r.x1 < MIN_ZONE_SIDE || r.z2 - r.z1 < MIN_ZONE_SIDE;

/** A zone's rectangle inside the room, edges in order and snapped to nearby walls. Null when it is not a rectangle. */
function clampRect(raw: unknown, room: Pick<Room, "width" | "depth">): CrewRect | null {
  const src = isObj(raw) && isObj(raw.rect) ? raw.rect : raw;
  if (!isObj(src) || ![src.x1, src.z1, src.x2, src.z2].every(finite)) return null;
  const hw = room.width / 2;
  const hd = room.depth / 2;
  const edge = (v: number, half: number) => {
    const c = Math.max(-half, Math.min(half, v));
    return Math.abs(c + half) < SNAP ? -half : Math.abs(c - half) < SNAP ? half : r2(c);
  };
  const xs = [edge(src.x1 as number, hw), edge(src.x2 as number, hw)].sort((a, b) => a - b);
  const zs = [edge(src.z1 as number, hd), edge(src.z2 as number, hd)].sort((a, b) => a - b);
  return { x1: xs[0], z1: zs[0], x2: xs[1], z2: zs[1] };
}

/**
 * `b` cut back so it no longer overlaps `a`: one of b's edges moves to a's edge, the one that keeps most of b.
 * A lead's zones often overlap by a rounding error; cutting keeps the zone (and its designer) where dropping it
 * would leave part of the floor to nobody.
 */
function cutClear(b: CrewRect, a: CrewRect): CrewRect {
  const overlapX = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const overlapZ = Math.min(a.z2, b.z2) - Math.max(a.z1, b.z1);
  if (overlapX <= 0.05 || overlapZ <= 0.05) return b;
  const cuts: CrewRect[] = [
    { ...b, x1: a.x2 },
    { ...b, x2: a.x1 },
    { ...b, z1: a.z2 },
    { ...b, z2: a.z1 },
  ];
  return cuts.sort((p, q) => area(q) - area(p))[0];
}

function uniqueName(want: string, taken: string[], fallback: string): string {
  const base = clip(want, 40) || fallback;
  let name = base;
  for (let n = 2; taken.includes(name.toLowerCase()); n++) name = `${base} ${n}`;
  taken.push(name.toLowerCase());
  return name;
}

/** "Sleep zone" → "Furnish the sleep zone". */
const designerTitle = (zoneName: string) => `Furnish the ${zoneName.charAt(0).toLowerCase()}${zoneName.slice(1)}`;

/**
 * A plan the run can rely on, from whatever the lead returned (the PlanOutSchema shape, or a CrewPlan with `rect`
 * and separate `tasks`): zones clamped to the room, cut clear of each other, tiny ones dropped, at most three, with
 * unique lane names and stable ids; one designer task per zone and one stylist task; shopping only when the brief
 * asks for it. With nothing usable it is one zone (the whole room) whose designer works from the brief itself.
 */
export function normalizePlan(raw: unknown, scene: CrewScene, brief: CrewBrief): CrewPlan {
  const src: Obj = isObj(raw) ? raw : {};
  const room = scene.room;
  const whole: CrewRect = { x1: -room.width / 2, z1: -room.depth / 2, x2: room.width / 2, z2: room.depth / 2 };
  const rawTasks = list(src.tasks).filter(isObj);
  const designerTasks = rawTasks.filter((t) => t.role !== "stylist");

  const palette: CrewPlan["palette"] = [];
  for (const c of list(src.palette)) {
    const hex = isObj(c) ? normalizeHex(c.hex) : normalizeHex(c);
    if (hex && palette.length < 5 && !palette.some((p) => p.hex === hex)) palette.push({ name: clip(isObj(c) ? c.name : "", 40) || `Color ${palette.length + 1}`, hex });
  }
  for (const c of DEFAULT_PALETTE) if (palette.length < 3 && !palette.some((p) => p.hex === c.hex)) palette.push(c);

  const taken = [...TAKEN_NAMES];
  const zones: CrewZone[] = [];
  const tasks: CrewTask[] = [];
  for (const [i, z] of list(src.zones).entries()) {
    if (zones.length >= MAX_ZONES || !isObj(z)) continue;
    let rect = clampRect(z, room);
    for (const other of zones) if (rect) rect = cutClear(rect, other.rect);
    if (!rect || tiny(rect)) continue;
    const n = zones.length + 1;
    const zone: CrewZone = { id: `zone-${n}`, name: uniqueName(String(z.name ?? ""), taken, `Zone ${n}`), rect, purpose: clip(z.purpose, 200) };
    // The designer's brief: on the zone itself, or a separate task that points at it (by the lead's own id, name or position).
    const own = designerTasks.find((t) => typeof t.zoneId === "string" && t.zoneId !== "" && (t.zoneId === z.id || t.zoneId === z.name)) ?? designerTasks[i];
    const goal = clip(z.goal ?? own?.goal, 800) || zone.purpose || brief.text;
    zones.push(zone);
    tasks.push({ id: `task-${n}`, role: "designer", zoneId: zone.id, title: designerTitle(zone.name), goal, mustHave: names(z.mustHave ?? own?.mustHave, 6) });
  }
  if (!zones.length) {
    zones.push({ id: "zone-1", name: "Whole room", rect: whole, purpose: "the whole room" });
    tasks.push({ id: "task-1", role: "designer", zoneId: "zone-1", title: "Furnish the room", goal: `Furnish the whole room for this brief: ${clip(brief.text, 600)}`, mustHave: [] });
  } else if (zones.length === 1) {
    // A lone designer owns all the floor: a smaller zone would leave the rest to nobody.
    zones[0].rect = whole;
  }

  const style = isObj(src.stylist) ? src.stylist : (rawTasks.find((t) => t.role === "stylist") ?? {});
  tasks.push({
    id: "task-style",
    role: "stylist",
    title: "Style the room",
    goal: clip(style.goal, 800) || "Dress the furnished room so it reads as finished: a rug under the main furniture group, a lamp for each activity, one piece of wall art over the anchor piece and one plant, all in the palette.",
    mustHave: names(style.mustHave, 6),
  });

  // A picked style brings its own palette: the crew works to it as given, whatever the lead answered (or failed to).
  const look = crewStyle(brief.style);
  const plan: CrewPlan = { concept: clipSentences(src.concept, 400) || `A room for this brief: ${clip(brief.text, 300)}`, palette: look ? look.palette.map((c) => ({ ...c })) : palette, zones, tasks };
  const shopping = normalizeShopping(src.shopping, brief);
  if (shopping) plan.shopping = shopping;
  const pieces = normalizePieces(src.pieces, zones, scene);
  if (pieces.length) {
    plan.pieces = pieces;
    // A designer's must-haves are the new pieces the floor plan gives its zone.
    for (const task of tasks) if (task.role === "designer") task.mustHave = pieces.filter((p) => p.zoneId === task.zoneId && !p.existingId).map((p) => p.name).slice(0, 12);
  }
  return plan;
}

/** Most pieces a floor plan may hold: more than this in one room is not a plan. */
export const MAX_PIECES = 24;

/**
 * The floor plan's pieces from whatever the lead returned: numbers made finite and sane, each piece given the zone
 * it names (or the one it stands in), unique names, stable ids. An existing item keeps its own size.
 */
export function normalizePieces(raw: unknown, zones: CrewZone[], scene: CrewScene): CrewPiece[] {
  const out: CrewPiece[] = [];
  const taken: string[] = [];
  const usedExisting = new Set<string>();
  const clampN = (v: unknown, lo: number, hi: number, fallback: number) => (finite(v) ? Math.max(lo, Math.min(hi, v)) : fallback);
  for (const p of list(raw)) {
    if (out.length >= MAX_PIECES || !isObj(p) || !finite(p.x) || !finite(p.z)) continue;
    const existing = typeof p.existingId === "string" && p.existingId.trim() ? scene.items.find((it) => it.id === (p.existingId as string).trim()) : undefined;
    if (existing && (usedExisting.has(existing.id) || existing.mount !== "floor" || existing.supportId)) continue;
    const x = r2(clampN(p.x, -scene.room.width / 2, scene.room.width / 2, 0));
    const z = r2(clampN(p.z, -scene.room.depth / 2, scene.room.depth / 2, 0));
    const key = String(p.zone ?? p.zoneId ?? "").trim().toLowerCase();
    const zone = zones.find((zn) => zn.id.toLowerCase() === key || zn.name.toLowerCase() === key) ?? zones.find((zn) => inRect({ x, z }, zn.rect, 0)) ?? zones[0];
    if (!zone) continue;
    const name = uniqueName(String(existing?.name ?? p.name ?? ""), taken, `Piece ${out.length + 1}`);
    const deg = finite(p.rotationDeg) ? ((((Math.round(p.rotationDeg) % 360) + 540) % 360) - 180) : 0;
    const piece: CrewPiece = {
      id: `piece-${out.length + 1}`,
      name: existing ? existing.name : name.charAt(0).toUpperCase() + name.slice(1),
      zoneId: zone.id,
      x,
      z,
      w: existing ? r2(existing.dims.w) : r2(clampN(p.w, 0.2, 4, 0.6)),
      d: existing ? r2(existing.dims.d) : r2(clampN(p.d, 0.2, 4, 0.6)),
      h: existing ? r2(existing.dims.h) : r2(clampN(p.h, 0.1, 3, 0.75)),
      rotationDeg: deg === -180 ? 180 : deg,
    };
    if (existing) {
      piece.existingId = existing.id;
      usedExisting.add(existing.id);
    }
    out.push(piece);
  }
  return out;
}

/** Ids of the items the lead wants taken out, when the client does not keep what is in the room. */
export function planRemovals(raw: unknown, scene: CrewScene, brief: CrewBrief): string[] {
  if (brief.keepExisting || !isObj(raw)) return [];
  const ids = new Set(scene.items.map((it) => it.id));
  return [...new Set(list(raw.removeExistingIds).filter((id): id is string => typeof id === "string" && ids.has(id)))];
}

function normalizeShopping(raw: unknown, brief: CrewBrief): CrewShoppingItem | null {
  if (!brief.shop || !isObj(raw)) return null;
  const query = clip(raw.query, 200);
  const forItemName = clip(raw.forItemName, 60);
  if (!query || !forItemName) return null;
  const budget = budgetOf(brief);
  const asked = finite(raw.maxPrice) && raw.maxPrice > 0 ? raw.maxPrice : undefined;
  // One product can never cost more than the whole budget.
  const maxPrice = asked !== undefined && budget !== undefined ? Math.min(asked, budget) : (asked ?? budget);
  return { query, forItemName, ...(maxPrice !== undefined ? { maxPrice: wholeCents(maxPrice) } : {}) };
}

/** A price cut down to whole cents, never rounded up. (The nudge is for 19.99, which × 100 is 1998.9999999999998.) */
function wholeCents(price: number): number {
  const cents = Math.floor(price * 100 + 1e-6);
  return (cents / 100 > price ? cents - 1 : cents) / 100;
}

/** The plan when the lead gave none: one zone, the whole room. */
export function fallbackPlan(scene: CrewScene, brief: CrewBrief): CrewPlan {
  return normalizePlan(null, scene, brief);
}

/**
 * The lanes of a run that work to the plan, in the order they first work: lead, one designer per zone, shopper (if
 * any), stylist, inspector. (The placement consultant works before there is a plan: consultantInfo.)
 */
export function crewRoster(plan: CrewPlan): CrewAgentInfo[] {
  const designers = plan.zones.map((zone, i): CrewAgentInfo => {
    const task = plan.tasks.find((t) => t.role === "designer" && t.zoneId === zone.id);
    return { id: `designer-${i + 1}`, role: "designer", name: zone.name, color: LANE_COLORS.designers[i % MAX_ZONES], zoneId: zone.id, task: task?.title ?? designerTitle(zone.name) };
  });
  return [
    leadInfo(),
    ...designers,
    ...(plan.shopping ? [{ id: "shopper", role: "shopper", name: "Shopper", color: LANE_COLORS.shopper, task: `Find a real ${plan.shopping.forItemName.toLowerCase()}` } satisfies CrewAgentInfo] : []),
    { id: "stylist", role: "stylist", name: "Stylist", color: LANE_COLORS.stylist, task: "Style the room" },
    { id: "inspector", role: "inspector", name: "Inspector", color: LANE_COLORS.inspector, task: "Inspect the room" },
  ];
}

export function leadInfo(): CrewAgentInfo {
  return { id: "lead", role: "lead", name: "Lead designer", color: LANE_COLORS.lead, task: "Plan the room" };
}

/** The placement consultant's lane: it reads the lead's floor plan before anyone builds. */
export function consultantInfo(): CrewAgentInfo {
  return { id: "consultant", role: "consultant", name: "Feng shui consultant", color: LANE_COLORS.consultant, task: "Review the plan: flow and placement" };
}

/** A lane as the Workspace knows it (designers with their zone). */
export function agentCtx(info: CrewAgentInfo, plan: CrewPlan): AgentCtx {
  const zone = info.zoneId ? plan.zones.find((z) => z.id === info.zoneId) : undefined;
  return { id: info.id, role: info.role, name: info.name, ...(zone ? { zone } : {}) };
}

// ---------- tools ----------

/**
 * One action as apply_actions takes it. The chat's action shapes are the guide the model sees (every field and what
 * it means), not a gate: they were written for structured output, where every field is forced, and as a tool input
 * one left-out field would refuse the whole batch before the handler ran, with nothing in the lane. So anything
 * with a type gets through, and Workspace.apply judges each action on its own and says why one was skipped.
 */
const ActionInSchema = z.union([ChatActionOutSchema, z.looseObject({ type: z.string() })]);

const toolLine = (ctx: CrewContext, agentId: string, tool: string, summary: string, chips?: Extract<CrewEventBody, { type: "agent.tool" }>["chips"]) =>
  ctx.emit({ type: "agent.tool", agentId, tool, summary, ...(chips?.length ? { chips } : {}) });

function sceneObject(ctx: CrewContext): unknown {
  return JSON.parse(ctx.ws.sceneJson());
}

/** A point just inside the room at the middle of an opening (to tell whose zone a door or window is in). */
function openingPoint(room: Room, openingId: string): { x: number; z: number } | null {
  const o = room.openings.find((op) => op.id === openingId);
  if (!o) return null;
  const along = (o.wall === "north" || o.wall === "south" ? -room.width / 2 : -room.depth / 2) + o.offset;
  const inset = 0.3;
  if (o.wall === "north") return { x: along, z: -room.depth / 2 + inset };
  if (o.wall === "south") return { x: along, z: room.depth / 2 - inset };
  if (o.wall === "west") return { x: -room.width / 2 + inset, z: along };
  return { x: room.width / 2 - inset, z: along };
}

/** Whether a finding is this agent's business: its own to fix, about its items, or about something in its zone. */
function involves(ctx: CrewContext, agent: AgentCtx, f: CrewFinding, scene: CrewScene): boolean {
  if (f.ownerAgentId === agent.id) return true;
  if (f.itemIds.some((id) => ctx.ws.ownerOf(id) === agent.id)) return true;
  const zone = agent.zone;
  if (!zone) return false;
  const items = scene.items.filter((it) => f.itemIds.includes(it.id));
  if (items.some((it) => inRect(it.position, zone.rect))) return true;
  // "door-blocked:<doorId>:<itemId>": a door in my zone blocked by someone else's item is mine to raise with them.
  const opening = scene.room.openings.find((o) => f.id.startsWith(`${f.kind}:${o.id}:`));
  const at = opening ? openingPoint(scene.room, opening.id) : null;
  return !!at && inRect(at, zone.rect);
}

const ownerLabel = (ctx: CrewContext, itemId: string): string => {
  const owner = ctx.ws.ownerOf(itemId);
  return owner === "user" ? "user" : (ctx.roster.find((a) => a.id === owner)?.name ?? owner);
};

function findingOut(ctx: CrewContext, f: CrewFinding, scene: CrewScene) {
  const owner = f.ownerAgentId ? ctx.roster.find((a) => a.id === f.ownerAgentId) : undefined;
  return {
    id: f.id,
    kind: f.kind,
    severity: f.severity,
    message: f.message,
    items: f.itemIds.map((id) => ({ id, name: scene.items.find((it) => it.id === id)?.name ?? id, owner: ownerLabel(ctx, id) })),
    owner: owner ? { id: owner.id, name: owner.name } : null,
  };
}

const budgetOf = (brief: CrewBrief) => (finite(brief.budgetUsd) && brief.budgetUsd > 0 ? brief.budgetUsd : undefined);

/**
 * The four tools of a designer, the stylist and a fix stint, always in this order (the tool list is part of the
 * cached prompt prefix, so nothing in a definition depends on the agent; only the handlers know who is calling).
 */
export function workerTools(ctx: CrewContext, agent: AgentCtx): CrewTool[] {
  const you = { id: agent.id, name: agent.name, role: agent.role };
  const zone = agent.zone ? { name: agent.zone.name, ...agent.zone.rect } : null;
  return [
    {
      name: "get_scene",
      description: WORKER_TOOL_TEXT.get_scene,
      input: {},
      handler: () => {
        const inbox = ctx.ws.takeInbox(agent.id);
        toolLine(ctx, agent.id, "get_scene", "Looked at the room");
        return json({ you, zone, inbox, scene: sceneObject(ctx), map: ctx.ws.map() });
      },
    },
    {
      name: "apply_actions",
      description: WORKER_TOOL_TEXT.apply_actions,
      input: { actions: z.array(ActionInSchema).describe(WORKER_TOOL_TEXT.actions) },
      handler: (args) => {
        const out = ctx.ws.apply(agent, args.actions);
        // The workspace reports a batch that ran and a rollback itself; a call where nothing could run would
        // otherwise leave no trace in the lane.
        if (!out.results.length && !out.rejected) {
          const chips = out.skipped.slice(0, 6).map((s) => ({ status: "failed" as const, label: s.type, note: s.reason }));
          toolLine(ctx, agent.id, "apply_actions", out.skipped.length ? `Nothing applied: ${plural(out.skipped.length, "action")} skipped` : "Nothing to apply", chips);
        }
        return json({
          results: out.results.map(({ status, label, note }) => ({ status, label, ...(note ? { note } : {}) })),
          skipped: out.skipped,
          created: out.created,
          ...(out.rejected ? { rejected: out.rejected } : {}),
          inbox: out.inbox,
        });
      },
    },
    {
      name: "check_layout",
      description: WORKER_TOOL_TEXT.check_layout,
      input: {},
      handler: () => {
        const inbox = ctx.ws.takeInbox(agent.id);
        const scene = ctx.ws.snapshot();
        const check = ctx.ws.check(ctx.plan, budgetOf(ctx.brief));
        const mine = check.findings.filter((f) => involves(ctx, agent, f, scene));
        toolLine(ctx, agent.id, "check_layout", mine.length ? `Checked the layout: ${plural(mine.length, "issue")}` : "Checked the layout: all clear");
        return json({ findings: mine.map((f) => ({ ...findingOut(ctx, f, scene), yours: f.ownerAgentId === agent.id })), passed: check.passed, inbox });
      },
    },
    {
      name: "send_note",
      description: WORKER_TOOL_TEXT.send_note,
      input: { to: z.string().describe(WORKER_TOOL_TEXT.to), text: z.string().describe(WORKER_TOOL_TEXT.text) },
      handler: (args) => {
        const key = clip(args.to, 80).toLowerCase();
        const to = ctx.roster.find((a) => a.id.toLowerCase() === key || a.name.toLowerCase() === key);
        const text = clip(args.text, 600);
        const crew = ctx.roster.filter((a) => a.id !== agent.id).map((a) => `${a.name} (${a.id})`);
        if (!to || to.id === agent.id) return json({ delivered: false, reason: `Nobody else on the crew is called "${clip(args.to, 80)}". The crew: ${crew.join(", ")}.` });
        if (!text) return json({ delivered: false, reason: "The note is empty." });
        const reachable = to.role === "designer" || to.role === "stylist" || (to.role === "lead" && !!ctx.plan.pieces?.length);
        if (!reachable) return json({ delivered: false, reason: `${to.name} does not change the room. Write to the designer or stylist who owns the item.` });
        // The workspace emits the note when it reaches the lane; a member who has not started gets it on starting.
        if (!ctx.ws.postNote(agent, to.id, text)) toolLine(ctx, agent.id, "send_note", `Left a note for ${to.name}, who starts later`);
        return json({ delivered: true, to: to.name });
      },
    },
  ];
}

// ---------- the agents ----------

function workerSpec(ctx: CrewContext, agent: AgentCtx, prompt: string): AgentSpec {
  return { agentId: agent.id, system: WORKER_SYSTEM, prompt, tools: workerTools(ctx, agent), ...AGENT_LIMITS.worker };
}

/** The plan a run goes on with, what it takes out of the room, and a line for the lane when the answer was set aside. */
export interface SettledPlan {
  plan: CrewPlan;
  removed: string[];
  note?: string;
}

/** A floor plan the lead tried, as it sent it. */
export interface LeadDraft {
  attempt: number;
  pieces: unknown;
  removeExistingIds: string[];
}

/**
 * The plan a run builds from: the lead's answer, unless that answer is not a plan the code passed and one of its
 * tries does better. A lead that changes its plan after the last test builds what it never checked; the tested
 * pieces are then kept, with the answer's own zones, tasks and words.
 */
export function settlePlan(answer: unknown, drafts: LeadDraft[], scene: CrewScene, brief: CrewBrief): SettledPlan {
  const read = (raw: unknown) => {
    const plan = normalizePlan(raw, scene, brief);
    const removed = planRemovals(raw, scene, brief);
    const problems = plan.pieces?.length ? validateDraft(scene, plan.zones, plan.pieces, removed, brief.keepExisting).problems : drafts.length ? ["The answer left the floor plan out"] : [];
    return { plan, removed, problems };
  };
  const own = read(answer);
  if (!own.problems.length || typeof answer !== "object" || answer === null) return { plan: own.plan, removed: own.removed };
  let best = own;
  let from = 0;
  for (const d of drafts) {
    const alt = read({ ...answer, pieces: d.pieces, removeExistingIds: d.removeExistingIds });
    if (alt.problems.length < best.problems.length) [best, from] = [alt, d.attempt];
  }
  if (!from) return { plan: own.plan, removed: own.removed };
  return { plan: best.plan, removed: best.removed, note: `Kept floor plan ${from}, the one that was tested: the answer changed it and had ${plural(own.problems.length, "problem")}` };
}

/**
 * The lead: it drafts the floor plan and has the code check each draft (try_layout) before it answers. Every draft
 * is shown in the lane and drawn on the floor as it is tried.
 */
export function leadSpec(input: {
  brief: CrewBrief;
  scene: CrewScene;
  sceneJson: string;
  emit?: (e: CrewEventBody) => void;
  drafts?: LeadDraft[];
  /** The second pass: the answer the consultant read, and what it asked for. */
  review?: LeadReview;
  /** How many floor plans the run has tried so far: drafts are numbered through. */
  triesSoFar?: number;
}): AgentSpec {
  const { brief, scene } = input;
  let attempt = input.triesSoFar ?? 0;
  const lastTry = attempt + (input.review ? MAX_REVISE_TRIES : MAX_PLAN_TRIES);
  const tools: CrewTool[] = [
    {
      name: "try_layout",
      description: LEAD_TOOL_TEXT.try_layout,
      input: {
        zones: z.array(z.looseObject({ name: z.string(), x1: z.number(), z1: z.number(), x2: z.number(), z2: z.number() })).describe(LEAD_TOOL_TEXT.zones),
        pieces: z.array(z.looseObject({ name: z.string(), zone: z.string(), x: z.number(), z: z.number(), w: z.number(), d: z.number(), h: z.number(), rotationDeg: z.number() })).describe(LEAD_TOOL_TEXT.pieces),
        removeExistingIds: z.array(z.string()).optional().describe(LEAD_TOOL_TEXT.removeExistingIds),
      },
      handler: (args) => {
        // The cap is the tool's own: past it nothing is tested, drawn or counted.
        if (attempt >= lastTry) return json({ ok: false, problems: ["No tries left. Answer now with the best floor plan you tested."], triesLeft: 0 });
        attempt++;
        const draft = normalizePlan({ zones: args.zones, pieces: args.pieces }, scene, brief);
        const pieces = draft.pieces ?? [];
        const removed = planRemovals(args, scene, brief);
        const { problems, scene: room, coverage } = validateDraft(scene, draft.zones, pieces, removed, brief.keepExisting);
        if (!pieces.length) problems.unshift("The draft has no pieces: list every piece of furniture that stands on the floor");
        else input.drafts?.push({ attempt, pieces: args.pieces, removeExistingIds: removed });
        const asked = list(args.removeExistingIds).length;
        if (asked > removed.length) problems.push(brief.keepExisting ? "The client keeps what is in the room: nothing can be removed (removeExistingIds was ignored)" : "Some removeExistingIds are not ids of items in the room and were ignored");
        input.emit?.({ type: "plan.draft", agentId: "lead", attempt, zones: draft.zones, pieces, problems });
        input.emit?.({
          type: "agent.tool",
          agentId: "lead",
          tool: "try_layout",
          summary: problems.length ? `Tried floor plan ${attempt}: ${plural(problems.length, "problem")}` : `Tried floor plan ${attempt}: it works`,
          ...(problems.length ? { chips: problems.slice(0, 6).map((p) => ({ status: "failed" as const, label: clip(p, 140) })) } : {}),
        });
        const last = attempt >= lastTry;
        return json({
          ok: problems.length === 0,
          problems,
          floorCoveredPct: Math.round(coverage * 100),
          advice: placementNotes(room).map((n) => n.message),
          triesLeft: Math.max(0, lastTry - attempt),
          ...(last && problems.length ? { note: "That was the last try. Answer now with the best plan you have, with the remaining problems fixed as well as you can." } : {}),
          zones: draft.zones.map((zn) => ({ name: zn.name, ...zn.rect })),
          map: floorMap(room),
        });
      },
    },
  ];
  const prompt = leadPrompt({ brief, room: scene.room, sceneJson: input.sceneJson, map: floorMap(scene), ...(input.review ? { review: input.review } : {}) });
  return { agentId: "lead", system: LEAD_SYSTEM, prompt, tools, schema: PlanOutSchema, ...(input.review ? AGENT_LIMITS.leadRevise : AGENT_LIMITS.lead) };
}

/**
 * The placement consultant: it reads the lead's floor plan as it would stand (the pieces drawn into the room) with
 * what geometry noticed about it, and answers with the few moves worth making. No tools: it judges, the lead redraws.
 */
export function consultantSpec(input: { brief: CrewBrief; scene: CrewScene; plan: CrewPlan; removed: string[] }): AgentSpec {
  const room = draftScene(input.scene, input.plan.pieces ?? [], input.removed);
  const prompt = consultantPrompt({ brief: input.brief, room: input.scene.room, plan: input.plan, map: floorMap(room), observations: placementNotes(room).map((n) => n.message) });
  return { agentId: "consultant", system: CONSULTANT_SYSTEM, prompt, tools: [], schema: ConsultSchema, ...AGENT_LIMITS.consultant };
}

/** How many placement observations a plan draws: what the consultant's review is measured by. */
export function placementCount(scene: CrewScene, settled: { plan: CrewPlan; removed: string[] }): number {
  return placementNotes(draftScene(scene, settled.plan.pieces ?? [], settled.removed)).length;
}

/**
 * The lead called back during the inspection: the worker's tools with nobody's zone and every piece its to move.
 * What it changes becomes the floor plan (Workspace.apply).
 */
export function leadFixSpec(ctx: CrewContext, agent: AgentCtx, order: FixOrder, notes: Notes = []): AgentSpec {
  return { agentId: agent.id, system: WORKER_SYSTEM, prompt: leadFixPrompt({ ...workerInput(ctx, agent, notes), order, map: ctx.ws.map() }), tools: workerTools(ctx, agent), ...AGENT_LIMITS.leadFix };
}

type Notes = Array<{ from: string; text: string }>;

const workerInput = (ctx: CrewContext, agent: AgentCtx, notes: Notes) => ({
  agent,
  brief: ctx.brief,
  plan: ctx.plan,
  room: ctx.ws.snapshot().room,
  roster: rosterEntries(ctx.roster),
  sceneJson: ctx.ws.sceneJson(),
  notes,
  map: ctx.ws.map(),
});

export function designerSpec(ctx: CrewContext, agent: AgentCtx, task: CrewTask, notes: Notes = []): AgentSpec {
  // A designer always has a zone (normalizePlan gives every designer task one).
  const zone = agent.zone ?? ctx.plan.zones[0];
  return workerSpec(ctx, agent, designerPrompt({ ...workerInput(ctx, agent, notes), zone, task }));
}

export function stylistSpec(ctx: CrewContext, agent: AgentCtx, task: CrewTask, notes: Notes = []): AgentSpec {
  return workerSpec(ctx, agent, stylistPrompt({ ...workerInput(ctx, agent, notes), task }));
}

/** A worker called back after an inspection: same system prompt and tools, a narrow task. */
export function fixSpec(ctx: CrewContext, agent: AgentCtx, order: FixOrder, notes: Notes = []): AgentSpec {
  const role = agent.role === "stylist" ? "stylist" : "designer";
  return workerSpec(ctx, agent, fixPrompt({ ...workerInput(ctx, agent, notes), role, zone: agent.zone, order }));
}

export interface ShopperDeps {
  searchProducts: AiProvider["searchProducts"];
  signal: AbortSignal;
  /** What the search cost (USD), as the provider reports it: it is not in the shopper agent's own cost. */
  onSearchCost?: (usd: number) => void;
}

/**
 * The placeholder a product is for: the shape named exactly as the plan says (the designer is told to name it so),
 * else one whose main noun matches ("Oak desk" for "desk"). The newest, the crew's own before the user's.
 */
function findPlaceholder(ctx: CrewContext, forItemName: string): PlacedItem | undefined {
  const shapes = ctx.ws.snapshot().items.filter((it) => !it.hidden && !it.product);
  const want = forItemName.trim().toLowerCase();
  const exact = shapes.filter((it) => it.name.trim().toLowerCase() === want);
  // By noun alone, "reading chair" would also be the desk chair placed after it.
  const matches = exact.length ? exact : shapes.filter((it) => nameMatches(forItemName, it.name));
  return [...matches].reverse().find((it) => ctx.ws.ownerOf(it.id) !== "user") ?? matches[matches.length - 1];
}

function candidateOut(c: ProductCandidate, index: number, placeholder: PlacedItem | undefined, maxPrice: number | undefined) {
  return {
    index,
    name: c.name,
    retailer: c.retailer,
    ...(finite(c.price) ? { price: c.price, currency: c.currency ?? "USD", ...(maxPrice ? { withinCap: c.price <= maxPrice } : {}) } : {}),
    dims: { w: r2(c.dims.w), h: r2(c.dims.h), d: r2(c.dims.d) },
    dimsSource: c.dimsSource,
    colors: c.colors.map((s) => s.name).slice(0, 4),
    style: c.style.slice(0, 5),
    ...(c.summary ? { summary: clip(c.summary, 200) } : {}),
    ...(placeholder ? { vsPlaceholder: { widerBy: r2(c.dims.w - placeholder.dims.w), deeperBy: r2(c.dims.d - placeholder.dims.d) } } : {}),
  };
}

export function shopperSpec(ctx: CrewContext, agent: AgentCtx, shopping: CrewShoppingItem, deps: ShopperDeps): AgentSpec {
  let searched = false;
  let found: ProductCandidate[] = [];
  let placed = false;
  const listing = () => {
    const placeholder = findPlaceholder(ctx, shopping.forItemName);
    return found.map((c, i) => candidateOut(c, i, placeholder, shopping.maxPrice));
  };
  const tools: CrewTool[] = [
    {
      name: "search_products",
      description: SHOPPER_TOOL_TEXT.search_products,
      input: { query: z.string().describe(SHOPPER_TOOL_TEXT.query), maxPrice: z.number().describe(SHOPPER_TOOL_TEXT.maxPrice) },
      handler: async (args) => {
        // One search per run: it is the slow and costly step, with its own caps in the provider.
        if (searched) return json({ candidates: listing(), notes: "The one search of this run is used up: choose from these candidates." });
        searched = true;
        const scene = ctx.ws.snapshot();
        const placeholder = findPlaceholder(ctx, shopping.forItemName);
        const query = clip(args.query, 200) || shopping.query;
        // The plan's cap (the client's budget) is the most the shopper may ask for; it may ask for less.
        const asked = finite(args.maxPrice) && args.maxPrice > 0 ? args.maxPrice : undefined;
        const maxPrice = asked && shopping.maxPrice ? Math.min(asked, shopping.maxPrice) : (asked ?? shopping.maxPrice);
        const request: ProductSearchRequest = {
          query,
          ...(maxPrice ? { maxPrice } : {}),
          room: { width: scene.room.width, depth: scene.room.depth, height: scene.room.height },
          ...(placeholder ? { target: { name: placeholder.name, mount: placeholder.mount, dims: placeholder.dims } } : {}),
          roomItems: scene.items.filter((it) => !it.hidden).slice(-20).map((it) => ({ name: it.name, dims: it.dims, color: it.color })),
          // The cap and mount are the plan's, not words to be read out of the query again.
          exactFilters: true,
        };
        toolLine(ctx, agent.id, "search_products", `Searching the web for "${query}" (this takes a few minutes)`);
        try {
          const res = await deps.searchProducts(request, deps.signal, deps.onSearchCost);
          found = res.candidates ?? [];
          ctx.ws.setCandidates(found);
          const chips = found.slice(0, 6).map((c) => ({ status: "ok" as const, label: `${finite(c.price) ? `$${Math.round(c.price)} · ` : ""}${c.name}`, ...(c.colors[0] ? { swatch: c.colors[0].hex } : {}) }));
          toolLine(ctx, agent.id, "search_products", found.length ? `Found ${plural(found.length, "product")}` : "The search found nothing", chips);
          return json({ candidates: listing(), ...(res.notes ? { notes: clip(res.notes, 300) } : {}) });
        } catch (err) {
          toolLine(ctx, agent.id, "search_products", `The search failed: ${errorText(err)}`);
          return json({ candidates: [], notes: `The search failed: ${errorText(err)}. There is no second search: finish without placing anything.` });
        }
      },
    },
    {
      name: "get_scene",
      description: SHOPPER_TOOL_TEXT.get_scene,
      input: {},
      handler: () => {
        const placeholder = findPlaceholder(ctx, shopping.forItemName);
        toolLine(ctx, agent.id, "get_scene", "Looked at the room");
        return json({
          you: { id: agent.id, name: agent.name, role: agent.role },
          placeholder: placeholder ? { id: placeholder.id, name: placeholder.name, dims: placeholder.dims, owner: ownerLabel(ctx, placeholder.id) } : null,
          scene: sceneObject(ctx),
        });
      },
    },
    {
      name: "place_product",
      description: SHOPPER_TOOL_TEXT.place_product,
      input: { index: z.number().describe(SHOPPER_TOOL_TEXT.index) },
      handler: (args) => {
        if (placed) return json({ placed: false, reason: "A product is already in the room: one per run." });
        const index = finite(args.index) ? Math.round(args.index) : -1;
        const candidate = found[index];
        if (!candidate) return json({ placed: false, reason: found.length ? `There is no candidate ${index}: the indexes run from 0 to ${found.length - 1}.` : "There are no search results to place." });
        const budget = budgetOf(ctx.brief);
        if (budget !== undefined && finite(candidate.price) && candidate.price > budget) {
          return json({ placed: false, reason: `${candidate.name} costs $${candidate.price}, more than the client's whole budget of $${budget}: choose a candidate within it, or finish without a product.` });
        }
        const placeholder = findPlaceholder(ctx, shopping.forItemName);
        // Without the placeholder there is no spot that is known to be free and right, and nobody could move the product afterwards.
        if (!placeholder) return json({ placed: false, reason: `No item named "${shopping.forItemName}" is in the room yet: the designers may still be placing it. Call get_scene and try once more; if it is still missing, finish without placing.` });
        const out = ctx.ws.placeCandidate(agent, index, placeholder.id);
        const ok = out.created.length > 0;
        if (!ok) {
          const reason = out.skipped[0]?.reason ?? out.results.find((r) => r.status === "failed")?.note ?? "the product could not be placed";
          toolLine(ctx, agent.id, "place_product", `Could not place ${candidate.name}: ${reason}`);
          return json({ placed: false, reason });
        }
        placed = true;
        const price = finite(candidate.price) ? ` ($${Math.round(candidate.price)})` : "";
        toolLine(ctx, agent.id, "place_product", `Placed ${candidate.name}${price} in place of ${placeholder.name}`, out.results);
        return json({
          placed: true,
          product: { id: out.created[0].id, name: candidate.name, ...(finite(candidate.price) ? { price: candidate.price } : {}), dims: candidate.dims },
          replaced: { name: placeholder.name, dims: placeholder.dims },
          results: out.results.map(({ status, label, note }) => ({ status, label, ...(note ? { note } : {}) })),
        });
      },
    },
  ];
  const prompt = shopperPrompt({ brief: ctx.brief, plan: ctx.plan, shopping, room: ctx.ws.snapshot().room, sceneJson: ctx.ws.sceneJson() });
  return { agentId: agent.id, system: SHOPPER_SYSTEM, prompt, tools, ...AGENT_LIMITS.shopper };
}

export function inspectorSpec(ctx: CrewContext, agent: AgentCtx, round: number, fixRoundsLeft: number): AgentSpec {
  const tools: CrewTool[] = [
    {
      name: "run_checks",
      description: INSPECTOR_TOOL_TEXT.run_checks,
      input: {},
      handler: () => {
        const scene = ctx.ws.snapshot();
        const check = ctx.ws.check(ctx.plan, budgetOf(ctx.brief));
        toolLine(ctx, agent.id, "run_checks", check.findings.length ? `Checked the layout: ${plural(check.findings.length, "issue")}` : "Checked the layout: all clear");
        return json({ findings: check.findings.map((f) => findingOut(ctx, f, scene)), passed: check.passed });
      },
    },
    {
      name: "get_scene",
      description: INSPECTOR_TOOL_TEXT.get_scene,
      input: {},
      handler: () => {
        toolLine(ctx, agent.id, "get_scene", "Looked at the room");
        return json({
          crew: ctx.roster.filter((a) => a.role === "designer" || a.role === "stylist" || (a.role === "lead" && !!ctx.plan.pieces?.length)).map((a) => ({ id: a.id, name: a.name, role: a.role })),
          zones: ctx.plan.zones.map((z) => ({ name: z.name, ...z.rect, purpose: z.purpose, designer: ctx.roster.find((a) => a.zoneId === z.id)?.id ?? null })),
          scene: sceneObject(ctx),
          map: ctx.ws.map(),
        });
      },
    },
  ];
  const prompt = inspectorPrompt({ brief: ctx.brief, plan: ctx.plan, room: ctx.ws.snapshot().room, roster: rosterEntries(ctx.roster), round, fixRoundsLeft });
  return { agentId: agent.id, system: INSPECTOR_SYSTEM, prompt, tools, schema: VerdictSchema, ...AGENT_LIMITS.inspector };
}
