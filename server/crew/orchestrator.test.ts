// The orchestrator, played by the scripted runner: no AI, no timers. Where a test is about things happening at the
// same time it uses latches (a promise one agent waits on until another has got somewhere), so an implementation
// that ran the agents one after another would hang instead of passing by luck.
import { describe, expect, it } from "vitest";
import type { PlacedItem, ProductCandidate, ProductSearchResponse, Room } from "../../src/shared/types";
import type { CrewBrief, CrewEventBody, CrewFinding, CrewPlan, CrewStartRequest } from "../../src/shared/crewTypes";
import { crewStyle } from "../../src/shared/crewStyles";
import { AUTH_MESSAGE, LIMIT_MESSAGE } from "../subscription";
import { makeTrace } from "../../src/shared/crewTrace";
import { MAX_FIX_ROUNDS, eventStamper, planFixes, runBudgetUsd, runCrew, type CrewDeps } from "./orchestrator";
import { pieceLine } from "./prompts";
import type { AgentSpec } from "./runner";
import { createScriptedRunner, type AgentScript, type CrewScript, type ScriptedRunnerOptions } from "./scriptedRunner";

const ROOM: Room = {
  name: "Test room",
  width: 4,
  depth: 4,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#bbbbbb",
  openings: [{ id: "door_1", kind: "door", wall: "south", offset: 2, width: 0.8, height: 2, sill: 0 }],
};

const BRIEF: CrewBrief = { text: "A bedroom with a desk", shop: false, keepExisting: true };

const request = (brief: Partial<CrewBrief> = {}): CrewStartRequest => ({ brief: { ...BRIEF, ...brief }, scene: { room: ROOM, items: [] }, units: "metric" });

/** The lead's answer: the room cut in two, west and east. */
const PLAN = {
  concept: "A quiet bedroom with a desk by the east wall.",
  palette: [
    { name: "Oak", hex: "#b98f62" },
    { name: "Linen", hex: "#e8e1d4" },
    { name: "Sage", hex: "#7d9a7e" },
  ],
  zones: [
    { name: "Sleep zone", purpose: "sleeping", x1: -2, z1: -2, x2: 0, z2: 2, goal: "Bed on the north wall.", mustHave: ["bed"] },
    { name: "Work corner", purpose: "working", x1: 0, z1: -2, x2: 2, z2: 2, goal: "Desk on the east wall.", mustHave: ["desk"] },
  ],
  stylist: { goal: "A rug.", mustHave: [] as string[] },
  shopping: { query: "", maxPrice: 0, forItemName: "" },
  pieces: [] as unknown[],
  removeExistingIds: [] as string[],
};

const box = (name: string, x: number, z: number, w = 0.8, d = 0.8) => ({ type: "addShape", preset: "box", name, dims: { w, h: 0.6, d }, color: "#b98f62", placement: { kind: "at", x, z } });
const PASS = { verdict: "pass", assignments: [], notes: "The room works." };

const lead: AgentScript = () => ({ structured: PLAN });
const inspector: AgentScript = async (_spec, _hooks, call) => {
  await call("run_checks");
  return { structured: PASS };
};
const stylist: AgentScript = async (_spec, _hooks, call) => {
  await call("apply_actions", { actions: [{ type: "addShape", preset: "box", name: "Rug", dims: { w: 1.6, h: 0.02, d: 1 }, color: "#e8e1d4", placement: { kind: "at", x: -1, z: 0.6 } }] });
  return { text: "Added a rug." };
};
const sleep: AgentScript = async (_spec, _hooks, call) => {
  await call("apply_actions", { actions: [box("Bed", -1, -1.2, 1.4, 1.6)] });
  return { text: "Placed the bed." };
};
const work: AgentScript = async (_spec, _hooks, call) => {
  await call("apply_actions", { actions: [box("Desk", 1.5, -1, 0.6, 1.2)] });
  return { text: "Placed the desk." };
};

/** The placement consultant's answer when the floor plan sits well. */
const GOOD = { rulings: [], verdict: "good", changes: [], summary: "The plan sits well as it is." };
/** It only works when the lead's plan has a floor plan; a run without one never starts it. */
const consultant: AgentScript = () => ({ structured: GOOD });

/** A full, quiet run; tests replace the parts they are about. */
const base = (): CrewScript => ({ lead, consultant, "designer-1": sleep, "designer-2": work, stylist, inspector });

interface Played {
  events: CrewEventBody[];
  finished: Extract<CrewEventBody, { type: "run.finished" }>;
}

/** Whether this is a lane's fix stint (the prompt of one says it was called back). */
const calledBack = (prompt: string) => prompt.includes("called back after the inspection");

async function play(
  script: CrewScript,
  opts: { brief?: Partial<CrewBrief>; items?: PlacedItem[]; runner?: ScriptedRunnerOptions; deps?: Partial<CrewDeps>; signal?: AbortSignal; onEvent?: (e: CrewEventBody) => void } = {},
): Promise<Played> {
  const events: CrewEventBody[] = [];
  const deps: CrewDeps = {
    runner: createScriptedRunner(script, opts.runner),
    searchProducts: async () => ({ candidates: [], mock: true }),
    ...opts.deps,
  };
  await runCrew(
    { ...request(opts.brief), scene: { room: ROOM, items: opts.items ?? [] } },
    "run_test",
    deps,
    (e) => {
      events.push(e);
      opts.onEvent?.(e);
    },
    opts.signal ?? new AbortController().signal,
  );
  const finished = events.filter((e): e is Played["finished"] => e.type === "run.finished");
  expect(finished).toHaveLength(1);
  expect(events[events.length - 1].type).toBe("run.finished");
  return { events, finished: finished[0] };
}

const phasesOf = (events: CrewEventBody[]) => events.flatMap((e) => (e.type === "phase" ? [e.round ? `${e.phase} ${e.round}` : e.phase] : []));
const startsOf = (events: CrewEventBody[]) => events.flatMap((e) => (e.type === "agent.started" ? [e.agent.id] : []));
const endsOf = (events: CrewEventBody[]) => events.flatMap((e) => (e.type === "agent.finished" ? [`${e.agentId} ${e.status}`] : []));
const lastScene = (events: CrewEventBody[]) => [...events].reverse().find((e): e is Extract<CrewEventBody, { type: "scene" }> => e.type === "scene")?.scene;

/** A promise and the function that lets it through. */
function latch(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe("runCrew: a quiet run", () => {
  it("goes plan, build, style, inspect, done, and reports what it did", async () => {
    const { events, finished } = await play(base());

    expect(events[0]).toMatchObject({ type: "run.started", runId: "run_test", mode: "live", budgetCapUsd: 5 });
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "done"]);
    expect(startsOf(events)).toEqual(["lead", "designer-1", "designer-2", "stylist", "inspector"]);
    expect(endsOf(events)).toEqual(["lead done", "designer-1 done", "designer-2 done", "stylist done", "inspector done"]);

    const plan = events.find((e) => e.type === "plan");
    expect(plan).toMatchObject({ plan: { zones: [{ id: "zone-1", name: "Sleep zone" }, { id: "zone-2", name: "Work corner" }] } });
    const lanes = events.flatMap((e) => (e.type === "agent.started" ? [e.agent] : []));
    expect(lanes.map((a) => `${a.name} ${a.color}`)).toEqual(["Lead designer #5b5bd6", "Sleep zone #2f9e6b", "Work corner #d9822b", "Stylist #c2459b", "Inspector #5f6672"]);

    // Two check events: the inspection's and the final one.
    const checks = events.filter((e) => e.type === "check");
    expect(checks.map((c) => c.type === "check" && c.round)).toEqual([1, 2]);
    expect(lastScene(events)?.items.map((it) => it.name).sort()).toEqual(["Bed", "Desk", "Rug"]);
    expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
    expect(finished.costUsd).toBeCloseTo(0.1, 5); // five agents at the scripted runner's 0.02
    expect(finished.summary).toContain("A quiet bedroom with a desk by the east wall.");
    expect(finished.summary).toContain("A crew of 5 added 3 items across 2 zones");
    expect(finished.productSpendUsd).toBeUndefined();
  });

  it("every event about a lane comes after its agent.started, and a lane's words reach it clipped", async () => {
    const long = "word ".repeat(200);
    const { events } = await play({ ...base(), "designer-1": async (_s, hooks) => (hooks.onText?.(long), { text: "Done here." }) });
    const started = new Set<string>();
    for (const e of events) {
      if (e.type === "agent.started") started.add(e.agent.id);
      else if ("agentId" in e && typeof e.agentId === "string") expect(started.has(e.agentId), `${e.type} for ${e.agentId} before it started`).toBe(true);
    }
    const said = events.flatMap((e) => (e.type === "agent.text" && e.agentId === "designer-1" ? [e.text] : []));
    expect(said.map((t) => t.length)).toEqual([300, 10]);
  });

  it("gives the lead's text to its lane and the inspector's notes to its own", async () => {
    const { events } = await play(base());
    expect(events).toContainEqual({ type: "agent.text", agentId: "lead", text: PLAN.concept });
    expect(events).toContainEqual({ type: "agent.text", agentId: "inspector", text: "The room works." });
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "lead")).toMatchObject({ summary: "Planned 2 zones" });
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "inspector")).toMatchObject({ summary: "Nothing to fix" });
  });
});

