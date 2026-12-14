// Design crew: one run from brief to finished room (see CREW-SPEC.md).
//
//   plan    the lead draws the floor plan (every piece, its place and facing), tries it against the code checks
//           until it is clean, and answers with zones, tasks and a palette (a one-zone fallback when it fails);
//           the placement consultant reads that plan and may ask for up to three moves, which the lead redraws
//   build   one designer per zone, all at once, in the one shared scene, each building its pieces of the floor
//           plan where the lead drew them; the shopper starts here too
//   style   the stylist
//   inspect code checks, then the inspector; what it sends back is fixed by the owning agents, and anything about
//           the layout itself by the lead, who may move any piece (at most 2 rounds)
//   shop    wait for the shopper if it is still searching, then a last code check
//   done    run.finished with a summary built here
//
// The harness rules live here: the run's budget, one agent failing never ending the run, and cancel.
import type { CrewAgentInfo, CrewBrief, CrewEvent, CrewEventBody, CrewFinding, CrewPlan, CrewStartRequest, CrewTrace, RunEndStatus } from "../../src/shared/crewTypes";
import type { AiProvider } from "../provider";
import { CHAT_LIMITS } from "../schemas";
import { ACCOUNT_MESSAGE, AUTH_MESSAGE, LIMIT_MESSAGE } from "../subscription";
import {
  agentCtx,
  crewRoster,
  designerSpec,
  fallbackPlan,
  fixSpec,
  inspectorSpec,
  consultantInfo,
  consultantSpec,
  leadFixSpec,
  leadInfo,
  placementCount,
  readConsult,
  leadSpec,
  settlePlan,
  shopperSpec,
  stylistSpec,
  VerdictSchema,
  type CrewContext,
  type LeadDraft,
  type SettledPlan,
  type Verdict,
} from "./agents";
import { crewStyle } from "../../src/shared/crewStyles";
import { turn, validateDraft } from "./floorplan";
import type { FixOrder, LeadReview } from "./prompts";
import { errorText, type AgentOutcome, type AgentRunner, type AgentSpec } from "./runner";
import { Workspace } from "./workspace";

