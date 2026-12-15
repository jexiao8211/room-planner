// Design crew: the one scene every agent of a run works in, and the rules that keep them out of each other's way
// (see CREW-SPEC.md). It holds a headless planner store and applies an agent's actions with the same sanitizer and
// executor the chat uses. Every call is synchronous, so one agent's batch is applied as a whole before another's.
import type { StoreApi } from "zustand/vanilla";
import type { ChatAction, PlacedItem, ProductCandidate, Units } from "../../src/shared/types";
import type { CrewChip, CrewEventBody, CrewFinding, CrewPlan, CrewRole, CrewScene, CrewTask, CrewZone } from "../../src/shared/crewTypes";
import { createPlannerStore, type PlannerState } from "../../src/state/store";
import { buildChatScene } from "../../src/ui/chat/buildScene";
import { MAX_ACTIONS, chipStatus, executeActions, type ActionResult } from "../../src/ui/chat/executeActions";
import { chatSceneJson } from "../prompts";
import { sanitizeChatActions } from "../sanitizeChat";
import { runChecks } from "./checks";
import { amendPieces, checkPlan, floorMap, matchPieces, routeFindings } from "./floorplan";
import { runLayoutChecks } from "./layout";

export interface AgentCtx {
  id: string;
  role: CrewRole;
  name: string;
  zone?: CrewZone;
}

export interface ApplyOutcome {
  /** One per action that ran, in order. */
  results: CrewChip[];
  /** Actions left out before running, with the reason (unknown id, not allowed for this role, someone else's item). */
  skipped: Array<{ type: string; reason: string }>;
  /** Items this call created: id, name and where they ended up. */
  created: Array<{ id: string; name: string; x: number; z: number }>;
  /** Set when the whole batch was rolled back (see zone rule). */
  rejected?: string;
  /** Notes other agents left for this agent since its last call (delivered once). */
  inbox: Array<{ from: string; text: string }>;
}

type Note = { from: string; text: string };

/** How far outside its zone (m) a floor item's center may be before a designer's batch is rolled back. */
export const ZONE_TOLERANCE = 0.1;
const NOTE_CHARS = 600;