describe("runCrew: agents working at the same time", () => {
  it("runs the designers together: each waits until the other has started", async () => {
    const both = latch();
    let started = 0;
    const together =
      (then: AgentScript): AgentScript =>
      async (spec, hooks, call) => {
        if (++started === 2) both.open();
        await both.wait;
        return then(spec, hooks, call);
      };
    const { events, finished } = await play({ ...base(), "designer-1": together(sleep), "designer-2": together(work) });
    expect(finished.status).toBe("done");
    // Both lanes were open before either changed the room.
    const firstScene = events.findIndex((e) => e.type === "scene");
    expect(startsOf(events.slice(0, firstScene))).toEqual(["lead", "designer-1", "designer-2"]);
  });

  it("never lets the shopper hold up the stylist: the shopper finishes only after the stylist has", async () => {
    const styled = latch();
    const product: ProductCandidate = {
      id: "p1",
      name: "Oak desk",
      retailer: "Shop",
      url: "https://example.com/desk",
      price: 240,
      dims: { w: 0.6, h: 0.75, d: 1.2 },
      dimsSource: "listed",
      colors: [{ name: "Oak", hex: "#b98f62" }],
      style: [],
      materials: [],
      mount: "floor",
      parts: [{ kind: "box", center: { x: 0, y: 0.5, z: 0 }, size: { x: 1, y: 1, z: 1 } }],
    };
    const searches: string[] = [];
    const shopper: AgentScript = async (_spec, _hooks, call) => {
      const found = JSON.parse(await call("search_products", { query: "oak desk", maxPrice: 300 })) as { candidates: Array<{ index: number }> };
      const again = JSON.parse(await call("search_products", { query: "another desk", maxPrice: 300 })) as { notes: string };
      expect(again.notes).toContain("used up");
      await styled.wait;
      const placed = JSON.parse(await call("place_product", { index: found.candidates[0].index })) as { placed: boolean };
      expect(placed.placed).toBe(true);
      return { text: "Placed the oak desk." };
    };
    const { events, finished } = await play(
      { ...base(), lead: () => ({ structured: { ...PLAN, shopping: { query: "oak desk", maxPrice: 300, forItemName: "desk" } } }), shopper },
      {
        brief: { shop: true, budgetUsd: 500 },
        deps: {
          searchProducts: async (req): Promise<ProductSearchResponse> => {
            searches.push(req.query);
            return { candidates: [product], mock: true };
          },
        },
        onEvent: (e) => {
          if (e.type === "agent.finished" && e.agentId === "stylist") styled.open();
        },
      },
    );
    expect(searches).toEqual(["oak desk"]); // one search per run
    expect(events[0]).toMatchObject({ budgetCapUsd: 8 });
    const ends = endsOf(events);
    expect(ends.indexOf("stylist done")).toBeLessThan(ends.indexOf("shopper done"));
    expect(startsOf(events).slice(0, 4)).toEqual(["lead", "designer-1", "designer-2", "shopper"]);
    expect(events.find((e) => e.type === "agent.tool" && e.tool === "place_product")).toMatchObject({ agentId: "shopper", summary: "Placed Oak desk ($240) in place of Desk" });
    // The product stands where the placeholder stood, and counts as the task's desk.
    const desk = lastScene(events)?.items.find((it) => it.product);
    expect(desk).toMatchObject({ name: "Oak desk", position: { x: 1.5, z: -1 } });
    expect(finished).toMatchObject({ status: "done", findingsOpen: 0, productSpendUsd: 240 });
    expect(finished.summary).toContain("1 real product added ($240 of a $500 budget)");
  });

  it("when a product arrives after the inspection and stands in its neighbour, its lane gets one go at it", async () => {
    const inspected = latch();
    const wide: ProductCandidate = {
      id: "p2",
      name: "Wide desk",
      retailer: "Shop",
      url: "https://example.com/wide",
      price: 300,
      dims: { w: 1.6, h: 0.75, d: 0.6 },
      dimsSource: "listed",
      colors: [],
      style: [],
      materials: [],
      mount: "floor",
      parts: [{ kind: "box", center: { x: 0, y: 0.5, z: 0 }, size: { x: 1, y: 1, z: 1 } }],
    };
    const workCorner: AgentScript = async (spec, _hooks, call) => {
      if (!calledBack(spec.prompt)) {
        // Desk and shelf side by side on the north wall, the shelf 5 cm east of the desk: fine with the
        // placeholder, 15 cm inside the wider product.
        await call("apply_actions", { actions: [box("Desk", 0.9, -1.7, 1.2, 0.6), box("Shelf", 1.75, -1.8, 0.4, 0.4)] });
        return { text: "Desk and shelf are in." };
      }
      expect(spec.prompt).toContain("Shelf overlaps Wide desk");
      const scene = JSON.parse(await call("get_scene")) as { scene: { items: Array<{ id: string; name: string }> } };
      const shelf = scene.scene.items.find((it) => it.name === "Shelf")!;
      await call("apply_actions", { actions: [{ type: "move", itemId: shelf.id, placement: { kind: "at", x: 1.75, z: 0.6 } }] });
      return { text: "Moved the shelf south." };
    };
    const shopper: AgentScript = async (_spec, _hooks, call) => {
      await call("search_products", { query: "desk", maxPrice: 0 });
      await inspected.wait;
      await call("place_product", { index: 0 });
      return { text: "Placed it." };
    };
    const { events, finished } = await play(
      { ...base(), lead: () => ({ structured: { ...PLAN, shopping: { query: "desk", maxPrice: 0, forItemName: "desk" } } }), "designer-2": workCorner, shopper },
      {
        brief: { shop: true },
        deps: { searchProducts: async () => ({ candidates: [wide], mock: true }) },
        onEvent: (e) => {
          if (e.type === "agent.finished" && e.agentId === "inspector") inspected.open();
        },
      },
    );
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "shop", "fix 1", "done"]);
    // The product's clash is shown as a check of its own before the fix, and the last check is clean.
    const checks = events.flatMap((e) => (e.type === "check" ? [[e.round, e.findings.map((f) => f.message).join(",")]] : []));
    expect(checks).toEqual([[1, ""], [2, expect.stringContaining("Shelf overlaps Wide desk")], [3, ""]]);
    expect(startsOf(events).filter((id) => id === "designer-2")).toHaveLength(2);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 0 });
  });
});

describe("runCrew: fix rounds", () => {
  /** Two boxes standing in each other, placed by the sleep zone's designer. */
  const clash: AgentScript = async (spec, _hooks, call) => {
    if (calledBack(spec.prompt)) return { text: "Looked at it again." };
    await call("apply_actions", { actions: [box("Bed", -1, -1.2, 1.4, 1.6), box("Trunk", -1, -0.6)] });
    return { text: "Bed and trunk are in." };
  };

  it("sends an overlap back to its owner, and stops after two fix rounds when it is never fixed", async () => {
    const { events, finished } = await play({ ...base(), "designer-1": clash });
    expect(MAX_FIX_ROUNDS).toBe(2);
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "fix 2", "done"]);
    // The same lane works again (a new stint), the inspector twice, nobody else.
    expect(startsOf(events)).toEqual(["lead", "designer-1", "designer-2", "stylist", "inspector", "designer-1", "inspector", "designer-1"]);
    const stints = events.flatMap((e) => (e.type === "agent.started" && e.agent.id === "designer-1" ? [e.agent.task] : []));
    expect(stints).toEqual(["Furnish the sleep zone", "Fix 1 issue", "Fix 1 issue"]);
    // The inspector said "pass", but an overlap is an error: the code routes it to the owner anyway.
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "inspector")).toMatchObject({ summary: "Sent 1 lane back to fix things" });
    const checks = events.flatMap((e) => (e.type === "check" ? [[e.round, e.findings.map((f) => f.kind).join(",")]] : []));
    expect(checks).toEqual([[1, "overlap"], [2, "overlap"], [3, "overlap"]]);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 1 });
    expect(finished.summary).toMatch(/1 issue still open: Trunk overlaps Bed/);
  });

  it("stops after the round that fixes it, with the inspector's instruction shown as a note to the lane", async () => {
    const seen: string[] = [];
    const fixes: AgentScript = async (spec, hooks, call) => {
      if (!calledBack(spec.prompt)) return clash(spec, hooks, call);
      seen.push(spec.prompt);
      const scene = JSON.parse(await call("get_scene")) as { scene: { items: Array<{ id: string; name: string }> } };
      const trunk = scene.scene.items.find((it) => it.name === "Trunk")!;
      await call("apply_actions", { actions: [{ type: "move", itemId: trunk.id, placement: { kind: "at", x: -1, z: 0.4 } }] });
      const check = JSON.parse(await call("check_layout")) as { findings: unknown[] };
      expect(check.findings).toEqual([]);
      return { text: "Moved the trunk to the foot of the bed." };
    };
    const sendsBack: AgentScript = async (_spec, _hooks, call) => {
      const checks = JSON.parse(await call("run_checks")) as { findings: Array<{ id: string; owner: { id: string } | null }> };
      if (!checks.findings.length) return { structured: PASS };
      const f = checks.findings[0];
      return {
        structured: {
          verdict: "fix",
          assignments: [
            { agentId: f.owner!.id, instruction: "Move the Trunk 1 m south, clear of the Bed.", findingIds: [f.id] },
            { agentId: "designer-9", instruction: "Nobody by this id is on the crew.", findingIds: [] },
          ],
          notes: "One overlap to fix.",
        },
      };
    };
    const { events, finished } = await play({ ...base(), "designer-1": fixes, inspector: sendsBack });
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "done"]);
    expect(events).toContainEqual({ type: "agent.note", agentId: "inspector", toAgentId: "designer-1", text: "Move the Trunk 1 m south, clear of the Bed." });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("The inspector asks: Move the Trunk 1 m south, clear of the Bed.");
    expect(seen[0]).toContain("Trunk overlaps Bed");
    expect(startsOf(events).filter((id) => id === "designer-9")).toEqual([]);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 0 });
  });

  it("a note written during a fix round does not start another round once the room checks out", async () => {
    const fixes: AgentScript = async (spec, hooks, call) => {
      if (!calledBack(spec.prompt)) return clash(spec, hooks, call);
      const scene = JSON.parse(await call("get_scene")) as { scene: { items: Array<{ id: string; name: string }> } };
      const trunk = scene.scene.items.find((it) => it.name === "Trunk")!;
      await call("apply_actions", { actions: [{ type: "move", itemId: trunk.id, placement: { kind: "at", x: -1, z: 0.4 } }] });
      await call("send_note", { to: "Stylist", text: "The trunk moved: mind the rug." });
      return { text: "Moved the trunk." };
    };
    const { events, finished } = await play({ ...base(), "designer-1": fixes });
    expect(events).toContainEqual({ type: "agent.note", agentId: "designer-1", toAgentId: "stylist", text: "The trunk moved: mind the rug." });
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "done"]);
    expect(startsOf(events).filter((id) => id === "stylist")).toHaveLength(1);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 0 });
  });

  it("a product that arrives after both fix rounds were used still gets its own round", async () => {
    const inspected = latch();
    let inspections = 0;
    const wide: ProductCandidate = {
      id: "p3",
      name: "Wide desk",
      retailer: "Shop",
      url: "https://example.com/wide",
      price: 300,
      dims: { w: 1.6, h: 0.75, d: 0.6 },
      dimsSource: "listed",
      colors: [],
      style: [],
      materials: [],
      mount: "floor",
      parts: [{ kind: "box", center: { x: 0, y: 0.5, z: 0 }, size: { x: 1, y: 1, z: 1 } }],
    };
    // The sleep zone's clash is fixed only on its second call back, so both regular rounds are used.
    let sleepCalls = 0;
    const slowFix: AgentScript = async (spec, hooks, call) => {
      if (!calledBack(spec.prompt)) return clash(spec, hooks, call);
      if (++sleepCalls < 2) return { text: "Looked at it." };
      const scene = JSON.parse(await call("get_scene")) as { scene: { items: Array<{ id: string; name: string }> } };
      const trunk = scene.scene.items.find((it) => it.name === "Trunk")!;
      await call("apply_actions", { actions: [{ type: "move", itemId: trunk.id, placement: { kind: "at", x: -1, z: 0.4 } }] });
      return { text: "Moved the trunk." };
    };
    const workCorner: AgentScript = async (spec, _hooks, call) => {
      if (!calledBack(spec.prompt)) {
        await call("apply_actions", { actions: [box("Desk", 0.9, -1.7, 1.2, 0.6), box("Shelf", 1.75, -1.8, 0.4, 0.4)] });
        return { text: "Desk and shelf are in." };
      }
      const scene = JSON.parse(await call("get_scene")) as { scene: { items: Array<{ id: string; name: string }> } };
      const shelf = scene.scene.items.find((it) => it.name === "Shelf")!;
      await call("apply_actions", { actions: [{ type: "move", itemId: shelf.id, placement: { kind: "at", x: 1.75, z: 0.6 } }] });
      return { text: "Moved the shelf south." };
    };
    const shopper: AgentScript = async (_spec, _hooks, call) => {
      await call("search_products", { query: "desk", maxPrice: 0 });
      await inspected.wait;
      await call("place_product", { index: 0 });
      return { text: "Placed it." };
    };
    const { events, finished } = await play(
      { ...base(), lead: () => ({ structured: { ...PLAN, shopping: { query: "desk", maxPrice: 0, forItemName: "desk" } } }), "designer-1": slowFix, "designer-2": workCorner, shopper },
      {
        brief: { shop: true },
        deps: { searchProducts: async () => ({ candidates: [wide], mock: true }) },
        onEvent: (e) => {
          // Let the product in only after the second inspection: by then both regular rounds are spoken for.
          if (e.type === "agent.finished" && e.agentId === "inspector" && ++inspections === 2) inspected.open();
        },
      },
    );
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "fix 2", "fix 3", "done"]);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 0 });
  });

  it("a note left for a designer who has finished calls that designer back", async () => {
    const firstDone = latch();
    const got: string[] = [];
    const sleepZone: AgentScript = async (spec, hooks, call) => {
      if (!calledBack(spec.prompt)) return sleep(spec, hooks, call);
      got.push(spec.prompt);
      return { text: "Slid the bed over." };
    };
    const asks: AgentScript = async (spec, hooks, call) => {
      await firstDone.wait;
      const sent = JSON.parse(await call("send_note", { to: "Sleep zone", text: "Please slide the bed 10 cm west." })) as { delivered: boolean };
      expect(sent.delivered).toBe(true);
      const nobody = JSON.parse(await call("send_note", { to: "Kitchen", text: "Hello." })) as { delivered: boolean; reason: string };
      expect(nobody).toMatchObject({ delivered: false });
      expect(nobody.reason).toContain("Sleep zone (designer-1)");
      return work(spec, hooks, call);
    };
    const { events } = await play(
      { ...base(), "designer-1": sleepZone, "designer-2": asks },
      {
        onEvent: (e) => {
          if (e.type === "agent.finished" && e.agentId === "designer-1") firstDone.open();
        },
      },
    );
    expect(events).toContainEqual({ type: "agent.note", agentId: "designer-2", toAgentId: "designer-1", text: "Please slide the bed 10 cm west." });
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "done"]);
    expect(events.flatMap((e) => (e.type === "agent.started" && e.agent.id === "designer-1" ? [e.agent.task] : []))).toEqual(["Furnish the sleep zone", "Answer a teammate's note"]);
    expect(got[0]).toContain("- Work corner: Please slide the bed 10 cm west.");
  });
});