export interface CrewDeps {
  runner: AgentRunner;
  searchProducts: AiProvider["searchProducts"];
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * What a whole run may spend on its agents (USD). The product search has its own caps in the provider and does not
 * count against this one; what it cost is added to the totals the run reports.
 */
export const RUN_BUDGET_USD = { base: 5, withShopping: 8 } as const;
/** How many times the crew is sent back to fix things. */
export const MAX_FIX_ROUNDS = 2;
/** The inspector's own findings (things code cannot see) that are acted on per round. */
export const MAX_REVIEWS = 2;
const TEXT_CHARS = 300;

/** Failures that will be the same for every agent of the run: carrying on would only repeat them in each lane. */
const ACCOUNT_PROBLEMS = [AUTH_MESSAGE, LIMIT_MESSAGE, ACCOUNT_MESSAGE];

const clip = (text: unknown, max = TEXT_CHARS) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const usd = (n: number) => `$${(Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const cost = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

export function runBudgetUsd(brief: Pick<CrewBrief, "shop">): number {
  return brief.shop ? RUN_BUDGET_USD.withShopping : RUN_BUDGET_USD.base;
}

// ---------- recording ----------

/** Gives each event of a run its seq (from 1, no gaps) and t (ms since the stamper was made, never going back). */
export function eventStamper(now: () => number = Date.now): (body: CrewEventBody) => CrewEvent {
  const start = now();
  let seq = 0;
  let last = 0;
  return (body) => {
    last = Math.max(last, Math.round(now() - start));
    return { ...body, seq: ++seq, t: last };
  };
}

/** A run as a recording that plays back without the server or Claude. */
export function makeTrace(input: { id: string; req: CrewStartRequest; events: CrewEvent[]; source: CrewTrace["source"]; recordedAt: string; title?: string }): CrewTrace {
  return {
    version: 1,
    id: input.id,
    title: input.title ?? clip(input.req.brief.text, 80),
    recordedAt: input.recordedAt,
    source: input.source,
    units: input.req.units,
    brief: input.req.brief,
    start: input.req.scene,
    events: input.events,
  };
}

// ---------- who fixes what ----------

/**
 * Fix orders for a round, by agent id. The inspector's assignments count when they name a worker of this run (by id
 * or lane name); every error finding it left unassigned goes to its owner anyway, since the code checks are the
 * truth about overlaps and blocked doors. Without a usable verdict (the inspector failed) warnings are routed too,
 * as nobody judged them harmless.
 */
export function planFixes(findings: CrewFinding[], verdict: Verdict | null, workers: Array<Pick<CrewAgentInfo, "id" | "name">>): Map<string, FixOrder> {
  const orders = new Map<string, FixOrder>();
  const orderFor = (id: string) => orders.get(id) ?? orders.set(id, { findings: [] }).get(id)!;
  const worker = (key: unknown) => {
    const k = String(key ?? "").trim().toLowerCase();
    return workers.find((w) => w.id.toLowerCase() === k || w.name.toLowerCase() === k);
  };
  const byId = new Map(findings.map((f) => [f.id, f]));
  const covered = new Set<string>();
  let reviews = 0;

  const sendsBack = !!verdict && !/^\s*pass\b/i.test(verdict.verdict);
  for (const a of sendsBack ? verdict.assignments : []) {
    const who = worker(a.agentId);
    if (!who) continue;
    const mine = [...new Set(a.findingIds)].map((id) => byId.get(id)).filter((f): f is CrewFinding => !!f && !covered.has(f.id));
    const instruction = clip(a.instruction, 600);
    // No code finding behind it: a problem of the inspector's own, of which only a few are acted on.
    if (!mine.length && (!instruction || a.findingIds.length > 0 || ++reviews > MAX_REVIEWS)) continue;
    const order = orderFor(who.id);
    if (instruction) order.instruction = order.instruction ? `${order.instruction} ${instruction}` : instruction;
    for (const f of mine) {
      covered.add(f.id);
      order.findings.push({ id: f.id, message: f.message });
    }
  }
  for (const f of findings) {
    if (covered.has(f.id) || (f.severity !== "error" && verdict)) continue;
    const who = worker(f.ownerAgentId);
    if (who) orderFor(who.id).findings.push({ id: f.id, message: f.message });
  }
  return orders;
}

// ---------- the run ----------

/**
 * Run a crew on `req` and report everything through `emit`. Resolves when the run is over, whatever happened: it
 * never rejects, and it emits exactly one run.finished, as its last event.
 */
export async function runCrew(req: CrewStartRequest, runId: string, deps: CrewDeps, emit: (e: CrewEventBody) => void, signal: AbortSignal): Promise<void> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const started = now();
  const { brief } = req;
  const cap = runBudgetUsd(brief);
  const budget = typeof brief.budgetUsd === "number" && brief.budgetUsd > 0 ? brief.budgetUsd : undefined;
  const startIds = new Set(req.scene.items.map((it) => it.id));
  /** Findings the room had before the crew touched it: at the end they are the room's, not the crew's. */
  let before = new Set<string>();

  // A listener that throws must not take the run down with it.
  const out = (e: CrewEventBody) => {
    try {
      emit(e);
    } catch (err) {
      log(`[crew] ${runId}: emit failed: ${errorText(err)}`);
    }
  };
  // The run's own stop switch: the caller's cancel, or the run giving up, ends every agent still working.
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  if (signal.aborted) inner.abort();
  else signal.addEventListener("abort", onAbort, { once: true });

  /** What the agents cost: held against the run's cap. */
  let spent = 0;
  /** The cost ceilings of the agents working right now: money that may still be spent. */
  let reserved = 0;
  /** What the product search cost (its caps are the provider's): reported in the shopper's lane and the run's total. */
  let searchSpent = 0;
  /** Agents that were stopped or broke before reporting a cost: the run's total is then a lower bound. */
  let uncounted = 0;
  let budgetHit = false;
  let lanes = 0;
  let fatal: string | null = null;
  // Filled in as the run gets there; read again after it ends, however it ended.
  const run: { ws: Workspace | null; plan: CrewPlan | null; shopper: Promise<AgentOutcome> | null } = { ws: null, plan: null, shopper: null };
  let status: RunEndStatus = "done";
  const seen = new Set<string>();

  const phase = (p: Extract<CrewEventBody, { type: "phase" }>["phase"], round?: number) => out({ type: "phase", phase: p, ...(round ? { round } : {}) });

  /** agent.started for a lane (a new stint when it has worked before), and its name made known to the scene. */
  const open = (info: CrewAgentInfo, task = info.task) => {
    if (!seen.has(info.id)) lanes++;
    seen.add(info.id);
    out({ type: "agent.started", agent: { ...info, task } });
    if (run.ws && run.plan) run.ws.registerAgent(agentCtx(info, run.plan));
  };

  /**
   * One stint of an opened lane, to its agent.finished. Never throws. `done` runs before agent.finished (to emit
   * what the agent produced) and may return the lane's closing line.
   */
  const work = async (info: CrewAgentInfo, build: () => AgentSpec, done?: (o: AgentOutcome) => string | void, extraCost: () => number = () => 0): Promise<AgentOutcome> => {
    const none = (s: AgentOutcome["status"], error?: string): AgentOutcome => ({ status: s, text: "", costUsd: 0, secs: 0, turns: 0, toolCalls: 0, ...(error ? { error } : {}) });
    let outcome: AgentOutcome;
    let closing = "";
    // What the run has left once the agents still working have had their ceilings: agents that start together
    // could otherwise each spend a full ceiling past the cap.
    const left = Math.round((cap - spent - reserved) * 10000) / 10000;
    if (inner.signal.aborted) outcome = none("cancelled");
    else if (left < 0.01) {
      budgetHit = true;
      outcome = none("budget");
      closing = `Skipped: the run has reached its ${usd(cap)} budget.`;
    } else {
      try {
        const hooks = {
          onText: (text: string) => {
            const line = clip(text);
            if (line) out({ type: "agent.text", agentId: info.id, text: line });
          },
        };
        const spec = build();
        const ceiling = Math.min(spec.budgetUsd, left);
        reserved += ceiling;
        try {
          outcome = await deps.runner.run(ceiling < spec.budgetUsd ? { ...spec, budgetUsd: ceiling } : spec, hooks, inner.signal);
        } finally {
          reserved -= ceiling;
        }
        // Stopped by a ceiling that was the run's, not its own: the run is out of budget.
        if (outcome.status === "budget" && ceiling < spec.budgetUsd) budgetHit = true;
      } catch (err) {
        outcome = none("failed", errorText(err));
      }
      // The SDK reports a cost only with its result message, which a cancelled or crashed agent never sent.
      if ((outcome.status === "cancelled" || outcome.status === "failed") && !cost(outcome.costUsd)) uncounted++;
      // A login or usage-limit failure is the account's, not this agent's: every later agent would fail the same
      // way, each in its own lane, and the run would still call itself done. It ends here, with that message.
      if (outcome.error && ACCOUNT_PROBLEMS.includes(outcome.error) && fatal === null && !inner.signal.aborted) {
        fatal = outcome.error;
        inner.abort();
      }
    }
    spent += cost(outcome.costUsd);
    try {
      closing = done?.(outcome) || closing;
    } catch (err) {
      log(`[crew] ${runId}: ${info.id}: ${errorText(err)}`);
    }
    const summary =
      closing ||
      (outcome.status === "done" ? "Done" : outcome.status === "cancelled" ? "Cancelled" : clip(outcome.error) || (outcome.status === "max_turns" ? "Ran out of steps" : outcome.status === "budget" ? "Hit its cost ceiling" : "Failed"));
    out({ type: "agent.finished", agentId: info.id, status: outcome.status, summary, costUsd: Math.round((cost(outcome.costUsd) + cost(extraCost())) * 10000) / 10000, secs: Math.max(0, Math.round((outcome.secs || 0) * 10) / 10), turns: outcome.turns || 0, toolCalls: outcome.toolCalls || 0 });
    return outcome;
  };

  /** True when no further agent should start: cancelled, out of budget, or the run gave up. */
  const stopped = () => inner.signal.aborted || budgetHit || fatal !== null;

  const phases = async (): Promise<void> => {
    out({ type: "run.started", runId, mode: "live", brief, budgetCapUsd: cap });
    const scene = new Workspace(req.scene, req.units, { keepExisting: brief.keepExisting, emit: out });
    run.ws = scene;
    before = new Set(scene.check(undefined, budget).findings.map((f) => f.id));

    // ---- plan ----
    phase("plan");
    const lead = leadInfo();
    const drafts: LeadDraft[] = [];
    open(lead);
    const planned = (p: CrewPlan) => `${plural(p.zones.length, "zone")}${p.pieces?.length ? `, ${plural(p.pieces.length, "piece")} on the floor plan` : ""}${p.shopping ? " and one product to find" : ""}`;
    // Every floor plan tried is numbered through the lead's two passes, one without pieces included.
    let tries = 0;
    const outDraft = (e: CrewEventBody) => {
      if (e.type === "plan.draft") tries = e.attempt;
      out(e);
    };
    let settled: SettledPlan | null = null;
    let answer: unknown;
    const leadOutcome = await work(
      lead,
      () => leadSpec({ brief, scene: req.scene, sceneJson: scene.sceneJson(), emit: outDraft, drafts }),
      (o) => {
        // Cancelled, or a login or usage-limit failure (work() has ended the run for it): no plan.
        if (inner.signal.aborted) return;
        settled = o.status === "done" ? settlePlan(o.structured, drafts, req.scene, brief) : { plan: fallbackPlan(req.scene, brief), removed: [] };
        answer = o.structured;
        if (settled.note) out({ type: "agent.tool", agentId: lead.id, tool: "try_layout", summary: settled.note });
        if (o.status !== "done") return `${sentence(clip(o.error, 200) || "No plan came back")} Carrying on with a one-zone plan.`;
        out({ type: "agent.text", agentId: lead.id, text: clip(settled.plan.concept) });
        return `Planned ${planned(settled.plan)}`;
      },
    );
    if (inner.signal.aborted) return;
    if (!settled) {
      fatal = leadOutcome.error || "The lead designer could not start.";
      return;
    }

    // ---- the placement consultant reads the floor plan before anyone builds; the lead redraws what it asks for ----
    const first: SettledPlan = settled;
    let chosen: SettledPlan = first;
    if (leadOutcome.status === "done" && first.plan.pieces?.length && !stopped()) {
      const consultant = consultantInfo();
      let review: LeadReview | null = null;
      open(consultant);
      await work(
        consultant,
        () => consultantSpec({ brief, scene: req.scene, plan: first.plan, removed: first.removed }),
        (o) => {
          if (o.status !== "done") return;
          const read = readConsult(o.structured);
          if (read.summary) out({ type: "agent.text", agentId: consultant.id, text: read.summary });
          for (const text of read.accepted) out({ type: "agent.text", agentId: consultant.id, text });
          for (const c of read.changes) out({ type: "agent.note", agentId: consultant.id, toAgentId: lead.id, text: `${c.piece} (${c.principle}): ${c.change}` });
          // The lead redraws the plan the consultant read: the settled one, which is not always the lead's own answer.
          const zoneName = (id: string) => first.plan.zones.find((z) => z.id === id)?.name ?? "";
          const readPlan = {
            ...(answer && typeof answer === "object" ? answer : {}),
            pieces: (first.plan.pieces ?? []).map((p) => ({ name: p.name, zone: zoneName(p.zoneId), x: p.x, z: p.z, w: p.w, d: p.d, h: p.h, rotationDeg: p.rotationDeg, existingId: p.existingId ?? "" })),
            removeExistingIds: first.removed,
          };
          if (read.changes.length) review = { answer: readPlan, changes: read.changes };
          return read.changes.length ? `Asked the lead for ${plural(read.changes.length, "change")}` : "The plan sits well: nothing to change";
        },
      );
      if (inner.signal.aborted) return;
      const asked: LeadReview | null = review;
      if (asked && !stopped()) {
        const tried: LeadDraft[] = [];
        const problems = (s: SettledPlan) => (s.plan.pieces?.length ? validateDraft(req.scene, s.plan.zones, s.plan.pieces, s.removed, brief.keepExisting).problems.length : Infinity);
        open(lead, "Revise the floor plan");
        await work(
          lead,
          () => leadSpec({ brief, scene: req.scene, sceneJson: scene.sceneJson(), emit: outDraft, drafts: tried, review: asked, triesSoFar: tries }),
          (o) => {
            if (inner.signal.aborted) return;
            if (o.status !== "done") return `${sentence(clip(o.error, 200) || "No revised plan came back")} Keeping the first floor plan.`;
            const next = settlePlan(o.structured, tried, req.scene, brief);
            // The consultant's advice never buys a plan the code likes less.
            if (problems(next) > problems(first)) return "Kept the first floor plan: the revised one did not pass the checks";
            chosen = next;
            if (next.note) out({ type: "agent.tool", agentId: lead.id, tool: "try_layout", summary: next.note });
            out({ type: "agent.text", agentId: lead.id, text: clip(next.plan.concept) });
            const was = placementCount(req.scene, first);
            const now = placementCount(req.scene, next);
            return `Revised the floor plan${was !== now ? `: ${plural(was, "placement note")} before, ${now} now` : ""}`;
          },
        );
        if (inner.signal.aborted) return;
      }
    }

    // ---- the plan the run builds from ----
    const thePlan: CrewPlan = chosen.plan;
    run.plan = thePlan;
    // A copy: the lead's later changes to the floor plan must not rewrite what this event said.
    out({ type: "plan", plan: { ...thePlan } });
    // The floor plan's first moves are the lead's own: what leaves the room, and what was there goes to its place.
    scene.setPlan(thePlan);
    scene.registerAgent(agentCtx(lead, thePlan));
    const style = crewStyle(brief.style);
    const actions: unknown[] = chosen.removed.map((itemId) => ({ type: "remove", itemId }));
    if (style) actions.push({ type: "setRoom", patch: { wallColor: style.wallColor, floorColor: style.floorColor } });
    for (const p of thePlan.pieces ?? []) {
      const it = p.existingId ? req.scene.items.find((x) => x.id === p.existingId) : undefined;
      if (!it) continue;
      const turned = turn((it.rotationY * 180) / Math.PI, p.rotationDeg) > 1;
      // Turned first: a piece is kept inside the walls as it is placed, so its final footprint must be the one placed.
      if (turned) actions.push({ type: "rotate", itemId: it.id, degrees: p.rotationDeg, relative: false });
      if (turned || Math.hypot(it.position.x - p.x, it.position.z - p.z) > 0.02) actions.push({ type: "move", itemId: it.id, placement: { kind: "at", x: p.x, z: p.z } });
    }
    // One call takes CHAT_LIMITS.actions actions: a long list goes in several calls, a piece's turn and its move never apart.
    for (let i = 0; i < actions.length; ) {
      let n = Math.min(CHAT_LIMITS.actions, actions.length - i);
      if (i + n < actions.length && (actions[i + n - 1] as { type?: string }).type === "rotate") n--;
      scene.apply(agentCtx(lead, thePlan), actions.slice(i, i + n));
      i += n;
    }
    const roster = crewRoster(thePlan);
    const ctx: CrewContext = { ws: scene, brief, plan: thePlan, roster, emit: out };
    const lane = (id: string) => roster.find((a) => a.id === id)!;
    const designers = roster.filter((a) => a.role === "designer");
    // With a floor plan the lead is a worker too: it is who reworks the layout when the inspection sends it back.
    const hasFloorPlan = !!thePlan.pieces?.length;
    const workers = roster.filter((a) => a.role === "designer" || a.role === "stylist" || (a.role === "lead" && hasFloorPlan));
    const taskOf = (info: CrewAgentInfo) => thePlan.tasks.find((t) => (info.role === "stylist" ? t.role === "stylist" : t.role === "designer" && t.zoneId === info.zoneId))!;
    const check = () => scene.check(thePlan, budget);

    // ---- build: every designer at once; the shopper alongside, awaited only at the end ----
    if (stopped()) return;
    phase("build");
    // All lanes open before anyone acts, so owners and notes resolve to names from the first tool call on.
    for (const d of designers) open(d);
    let shopperBack = false;
    if (thePlan.shopping) {
      const shopping = thePlan.shopping;
      const shopper = lane("shopper");
      open(shopper);
      const onSearchCost = (usd: number) => void (searchSpent += cost(usd));
      run.shopper = work(shopper, () => shopperSpec(ctx, agentCtx(shopper, thePlan), shopping, { searchProducts: deps.searchProducts, signal: inner.signal, onSearchCost }), undefined, () => searchSpent).finally(() => {
        shopperBack = true;
      });
    }
    const built = await Promise.all(designers.map((d) => work(d, () => designerSpec(ctx, agentCtx(d, thePlan), taskOf(d)))));
    if (inner.signal.aborted) return;
    // One agent failing never ends the run, and a designer that failed after furnishing its zone has still left
    // a room worth styling and inspecting. Only when every designer failed and nothing was placed is there no run.
    const placed = scene.snapshot().items.some((it) => !startIds.has(it.id));
    if (built.every((o) => o.status === "failed") && !placed) {
      fatal = built[0]?.error || "No designer could work on the room.";
      return;
    }

    // ---- style ----
    if (!stopped()) {
      phase("style");
      const stylist = lane("stylist");
      open(stylist);
      // Notes the designers left for the stylist reached its inbox when it was opened: they start its brief.
      const notes = scene.takeInbox(stylist.id);
      await work(stylist, () => stylistSpec(ctx, agentCtx(stylist, thePlan), taskOf(stylist), notes));
      if (inner.signal.aborted) return;
    }

    /** One fix round: every agent with an order works in its own lane again, all at once. */
    const fixRound = async (round: number, orders: Map<string, FixOrder>, notes: Map<string, Array<{ from: string; text: string }>>) => {
      phase("fix", round);
      const ids = [...new Set([...orders.keys(), ...notes.keys()])];
      for (const id of ids) {
        const order = orders.get(id);
        const n = (order?.findings.length ?? 0) || (order?.instruction ? 1 : 0);
        open(lane(id), lane(id).role === "lead" ? "Rework the layout" : n ? `Fix ${plural(n, "issue")}` : "Answer a teammate's note");
      }
      const spec = (id: string) => (lane(id).role === "lead" ? leadFixSpec : fixSpec)(ctx, agentCtx(lane(id), thePlan), orders.get(id) ?? { findings: [] }, notes.get(id) ?? []);
      await Promise.all(ids.map((id) => work(lane(id), () => spec(id))));
    };

    // ---- inspect, and fix what is sent back ----
    let round = 0;
    let fixRounds = 0;
    let lastErrors = new Set<string>();
    while (!stopped()) {
      round++;
      phase("inspect", round);
      const found = check();
      lastErrors = new Set(found.findings.filter((f) => f.severity === "error").map((f) => f.id));
      out({ type: "check", round, findings: found.findings, passed: found.passed });
      const inspector = lane("inspector");
      open(inspector, round === 1 ? inspector.task : `Inspect again (round ${round})`);
      let orders = new Map<string, FixOrder>();
      await work(
        inspector,
        () => inspectorSpec(ctx, agentCtx(inspector, thePlan), round, MAX_FIX_ROUNDS - fixRounds),
        (o) => {
          if (o.status === "cancelled" || stopped()) return;
          const parsed = o.status === "done" ? VerdictSchema.safeParse(o.structured) : null;
          const verdict: Verdict | null = parsed?.success ? parsed.data : null;
          if (verdict && clip(verdict.notes)) out({ type: "agent.text", agentId: inspector.id, text: clip(verdict.notes) });
          // The scene may have moved while the inspector looked (the shopper's product): route what is true now.
          orders = planFixes(check().findings, verdict, workers);
          if (verdict) return orders.size ? `Sent ${plural(orders.size, "lane")} back to fix things` : "Nothing to fix";
        },
      );
      if (stopped()) break;

      const notes = new Map<string, Array<{ from: string; text: string }>>();
      // A note left for someone who has finished calls them back, like the inspector's orders do.
      for (const w of workers) {
        const unread = scene.takeInbox(w.id);
        if (unread.length) notes.set(w.id, unread);
      }
      // A note written during the build calls its reader back. One written during a fix round only rides along with
      // an order: once the checks and the inspector are satisfied, it is about a room that has since changed.
      if (round > 1 && !orders.size) notes.clear();
      if ((!orders.size && !notes.size) || fixRounds >= MAX_FIX_ROUNDS) break;
      for (const [id, order] of orders) if (order.instruction) out({ type: "agent.note", agentId: inspector.id, toAgentId: id, text: order.instruction });
      fixRounds++;
      await fixRound(fixRounds, orders, notes);
      if (inner.signal.aborted) return;
      // After the last round nobody could act on another verdict: the final code check below reports what is left.
      if (fixRounds >= MAX_FIX_ROUNDS) break;
    }
    if (inner.signal.aborted) return;

    // ---- shop: wait for the shopper if it is still at it ----
    if (run.shopper) {
      if (!shopperBack) phase("shop");
      await run.shopper;
      if (inner.signal.aborted) return;
      // A product that arrived after the inspection can stand in its neighbours: the lanes it touches get one go at
      // it. This round is the product's own, on top of MAX_FIX_ROUNDS: a slow search must not leave its find wedged
      // into furniture because the inspection used the rounds up before it came back.
      const after = check();
      const late = after.findings.filter((f) => f.severity === "error" && !lastErrors.has(f.id));
      const orders = planFixes(late, null, workers);
      if (orders.size && !stopped()) {
        // Say what the product ran into before its lanes are called back: without this check the fix round would
        // play under "all checks pass".
        round++;
        out({ type: "check", round, findings: after.findings, passed: after.passed });
        fixRounds++;
        await fixRound(fixRounds, orders, new Map());
        if (inner.signal.aborted) return;
      }
    }

    // ---- the last word is the code's ----
    const final = check();
    out({ type: "check", round: round + 1, findings: final.findings, passed: final.passed });
    phase("done");
  };

  try {
    await phases();
  } catch (err) {
    fatal = `The crew run failed: ${errorText(err)}`;
    log(`[crew] ${runId}: ${fatal}`);
  }
  // Every lane ends before the run does: a shopper still searching is stopped when the run was cut short.
  if (fatal !== null || signal.aborted) inner.abort();
  if (run.shopper) await run.shopper.catch(() => {});
  signal.removeEventListener("abort", onAbort);

  if (signal.aborted) status = "cancelled";
  else if (fatal !== null) status = "failed";
  else if (budgetHit) status = "budget";
  if (fatal !== null && status === "failed") out({ type: "error", message: fatal });

  // What the room is like now, for the closing numbers (no event: the final check was emitted above when the run got there).
  const scene = run.ws?.snapshot() ?? req.scene;
  let open0: CrewFinding[] = [];
  let passed: string[] = [];
  try {
    const result = run.ws?.check(run.plan ?? undefined, budget);
    if (result) ({ findings: open0, passed } = result);
  } catch (err) {
    log(`[crew] ${runId}: closing check failed: ${errorText(err)}`);
  }
  // The same finding as before the run, about nothing but things that were there before the run: the crew was
  // asked to keep them, so it is reported, but not as something the crew left open.
  const old = open0.filter((f) => before.has(f.id) && f.itemIds.every((id) => startIds.has(id)));
  open0 = open0.filter((f) => !old.includes(f));
  const itemsAdded = scene.items.filter((it) => !startIds.has(it.id)).length;
  // What the crew bought: a product that was in the room before the run is not its spending (as in the budget check).
  const products = scene.items.filter((it) => !startIds.has(it.id) && typeof it.product?.price === "number" && Number.isFinite(it.product.price) && it.product.price > 0);
  const productSpendUsd = products.reduce((sum, it) => sum + it.product!.price!, 0);
  const secs = Math.max(0, Math.round((now() - started) / 100) / 10);
  const thePlan = run.plan;

  const parts: string[] = [];
  if (thePlan) parts.push(sentence(thePlan.concept));
  parts.push(`A crew of ${lanes} added ${plural(itemsAdded, "item")}${thePlan ? ` across ${plural(thePlan.zones.length, "zone")}` : ""} in ${Math.round(secs)} s.`);
  // An error left is the crew's failure; a warning left is one the inspector looked at and let stand.
  const errors = open0.filter((f) => f.severity === "error");
  const warnings = open0.filter((f) => f.severity !== "error");
  const listed = (fs: CrewFinding[]) => `${fs.slice(0, 2).map((f) => f.message).join("; ")}${fs.length > 2 ? "; and more" : ""}`;
  if (errors.length) parts.push(`${plural(passed.length, "check")} pass; ${plural(errors.length, "issue")} still open: ${listed(errors)}.`);
  else if (passed.length) parts.push(warnings.length ? `${plural(passed.length, "check")} pass.` : `All ${plural(passed.length, "check")} pass.`);
  if (warnings.length) parts.push(`${plural(warnings.length, "warning")} left standing: ${listed(warnings)}.`);
  if (old.length) parts.push(`As it was before the crew started: ${listed(old)}.`);
  if (products.length) parts.push(`${plural(products.length, "real product")} added (${usd(productSpendUsd)}${budget ? ` of a ${usd(budget)} budget` : ""}).`);
  if (status === "cancelled") parts.push("The run was cancelled: the room is as the crew left it.");
  if (status === "budget") parts.push(`The run stopped at its ${usd(cap)} budget.`);
  if (status === "failed") parts.push(sentence(`The run could not finish: ${fatal ?? "unknown error"}`));
  if (uncounted) parts.push(`The crew cost shown is a lower bound: ${plural(uncounted, "agent")} stopped before reporting ${uncounted === 1 ? "its" : "their"} cost.`);

  out({
    type: "run.finished",
    status,
    summary: parts.join(" "),
    costUsd: Math.round((spent + searchSpent) * 10000) / 10000,
    secs,
    itemsAdded,
    findingsOpen: open0.length,
    ...(warnings.length ? { warningsOpen: warnings.length } : {}),
    ...(products.length ? { productSpendUsd: Math.round(productSpendUsd * 100) / 100 } : {}),
  });
}