/** What a crew agent may do to the scene. Everything else the chat can do belongs to the user or the shopper. */
const ALLOWED = new Set<string>([
  "addShape",
  "move",
  "rotate",
  "resize",
  "recolor",
  "rename",
  "remove",
  "duplicate",
  "setRoom",
  "setMount",
  "setHeight",
  "hang",
  "setLighting",
  "setLight",
  "setWindow",
]);
/** Why not, by action type in lower case (the model's spelling of a type is not trusted). */
const NOT_FOR_THE_CREW: Record<string, string> = {
  search: "finding real products is the shopper's job",
  addcandidate: "placing a product is the shopper's job",
  previewcandidate: "placing a product is the shopper's job",
  select: "there is no selection in a crew run",
  camera: "the camera is the user's",
  undo: "there is no undo in a crew run: change it back with another action",
  sethidden: "the crew doesn't hide items: remove your own or leave it",
  setopening: "doors and windows stay as they are",
  saveversion: "saved versions are the user's",
  restoreversion: "saved versions are the user's",
};
/** Changes only an item's owner may make (a designer may also move and turn a "user" item in its zone). */
const OWNER_ONLY = new Set<string>(["move", "rotate", "resize", "remove", "duplicate", "setMount", "setHeight", "hang"]);
/** Changes of look: the owner or the stylist. */
const LOOK = new Set<string>(["recolor", "rename", "setLight"]);
const VERB: Record<string, string> = {
  move: "moved",
  rotate: "turned",
  resize: "resized",
  remove: "removed",
  duplicate: "copied",
  setMount: "re-mounted",
  setHeight: "raised or lowered",
  hang: "hung",
  recolor: "recolored",
  rename: "renamed",
  setLight: "given a different light",
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const m2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What an agent holding an id that no longer works needs to hear. */
const STALE_ID_HINT = 'Use ids from get_scene or from "created" (an item that was replaced has a new id; a ref only works inside the call that made it), then send it again.';

/** The item a cleaned action is placed on, under or beside, if any. */
function placementTarget(a: ChatAction): string | undefined {
  const p = "placement" in a ? a.placement : undefined;
  return p && "targetId" in p ? p.targetId : undefined;
}

const inRect = (p: { x: number; z: number }, zone: CrewZone, slack = ZONE_TOLERANCE) =>
  p.x >= zone.rect.x1 - slack && p.x <= zone.rect.x2 + slack && p.z >= zone.rect.z1 - slack && p.z <= zone.rect.z2 + slack;

/** A chat action result as a lane chip: an adjusted chip says how it differs, a failed one why. */
function toChip(r: ActionResult): CrewChip {
  const status = chipStatus(r);
  const chip: CrewChip = { status, label: r.label };
  const note = status === "failed" ? r.error : r.note;
  if (note) chip.note = note;
  if (r.swatch) chip.swatch = r.swatch;
  return chip;
}

/** One plain line for a batch: "Applied 3 changes (1 adjusted), 1 failed". */
function batchSummary(chips: CrewChip[]): string {
  const failed = chips.filter((c) => c.status === "failed").length;
  const adjusted = chips.filter((c) => c.status === "adjusted").length;
  const done = chips.length - failed;
  if (!done) return `${plural(failed, "change")} failed`;
  return `Applied ${plural(done, "change")}${adjusted ? ` (${adjusted} adjusted)` : ""}${failed ? `, ${failed} failed` : ""}`;
}

/** What a call did to the scene, by value: the planner re-creates every item object on some changes (a new wall color). */
interface SceneDiff {
  created: PlacedItem[];
  /** Items that were there before and are different now. */
  changed: Array<{ before: PlacedItem; after: PlacedItem }>;
  removed: PlacedItem[];
  roomChanged: boolean;
}

function diffScenes(before: Pick<PlannerState, "room" | "items">, after: Pick<PlannerState, "room" | "items">): SceneDiff {
  const was = new Map(before.items.map((it) => [it.id, it]));
  const now = new Set(after.items.map((it) => it.id));
  const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  const created: PlacedItem[] = [];
  const changed: SceneDiff["changed"] = [];
  for (const it of after.items) {
    const prev = was.get(it.id);
    if (!prev) created.push(it);
    else if (!same(prev, it)) changed.push({ before: prev, after: it });
  }
  return { created, changed, removed: before.items.filter((it) => !now.has(it.id)), roomChanged: !same(before.room, after.room) };
}

const anyChange = (d: SceneDiff) => d.roomChanged || d.created.length > 0 || d.changed.length > 0 || d.removed.length > 0;

export class Workspace {
  private readonly store: StoreApi<PlannerState>;
  private readonly keepExisting: boolean;
  private readonly emit: (e: CrewEventBody) => void;
  /** Item id → the agent id that created it. Items without an entry were in the room at the start: "user". */
  private readonly owners = new Map<string, string>();
  /** Product item id → the name of the placeholder it replaced (so it still counts as the task's "Desk"). */
  private readonly aliases = new Map<string, string>();
  private readonly agents = new Map<string, AgentCtx>();
  private readonly inboxes = new Map<string, Note[]>();
  /** Notes for an agent nobody has registered yet (a designer writing to the stylist before it starts). */
  private held: Array<{ from: AgentCtx; to: string; text: string }> = [];
  private candidates: ProductCandidate[] = [];
  /** The run's plan once the lead has made it: its floor plan is what check() holds the room to. */
  private plan: CrewPlan | null = null;

  /**
   * `units` are the user's (kept in the run's recording). The scene itself is always metric: the agents are told to
   * work in meters, and the notes the planner writes back to them ("shifted 0.4 m along the wall") must match.
   */
  constructor(start: CrewScene, _units: Units, opts: { keepExisting: boolean; emit: (e: CrewEventBody) => void }) {
    this.store = createPlannerStore({ room: start.room, items: start.items, units: "metric" });
    this.keepExisting = opts.keepExisting;
    this.emit = opts.emit;
  }

  // ---------- reading ----------

  /** Compact scene JSON for a prompt or a tool result: chatSceneJson plus, per item, owner (agent name or "user"). */
  sceneJson(): string {
    const s = this.store.getState();
    const scene = buildChatScene({ units: s.units, room: s.room, items: s.items, selectedId: null });
    // The time of day is the user's context, not the crew's; without it the same scene always reads the same.
    delete scene.now;
    const out = JSON.parse(chatSceneJson(scene)) as { items: Array<{ id: string; owner?: string }> };
    for (const it of out.items) it.owner = this.ownerName(it.id);
    return JSON.stringify(out);
  }

  snapshot(): CrewScene {
    const s = this.store.getState();
    return { room: s.room, items: s.items };
  }

  /** The agent id that owns an item, or "user" for what was in the room at the start. */
  ownerOf(itemId: string): string {
    return this.owners.get(itemId) ?? "user";
  }

  /** The floor seen from above as text (floorplan.ts), for an agent to look at. */
  map(): string {
    return floorMap(this.snapshot());
  }

  /** The plan the room is built to. Its pieces follow the lead's later changes (see apply). */
  setPlan(plan: CrewPlan): void {
    this.plan = plan;
  }

  /**
   * Run the code checks on the current scene: what is plainly wrong (checks.ts), how the room works as a whole
   * (layout.ts) and, when the plan has a floor plan, whether the room is built to it (floorplan.ts). With a floor
   * plan each finding about where things stand goes to whoever can act on it: see routeFindings.
   */
  check(plan?: CrewPlan, budgetUsd?: number): { findings: CrewFinding[]; passed: string[] } {
    const scene = this.snapshot();
    const ctx = {
      plan,
      budgetUsd,
      ownerOf: (id: string) => this.ownerOf(id),
      taskOwner: (task: CrewTask) => this.agentForTask(task),
      aliasOf: (id: string) => this.aliases.get(id),
      ...(this.keepExisting ? { kept: (id: string) => this.ownerOf(id) === "user" } : {}),
    };
    const base = runChecks(scene, ctx);
    const layout = runLayoutChecks(scene, ctx);
    let findings = [...base.findings, ...layout.findings];
    let passed = [...base.passed, ...layout.passed];
    if (plan?.pieces?.length) {
      const planCtx = { ownerOf: ctx.ownerOf, aliasOf: ctx.aliasOf, designerOf: (zoneId: string) => [...this.agents.values()].find((a) => a.role === "designer" && a.zone?.id === zoneId)?.id };
      const built = checkPlan(plan, scene, planCtx);
      // A designer's must-haves are its pieces of the floor plan, and checkPlan says which of those is missing.
      const designerTasks = new Set(plan.tasks.filter((t) => t.role === "designer").map((t) => t.id));
      const hadMissing = findings.some((f) => f.kind === "missing-item");
      findings = findings.filter((f) => !(f.kind === "missing-item" && designerTasks.has(f.id.split(":")[1])));
      const pieceMissing = built.findings.some((f) => f.id.endsWith(":missing"));
      // A planned piece nobody built is missing, whatever the check by name found (the client's own desk is not the new one).
      if (pieceMissing) passed = passed.filter((name) => name !== "Nothing missing");
      else if (hadMissing && !findings.some((f) => f.kind === "missing-item")) passed.push("Nothing missing");
      findings = [...routeFindings(findings, plan, scene, built.matched, planCtx), ...built.findings];
      if (!built.findings.length) passed.push("Built to the floor plan");
    }
    return { findings, passed };
  }

  // ---------- agents and notes ----------

  /** So notes and owners resolve to names. Notes written to this agent before it was known are delivered now. */
  registerAgent(agent: AgentCtx): void {
    this.agents.set(agent.id, agent);
    const waiting = this.held.filter((n) => this.findAgent(n.to)?.id === agent.id);
    this.held = this.held.filter((n) => !waiting.includes(n));
    for (const n of waiting) this.deliver(n.from, agent, n.text);
  }

  /** A registered agent by id, or by its lane name ("Sleep zone", any case). */
  findAgent(nameOrId: string): AgentCtx | undefined {
    const key = String(nameOrId ?? "").trim();
    return this.agents.get(key) ?? [...this.agents.values()].find((a) => a.name.toLowerCase() === key.toLowerCase() || a.id.toLowerCase() === key.toLowerCase());
  }

  /**
   * Leave a note for another agent (by id or lane name); it reads it with its next apply / takeInbox. Emits
   * agent.note. Returns false when nobody by that name is registered yet: the note is held and delivered (and
   * emitted) when that agent registers.
   */
  postNote(from: AgentCtx, toAgentId: string, text: string): boolean {
    if (!this.agents.has(from.id)) this.registerAgent(from);
    const body = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, NOTE_CHARS);
    if (!body) return false;
    const to = this.findAgent(toAgentId);
    if (!to) {
      this.held.push({ from, to: String(toAgentId ?? ""), text: body });
      return false;
    }
    this.deliver(from, to, body);
    return true;
  }

  /** The agent's unread notes (delivered once): for get_scene, which has no apply call to carry them. */
  takeInbox(agentId: string): Note[] {
    const notes = this.inboxes.get(agentId) ?? [];
    this.inboxes.delete(agentId);
    return notes;
  }

  private deliver(from: AgentCtx, to: AgentCtx, text: string): void {
    this.inboxes.set(to.id, [...(this.inboxes.get(to.id) ?? []), { from: from.name, text }]);
    this.emit({ type: "agent.note", agentId: from.id, toAgentId: to.id, text });
  }

  private ownerName(itemId: string): string {
    const owner = this.ownerOf(itemId);
    return owner === "user" ? "user" : (this.agents.get(owner)?.name ?? owner);
  }

  /** The agent that works on a task: the designer of its zone, or the stylist. */
  private agentForTask(task: CrewTask): string | undefined {
    const all = [...this.agents.values()];
    if (task.role === "stylist") return all.find((a) => a.role === "stylist")?.id;
    return all.find((a) => a.role === "designer" && !!task.zoneId && a.zone?.id === task.zoneId)?.id;
  }

  // ---------- changing the scene ----------

  /**
   * Apply one agent's batch of chat actions. Actions the rules refuse are left out (and reported as conflicts);
   * the rest run together. A designer's batch that leaves a floor item outside its zone is rolled back whole.
   */
  apply(agent: AgentCtx, rawActions: unknown): ApplyOutcome {
    this.registerAgent(agent);
    const inbox = this.takeInbox(agent.id);
    const raw: unknown[] = Array.isArray(rawActions) ? rawActions : isObj(rawActions) && Array.isArray(rawActions.actions) ? rawActions.actions : [];
    const skipped: ApplyOutcome["skipped"] = [];
    const typeOf = (a: unknown) => (isObj(a) && typeof a.type === "string" ? a.type.trim() : "action");

    if (agent.role === "inspector") {
      for (const a of raw) skipped.push({ type: typeOf(a), reason: "the inspector never edits the room: assign the fix to the item's owner" });
      if (raw.length) this.emit({ type: "conflict", agentId: agent.id, message: "The inspector never edits the room", itemIds: [] });
      return { results: [], skipped, created: [], inbox };
    }

    // 1) Action types the crew doesn't have, before the sanitizer gives them a less useful reason.
    const usable = raw.filter((a) => {
      const type = typeOf(a);
      const why = NOT_FOR_THE_CREW[type.toLowerCase()];
      if (!why) return true;
      skipped.push({ type, reason: `not available to the crew: ${why}` });
      this.emit({ type: "conflict", agentId: agent.id, message: `"${type}" is not available to the crew: ${why}`, itemIds: [] });
      return false;
    });

    // 2) The chat's own cleaning: ids and names resolved against the scene, numbers clamped.
    const before = this.store.getState();
    const clean = sanitizeChatActions(usable, buildChatScene({ units: before.units, room: before.room, items: before.items, selectedId: null }));
    skipped.push(...clean.skipped);
    // The chat adds an item whose placement it could not use at a spot the app picks. For the crew that spot is the
    // middle of the room, in somebody's zone or walkway, so the item is left out and the agent told why.
    const unplaced = new Map(clean.placementDrops.map((d) => [clean.actions[d.index], d.reason]));

    // 3) Whose item is it?
    const byId = new Map(before.items.map((it) => [it.id, it]));
    let allowed: ChatAction[] = [];
    for (const action of clean.actions) {
      const why = unplaced.get(action);
      if (why !== undefined) {
        const what = action.type === "addShape" ? `"${action.name}" was not added` : "the copy was not made";
        skipped.push({ type: action.type, reason: `${what}: its placement can't be used (${why}). ${STALE_ID_HINT}` });
        continue;
      }
      const gate = this.gate(agent, action, byId);
      if ("action" in gate) {
        allowed.push(gate.action);
        continue;
      }
      skipped.push({ type: action.type, reason: gate.reason });
      this.emit({ type: "conflict", agentId: agent.id, message: gate.reason, itemIds: gate.itemIds });
    }
    // A ref stands for an item only while the action that makes it runs. One left behind by a refused copy must
    // not reach the executor, which would look the word up as an item's name (and find somebody else's "Desk").
    // The same goes for a placement on or beside it: the executor would add that item at a spot of its own choosing.
    for (let again = true; again; ) {
      again = false;
      const made = new Set(allowed.flatMap((a) => ((a.type === "addShape" || a.type === "duplicate") && a.ref ? [a.ref] : [])));
      const known = (key: string | undefined) => key === undefined || byId.has(key) || made.has(key);
      allowed = allowed.filter((a) => {
        const gone = ["itemId" in a ? a.itemId : undefined, placementTarget(a)].find((key) => !known(key));
        if (gone === undefined) return true;
        skipped.push({ type: a.type, reason: `"${gone}" is not an item in the room, and nothing in this batch makes it` });
        again = true;
        return false;
      });
    }
    if (!allowed.length) return { results: [], skipped, created: [], inbox };

    // 4) Run them, then hold the result against the zone rule before anyone else sees it. Every key is an id or a
    // ref of this batch by now (the sanitizer resolved names), so the executor must not look names up again.
    const plan = this.plan;
    const planCtx = { ownerOf: (id: string) => this.ownerOf(id), aliasOf: (id: string) => this.aliases.get(id) };
    const piecesBefore = agent.role === "lead" && plan?.pieces?.length ? matchPieces(plan.pieces, { room: before.room, items: before.items }, planCtx) : null;
    const results = executeActions(allowed, { planner: this.store, idsOnly: true }).results.map(toChip);
    const unsnapped = this.store.getState();
    const snaps = this.planSnaps(agent, diffScenes(before, unsnapped).created);
    // Turn-and-move pairs, as many whole pairs to a call as the executor takes.
    const perCall = MAX_ACTIONS - (MAX_ACTIONS % 2);
    for (let i = 0; i < snaps.length; i += perCall) executeActions(snaps.slice(i, i + perCall) as never, { planner: this.store, idsOnly: true });
    let diff = diffScenes(before, this.store.getState());
    let rejected = this.zoneBreach(agent, diff);
    // A planned place outside the designer's own zone (a plan that kept that problem) must not cost it the batch,
    // over and over: the pieces then stay where the designer put them, and the zone rule judges that.
    if (rejected && snaps.length) {
      this.store.setState(unsnapped, true);
      diff = diffScenes(before, unsnapped);
      rejected = this.zoneBreach(agent, diff);
    }
    if (rejected) {
      this.store.setState(before, true);
      this.emit({ type: "conflict", agentId: agent.id, message: rejected.short, itemIds: rejected.itemIds.filter((id) => byId.has(id)) });
      return { results: [], skipped, created: [], rejected: rejected.message, inbox };
    }

    this.record(agent, diff);
    this.forget(diff.removed);
    // A batch where every action failed changed nothing, but its lane still shows what was tried.
    this.emit({ type: "agent.tool", agentId: agent.id, tool: "apply_actions", summary: batchSummary(results), chips: results });
    // The lead's changes are changes to the floor plan: its pieces follow the items the lead moved.
    if (piecesBefore && plan) {
      const pieces = amendPieces(plan, piecesBefore, this.snapshot(), diff.created);
      // Putting a piece where the plan already has it (the lead's first moves) changes nothing on the plan.
      if (pieces && JSON.stringify(pieces) !== JSON.stringify(plan.pieces)) {
        plan.pieces = pieces;
        this.emit({ type: "plan", plan: { ...plan, pieces } });
      }
    }
    this.emitScene(agent, diff);
    return { results, skipped, created: diff.created.map((it) => ({ id: it.id, name: it.name, x: r3(it.position.x), z: r3(it.position.z) })), inbox };
  }

  /**
   * The moves that stand a designer's new pieces on their places in the floor plan: a new floor item that carries
   * the name of a piece of the designer's zone goes to that piece's center, turned as drawn. The designer need not
   * (and cannot reliably) do it itself: the planner keeps a piece inside the walls as it is placed, so a wardrobe
   * placed and then turned ends up a hand's width off the wall it was drawn against. Turned first, then moved.
   */
  private planSnaps(agent: AgentCtx, created: PlacedItem[]): unknown[] {
    const pieces = this.plan?.pieces;
    if (agent.role !== "designer" || !agent.zone || !pieces?.length) return [];
    const out: unknown[] = [];
    const taken = new Set<string>();
    for (const it of created) {
      if (it.mount !== "floor" || it.supportId) continue;
      const piece = pieces.find((p) => p.zoneId === agent.zone!.id && !p.existingId && !taken.has(p.id) && p.name.trim().toLowerCase() === it.name.trim().toLowerCase());
      if (!piece) continue;
      taken.add(piece.id);
      out.push({ type: "rotate", itemId: it.id, degrees: piece.rotationDeg, relative: false }, { type: "move", itemId: it.id, placement: { kind: "at", x: piece.x, z: piece.z } });
    }
    return out;
  }

  /** Results of the shopper's search: what placeCandidate's index points into. */
  setCandidates(list: ProductCandidate[]): void {
    this.candidates = Array.isArray(list) ? [...list] : [];
  }

  /**
   * Put search result #index (0-based) into the room; with `replaceItemId` (an id, or an item's exact name) it
   * takes that placeholder's spot and its owner, so the lane that placed the placeholder can still move it. Emits
   * the scene only: the tool line of a product placement is the orchestrator's.
   */
  placeCandidate(agent: AgentCtx, index: number, replaceItemId?: string): ApplyOutcome {
    this.registerAgent(agent);
    const out: ApplyOutcome = { results: [], skipped: [], created: [], inbox: this.takeInbox(agent.id) };
    const refuse = (reason: string, itemIds: string[] = []) => {
      out.skipped.push({ type: "addCandidate", reason });
      this.emit({ type: "conflict", agentId: agent.id, message: reason, itemIds });
      return out;
    };
    const fail = (note: string) => {
      out.results.push({ status: "failed", label: "Place product", note });
      return out;
    };
    if (agent.role === "inspector") return refuse("the inspector never edits the room");
    const candidate = Number.isInteger(index) ? this.candidates[index] : undefined;
    if (!candidate) return fail(this.candidates.length ? `there ${this.candidates.length === 1 ? "is" : "are"} only ${plural(this.candidates.length, "result")} (index 0 is the first)` : "there are no search results yet");

    const before = this.store.getState();
    let target: PlacedItem | undefined;
    if (replaceItemId !== undefined && replaceItemId !== null && String(replaceItemId).trim()) {
      const key = String(replaceItemId).trim();
      target = before.items.find((it) => it.id === key) ?? [...before.items].reverse().find((it) => it.name.trim().toLowerCase() === key.toLowerCase());
      if (!target) return fail(`couldn't find "${key}" to replace: leave replaceItemId out to add the product as a new item`);
      if (this.ownerOf(target.id) === "user" && this.keepExisting) {
        return refuse(`"${target.name}" was in the room before the crew started and stays: add the product as a new item instead`, [target.id]);
      }
    }

    const action: ChatAction = { type: "addCandidate", index, ...(target ? { replaceItemId: target.id } : {}) };
    out.results = executeActions([action], { planner: this.store, lastResults: this.candidates, idsOnly: true }).results.map(toChip);
    const diff = diffScenes(before, this.store.getState());
    const product = diff.created[0];
    this.record(agent, diff);
    if (product && target) {
      // The product stands in for the placeholder: same lane, and still the "Desk" its task asked for.
      const heir = this.owners.get(target.id);
      if (heir) this.owners.set(product.id, heir);
      this.aliases.set(product.id, this.aliases.get(target.id) ?? target.name);
    }
    this.forget(diff.removed);
    this.emitScene(agent, diff);
    out.created = diff.created.map((it) => ({ id: it.id, name: it.name, x: r3(it.position.x), z: r3(it.position.z) }));
    return out;
  }

  // ---------- the rules ----------

  /** Rules 1 and 2 for one cleaned action: the action to run (a setRoom keeps only its colors), or why not. */
  private gate(agent: AgentCtx, action: ChatAction, byId: Map<string, PlacedItem>): { action: ChatAction } | { reason: string; itemIds: string[] } {
    if (!ALLOWED.has(action.type)) return { reason: `"${action.type}" is not available to the crew`, itemIds: [] };
    if (action.type === "setRoom") {
      // The room's size and name are the user's: only the colors are the crew's to change.
      const patch: { wallColor?: string; floorColor?: string } = {};
      if (action.patch?.wallColor) patch.wallColor = action.patch.wallColor;
      if (action.patch?.floorColor) patch.floorColor = action.patch.floorColor;
      if (!Object.keys(patch).length) return { reason: "the crew can change the wall and floor colors, not the room's size or name", itemIds: [] };
      return { action: { type: "setRoom", patch } };
    }
    if (!("itemId" in action)) return { action };
    // An id the scene doesn't have is a ref to something this same batch creates: the agent's own (apply checks
    // afterwards that the action making it was allowed).
    const item = byId.get(action.itemId);
    if (!item) return { action };
    const refuse = (reason: string) => ({ reason, itemIds: [item.id] });
    const owner = this.ownerOf(item.id);
    const verb = VERB[action.type] ?? "changed";

    if (action.type === "resize" && item.product) return refuse(`"${item.name}" is a real product: its size is what the maker lists and can't be changed`);
    if (owner === agent.id) return { action };
    // The lead owns the floor plan: it may move, turn, resize or remove any piece in any zone. What was in the room
    // before the run it may move and turn, and more only when nothing has to stay.
    if (agent.role === "lead") {
      if (owner !== "user" || action.type === "move" || action.type === "rotate" || !this.keepExisting) return { action };
      return refuse(`"${item.name}" was in the room before the crew started and stays as it is: it can be moved or turned, not ${verb}`);
    }
    if (LOOK.has(action.type)) {
      if (agent.role === "stylist") return { action };
      return refuse(owner === "user" ? `"${item.name}" was in the room before the crew started: only the stylist may restyle it` : this.notYours(item, owner));
    }
    if (!OWNER_ONLY.has(action.type)) return { action };
    if (owner !== "user") return refuse(this.notYours(item, owner));
    // A "user" item: any designer may move and turn it, as long as it ends up inside that designer's zone (rule 3
    // rolls the batch back otherwise), so a kept armchair can be pulled into the zone that wants it. More than that
    // only for the designer whose zone it stands in, and only when nothing has to stay.
    if (agent.role !== "designer") return refuse(`"${item.name}" was in the room before the crew started: only a designer may move it, inside or into their own zone`);
    if (action.type === "move" || action.type === "rotate") return { action };
    const inMyZone = !agent.zone || inRect(item.position, agent.zone);
    if (!inMyZone) return refuse(`"${item.name}" was in the room before the crew started and stands outside your zone: it can be moved into your zone, not ${verb}`);
    if (!this.keepExisting) return { action };
    return refuse(`"${item.name}" was in the room before the crew started and stays as it is: it can be moved or turned, not ${verb}`);
  }

  private notYours(item: PlacedItem, owner: string): string {
    const name = this.agents.get(owner)?.name ?? owner;
    return `"${item.name}" is ${name}'s item: send ${name} a note instead`;
  }

  /**
   * Rule 3. Every floor item a designer's batch created or moved must have its center inside the designer's zone;
   * something on or under another item goes by what it stands on. A "user" item the batch changed at all (a turn
   * included) must stand there too: that is what lets a designer pull one in but not reach into another zone.
   * Null when the batch is fine.
   */
  private zoneBreach(agent: AgentCtx, diff: SceneDiff): { message: string; short: string; itemIds: string[] } | null {
    const zone = agent.role === "designer" ? agent.zone : undefined;
    if (!zone) return null;
    const now = new Map(this.store.getState().items.map((it) => [it.id, it]));
    /** What an item stands on, down to the floor (itself when it stands there). */
    const base = (it: PlacedItem): PlacedItem => {
      const seen = new Set<string>();
      let cur = it;
      while (cur.supportId && !seen.has(cur.id) && now.has(cur.supportId)) {
        seen.add(cur.id);
        cur = now.get(cur.supportId)!;
      }
      return cur;
    };
    // Moved, or taken off a wall or the ceiling and stood on the floor where it was (which leaves x and z alone).
    const moved = diff.changed.filter(
      (c) => Math.abs(c.after.position.x - c.before.position.x) > 1e-4 || Math.abs(c.after.position.z - c.before.position.z) > 1e-4 || (c.before.mount !== "floor" && c.after.mount === "floor") || (c.before.rotationY !== c.after.rotationY && this.ownerOf(c.after.id) === "user"),
    );
    const outside = [...diff.created, ...moved.map((c) => c.after)].filter((it) => it.mount === "floor" && !inRect(base(it).position, zone));
    if (!outside.length) return null;
    const where = outside.slice(0, 6).map((it) => {
      const on = base(it);
      return on.id === it.id ? `${it.name} at x ${m2(it.position.x)}, z ${m2(it.position.z)}` : `${it.name} on ${on.name}, which stands at x ${m2(on.position.x)}, z ${m2(on.position.z)}`;
    });
    const bounds = `x ${m2(zone.rect.x1)} to ${m2(zone.rect.x2)}, z ${m2(zone.rect.z1)} to ${m2(zone.rect.z2)}`;
    const names = outside.map((it) => it.name).join(", ");
    return {
      message:
        `Nothing was applied: the whole batch was rolled back because ${where.join("; ")}${outside.length > where.length ? " and more" : ""} landed outside ${zone.name} (${bounds}). ` +
        `Every floor item you add or move must have its center inside your zone. Send the batch again with a placement inside those bounds for each of them.`,
      short: `Rolled back a batch: ${names} landed outside ${zone.name}`,
      itemIds: outside.map((it) => it.id),
    };
  }

  /** New items belong to the agent that made them. */
  private record(agent: AgentCtx, diff: SceneDiff): void {
    for (const it of diff.created) this.owners.set(it.id, agent.id);
  }

  private forget(removed: PlacedItem[]): void {
    for (const it of removed) {
      this.owners.delete(it.id);
      this.aliases.delete(it.id);
    }
  }

  /** The scene after a change, with the ids it added or changed (for the highlight). Nothing when nothing changed. */
  private emitScene(agent: AgentCtx, diff: SceneDiff): void {
    if (!anyChange(diff)) return;
    this.emit({ type: "scene", agentId: agent.id, scene: this.snapshot(), touched: [...diff.created, ...diff.changed.map((c) => c.after)].map((it) => it.id) });
  }
}