describe("runCrew: the harness", () => {
  it("agents that start together share what the run has left: none is handed a ceiling past the cap", async () => {
    // $4.50 for the lead against a $5 cap leaves $0.50: the first designer gets that as its ceiling, the second nothing.
    const inner = createScriptedRunner(base(), { costUsd: 4.5 });
    const ceilings: Array<[string, number]> = [];
    const runner = { ...inner, run: (spec: AgentSpec, ...rest: [never, never]) => (ceilings.push([spec.agentId, spec.budgetUsd]), inner.run(spec, ...rest)) };
    const { events, finished } = await play(base(), { deps: { runner: runner as never } });
    expect(ceilings).toEqual([["lead", 2], ["designer-1", 0.5]]);
    // The designer with nothing left is skipped at once; the other one works.
    expect(endsOf(events)).toEqual(["lead done", "designer-2 budget", "designer-1 done"]);
    expect(finished.status).toBe("budget");
  });

  it("stops starting agents once the run's budget is spent, and ends the run as budget", async () => {
    // $2 an agent against a $5 cap: the lead and both designers (who start together) run; the stylist does not.
    const { events, finished } = await play(base(), { runner: { costUsd: 2 } });
    expect(runBudgetUsd({ shop: false })).toBe(5);
    expect(runBudgetUsd({ shop: true })).toBe(8);
    expect(endsOf(events)).toEqual(["lead done", "designer-1 done", "designer-2 done", "stylist budget"]);
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "stylist")).toMatchObject({ summary: "Skipped: the run has reached its $5 budget.", costUsd: 0 });
    expect(startsOf(events)).not.toContain("inspector");
    // What can still finish does: the final code check, then done.
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "done"]);
    expect(events.filter((e) => e.type === "check")).toHaveLength(1);
    expect(finished).toMatchObject({ status: "budget", costUsd: 6, itemsAdded: 2 });
    expect(finished.summary).toContain("The run stopped at its $5 budget.");
  });

  it("cancel in the middle of the build ends every lane as cancelled, then the run", async () => {
    const ctrl = new AbortController();
    const never = new Promise<void>(() => {});
    let waiting = 0;
    const stuck: AgentScript = async (_spec, _hooks, call) => {
      await call("get_scene");
      if (++waiting === 3) ctrl.abort();
      await never;
      return {};
    };
    const { events, finished } = await play(
      { ...base(), lead: () => ({ structured: { ...PLAN, shopping: { query: "desk", maxPrice: 100, forItemName: "desk" } } }), "designer-1": stuck, "designer-2": stuck, shopper: stuck },
      { brief: { shop: true }, signal: ctrl.signal },
    );
    expect(endsOf(events)).toEqual(expect.arrayContaining(["lead done", "designer-1 cancelled", "designer-2 cancelled", "shopper cancelled"]));
    expect(endsOf(events)).toHaveLength(4);
    expect(phasesOf(events)).toEqual(["plan", "build"]);
    expect(finished).toMatchObject({ status: "cancelled", itemsAdded: 0 });
    expect(finished.summary).toContain("The run was cancelled");
    expect(events.filter((e) => e.type === "error")).toEqual([]);
  });

  it("a run cancelled before it starts opens the lead's lane and closes it again", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { events, finished } = await play(base(), { signal: ctrl.signal });
    expect(endsOf(events)).toEqual(["lead cancelled"]);
    expect(finished.status).toBe("cancelled");
  });

  it("one failing agent does not end the run: its lane says failed and the others carry on", async () => {
    const { events, finished } = await play({
      ...base(),
      "designer-2": () => {
        throw new Error("the desk fell over");
      },
    });
    expect(endsOf(events).sort()).toEqual(["designer-1 done", "designer-2 failed", "inspector done", "lead done", "stylist done"]);
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "designer-2")).toMatchObject({ summary: "The script for designer-2 failed: the desk fell over" });
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "done"]);
    // Its missing desk is a warning, which this inspector let pass: reported as open, nobody sent back for it.
    expect(events.filter((e) => e.type === "check").pop()).toMatchObject({ findings: [{ kind: "missing-item", ownerAgentId: "designer-2" }] });
    expect(lastScene(events)?.items.map((it) => it.name).sort()).toEqual(["Bed", "Rug"]);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 1 });
  });

  it("a lead that fails leaves a one-zone plan and the run goes on", async () => {
    const whole: AgentScript = async (spec, _hooks, call) => {
      expect(spec.prompt).toContain("Your zone: Whole room: x -2 to 2, z -2 to 2");
      await call("apply_actions", { actions: [box("Bed", -1, -1.2, 1.4, 1.6)] });
      return { text: "Placed a bed." };
    };
    const { events, finished } = await play({ ...base(), lead: () => ({ status: "failed", error: "The lead had a bad day." }), designer: whole, "designer-1": whole });
    expect(events.find((e) => e.type === "plan")).toMatchObject({ plan: { zones: [{ name: "Whole room", rect: { x1: -2, z1: -2, x2: 2, z2: 2 } }] } });
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "lead")).toMatchObject({ status: "failed", summary: "The lead had a bad day. Carrying on with a one-zone plan." });
    expect(startsOf(events)).toEqual(["lead", "designer-1", "stylist", "inspector"]);
    expect(finished.status).toBe("done");
  });

  it("a login problem at the lead ends the run at once instead of repeating in every lane", async () => {
    const { events, finished } = await play({ ...base(), lead: () => ({ status: "failed", error: AUTH_MESSAGE, account: true }) });
    expect(startsOf(events)).toEqual(["lead"]);
    expect(events.filter((e) => e.type === "plan")).toEqual([]);
    expect(events).toContainEqual({ type: "error", message: AUTH_MESSAGE });
    expect(finished.status).toBe("failed");
  });

  it("when every designer fails the run fails with the first one's reason", async () => {
    const broken: AgentScript = () => ({ status: "failed", error: "No tools today." });
    const { events, finished } = await play({ ...base(), "designer-1": broken, "designer-2": broken });
    expect(phasesOf(events)).toEqual(["plan", "build"]);
    expect(events).toContainEqual({ type: "error", message: "No tools today." });
    expect(finished).toMatchObject({ status: "failed", itemsAdded: 0 });
  });

  it("a listener that throws does not stop the run", async () => {
    let thrown = 0;
    const { finished } = await play(base(), {
      onEvent: (e) => {
        if (e.type === "phase" && e.phase === "build" && !thrown++) throw new Error("listener bug");
      },
    });
    expect(thrown).toBe(1);
    expect(finished.status).toBe("done");
  });
});

describe("planFixes", () => {
  const workers = [
    { id: "designer-1", name: "Sleep zone" },
    { id: "stylist", name: "Stylist" },
  ];
  const f = (id: string, severity: CrewFinding["severity"], ownerAgentId?: string): CrewFinding => ({ id, kind: "overlap", severity, message: `${id} message`, itemIds: [], ...(ownerAgentId ? { ownerAgentId } : {}) });
  const verdict = (assignments: Array<{ agentId: string; instruction: string; findingIds: string[] }>, word = "fix") => ({ verdict: word, assignments, notes: "" });

  it("routes an unassigned error to its owner, and leaves a warning the inspector let pass", () => {
    const orders = planFixes([f("e1", "error", "designer-1"), f("w1", "warn", "stylist")], verdict([], "pass"), workers);
    expect([...orders]).toEqual([["designer-1", { findings: [{ id: "e1", message: "e1 message" }] }]]);
  });

  it("without a verdict, warnings go to their owners too", () => {
    const orders = planFixes([f("e1", "error", "designer-1"), f("w1", "warn", "stylist"), f("w2", "warn")], null, workers);
    expect([...orders.keys()]).toEqual(["designer-1", "stylist"]);
  });

  it("takes the inspector's assignment (by id or lane name), ignores unknown agents and unknown finding ids", () => {
    const orders = planFixes(
      [f("e1", "error", "designer-1"), f("w1", "warn", "stylist")],
      verdict([
        { agentId: "sleep zone", instruction: "Move the bed.", findingIds: ["e1", "nope"] },
        { agentId: "designer-7", instruction: "Ghost.", findingIds: ["w1"] },
        { agentId: "inspector", instruction: "Not a worker.", findingIds: [] },
      ]),
      workers,
    );
    expect([...orders]).toEqual([["designer-1", { instruction: "Move the bed.", findings: [{ id: "e1", message: "e1 message" }] }]]);
  });

  it("acts on at most two problems of the inspector's own, and on none whose finding ids match nothing", () => {
    const orders = planFixes(
      [],
      verdict([
        { agentId: "stylist", instruction: "Turn the armchair to face the room.", findingIds: [] },
        { agentId: "designer-1", instruction: "Clear the wardrobe's doors.", findingIds: [] },
        { agentId: "stylist", instruction: "A third thing.", findingIds: [] },
        { agentId: "designer-1", instruction: "About a finding that is gone.", findingIds: ["gone"] },
      ]),
      workers,
    );
    expect([...orders]).toEqual([
      ["stylist", { instruction: "Turn the armchair to face the room.", findings: [] }],
      ["designer-1", { instruction: "Clear the wardrobe's doors.", findings: [] }],
    ]);
  });

  it("a pass verdict's assignments are not acted on", () => {
    expect(planFixes([], verdict([{ agentId: "stylist", instruction: "Polish.", findingIds: [] }], "pass"), workers).size).toBe(0);
  });

  it("a finding nobody on the crew can fix is left open", () => {
    expect(planFixes([f("e1", "error", "shopper"), f("e2", "error")], null, workers).size).toBe(0);
  });
});

describe("recording", () => {
  it("stamps seq from 1 without gaps and a time that never goes back", () => {
    const times = [1000, 1000, 1250, 1200, 1900];
    const stamp = eventStamper(() => times.shift() ?? 2000);
    const events = [stamp({ type: "phase", phase: "plan" }), stamp({ type: "phase", phase: "build" }), stamp({ type: "phase", phase: "style" }), stamp({ type: "phase", phase: "done" })];
    expect(events.map((e) => [e.seq, e.t])).toEqual([
      [1, 0],
      [2, 250],
      [3, 250],
      [4, 900],
    ]);
  });

  it("makes a trace that carries the request it started from", () => {
    const req = request();
    const trace = makeTrace({ id: "run_1", req, events: [], source: "scripted", recordedAt: "2026-01-01T00:00:00.000Z" });
    expect(trace).toEqual({ version: 1, id: "run_1", title: "A bedroom with a desk", recordedAt: "2026-01-01T00:00:00.000Z", source: "scripted", units: "metric", brief: req.brief, start: req.scene, events: [] });
  });
});

describe("runCrew: review fixes", () => {
  const ONE_ZONE = { ...PLAN, zones: [{ ...PLAN.zones[0], x1: -2, x2: 2, mustHave: ["bed", "desk"] }] };

  it("a lone designer that fails after placing furniture does not end the run", async () => {
    const half: AgentScript = async (_spec, _hooks, call) => {
      await call("apply_actions", { actions: [box("Bed", -1, -1.2, 1.4, 1.6), box("Desk", 1.5, -1, 0.6, 1.2)] });
      return { status: "failed", error: "The agent failed in the Claude Agent SDK: overloaded" };
    };
    const { events, finished } = await play({ ...base(), lead: () => ({ structured: ONE_ZONE }), "designer-1": half });
    expect(endsOf(events)).toEqual(["lead done", "designer-1 failed", "stylist done", "inspector done"]);
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "done"]);
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(finished).toMatchObject({ status: "done", itemsAdded: 3 });
  });

  it("a lone designer that fails with nothing placed still fails the run", async () => {
    const { events, finished } = await play({ ...base(), lead: () => ({ structured: ONE_ZONE }), "designer-1": () => ({ status: "failed", error: "No tools today." }) });
    expect(phasesOf(events)).toEqual(["plan", "build"]);
    expect(finished).toMatchObject({ status: "failed", itemsAdded: 0 });
  });

  it("a usage limit hit after the lead stops the run there: nobody else starts, and the run ends failed with that message", async () => {
    const { events, finished } = await play({ ...base(), stylist: () => ({ status: "failed", error: LIMIT_MESSAGE, account: true }) });
    expect(endsOf(events)).toEqual(["lead done", "designer-1 done", "designer-2 done", "stylist failed"]);
    expect(startsOf(events)).not.toContain("inspector");
    expect(events).toContainEqual({ type: "error", message: LIMIT_MESSAGE });
    expect(finished.status).toBe("failed");
    expect(finished.summary).toContain(LIMIT_MESSAGE);
  });

  it("a login problem in one designer's lane stops the other designer too", async () => {
    const started = latch();
    const never = new Promise<void>(() => {});
    const { events, finished } = await play({
      ...base(),
      "designer-1": async (_spec, _hooks, call) => {
        await call("apply_actions", { actions: [box("Bed", -1, -1.2, 1.4, 1.6)] });
        started.open();
        await never;
        return {};
      },
      "designer-2": async () => {
        await started.wait;
        return { status: "failed", error: AUTH_MESSAGE, account: true };
      },
    });
    expect(endsOf(events).sort()).toEqual(["designer-1 cancelled", "designer-2 failed", "lead done"]);
    expect(events).toContainEqual({ type: "error", message: AUTH_MESSAGE });
    expect(finished.status).toBe("failed");
  });

  it("a problem the room already had, about things the crew was asked to keep, is not counted as left open by the crew", async () => {
    const kept = (id: string, name: string, x: number) => ({ id, name, position: { x, y: 0, z: 1.5 }, rotationY: 0, dims: { w: 0.6, h: 0.6, d: 0.6 }, color: "#777777", mount: "floor" as const, parts: [], origin: "shape" as const });
    // The zone designer is sent back to it twice and leaves it as it is.
    const leavesIt: AgentScript = (spec, hooks, call) => (calledBack(spec.prompt) ? { text: "Left as it was." } : work(spec, hooks, call));
    const events: CrewEventBody[] = [];
    const req = { ...request(), scene: { room: ROOM, items: [kept("u_crate", "Crate", 1.4), kept("u_stool", "Stool", 1.6)] } };
    await runCrew(req, "run_test", { runner: createScriptedRunner({ ...base(), "designer-2": leavesIt }), searchProducts: async () => ({ candidates: [], mock: true }) }, (e) => events.push(e), new AbortController().signal);
    // The check still shows it; the closing numbers do not blame the crew for it.
    expect(events.flatMap((e) => (e.type === "check" ? e.findings.map((f) => f.kind) : []))).toContain("overlap");
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({ type: "run.finished", status: "done", findingsOpen: 0 });
    expect(finished).toMatchObject({ summary: expect.stringMatching(/As it was before the crew started: .*overlaps/) });
  });

  it("a warning the inspector lets stand is reported as a warning, apart from errors left open", async () => {
    // The work corner never gets its desk: a missing must-have is a warning, and this inspector passes the room.
    const noDesk: AgentScript = () => ({ text: "Left the corner empty." });
    const { events, finished } = await play({ ...base(), "designer-2": noDesk });
    const checks = events.flatMap((e) => (e.type === "check" ? [[e.round, e.findings.map((f) => `${f.kind} ${f.severity}`).join(",")]] : []));
    expect(new Set(checks.map((c) => c[1]))).toEqual(new Set(["missing-item warn"]));
    expect(finished).toMatchObject({ status: "done", findingsOpen: 1, warningsOpen: 1 });
    expect(finished.summary).toMatch(/1 warning left standing: /);
    expect(finished.summary).not.toMatch(/still open/);
  });

  it("a product that was in the room before the run is not the crew's spending", async () => {
    const sofa = {
      id: "u_sofa",
      name: "KIVIK sofa",
      position: { x: 1.5, y: 0, z: 1 },
      rotationY: 0,
      dims: { w: 0.9, h: 0.8, d: 0.9 },
      color: "#777777",
      mount: "floor" as const,
      parts: [],
      origin: "product" as const,
      product: { id: "p_sofa", name: "KIVIK sofa", retailer: "Shop", url: "https://example.com/sofa", price: 900, dims: { w: 0.9, h: 0.8, d: 0.9 }, dimsSource: "listed" as const, colors: [], style: [], materials: [], mount: "floor" as const, parts: [] },
    };
    const events: CrewEventBody[] = [];
    const req = { ...request({ budgetUsd: 800 }), scene: { room: ROOM, items: [sofa] } };
    await runCrew(req, "run_test", { runner: createScriptedRunner(base()), searchProducts: async () => ({ candidates: [], mock: true }) }, (e) => events.push(e), new AbortController().signal);
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "done"]);
    expect(events.flatMap((e) => (e.type === "check" ? e.findings.map((f) => f.kind) : []))).toEqual([]);
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({ type: "run.finished", status: "done", findingsOpen: 0 });
    expect(finished).not.toHaveProperty("productSpendUsd");
  });

  it("counts what the product search cost in the shopper's lane and the run's total, and says when a total is a lower bound", async () => {
    const shopper: AgentScript = async (_spec, _hooks, call) => {
      await call("search_products", { query: "oak desk", maxPrice: 300 });
      return { text: "Nothing fit." };
    };
    const { events, finished } = await play(
      { ...base(), lead: () => ({ structured: { ...PLAN, shopping: { query: "oak desk", maxPrice: 300, forItemName: "desk" } } }), shopper },
      {
        brief: { shop: true },
        runner: { costUsd: 0.1 },
        deps: {
          searchProducts: async (_req, _signal, onCost) => {
            onCost?.(1.25);
            onCost?.(0.5);
            return { candidates: [], mock: true };
          },
        },
      },
    );
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "shopper")).toMatchObject({ costUsd: 1.85 });
    // Six agent stints at $0.10 and the search's $1.75.
    expect(finished.costUsd).toBeCloseTo(2.35, 5);
    expect(finished.summary).not.toContain("lower bound");

    const ctrl = new AbortController();
    const cancelled = await play(
      {
        ...base(),
        "designer-1": async (_spec, _hooks, call) => {
          await call("apply_actions", { actions: [box("Bed", -1, -1.2, 1.4, 1.6)] });
          ctrl.abort();
          return {};
        },
      },
      { signal: ctrl.signal, runner: { costUsd: 0 } },
    );
    expect(cancelled.finished.status).toBe("cancelled");
    expect(cancelled.finished.summary).toContain("lower bound");
  });
});

describe("runCrew: building to the lead's floor plan", () => {
  /** A piece of the floor plan as the lead writes it. */
  const piece = (name: string, zone: string, x: number, z: number, w: number, d: number, extra: Record<string, unknown> = {}) => ({ name, zone, x, z, w, d, h: 0.6, rotationDeg: 0, existingId: "", ...extra });
  type Piece = ReturnType<typeof piece>;
  // A floor plan that passes every check in ROOM: the bed's head on the north wall in the west corner, the desk on
  // the north wall east of it, 1.2 m of floor between them.
  const BED = piece("Bed", "Sleep zone", -1.3, -1.05, 1.4, 1.9);
  const DESK = piece("Writing desk", "Work corner", 1.2, -1.7, 1.2, 0.6);
  const FLOOR_PLAN = { ...PLAN, pieces: [BED, DESK] };
  /** The same plan with a nightstand drawn 10 cm into the bed: every piece on its place still leaves an overlap. */
  const NIGHTSTAND = piece("Nightstand", "Sleep zone", -0.45, -1.8, 0.5, 0.4);
  const CLASHING_PLAN = { ...PLAN, pieces: [BED, NIGHTSTAND, DESK] };

  /** A piece as the box a designer builds, at its planned place unless told otherwise. */
  const built = (p: Piece, at: { x?: number; z?: number } = {}) => box(p.name, at.x ?? p.x, at.z ?? p.z, p.w, p.d);
  const builds =
    (...actions: unknown[]): AgentScript =>
    async (_spec, _hooks, call) => {
      await call("apply_actions", { actions });
      return { text: "Built my pieces." };
    };
  /** The lead's two stints: planning (the one with try_layout), and reworking the layout when it is called back. */
  const leadWith =
    (answer: unknown, rework: AgentScript = () => ({ text: "Left the plan as it is." })): AgentScript =>
    (spec, hooks, call) =>
      spec.tools.some((t) => t.name === "try_layout") ? { structured: answer } : rework(spec, hooks, call);
  const onPlan = (plan = FLOOR_PLAN): CrewScript => ({ ...base(), lead: leadWith(plan), "designer-1": builds(built(BED)), "designer-2": builds(built(DESK)) });

  const kept = (id: string, name: string, x: number, z: number, dims = { w: 0.5, h: 0.5, d: 0.5 }): PlacedItem => ({ id, name, position: { x, y: 0, z }, rotationY: 0, dims, color: "#777777", mount: "floor", parts: [], origin: "shape" });

  type SceneItem = { id: string; name: string };
  const itemNamed = async (call: Parameters<AgentScript>[2], name: string) => (JSON.parse(await call("get_scene")) as { scene: { items: SceneItem[] } }).scene.items.find((it) => it.name === name);
  const checksOf = (events: CrewEventBody[]) => events.flatMap((e) => (e.type === "check" ? [e] : []));
  const tasksOf = (events: CrewEventBody[], id: string) => events.flatMap((e) => (e.type === "agent.started" && e.agent.id === id ? [e.agent.task] : []));
  /** Each plan event as it was when it was sent (the plan object itself lives on and changes with the run). */
  function plansAsSent() {
    const plans: CrewPlan[] = [];
    return { plans, onEvent: (e: CrewEventBody) => void (e.type === "plan" && plans.push(structuredClone(e.plan))) };
  }

  it("the plan carries the lead's pieces, each designer's must-haves are its pieces, and a room built on the plan passes", async () => {
    const prompts: Record<string, string> = {};
    const noting =
      (then: AgentScript): AgentScript =>
      (spec, hooks, call) => {
        prompts[spec.agentId] = spec.prompt;
        return then(spec, hooks, call);
      };
    // The lead tries its plan before it answers, as it is told to.
    const lead: AgentScript = async (_spec, _hooks, call) => {
      const tried = JSON.parse(await call("try_layout", { zones: PLAN.zones, pieces: FLOOR_PLAN.pieces })) as { ok: boolean; problems: string[] };
      expect(tried).toMatchObject({ ok: true, problems: [] });
      return { structured: FLOOR_PLAN };
    };
    const { plans, onEvent } = plansAsSent();
    const { events, finished } = await play({ ...onPlan(), lead, "designer-1": noting(builds(built(BED))), "designer-2": noting(builds(built(DESK))) }, { onEvent });

    // The try is shown in the lead's lane before the plan it led to.
    const draft = events.findIndex((e) => e.type === "plan.draft");
    expect(events[draft]).toMatchObject({ agentId: "lead", attempt: 1, problems: [] });
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.tool", agentId: "lead", tool: "try_layout" }));
    expect(draft).toBeLessThan(events.findIndex((e) => e.type === "plan"));

    expect(plans).toHaveLength(1);
    expect(plans[0].pieces).toEqual([
      { id: "piece-1", name: "Bed", zoneId: "zone-1", x: -1.3, z: -1.05, w: 1.4, d: 1.9, h: 0.6, rotationDeg: 0 },
      { id: "piece-2", name: "Writing desk", zoneId: "zone-2", x: 1.2, z: -1.7, w: 1.2, d: 0.6, h: 0.6, rotationDeg: 0 },
    ]);
    // The zones asked for "bed" and "desk": with a floor plan the pieces are the list.
    expect(plans[0].tasks.map((t) => [t.id, t.mustHave])).toEqual([
      ["task-1", ["Bed"]],
      ["task-2", ["Writing desk"]],
      ["task-style", []],
    ]);
    expect(events.find((e) => e.type === "agent.finished" && e.agentId === "lead")).toMatchObject({ status: "done", summary: expect.stringContaining("2 pieces") });
    // Each designer is given its piece's numbers to build from.
    expect(prompts["designer-1"]).toContain(pieceLine(plans[0].pieces![0]));
    expect(prompts["designer-2"]).toContain(pieceLine(plans[0].pieces![1]));
    for (const n of ["-1.3", "-1.05", "1.9"]) expect(prompts["designer-1"]).toContain(n);

    // Built where it was drawn, the room passes, and nobody is called back: not a designer, not the lead. (The
    // consultant reads the floor plan between the lead and the designers, and here leaves it as it is.)
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "done"]);
    expect(startsOf(events)).toEqual(["lead", "consultant", "designer-1", "designer-2", "stylist", "inspector"]);
    expect(endsOf(events)).toContain("consultant done");
    for (const check of checksOf(events)) {
      expect(check.findings).toEqual([]);
      expect(check.passed).toContain("Built to the floor plan");
    }
    expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
  });

  it("every kept piece reaches its planned place, also when the lead's first moves are more than one call takes", async () => {
    // Eleven stools along the south side, each to be turned and moved 40 cm north: 22 actions, and a call takes 20.
    const stools = Array.from({ length: 11 }, (_, i) => kept(`u_stool${i}`, `Stool ${i + 1}`, (-15 + 3 * i) / 10, 1.6, { w: 0.25, h: 0.45, d: 0.25 }));
    const pieces = stools.map((st) => piece(st.name, st.position.x < 0 ? "Sleep zone" : "Work corner", st.position.x, 1.2, 0.25, 0.25, { rotationDeg: 90, existingId: st.id }));
    const { plans, onEvent } = plansAsSent();
    const { events } = await play(onPlan({ ...PLAN, pieces: [BED, DESK, ...pieces] }), { items: stools, onEvent });
    // Moving them in two calls changes nothing on the floor plan: it is sent once, and every stool keeps its drawn place.
    expect(plans).toHaveLength(1);
    expect(plans[0].pieces?.filter((p) => p.existingId).map((p) => [p.existingId, p.x, p.z, p.rotationDeg])).toEqual(stools.map((st) => [st.id, st.position.x, 1.2, 90]));
    const after = lastScene(events)!.items.filter((it) => it.id.startsWith("u_stool"));
    expect(after).toHaveLength(11);
    for (const it of after) {
      expect([it.name, Math.round(it.position.z * 100)]).toEqual([it.name, 120]);
      expect([it.name, Math.round(Math.abs(it.rotationY) * 100)]).toEqual([it.name, 157]);
    }
  });

  it("an item the plan lists as already in the room is moved to its planned place by the lead before the designers start", async () => {
    // The armchair stands in the middle of the floor, facing south; the plan puts it in the south-east corner, facing west.
    const armchair = kept("u_chair", "Armchair", 0.3, 0.5, { w: 0.8, h: 0.9, d: 0.8 });
    const crate = kept("u_crate", "Crate", -1.7, 1.7);
    const plan = { ...PLAN, pieces: [BED, DESK, piece("Reading chair", "Work corner", 1.5, 1.5, 2, 2, { rotationDeg: -90, existingId: "u_chair" })] };
    const { plans, onEvent } = plansAsSent();
    const { events, finished } = await play(onPlan(plan), { items: [armchair, crate], onEvent });

    // It is a piece of the plan under its own name and size, and nobody's to build.
    expect(plans[0].pieces?.[2]).toEqual({ id: "piece-3", name: "Armchair", zoneId: "zone-2", x: 1.5, z: 1.5, w: 0.8, d: 0.8, h: 0.9, rotationDeg: -90, existingId: "u_chair" });
    expect(plans[0].tasks.find((t) => t.id === "task-2")?.mustHave).toEqual(["Writing desk"]);

    const first = events.findIndex((e) => e.type === "scene");
    const moved = events[first];
    if (moved.type !== "scene") throw new Error("no scene event");
    expect(moved.agentId).toBe("lead");
    expect(moved.touched).toEqual(["u_chair"]);
    expect(first).toBeLessThan(events.findIndex((e) => e.type === "agent.started" && e.agent.id === "designer-1"));
    expect(first).toBeLessThan(events.findIndex((e) => e.type === "phase" && e.phase === "build"));
    const chair = moved.scene.items.find((it) => it.id === "u_chair")!;
    expect(chair.position).toMatchObject({ x: 1.5, z: 1.5 });
    expect(Math.sin(chair.rotationY)).toBeCloseTo(-1, 5); // -90 degrees: it faces west
    expect(chair.dims).toEqual({ w: 0.8, h: 0.9, d: 0.8 });
    // What the plan does not list stays where it was.
    expect(moved.scene.items.find((it) => it.id === "u_crate")?.position).toMatchObject({ x: -1.7, z: 1.7 });
    // The move is the plan carried out, not a change of plan.
    expect(plans).toHaveLength(1);

    expect(lastScene(events)?.items.find((it) => it.id === "u_chair")?.position).toMatchObject({ x: 1.5, z: 1.5 });
    expect(checksOf(events).map((c) => c.findings)).toEqual([[], []]);
    expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
  });

  it("takes out what the lead lists in removeExistingIds, but only when the client does not keep what is in the room", async () => {
    const items = [kept("u_crate", "Crate", -1.7, 1.7), kept("u_stool", "Stool", 1.7, 1.7)];
    const plan = { ...FLOOR_PLAN, removeExistingIds: ["u_crate", "u_gone"] };
    const idsAtStartOf = (events: CrewEventBody[], phase: string) => {
      const at = events.findIndex((e) => e.type === "phase" && e.phase === phase);
      return lastScene(events.slice(0, at))?.items.map((it) => it.id);
    };

    const free = await play(onPlan(plan), { items, brief: { keepExisting: false } });
    // Gone before a designer has placed anything, in a scene of the lead's own.
    const first = free.events.find((e) => e.type === "scene");
    expect(first).toMatchObject({ agentId: "lead" });
    expect(idsAtStartOf(free.events, "build")).toEqual(["u_stool"]);
    expect(lastScene(free.events)?.items.map((it) => it.name).sort()).toEqual(["Bed", "Rug", "Stool", "Writing desk"]);
    expect(free.finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });

    const keeping = await play(onPlan(plan), { items, brief: { keepExisting: true } });
    // Nothing for the lead to do to the room: the first change is a designer's.
    expect(idsAtStartOf(keeping.events, "build")).toBeUndefined();
    expect(keeping.events.filter((e) => e.type === "scene" && e.agentId === "lead")).toEqual([]);
    expect(lastScene(keeping.events)?.items.map((it) => it.name).sort()).toEqual(["Bed", "Crate", "Rug", "Stool", "Writing desk"]);
    expect(keeping.finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
  });

  it("a piece its designer shoves half a meter off its place is an off-plan finding for that designer, who is called back to put it right", async () => {
    const stints: string[] = [];
    // First stint: the desk 0.5 m west of where the plan has it (still in the work corner). Called back: onto its place.
    const offItsPlace: AgentScript = async (spec, _hooks, call) => {
      stints.push(spec.prompt);
      const desk = await itemNamed(call, DESK.name);
      if (!desk) {
        // The app stands the new desk on its place; the designer then moves it away.
        await call("apply_actions", { actions: [built(DESK)] });
        const made = await itemNamed(call, DESK.name);
        await call("apply_actions", { actions: [{ type: "move", itemId: made!.id, placement: { kind: "at", x: DESK.x - 0.5, z: DESK.z } }] });
        return { text: "The desk is in." };
      }
      await call("apply_actions", { actions: [{ type: "move", itemId: desk.id, placement: { kind: "at", x: DESK.x, z: DESK.z } }] });
      return { text: "Put the desk on its place." };
    };
    const { plans, onEvent } = plansAsSent();
    const { events, finished } = await play({ ...onPlan(), "designer-2": offItsPlace }, { onEvent });

    const checks = checksOf(events);
    expect(checks[0].findings).toEqual([expect.objectContaining({ id: "off-plan:piece-2:place", kind: "off-plan", severity: "error", ownerAgentId: "designer-2" })]);
    expect(checks[0].findings[0].message).toContain("Writing desk");
    expect(checks[0].passed).not.toContain("Built to the floor plan");

    // The designer who built it is called back, told what is wrong; the lead and the other designer are not.
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "done"]);
    expect(startsOf(events)).toEqual(["lead", "consultant", "designer-1", "designer-2", "stylist", "inspector", "designer-2", "inspector"]);
    expect(tasksOf(events, "designer-2")).toEqual(["Furnish the work corner", "Fix 1 issue"]);
    expect(stints).toHaveLength(2);
    expect(stints[1]).toContain(checks[0].findings[0].message);

    expect(lastScene(events)?.items.find((it) => it.name === DESK.name)?.position).toMatchObject({ x: DESK.x, z: DESK.z });
    expect(checks.slice(1).map((c) => c.findings)).toEqual([[], []]);
    expect(checks[1].passed).toContain("Built to the floor plan");
    // A designer's move does not change the plan.
    expect(plans).toHaveLength(1);
    expect(finished).toMatchObject({ status: "done", findingsOpen: 0 });
  });

  it("two planned pieces that overlap on their own places send the lead back to rework the layout; the plan follows what it moves and the next check is clear", async () => {
    const reworks: AgentSpec[] = [];
    const rework: AgentScript = async (spec, _hooks, call) => {
      reworks.push(spec);
      const nightstand = (await itemNamed(call, NIGHTSTAND.name))!;
      // 15 cm east: 5 cm clear of the bed.
      const out = JSON.parse(await call("apply_actions", { actions: [{ type: "move", itemId: nightstand.id, placement: { kind: "at", x: -0.3, z: NIGHTSTAND.z } }] })) as { skipped: unknown[]; results: unknown[] };
      expect(out).toMatchObject({ skipped: [], results: [{ status: "ok" }] });
      return { text: "Slid the nightstand clear of the bed." };
    };
    const { plans, onEvent } = plansAsSent();
    const { events, finished } = await play({ ...onPlan(CLASHING_PLAN), lead: leadWith(CLASHING_PLAN, rework), "designer-1": builds(built(BED), built(NIGHTSTAND)) }, { onEvent });

    // Both pieces stand where the plan put them, so the overlap is the plan's: it goes to the lead, not to the
    // designer who built them.
    const checks = checksOf(events);
    expect(checks[0].findings).toEqual([expect.objectContaining({ kind: "overlap", severity: "error", ownerAgentId: "lead" })]);
    expect(checks[0].findings[0].message).toContain("Nightstand overlaps Bed");
    expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "fix 1", "inspect 2", "done"]);
    expect(startsOf(events)).toEqual(["lead", "consultant", "designer-1", "designer-2", "stylist", "inspector", "lead", "inspector"]);
    expect(tasksOf(events, "lead")).toEqual(["Plan the room", "Rework the layout"]);
    // Its second stint is told about the overlap and works with the workers' tools.
    expect(reworks).toHaveLength(1);
    expect(reworks[0].prompt).toContain(checks[0].findings[0].message);
    expect(reworks[0].tools.map((t) => t.name)).toContain("apply_actions");
    expect(reworks[0].schema).toBeUndefined();

    // The plan is sent again with the nightstand's new place, and nothing else about it changed.
    expect(plans).toHaveLength(2);
    const place = (plan: CrewPlan) => plan.pieces?.map((p) => [p.id, p.name, p.x, p.z]);
    expect(place(plans[0])).toEqual([
      ["piece-1", "Bed", -1.3, -1.05],
      ["piece-2", "Nightstand", -0.45, -1.8],
      ["piece-3", "Writing desk", 1.2, -1.7],
    ]);
    expect(place(plans[1])).toEqual([
      ["piece-1", "Bed", -1.3, -1.05],
      ["piece-2", "Nightstand", -0.3, -1.8],
      ["piece-3", "Writing desk", 1.2, -1.7],
    ]);
    expect({ ...plans[1], pieces: [] }).toEqual({ ...plans[0], pieces: [] });
    const lastPlan = events.map((e) => e.type).lastIndexOf("plan");
    expect(lastPlan).toBeGreaterThan(events.findIndex((e) => e.type === "phase" && e.phase === "fix"));
    expect(lastScene(events)?.items.find((it) => it.name === "Nightstand")?.position).toMatchObject({ x: -0.3, z: -1.8 });

    // Where the lead put it is on the plan now: no overlap, and not "off plan" either.
    expect(checks.slice(1).map((c) => c.findings)).toEqual([[], []]);
    expect(checks[1].passed).toEqual(expect.arrayContaining(["No overlaps", "Built to the floor plan"]));
    expect(finished).toMatchObject({ status: "done", itemsAdded: 4, findingsOpen: 0 });
  });

  it("the same overlap in a run without a floor plan goes to the designer who built it, as before: the lead is not called back", async () => {
    const stints: string[] = [];
    const sleepZone: AgentScript = async (spec, _hooks, call) => {
      stints.push(spec.prompt);
      const nightstand = await itemNamed(call, NIGHTSTAND.name);
      if (!nightstand) {
        await call("apply_actions", { actions: [built(BED), built(NIGHTSTAND)] });
        return { text: "Bed and nightstand are in." };
      }
      await call("apply_actions", { actions: [{ type: "move", itemId: nightstand.id, placement: { kind: "at", x: -0.3, z: NIGHTSTAND.z } }] });
      return { text: "Slid the nightstand clear of the bed." };
    };
    const leadCalls: string[][] = [];
    const lead: AgentScript = (spec) => {
      leadCalls.push(spec.tools.map((t) => t.name));
      return { structured: PLAN };
    };
    const { plans, onEvent } = plansAsSent();
    const { events, finished } = await play({ ...base(), lead, "designer-1": sleepZone, "designer-2": builds(built(DESK)) }, { onEvent });

    expect(plans).toHaveLength(1);
    expect(plans[0]).not.toHaveProperty("pieces");
    expect(plans[0].tasks.map((t) => t.mustHave)).toEqual([["bed"], ["desk"], []]);
    const checks = checksOf(events);
    expect(checks[0].findings).toEqual([expect.objectContaining({ kind: "overlap", ownerAgentId: "designer-1" })]);
    expect(checks[0].passed).not.toContain("Built to the floor plan");
    expect(startsOf(events)).toEqual(["lead", "designer-1", "designer-2", "stylist", "inspector", "designer-1", "inspector"]);
    expect(tasksOf(events, "designer-1")).toEqual(["Furnish the sleep zone", "Fix 1 issue"]);
    expect(tasksOf(events, "lead")).toEqual(["Plan the room"]);
    expect(leadCalls).toEqual([["try_layout"]]);
    expect(stints).toHaveLength(2);
    expect(checks.slice(1).map((c) => c.findings)).toEqual([[], []]);
    expect(finished).toMatchObject({ status: "done", itemsAdded: 4, findingsOpen: 0 });
  });

  describe("the placement consultant", () => {
    // FLOOR_PLAN is clean for the code and draws two placement notes: the double bed has a long side on the west
    // wall, and whoever sits at the desk (on the north wall) has the south door behind them.
    /** The desk turned onto the east wall: the sitter then has the door at their side. */
    const DESK_EAST = piece("Writing desk", "Work corner", 1.7, -0.6, 1.2, 0.6, { rotationDeg: -90 });
    const REVISED = { ...FLOOR_PLAN, concept: "The same quiet bedroom, with the desk turned to see the door.", pieces: [BED, DESK_EAST] };
    const CHANGE = { piece: "Writing desk", principle: "desk with its back to the door", change: "Turn the desk onto the east wall: center x 1.7, z -0.6, rotation -90." };
    const KEPT = { observation: "Bed is a double with one long side against a wall", ruling: "accept", why: "The desk needs the east half: off the west wall the bed leaves no walkway." };
    const REVISE = {
      rulings: [{ observation: "At Writing desk you sit with your back to the south door", ruling: "change", why: "" }, KEPT],
      verdict: "revise",
      changes: [CHANGE],
      summary: "A calm plan. The desk should see the door.",
    };
    const asks: AgentScript = () => ({ structured: REVISE });

    const secondPass = (spec: AgentSpec) => spec.prompt.includes("This is your second pass");
    const tries = (pieces: unknown[], call: Parameters<AgentScript>[2]) => call("try_layout", { zones: PLAN.zones, pieces }).then((text) => JSON.parse(text) as { ok: boolean; advice: string[]; triesLeft: number });
    /** The lead: FLOOR_PLAN, tried once, on its first pass; `revise` on its second; nothing when called back later. */
    const leadThen =
      (revise: AgentScript): AgentScript =>
      async (spec, hooks, call) => {
        if (secondPass(spec)) return revise(spec, hooks, call);
        if (!spec.tools.some((t) => t.name === "try_layout")) return { text: "Left the plan as it is." };
        expect(await tries(FLOOR_PLAN.pieces, call)).toMatchObject({ ok: true, advice: [expect.stringContaining("Bed is a double"), "At Writing desk you sit with your back to the south door"] });
        return { structured: FLOOR_PLAN };
      };
    /** The second pass done well: the redrawn plan tried, then answered. */
    const redraws: AgentScript = async (_spec, _hooks, call) => {
      expect(await tries(REVISED.pieces, call)).toMatchObject({ ok: true, advice: [expect.stringContaining("Bed is a double")] });
      return { structured: REVISED };
    };
    const noSecondPass: AgentScript = () => {
      throw new Error("the lead was sent on a second pass nobody asked for");
    };
    /** A run on FLOOR_PLAN with this lead and consultant; the work corner builds `desk`. */
    const consulted = (lead: AgentScript, consultantPart: AgentScript = asks, desk: Piece = DESK): CrewScript => ({ ...base(), lead, consultant: consultantPart, "designer-1": builds(built(BED)), "designer-2": builds(built(desk)) });

    const at = (events: CrewEventBody[], is: (e: CrewEventBody) => boolean) => events.findIndex(is);
    const finishedOf = (events: CrewEventBody[], id: string) => events.flatMap((e) => (e.type === "agent.finished" && e.agentId === id ? [e] : []));
    const notesOf = (events: CrewEventBody[]) => events.flatMap((e) => (e.type === "agent.note" ? [e] : []));
    const deskOf = (drawn: Pick<CrewPlan, "pieces">) => drawn.pieces?.find((p) => p.name === "Writing desk");
    /** Nothing is said about a lane, or to it, before its agent.started. */
    function lanesOpenFirst(events: CrewEventBody[]) {
      const started = new Set<string>();
      for (const e of events) {
        if (e.type === "agent.started") started.add(e.agent.id);
        else if ("agentId" in e && typeof e.agentId === "string") expect(started.has(e.agentId), `${e.type} for ${e.agentId} before it started`).toBe(true);
        if (e.type === "agent.note") expect(started.has(e.toAgentId), `a note to ${e.toAgentId} before it started`).toBe(true);
      }
    }

    it("asks for a change, the lead redraws the floor plan, and the room is built to the redrawn one", async () => {
      const second: AgentSpec[] = [];
      const told: Record<string, string> = {};
      const noting =
        (then: AgentScript): AgentScript =>
        (spec, hooks, call) => {
          told[spec.agentId] = spec.prompt;
          return then(spec, hooks, call);
        };
      const { plans, onEvent } = plansAsSent();
      const script = consulted(leadThen((spec, hooks, call) => (second.push(spec), redraws(spec, hooks, call))), asks, DESK_EAST);
      const { events, finished } = await play({ ...script, "designer-2": noting(script["designer-2"]) }, { onEvent });

      // The lead works twice before anyone builds; the consultant once, in a lane of its own.
      expect(startsOf(events)).toEqual(["lead", "consultant", "lead", "designer-1", "designer-2", "stylist", "inspector"]);
      expect(endsOf(events)).toEqual(["lead done", "consultant done", "lead done", "designer-1 done", "designer-2 done", "stylist done", "inspector done"]);
      expect(tasksOf(events, "lead")).toEqual(["Plan the room", "Revise the floor plan"]);
      expect(tasksOf(events, "consultant")).toEqual(["Review the plan: flow and placement"]);
      expect(phasesOf(events)).toEqual(["plan", "build", "style", "inspect 1", "done"]);

      // The consultant's lane: what it thinks, what it looked at and left, and its change as a note to the lead.
      expect(events).toContainEqual({ type: "agent.text", agentId: "consultant", text: REVISE.summary });
      expect(events).toContainEqual({ type: "agent.text", agentId: "consultant", text: `Left as it is: ${KEPT.observation}. ${KEPT.why}` });
      expect(notesOf(events)).toEqual([{ type: "agent.note", agentId: "consultant", toAgentId: "lead", text: `Writing desk (desk with its back to the door): ${CHANGE.change}` }]);
      expect(finishedOf(events, "consultant")).toEqual([expect.objectContaining({ status: "done", summary: "Asked the lead for 1 change" })]);

      // The lead's second pass is given its first answer and the change, and its try is numbered on from the first.
      expect(second).toHaveLength(1);
      expect(JSON.parse(second[0].prompt.split("<your_plan>\n")[1].split("\n</your_plan>")[0])).toEqual(FLOOR_PLAN);
      expect(second[0].prompt).toContain(`1. Writing desk: ${CHANGE.change} (${CHANGE.principle})`);
      expect(events.flatMap((e) => (e.type === "plan.draft" ? [[e.attempt, deskOf(e)?.x, e.problems.length]] : []))).toEqual([
        [1, 1.2, 0],
        [2, 1.7, 0],
      ]);
      expect(finishedOf(events, "lead").map((e) => e.summary)).toEqual(["Planned 2 zones, 2 pieces on the floor plan", "Revised the floor plan: 2 placement notes before, 1 now"]);
      expect(events).toContainEqual({ type: "agent.text", agentId: "lead", text: REVISED.concept });

      // One plan, the redrawn one, sent only when the consultant and the second pass are over, and before the build.
      expect(plans).toHaveLength(1);
      expect(plans[0].concept).toBe(REVISED.concept);
      expect(plans[0].pieces).toEqual([
        { id: "piece-1", name: "Bed", zoneId: "zone-1", x: -1.3, z: -1.05, w: 1.4, d: 1.9, h: 0.6, rotationDeg: 0 },
        { id: "piece-2", name: "Writing desk", zoneId: "zone-2", x: 1.7, z: -0.6, w: 1.2, d: 0.6, h: 0.6, rotationDeg: -90 },
      ]);
      const order = [
        at(events, (e) => e.type === "agent.note"),
        at(events, (e) => e.type === "agent.finished" && e.agentId === "consultant"),
        at(events, (e) => e.type === "agent.started" && e.agent.task === "Revise the floor plan"),
        at(events, (e) => e.type === "agent.finished" && e.agentId === "lead" && e.summary.startsWith("Revised")),
        at(events, (e) => e.type === "plan"),
        at(events, (e) => e.type === "phase" && e.phase === "build"),
      ];
      expect(order.every((i) => i >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));

      // The designer builds the desk where the second pass drew it, and the room passes.
      expect(told["designer-2"]).toContain(pieceLine(plans[0].pieces![1]));
      const desk = lastScene(events)?.items.find((it) => it.name === "Writing desk");
      expect(desk?.position.x).toBeCloseTo(1.7, 2);
      expect(desk?.position.z).toBeCloseTo(-0.6, 2);
      expect(Math.round(((desk?.rotationY ?? 0) * 180) / Math.PI)).toBe(-90);
      for (const check of checksOf(events)) {
        expect(check.findings).toEqual([]);
        expect(check.passed).toContain("Built to the floor plan");
      }
      expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
      expect(finished.summary).toContain(REVISED.concept);
      expect(finished.summary).toContain("A crew of 6 added 3 items across 2 zones");
      expect(finished.costUsd).toBeCloseTo(0.14, 5); // seven stints at the scripted runner's 0.02
      lanesOpenFirst(events);
    });

    it("says the plan sits well: the lead is not sent on a second pass, and its first floor plan is the plan", async () => {
      const content: AgentScript = () => ({ structured: { rulings: [{ ...KEPT }], verdict: "good", changes: [], summary: "Bed and desk each have their wall." } });
      const { plans, onEvent } = plansAsSent();
      const { events, finished } = await play(consulted(leadThen(noSecondPass), content), { onEvent });

      expect(startsOf(events)).toEqual(["lead", "consultant", "designer-1", "designer-2", "stylist", "inspector"]);
      expect(tasksOf(events, "lead")).toEqual(["Plan the room"]);
      expect(finishedOf(events, "consultant")).toEqual([expect.objectContaining({ status: "done", summary: "The plan sits well: nothing to change" })]);
      // It still says what it thinks, and what it looked at and left.
      expect(events).toContainEqual({ type: "agent.text", agentId: "consultant", text: "Bed and desk each have their wall." });
      expect(events).toContainEqual({ type: "agent.text", agentId: "consultant", text: `Left as it is: ${KEPT.observation}. ${KEPT.why}` });
      expect(notesOf(events)).toEqual([]);
      expect(events.flatMap((e) => (e.type === "plan.draft" ? [e.attempt] : []))).toEqual([1]);
      // The plan waits for the consultant even when it changes nothing.
      expect(plans).toHaveLength(1);
      expect(deskOf(plans[0])).toMatchObject({ x: 1.2, z: -1.7, rotationDeg: 0 });
      expect(at(events, (e) => e.type === "plan")).toBeGreaterThan(at(events, (e) => e.type === "agent.finished" && e.agentId === "consultant"));
      expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
      lanesOpenFirst(events);
    });

    it("a redrawn plan the code likes less than the first is not used: the first floor plan is built, and the lead's lane says so", async () => {
      // The second pass answers with a nightstand drawn 10 cm into the bed, and never tried it.
      const worse: AgentScript = () => ({ structured: { ...CLASHING_PLAN, concept: "Redrawn in a hurry.", pieces: [BED, NIGHTSTAND, DESK_EAST] } });
      const { plans, onEvent } = plansAsSent();
      const { events, finished } = await play(consulted(leadThen(worse)), { onEvent });

      expect(startsOf(events)).toEqual(["lead", "consultant", "lead", "designer-1", "designer-2", "stylist", "inspector"]);
      expect(finishedOf(events, "lead").map((e) => [e.status, e.summary])).toEqual([
        ["done", "Planned 2 zones, 2 pieces on the floor plan"],
        ["done", "Kept the first floor plan: the revised one did not pass the checks"],
      ]);
      // The plan sent, the words shown and the room built are the first pass's.
      expect(plans).toHaveLength(1);
      expect(plans[0].concept).toBe(PLAN.concept);
      expect(plans[0].pieces?.map((p) => [p.name, p.x, p.z, p.rotationDeg])).toEqual([
        ["Bed", -1.3, -1.05, 0],
        ["Writing desk", 1.2, -1.7, 0],
      ]);
      expect(events.filter((e) => e.type === "agent.text" && e.agentId === "lead")).toEqual([{ type: "agent.text", agentId: "lead", text: PLAN.concept }]);
      expect(lastScene(events)?.items.map((it) => it.name).sort()).toEqual(["Bed", "Rug", "Writing desk"]);
      expect(lastScene(events)?.items.find((it) => it.name === "Writing desk")?.position).toMatchObject({ x: 1.2, z: -1.7 });
      expect(checksOf(events).map((c) => c.findings)).toEqual([[], []]);
      expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
      expect(finished.summary).toContain(PLAN.concept);
      expect(finished.summary).not.toContain("Redrawn in a hurry.");
    });

    it("the second pass is shown the floor plan the consultant read: the tested one, when the lead's own answer was set aside", async () => {
      // The lead tests FLOOR_PLAN, then answers with a nightstand it never tested, drawn into the bed.
      const second: AgentSpec[] = [];
      const changesItsMind: AgentScript = async (spec, hooks, call) => {
        if (secondPass(spec)) return (second.push(spec), redraws(spec, hooks, call));
        if (!spec.tools.some((t) => t.name === "try_layout")) return { text: "Left the plan as it is." };
        await tries(FLOOR_PLAN.pieces, call);
        return { structured: CLASHING_PLAN };
      };
      await play(consulted(changesItsMind, asks, DESK_EAST));
      expect(second).toHaveLength(1);
      const shown = JSON.parse(second[0].prompt.split("<your_plan>\n")[1].split("\n</your_plan>")[0]) as { pieces: Array<{ name: string }> };
      expect(shown.pieces.map((p) => p.name)).toEqual(FLOOR_PLAN.pieces.map((p) => p.name));
      expect(shown.pieces).toEqual(FLOOR_PLAN.pieces);
    });

    it("a redrawn plan with no more problems than the first is used, even when neither is clean", async () => {
      // Both passes draw the nightstand into the bed: one problem each. The second also turns the desk.
      const first: AgentScript = (spec) => (secondPass(spec) ? { structured: { ...CLASHING_PLAN, pieces: [BED, NIGHTSTAND, DESK_EAST] } } : spec.tools.some((t) => t.name === "try_layout") ? { structured: CLASHING_PLAN } : { text: "Left it." });
      const { plans, onEvent } = plansAsSent();
      const script = consulted(first, asks, DESK_EAST);
      const { events } = await play({ ...script, "designer-1": builds(built(BED), built(NIGHTSTAND)) }, { onEvent });
      expect(deskOf(plans[0])).toMatchObject({ x: 1.7, z: -0.6, rotationDeg: -90 });
      expect(finishedOf(events, "lead")[1].summary).toMatch(/^Revised the floor plan/);
    });

    it("a second pass that fails keeps the first floor plan, and the run goes on", async () => {
      const { plans, onEvent } = plansAsSent();
      const { events, finished } = await play(consulted(leadThen(() => ({ status: "failed", error: "The lead lost the thread" }))), { onEvent });
      expect(finishedOf(events, "lead").map((e) => [e.status, e.summary])).toEqual([
        ["done", "Planned 2 zones, 2 pieces on the floor plan"],
        ["failed", "The lead lost the thread. Keeping the first floor plan."],
      ]);
      expect(deskOf(plans[0])).toMatchObject({ x: 1.2, z: -1.7 });
      expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
    });

    it.each<[string, AgentScript, string, string]>([
      ["fails", () => ({ status: "failed", error: "The consultant lost its notes." }), "failed", "The consultant lost its notes."],
      ["breaks", () => Promise.reject(new Error("no pen")), "failed", "The script for consultant failed: no pen"],
      ["runs out of steps", () => ({ status: "max_turns" }), "max_turns", "Ran out of steps"],
      ["hits its cost ceiling", () => ({ status: "budget" }), "budget", "Hit its cost ceiling"],
      ["answers with something that is not its answer", () => ({ structured: { verdict: "revise", changes: "turn the desk" } }), "failed", ""],
    ])("a consultant that %s does not hold the run up: it carries on with the first floor plan", async (_how, part, status, summary) => {
      const { plans, onEvent } = plansAsSent();
      const { events, finished } = await play(consulted(leadThen(noSecondPass), part), { onEvent });
      expect(startsOf(events)).toEqual(["lead", "consultant", "designer-1", "designer-2", "stylist", "inspector"]);
      const end = finishedOf(events, "consultant");
      expect(end).toEqual([expect.objectContaining({ status })]);
      if (summary) expect(end[0].summary).toBe(summary);
      expect(notesOf(events)).toEqual([]);
      expect(plans).toHaveLength(1);
      expect(deskOf(plans[0])).toMatchObject({ x: 1.2, z: -1.7 });
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
    });

    it("a usage limit at the consultant ends the run there, like at any other agent", async () => {
      const { events, finished } = await play(consulted(leadThen(noSecondPass), () => ({ status: "failed", error: LIMIT_MESSAGE, account: true })));
      expect(endsOf(events)).toEqual(["lead done", "consultant failed"]);
      expect(events.filter((e) => e.type === "plan")).toEqual([]);
      expect(events).toContainEqual({ type: "error", message: LIMIT_MESSAGE });
      expect(finished.status).toBe("failed");
    });

    it("is not asked when there is no floor plan to read: a lead that failed or ran out of steps, or a plan without pieces", async () => {
      let asked = 0;
      const counting: AgentScript = () => (asked++, { structured: REVISE });
      const noPlan: Array<[string, AgentScript]> = [
        ["failed", () => ({ status: "failed", error: "The lead had a bad day." })],
        // It tried a clean floor plan and never got to answer: the run falls back to one zone, without pieces.
        ["out of steps", async (_spec, _hooks, call) => (await tries(FLOOR_PLAN.pieces, call), { status: "max_turns" })],
        ["no pieces", () => ({ structured: PLAN })],
      ];
      for (const [how, lead] of noPlan) {
        const { events, finished } = await play({ ...base(), lead, consultant: counting });
        expect(startsOf(events), how).not.toContain("consultant");
        expect(events.find((e) => e.type === "plan"), how).not.toHaveProperty("plan.pieces");
        expect(finished.status, how).toBe("done");
      }
      expect(asked).toBe(0);
    });

    it("cancel while the consultant reads ends its lane and the run: no plan is sent and nobody builds", async () => {
      const ctrl = new AbortController();
      const never = new Promise<void>(() => {});
      const stuck: AgentScript = async () => {
        ctrl.abort();
        await never;
        return {};
      };
      const { events, finished } = await play(consulted(leadThen(noSecondPass), stuck), { signal: ctrl.signal });
      expect(endsOf(events)).toEqual(["lead done", "consultant cancelled"]);
      expect(events.filter((e) => e.type === "plan" || e.type === "scene" || e.type === "error")).toEqual([]);
      expect(phasesOf(events)).toEqual(["plan"]);
      expect(finished).toMatchObject({ status: "cancelled", itemsAdded: 0, findingsOpen: 0 });
      expect(finished.summary).toContain("The run was cancelled");
      lanesOpenFirst(events);
    });

    it("cancel during the lead's second pass ends the run the same way, with the consultant's lane already closed", async () => {
      const ctrl = new AbortController();
      const never = new Promise<void>(() => {});
      const stuck: AgentScript = async (_spec, _hooks, call) => {
        await tries(REVISED.pieces, call);
        ctrl.abort();
        await never;
        return {};
      };
      const { events, finished } = await play(consulted(leadThen(stuck)), { signal: ctrl.signal });
      expect(endsOf(events)).toEqual(["lead done", "consultant done", "lead cancelled"]);
      expect(events.filter((e) => e.type === "plan" || e.type === "scene" || e.type === "error")).toEqual([]);
      expect(phasesOf(events)).toEqual(["plan"]);
      expect(finished).toMatchObject({ status: "cancelled", itemsAdded: 0 });
      lanesOpenFirst(events);
    });

    it("every event about a lane still comes after its agent.started, and each stint closes before the next thing happens in the plan phase", async () => {
      const talking =
        (then: AgentScript): AgentScript =>
        (spec, hooks, call) => {
          hooks.onText?.(`${spec.agentId} is thinking.`);
          return then(spec, hooks, call);
        };
      const { events } = await play(consulted(talking(leadThen(talking(redraws))), talking(asks), DESK_EAST));
      lanesOpenFirst(events);
      // Up to the plan: lead, consultant, lead again, one after the other, each lane's events inside its own stint.
      const planPhase = events.slice(0, at(events, (e) => e.type === "plan"));
      const stints = planPhase.flatMap((e) => (e.type === "agent.started" ? [`${e.agent.id} starts`] : e.type === "agent.finished" ? [`${e.agentId} ends`] : []));
      expect(stints).toEqual(["lead starts", "lead ends", "consultant starts", "consultant ends", "lead starts", "lead ends"]);
      let working: string | null = null;
      for (const e of planPhase) {
        if (e.type === "agent.started") working = e.agent.id;
        else if ("agentId" in e && typeof e.agentId === "string") expect(e.agentId, `${e.type} while ${working} works`).toBe(working);
        if (e.type === "agent.finished") working = null;
      }
    });

    // Reported, not fixed here (orchestrator.ts is not this file's to change). The second pass is told how many
    // tries came before as `drafts.length`, and a try without pieces is numbered but not kept as a draft: after
    // "floor plan 1" (no pieces) and "floor plan 2", the second pass's first try is shown as "floor plan 2" again.
    it("numbers the second pass's tries on from every try of the first, one without pieces included", async () => {
      const lead: AgentScript = async (spec, hooks, call) => {
        if (secondPass(spec)) return redraws(spec, hooks, call);
        await tries([], call);
        await tries(FLOOR_PLAN.pieces, call);
        return { structured: FLOOR_PLAN };
      };
      const { events } = await play(consulted(lead, asks, DESK_EAST));
      expect(events.flatMap((e) => (e.type === "plan.draft" ? [e.attempt] : []))).toEqual([1, 2, 3]);
    });

    // Reported, not fixed here. On the first pass, a lead whose answer differs from the floor plan it tested gets a
    // line in its lane ("Kept floor plan N, the one that was tested…"). On the second pass the same swap is made
    // (settlePlan) and nothing says so: the note is dropped.
    it("says so in the lead's lane when the second pass's answer is set aside for the floor plan it tested", async () => {
      const changesItsMind: AgentScript = async (_spec, _hooks, call) => {
        await tries(REVISED.pieces, call);
        return { structured: { ...REVISED, pieces: [BED, NIGHTSTAND, DESK_EAST] } };
      };
      const { plans, onEvent } = plansAsSent();
      const { events } = await play(consulted(leadThen(changesItsMind), asks, DESK_EAST), { onEvent });
      // (This much holds today: the tested floor plan is the one that is built.)
      expect(plans[0].pieces?.map((p) => p.name)).toEqual(["Bed", "Writing desk"]);
      expect(events).toContainEqual(expect.objectContaining({ type: "agent.tool", agentId: "lead", summary: expect.stringMatching(/^Kept floor plan 2, the one that was tested/) }));
    });
  });

  describe("a brief with a style", () => {
    const style = crewStyle("cyberpunk")!;

    it("the lead paints the walls and the floor before anyone builds, and the plan's palette is the style's", async () => {
      const told: Record<string, string> = {};
      const noting =
        (then: AgentScript): AgentScript =>
        (spec, hooks, call) => {
          told[spec.agentId] = spec.prompt;
          return then(spec, hooks, call);
        };
      const { plans, onEvent } = plansAsSent();
      const script = onPlan();
      const { events, finished } = await play({ ...script, "designer-1": noting(script["designer-1"]), stylist: noting(script.stylist) }, { brief: { style: style.id }, onEvent });

      expect([ROOM.wallColor, ROOM.floorColor]).not.toEqual([style.wallColor, style.floorColor]);
      const first = events.findIndex((e) => e.type === "scene");
      const painted = events[first];
      if (painted.type !== "scene") throw new Error("no scene event");
      // The first change to the room is the lead's, right after the plan: the colors and nothing else.
      expect(painted.agentId).toBe("lead");
      expect(painted.scene.room).toEqual({ ...ROOM, wallColor: style.wallColor, floorColor: style.floorColor });
      expect(painted.scene.items).toEqual([]);
      expect(first).toBeGreaterThan(events.findIndex((e) => e.type === "plan"));
      expect(first).toBeLessThan(events.findIndex((e) => e.type === "phase" && e.phase === "build"));
      expect(lastScene(events)?.room).toMatchObject({ wallColor: style.wallColor, floorColor: style.floorColor });

      // The lead answered with its own three colors: the plan has the style's five, as given.
      expect(plans[0].palette).toEqual(style.palette);
      expect(plans[0].palette).not.toEqual(PLAN.palette);
      // Everyone after the lead is told the style and works to that palette.
      for (const who of ["designer-1", "stylist"]) {
        expect(told[who]).toContain(`The client picked a style: ${style.label}`);
        expect(told[who]).toContain(`Palette: ${style.palette.map((c) => `${c.name} ${c.hex}`).join("; ")}.`);
      }
      expect(finished).toMatchObject({ status: "done", itemsAdded: 3, findingsOpen: 0 });
    });

    it("paints in the same batch as the lead's other first moves: what leaves the room and what goes to its place", async () => {
      const armchair = kept("u_chair", "Armchair", 0.3, 0.5, { w: 0.8, h: 0.9, d: 0.8 });
      const crate = kept("u_crate", "Crate", -1.7, 1.7);
      const plan = { ...PLAN, pieces: [BED, DESK, piece("Reading chair", "Work corner", 1.5, 1.5, 2, 2, { rotationDeg: -90, existingId: "u_chair" })], removeExistingIds: ["u_crate"] };
      const { events } = await play(onPlan(plan), { items: [armchair, crate], brief: { style: style.id, keepExisting: false } });
      const leads = events.flatMap((e) => (e.type === "scene" && e.agentId === "lead" ? [e] : []));
      expect(leads).toHaveLength(1);
      expect(leads[0].scene.room).toMatchObject({ wallColor: style.wallColor, floorColor: style.floorColor });
      expect(leads[0].scene.items.map((it) => [it.id, it.position.x, it.position.z])).toEqual([["u_chair", 1.5, 1.5]]);
    });

    it("without a style nobody paints: the room keeps its colors and the plan the lead's palette", async () => {
      const { plans, onEvent } = plansAsSent();
      const { events } = await play(onPlan(), { onEvent });
      expect(events.filter((e) => e.type === "scene" && e.agentId === "lead")).toEqual([]);
      expect(lastScene(events)?.room).toMatchObject({ wallColor: ROOM.wallColor, floorColor: ROOM.floorColor });
      expect(plans[0].palette).toEqual(PLAN.palette);
      // The same for a style id the app does not know (the route drops one; a run started another way may carry it).
      const odd = await play(onPlan(), { brief: { style: "brutalist-barn" } });
      expect(odd.events.filter((e) => e.type === "scene" && e.agentId === "lead")).toEqual([]);
    });

    // Reported, not fixed here (orchestrator.ts / agents.ts are not this file's to change). A lead that fails
    // leaves the one-zone fallback plan, which never goes through settlePlan: its palette is the default one (warm
    // white, oak, grey, sage) while the walls are painted in the style and every brief block says "Palette, used as
    // it is: <the style's>". The designers are then given two palettes.
    it("a lead that fails still leaves a plan with the style's palette", async () => {
      const { plans, onEvent } = plansAsSent();
      await play({ ...base(), lead: () => ({ status: "failed", error: "The lead had a bad day." }) }, { brief: { style: style.id }, onEvent });
      expect(plans[0].palette).toEqual(style.palette);
    });
  });
});
