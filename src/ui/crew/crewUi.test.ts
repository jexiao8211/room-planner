// The crew's UI, as far as it can be checked without a browser: the small pure helpers, and that each state of a
// run renders the test ids CREW-SPEC.md promises (the e2e test and the demo script find the UI by them).
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CREW_STYLES } from "../../shared/crewStyles";
import type { CrewBrief, CrewEvent, CrewEventBody, CrewPiece, CrewPlan, CrewScene, CrewStartRequest, CrewStartResponse, CrewTrace } from "../../shared/crewTypes";
import type { PlacedItem, Room } from "../../shared/types";
import { initialCrewView, reduceCrewEvents } from "./crewReducer";
import type { CrewApi, CrewState } from "./crewStore";

// Server rendering reads a zustand store's *initial* state. These tests render the state they have just set, so
// the hook is swapped for a plain read of the current state (everything else on the store stays real).
vi.mock("./crewStore", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./crewStore")>();
  const useCrew = Object.assign(<T>(selector: (s: CrewState) => T) => selector(mod.useCrew.getState()), mod.useCrew);
  return { ...mod, useCrew, useCrewStore: useCrew };
});

const { useCrew, createCrewStore } = await import("./crewStore");
const { CREW_EXAMPLES, CrewTab, StylePicker, briefFromForm, floorPlanLine, formatSecs, formatUsd, planWaitLine } = await import("./CrewTab");
const { CrewDock, stepStates } = await import("./CrewDock");
const { DRAFT_PROBLEM_COLOR, ZONE_COLORS, draftColor, pieceOutlines, zoneColor, zoneColorKey } = await import("./CrewMiniMap");

const room: Room = {
  name: "Spare room",
  width: 4,
  depth: 3,
  height: 2.5,
  wallColor: "#eeeeee",
  floorColor: "#b89874",
  openings: [
    { id: "d1", kind: "door", wall: "south", offset: 0.7, width: 0.8, height: 2, sill: 0 },
    { id: "w1", kind: "window", wall: "east", offset: 1.5, width: 1, height: 1.2, sill: 0.9 },
  ],
};

const item = (id: string, name: string, x: number, z: number, extra: Partial<PlacedItem> = {}): PlacedItem => ({
  id,
  name,
  position: { x, y: 0, z },
  rotationY: 0,
  dims: { w: 1, h: 0.5, d: 0.6 },
  color: "#aa8866",
  mount: "floor",
  parts: [{ kind: "box", center: { x: 0, y: 0.5, z: 0 }, size: { x: 1, y: 1, z: 1 } }],
  origin: "shape",
  ...extra,
});

const plan: CrewPlan = {
  concept: "A warm room in two zones.",
  palette: [{ name: "Oat", hex: "#efe6d8" }],
  zones: [
    { id: "z1", name: "Sleep zone", rect: { x1: -2, z1: -1.5, x2: 0, z2: 1.5 }, purpose: "bed" },
    { id: "z2", name: "Work zone", rect: { x1: 0, z1: -1.5, x2: 2, z2: 1.5 }, purpose: "desk" },
  ],
  tasks: [],
};

const start: CrewScene = { room, items: [] };
const brief: CrewBrief = { text: "Office and guest room, warm", shop: false, keepExisting: true };

function seq(bodies: Array<CrewEventBody & { t: number }>): CrewEvent[] {
  return bodies.map((b, i) => ({ ...b, seq: i + 1 }) as CrewEvent);
}

const running = seq([
  { t: 0, type: "run.started", runId: "r1", mode: "replay", brief, budgetCapUsd: 3 },
  { t: 0, type: "phase", phase: "plan" },
  { t: 0, type: "agent.started", agent: { id: "lead", role: "lead", name: "Lead designer", color: "#5b5bd6", task: "Plan the room" } },
  { t: 900, type: "plan", plan },
  { t: 1000, type: "agent.finished", agentId: "lead", status: "done", summary: "Two zones.", costUsd: 0.05, secs: 1, turns: 1, toolCalls: 0 },
  { t: 1100, type: "phase", phase: "build" },
  { t: 1100, type: "agent.started", agent: { id: "designer-1", role: "designer", name: "Sleep zone", color: "#2f9e6b", zoneId: "z1", task: "Furnish the sleep zone" } },
  { t: 1100, type: "agent.started", agent: { id: "designer-2", role: "designer", name: "Work zone", color: "#d9822b", zoneId: "z2", task: "Furnish the work zone" } },
  {
    t: 2000,
    type: "agent.tool",
    agentId: "designer-1",
    tool: "apply_actions",
    summary: "Applied 3 changes",
    chips: [
      { status: "ok", label: "Added Bed", swatch: "#aa8866" },
      { status: "adjusted", label: "Added Nightstand", note: "shifted 10 cm" },
      { status: "failed", label: "Moved Bookshelf", note: "that is the user's item" },
    ],
  },
  { t: 2050, type: "scene", agentId: "designer-1", scene: { room, items: [item("bed", "Bed", -1, 0), item("lamp", "Lamp", 1.5, 1, { mount: "ceiling" })] }, touched: ["bed"] },
  { t: 2400, type: "agent.note", agentId: "designer-1", toAgentId: "designer-2", text: "Keep the chair off my rug." },
  { t: 2500, type: "conflict", agentId: "designer-2", message: "That is Sleep zone's item: send it a note.", itemIds: ["bed"] },
]);

const finished = seq([
  ...running,
  { t: 3000, type: "agent.finished", agentId: "designer-1", status: "done", summary: "Bed in.", costUsd: 0.1, secs: 2, turns: 3, toolCalls: 2 },
  { t: 3000, type: "agent.finished", agentId: "designer-2", status: "failed", summary: "Stopped.", costUsd: 0.02, secs: 2, turns: 1, toolCalls: 0 },
  { t: 3100, type: "phase", phase: "inspect", round: 1 },
  {
    t: 3200,
    type: "check",
    round: 1,
    findings: [{ id: "f1", kind: "overlap", severity: "error", message: "The bed overlaps the desk by 5 cm", itemIds: ["bed"], ownerAgentId: "designer-1" }],
    passed: ["Doors clear"],
  },
  { t: 3300, type: "phase", phase: "done" },
  { t: 3400, type: "run.finished", status: "done", summary: "Two zones furnished.", costUsd: 0.17, secs: 3.4, itemsAdded: 2, findingsOpen: 1, productSpendUsd: 329 },
]);

const trace = (events: CrewEvent[]): CrewTrace => ({ version: 1, id: "t", title: "t", recordedAt: "2026-01-01T00:00:00.000Z", source: "scripted", units: "metric", brief, start, events });

const show = (events: CrewEvent[], patch: Partial<CrewState> = {}) =>
  useCrew.setState({ view: reduceCrewEvents(events, { ...initialCrewView(), scene: start }), replay: { trace: trace(events), speed: 4, playing: true }, ...patch });

const tab = () => renderToStaticMarkup(createElement(CrewTab));
const dock = () => renderToStaticMarkup(createElement(CrewDock));
const ids = (html: string) => [...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]);

/**
 * A button by its test id, in the element tree a component without hooks returns when it is called like a function.
 * There is no DOM here to click in: its onClick is called instead.
 */
function button(tree: unknown, testId: string): ReactElement<{ onClick: () => void }> {
  const find = (node: unknown): ReactElement<{ onClick: () => void }> | null => {
    if (Array.isArray(node)) return node.reduce<ReactElement<{ onClick: () => void }> | null>((hit, n) => hit ?? find(n), null);
    if (!isValidElement<{ "data-testid"?: string; children?: unknown; onClick: () => void }>(node)) return null;
    return node.props["data-testid"] === testId ? node : find(node.props.children);
  };
  const hit = find(tree);
  if (!hit) throw new Error(`No ${testId} in the tree`);
  return hit;
}

beforeEach(() => {
  useCrew.setState({ view: initialCrewView(), status: null, replay: null, canUndo: false, undone: false, interrupted: false });
});

describe("helpers", () => {
  it("formats run time and cost", () => {
    expect(formatSecs(0)).toBe("0 s");
    expect(formatSecs(47.6)).toBe("48 s");
    expect(formatSecs(137)).toBe("2 min 17 s");
    expect(formatUsd(0.4)).toBe("$0.40");
    expect(formatUsd(-1)).toBe("$0.00");
  });

  it("tints a zone in its designer's color, and in the spec's zone order before that designer has started", () => {
    const lanes = [{ agent: { id: "designer-2", role: "designer" as const, name: "Work zone", color: "#123456", zoneId: "z2", task: "" } }];
    expect(zoneColor("z2", 0, lanes)).toBe("#123456");
    expect(zoneColor("z1", 0, lanes)).toBe(ZONE_COLORS[0]);
    expect(zoneColor("z9", 4, [])).toBe(ZONE_COLORS[1]);
    expect(zoneColorKey(plan, lanes)).toBe(`${ZONE_COLORS[0]},#123456`);
    expect(zoneColorKey(null, lanes)).toBe("");
  });

  it("maps the run's phase onto the five steps", () => {
    expect(stepStates(null, "starting")).toEqual(["current", "todo", "todo", "todo", "todo"]);
    expect(stepStates("build", "running")).toEqual(["done", "current", "todo", "todo", "todo"]);
    // Fixing is part of inspecting.
    expect(stepStates("fix", "running")).toEqual(["done", "done", "done", "current", "todo"]);
    // Only the shopper is left: inspecting is over, and the run is not done yet.
    expect(stepStates("shop", "running")).toEqual(["done", "done", "done", "done", "todo"]);
    expect(stepStates("done", "done")).toEqual(["done", "done", "done", "done", "done"]);
    // A run that stopped mid-way shows where, without the pulse of a step that is still going.
    expect(stepStates("style", "cancelled")).toEqual(["done", "done", "halted", "todo", "todo"]);
    expect(stepStates("build", "error")).toEqual(["done", "halted", "todo", "todo", "todo"]);
  });
});

describe("Crew tab", () => {
  it("idle: the pitch, the brief box, three examples, the style row, two switches and the button, and nothing else", () => {
    const html = tab();
    const styles = ["crew-style-any", ...CREW_STYLES.map((s) => `crew-style-${s.id}`)];
    expect(styles).toHaveLength(11);
    expect(ids(html)).toEqual(["crew-tab", "crew-brief", "crew-example", "crew-example", "crew-example", ...styles, "crew-shop", "crew-keep", "crew-start"]);
    // No style is picked until the user picks one.
    expect(html).toMatch(/data-testid="crew-style-any" aria-pressed="true"/);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain("Start the crew");
    expect(html).toContain("Find a real product<span class=\"crew-switch-hint\"> (adds 2-3 min)</span>");
    expect(html).toContain("Keep what&#x27;s in the room");
    // Too short a brief cannot start a live run.
    expect(html).toMatch(/data-testid="crew-start"[^>]*disabled/);
  });

  it("a server that only has recordings: the form shows the recording's own brief and offers nothing it would ignore", () => {
    useCrew.setState({ status: { live: false, activeRunId: null, replays: [{ id: "sample", title: "Sample", brief: "Recorded brief", source: "scripted", secs: 60, costUsd: 0, agents: 6 }] } });
    const html = tab();
    expect(html).toContain("Watch a recorded run");
    expect(html).not.toContain("Start the crew");
    // No example chips and no switches: a recording plays its own brief, budget and options.
    expect(ids(html)).toEqual(["crew-tab", "crew-brief", "crew-start", "crew-recorded-note"]);
    expect(html).toMatch(/<textarea[^>]*data-testid="crew-brief"[^>]*readOnly=""[^>]*>Recorded brief<\/textarea>/i);
    expect(html).toContain("The recording has its own brief.");
    expect(html).toContain("its products and costs are examples");
    expect(html).not.toMatch(/data-testid="crew-start"[^>]*disabled/);
  });

  it("says so when the last run was cut off by a reload, and where the room from before it is", () => {
    expect(ids(tab())).not.toContain("crew-interrupted");
    useCrew.setState({ interrupted: true });
    const html = tab();
    expect(ids(html)).toContain("crew-interrupted");
    expect(html).toContain("Before design crew");
    expect(html).toContain("Versions");
  });

  it("while a run works: the brief, the plan with its mini-map, the checks to come, and no result yet", () => {
    show(running);
    const html = tab();
    expect(ids(html)).toEqual(expect.arrayContaining(["crew-run-state", "crew-plan", "crew-minimap", "crew-checks"]));
    expect(ids(html)).not.toContain("crew-result");
    expect(ids(html)).not.toContain("crew-brief");
    expect(html).toContain("A warm room in two zones.");
    expect(html).toContain("Furnishing the zones");
    // The map: both zones by name, tinted in their designers' colors, and both items.
    expect(html).toContain(">Sleep zone</text>");
    expect(html).toContain('fill="#2f9e6b"');
    expect(html).toContain('fill="#d9822b"');
    expect(html.match(/class="crew-map-item"/g)).toHaveLength(2);
  });

  it("a warning the inspector let stand does not take the room's \"ready\" away: it is a number on the card", () => {
    const last = finished[finished.length - 1];
    show(seq([...finished.slice(0, -1), { ...last, warningsOpen: 1 }] as never), { canUndo: true });
    const html = tab();
    expect(html).toContain("The room is ready");
    expect(html).not.toContain("left open");
    expect(html).toContain("warning left standing");
    expect(html).not.toContain("open issue");
  });

  it("when the run has finished: the checks and the result card with its three actions", () => {
    show(finished, { canUndo: true });
    const html = tab();
    expect(ids(html)).toEqual(expect.arrayContaining(["crew-checks", "crew-result", "crew-undo", "crew-replay", "crew-new"]));
    expect(html).toContain("Furnished, with 1 issue left open"); // the fixture run ends with one finding open
    expect(html).toContain("Two zones furnished.");
    expect(html).toContain("The bed overlaps the desk by 5 cm");
    expect(html).toContain(" · Sleep zone"); // who the finding was sent to
    expect(html).toContain("Doors clear");
    expect(html).toContain("$0.17");
    // The fixture is a scripted recording: its cost is an example and is labelled as one.
    expect(html).toContain("crew cost (example)");
    expect(html).toContain("$329");
    expect(html).toContain("Undo the whole run");
    expect(html).not.toMatch(/data-testid="crew-undo"[^>]*disabled/);
  });

  it("once the run is undone: the undo button is off, and neither the card, the map nor the dock says the crew's room is there", () => {
    show(finished, { canUndo: false, undone: true });
    const html = tab();
    expect(html).toMatch(/data-testid="crew-undo"[^>]*disabled/);
    expect(html).toContain("Run undone");
    expect(html).toContain("The room is back to how it was before the run.");
    expect(html).not.toContain("The room is ready");
    expect(html).not.toContain("Two zones furnished.");
    expect(ids(html)).not.toContain("crew-minimap");
    expect(dock()).toContain(">Undone<");
    expect(dock()).not.toContain(">Finished<");
  });

  it("a stopped run that is undone says one thing about the room, not two", () => {
    const cancelled = { ...reduceCrewEvents(running, { ...initialCrewView(), scene: start }), status: "cancelled" as const };
    useCrew.setState({ view: cancelled, canUndo: false, undone: true });
    const html = tab();
    expect(html).toContain("Run undone");
    expect(html).not.toContain(">Stopped<");
    expect(html).not.toContain("The room stays as it is now.");
    expect(html.match(/The room is back to how it was before the run\./g)).toHaveLength(1);
  });

  it("a run whose undo step is gone without being undone is still the room on screen", () => {
    show(finished, { canUndo: false, undone: false });
    const html = tab();
    expect(html).toMatch(/data-testid="crew-undo"[^>]*disabled/);
    expect(html).toContain("Furnished, with 1 issue left open"); // the fixture run ends with one finding open
    expect(ids(html)).toContain("crew-minimap");
    expect(dock()).toContain(">Finished<");
  });

  it("a run that broke: the error, and a way out", () => {
    useCrew.setState({ view: { ...initialCrewView(), status: "error", error: "Couldn't start the crew." } });
    const html = tab();
    expect(ids(html)).toEqual(expect.arrayContaining(["crew-error", "crew-new"]));
    expect(ids(html)).not.toContain("crew-replay"); // nothing was recorded
    expect(html).toContain("Couldn&#x27;t start the crew.");
  });
});

describe("the style of the room", () => {
  const picker = (picked: string) => renderToStaticMarkup(createElement(StylePicker, { picked, onPick: () => {} }));

  it("offers Any and every style as a button, each with its label and four of its colors: the wall, then the palette", () => {
    const html = picker("");
    expect(html).toMatch(/role="group" aria-label="Style"/);
    expect(html.match(/<button type="button"/g)).toHaveLength(CREW_STYLES.length + 1);
    expect(html).toMatch(/<button type="button" class="crew-style on" data-testid="crew-style-any" aria-pressed="true">Any<\/button>/);
    for (const s of CREW_STYLES) {
      const chip = new RegExp(`<button type="button" class="crew-style" data-testid="crew-style-${s.id}" aria-pressed="false"[^>]*>(.*?)</button>`).exec(html)?.[1] ?? "";
      expect(chip.startsWith(s.label)).toBe(true);
      expect([...chip.matchAll(/<i style="background:(#[0-9a-f]{6})"><\/i>/g)].map((m) => m[1])).toEqual([s.wallColor, s.palette[0].hex, s.palette[1].hex, s.palette[2].hex]);
    }
    expect(ids(html)).not.toContain("crew-style-blurb");
  });

  it("the picked style is the pressed one, with its blurb under the row", () => {
    const html = picker("cyberpunk");
    expect(html).toMatch(/data-testid="crew-style-cyberpunk" aria-pressed="true"/);
    expect(html).toMatch(/data-testid="crew-style-any" aria-pressed="false"/);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="crew-style-blurb">Near-black room lit by magenta and cyan neon</p>');
    // An id that is no style (a draft from another build) is "Any".
    expect(picker("brutalist")).toMatch(/data-testid="crew-style-any" aria-pressed="true"/);
    expect(ids(picker("brutalist"))).not.toContain("crew-style-blurb");
  });

  it("a chip picks its style, another one replaces it, the picked one again or Any goes back to no style", () => {
    let picked = "";
    const press = (testId: string) => button(StylePicker({ picked, onPick: (id) => (picked = id) }), testId).props.onClick();
    press("crew-style-japandi");
    expect(picked).toBe("japandi");
    press("crew-style-art-deco");
    expect(picked).toBe("art-deco");
    press("crew-style-art-deco");
    expect(picked).toBe("");
    press("crew-style-pop");
    press("crew-style-any");
    expect(picked).toBe("");
  });

  it("the picked style goes out with the start request, and Any leaves the field out", async () => {
    const startCrewRun = vi.fn(async (_req: CrewStartRequest): Promise<CrewStartResponse> => ({ mode: "live", runId: "run-1" }));
    const api: CrewApi = {
      getCrewStatus: async () => ({ live: true, activeRunId: null, replays: [] }),
      startCrewRun,
      cancelCrewRun: async () => {},
      getCrewReplay: async () => trace(running),
      getCrewTrace: async () => trace(running),
      subscribeCrewEvents: () => () => {},
    };
    const crew = createCrewStore({ api, storage: null });
    let form = { text: "  A den for reading  ", shop: true, keepExisting: false, style: "" };
    const press = (testId: string) => button(StylePicker({ picked: form.style, onPick: (style) => (form = { ...form, style }) }), testId).props.onClick();

    press("crew-style-dark-academia");
    await crew.getState().start(briefFromForm(form));
    expect(startCrewRun.mock.calls[0][0].brief).toEqual({ text: "A den for reading", shop: true, keepExisting: false, style: "dark-academia" });
    // The run on screen knows its style from the first moment, before the server has said anything.
    expect(crew.getState().view.brief?.style).toBe("dark-academia");

    press("crew-style-dark-academia");
    await crew.getState().start(briefFromForm(form));
    expect(startCrewRun.mock.calls[1][0].brief).toEqual({ text: "A den for reading", shop: true, keepExisting: false });
    expect("style" in startCrewRun.mock.calls[1][0].brief).toBe(false);
    crew.getState().dismiss();
  });

  it("a brief written with a budget keeps it next to the style", () => {
    const text = CREW_EXAMPLES[0].text;
    expect(text).toContain("under $800");
    expect(briefFromForm({ text, shop: false, keepExisting: true, style: "coastal" })).toEqual({ text, budgetUsd: 800, shop: false, keepExisting: true, style: "coastal" });
  });

  it("the run view names the run's style next to its other tags, live or recorded", () => {
    const styled = (b: CrewBrief) => seq([{ t: 0, type: "run.started", runId: "r1", mode: "replay", brief: b, budgetCapUsd: 3 }, ...running.slice(1)]);
    show(styled({ ...brief, style: "retro-70s", shop: true, budgetUsd: 800 }));
    let html = tab();
    expect(html).toContain('data-testid="crew-run-style">70s lounge</span>');
    expect(html).toContain("Budget $800");
    expect(html).toContain("One real product");
    // A style is a tag on its own too.
    show(styled({ ...brief, style: "japandi" }));
    expect(tab()).toMatch(/<p class="crew-brief-tags"><span class="badge badge-neutral" data-testid="crew-run-style">Japandi<\/span><\/p>/);
    // A live run: the brief the form sent is in the view before the first event.
    useCrew.setState({ view: { ...initialCrewView(), status: "starting", mode: "live", brief: { ...brief, style: "pop" }, scene: start }, replay: null });
    expect(tab()).toContain('data-testid="crew-run-style">Memphis pop</span>');
  });

  it("a style this build does not know shows no tag, and a run without a style shows what it always did", () => {
    const styled = (b: CrewBrief) => seq([{ t: 0, type: "run.started", runId: "r1", mode: "replay", brief: b, budgetCapUsd: 3 }, ...running.slice(1)]);
    show(styled({ ...brief, style: "brutalist" }));
    expect(ids(tab())).not.toContain("crew-run-style");
    expect(tab()).not.toContain("crew-brief-tags");
    show(styled({ ...brief, style: "brutalist", shop: true }));
    expect(tab()).toContain('<p class="crew-brief-tags"><span class="badge badge-neutral">One real product</span></p>');
    show(running);
    expect(tab()).not.toContain("crew-brief-tags");
  });
});

describe("Crew dock", () => {
  it("is not there while no run is on screen", () => {
    expect(dock()).toBe("");
  });

  it("shows the phase, the replay speeds, Cancel and one lane per agent with its feed", () => {
    show(running);
    const html = dock();
    expect(ids(html)).toEqual(
      expect.arrayContaining(["crew-dock", "crew-phase", "crew-elapsed", "crew-mode", "crew-speed-1", "crew-speed-4", "crew-speed-16", "crew-cancel", "crew-collapse", "crew-lane-lead", "crew-lane-designer-1", "crew-lane-designer-2"]),
    );
    expect(html).toContain('data-phase="build"');
    expect(html).toMatch(/data-testid="crew-speed-4"[^>]*aria-pressed="true"/);
    // The three chip states of the chat.
    expect(html).toContain('class="chat-chip" data-status="ok"');
    expect(html).toContain('class="chat-chip adjusted" data-status="adjusted"');
    expect(html).toContain('class="chat-chip failed" data-status="failed"');
    // A note shows at both ends with the other lane's name.
    expect(html).toContain("→ Work zone:");
    expect(html).toContain("← Sleep zone:");
    expect(html).toContain("crew-entry conflict");
    expect(html).toMatch(/data-testid="crew-lane-lead"[^>]*data-status="done"/);
    expect(html).toMatch(/data-testid="crew-lane-designer-1"[^>]*data-status="working"/);
    expect(html).toContain("$0.05 · 1 s");
  });

  it("an agent that comes back to fix something is 'fixing'", () => {
    show(
      seq([
        ...finished.slice(0, -2),
        { t: 3250, type: "phase", phase: "fix", round: 1 },
        { t: 3250, type: "agent.started", agent: { id: "designer-1", role: "designer", name: "Sleep zone", color: "#2f9e6b", zoneId: "z1", task: "Fix 1 issue" } },
      ]),
    );
    const html = dock();
    expect(html).toMatch(/data-testid="crew-lane-designer-1"[^>]*data-status="fixing"/);
    expect(html).toContain(">Fixing<");
    // The stepper stays on Inspect and says why.
    expect(html).toMatch(/data-step="inspect" data-state="current"[^>]*>.*?Inspect<span class="crew-step-sub"> · fixing<\/span>/);
    expect(html).toMatch(/data-testid="crew-lane-designer-2"[^>]*data-status="failed"/);
  });

  it("the inspector looking again is working, not fixing: it never changes the room", () => {
    const inspector = { id: "inspector", role: "inspector" as const, name: "Inspector", color: "#666666", task: "Inspect the room" };
    show(
      seq([
        ...finished.slice(0, -2),
        { t: 3210, type: "agent.started", agent: inspector },
        { t: 3220, type: "agent.finished", agentId: "inspector", status: "done", summary: "One issue.", costUsd: 0, secs: 1, turns: 1, toolCalls: 0 },
        { t: 3250, type: "phase", phase: "inspect", round: 2 },
        { t: 3250, type: "agent.started", agent: { ...inspector, task: "Inspect again (round 2)" } },
      ]),
    );
    const html = dock();
    expect(html).toMatch(/data-testid="crew-lane-inspector"[^>]*data-status="working"/);
    expect(html).not.toContain(">Fixing<");
  });

  it("the header carries what the last check found and who it went to, then a tick once a check passes", () => {
    const upTo = (n: number) => finished.slice(0, n);
    show(running);
    expect(ids(dock())).not.toContain("crew-finding");
    show(seq(upTo(finished.length - 2)));
    let html = dock();
    expect(html).toMatch(/data-testid="crew-finding" data-state="issues"[^>]*>.*?1 issue → Sleep zone: The bed overlaps the desk by 5 cm</);
    show(seq([...upTo(finished.length - 2), { t: 3290, type: "check", round: 2, findings: [], passed: ["No overlaps", "Doors clear"] }]));
    html = dock();
    expect(html).toMatch(/data-testid="crew-finding" data-state="clear"[^>]*>.*?All checks pass</);
    expect(html).not.toContain("The bed overlaps");
  });

  it("the shop phase is a badge on the shopper's lane", () => {
    const shopper = { id: "shopper", role: "shopper" as const, name: "Shopper", color: "#8a6a2f", task: "Find a desk" };
    const events = seq([...running, { t: 2600, type: "agent.started", agent: shopper }, { t: 2700, type: "phase", phase: "shop" }]);
    show(events);
    const html = dock();
    expect(html).toMatch(/data-testid="crew-lane-shopper".*?<span class="crew-lane-badge">Still shopping<\/span>/);
    expect(html.match(/crew-lane-badge/g)).toHaveLength(1);
    expect(html).toContain("Waiting for the shopper");
    // Before the shop phase there is no badge.
    show(events.slice(0, -1));
    expect(dock()).not.toContain("crew-lane-badge");
  });

  it("a live run says Live and has no speed buttons; a finished one has no Cancel", () => {
    useCrew.setState({ view: { ...reduceCrewEvents(running), mode: "live" }, replay: null });
    let html = dock();
    expect(html).toContain("Live");
    expect(ids(html)).not.toContain("crew-speed-4");
    show(finished);
    html = dock();
    expect(ids(html)).not.toContain("crew-cancel");
    expect(html).toContain("Finished");
    expect(html).toContain("0:03"); // the run's own time, not the clock on the wall
  });
});

describe("the floor plan", () => {
  const leadInfo = { id: "lead", role: "lead" as const, name: "Lead designer", color: "#5b5bd6", task: "Plan the room" };
  const bed: CrewPiece = { id: "piece-1", name: "Twin bed", zoneId: "z1", x: -1, z: 0, w: 1, d: 2, h: 0.5, rotationDeg: 90 };
  const desk: CrewPiece = { id: "piece-2", name: "Desk", zoneId: "z2", x: 1.2, z: -1.1, w: 1.2, d: 0.6, h: 0.75, rotationDeg: 0 };
  const floorPlan: CrewPlan = { ...plan, pieces: [bed, desk] };
  const tried = (t: number, attempt: number, pieces: CrewPiece[], problems: string[]): CrewEventBody & { t: number } => ({ t, type: "plan.draft", agentId: "lead", attempt, zones: plan.zones, pieces, problems });
  const triedLine = (t: number, attempt: number, problems: string[]): CrewEventBody & { t: number } => ({
    t,
    type: "agent.tool",
    agentId: "lead",
    tool: "try_layout",
    summary: problems.length ? `Tried floor plan ${attempt}: ${problems.length} problems` : `Tried floor plan ${attempt}: it works`,
    ...(problems.length ? { chips: problems.map((label) => ({ status: "failed" as const, label })) } : {}),
  });
  const sixProblems = ["The desk overlaps the bed by 40 cm", "The desk blocks the door", "The bed cannot be reached", "The chair cannot be pulled out", "The walkway is 45 cm wide", "The desk is askew"];

  const planning = seq([
    { t: 0, type: "run.started", runId: "r2", mode: "replay", brief, budgetCapUsd: 3 },
    { t: 0, type: "phase", phase: "plan" },
    { t: 0, type: "agent.started", agent: leadInfo },
    tried(400, 1, [bed, { ...desk, x: -0.6, z: 0 }], sixProblems),
    triedLine(410, 1, sixProblems),
  ]);
  const clean = seq([...planning, tried(700, 2, [bed, desk], []), triedLine(710, 2, [])]);
  const planned = seq([
    ...clean,
    { t: 900, type: "plan", plan: floorPlan },
    { t: 1000, type: "agent.finished", agentId: "lead", status: "done", summary: "Planned 2 zones, 2 pieces on the floor plan", costUsd: 0.05, secs: 1, turns: 3, toolCalls: 2 },
    { t: 1100, type: "phase", phase: "build" },
    { t: 1100, type: "agent.started", agent: { id: "designer-1", role: "designer", name: "Sleep zone", color: "#2f9e6b", zoneId: "z1", task: "Furnish the sleep zone" } },
    { t: 2050, type: "scene", agentId: "designer-1", scene: { room, items: [item("bed", "Twin bed", -1, 0)] }, touched: ["bed"] },
  ]);

  const outlines = (html: string) => [...html.matchAll(/<g class="crew-map-piece" style="transform:([^"]+)"><title>([^<]*)<\/title><rect [^>]*stroke="([^"]+)"[^>]*stroke-dasharray="3 2"/g)].map((m) => ({ name: m[2], transform: m[1], color: m[3] }));

  it("colors a plan's pieces by zone, and a draft's in one color: its author's, or red while the checks complain", () => {
    const zoneColors = ["#2f9e6b", "#d9822b"];
    expect(pieceOutlines(floorPlan, zoneColors).map((o) => [o.piece.id, o.color])).toEqual([
      ["piece-1", "#2f9e6b"],
      ["piece-2", "#d9822b"],
    ]);
    // Before the designers have started the zones have the spec's colors; a piece of no known zone is grey.
    expect(pieceOutlines({ ...floorPlan, pieces: [desk, { ...bed, zoneId: "z9" }] }, []).map((o) => o.color)).toEqual([ZONE_COLORS[1], "#8a8f98"]);
    expect(pieceOutlines(floorPlan, zoneColors, "#5b5bd6").map((o) => o.color)).toEqual(["#5b5bd6", "#5b5bd6"]);
    const lanes = [{ agent: leadInfo }];
    expect(draftColor(null, lanes)).toBeNull();
    expect(draftColor({ agentId: "lead", problems: [] }, lanes)).toBe("#5b5bd6");
    expect(draftColor({ agentId: "lead", problems: ["Too crowded"] }, lanes)).toBe(DRAFT_PROBLEM_COLOR);
    expect(draftColor({ agentId: "ghost", problems: [] }, lanes)).toBe("#8a8f98");
  });

  it("draws nothing for a plan without pieces, and skips a piece with no place or size", () => {
    expect(pieceOutlines(plan, [])).toEqual([]);
    expect(pieceOutlines(null, [])).toEqual([]);
    const broken = [{ ...bed, w: 0 }, { ...bed, x: Number.NaN }, { ...bed, rotationDeg: undefined }, null, desk] as unknown as CrewPiece[];
    expect(pieceOutlines({ ...plan, pieces: broken }, []).map((o) => o.piece.id)).toEqual(["piece-2"]);
    expect(pieceOutlines({ ...plan, pieces: "none" as unknown as CrewPiece[] }, [])).toEqual([]);
  });

  it("says in one line how the floor plan went", () => {
    const view = (events: CrewEvent[]) => reduceCrewEvents(events, { ...initialCrewView(), scene: start });
    expect(floorPlanLine(view(planning))).toBe("Floor plan: try 1, 6 problems to fix");
    expect(floorPlanLine(view(clean))).toBe("Floor plan: try 2, clean");
    expect(floorPlanLine(view(planned))).toBe("Floor plan: 2 pieces, clean on try 2");
    // The lead ran out of tries and answered with its best plan: not called clean.
    expect(floorPlanLine({ ...view(planned), planTries: 6, planProblems: 1 })).toBe("Floor plan: 2 pieces, try 6 still had 1 problem");
    // A plan with pieces whose tries were never seen (the stream was joined late).
    expect(floorPlanLine({ ...view(planned), planTries: 0, planProblems: 0 })).toBe("Floor plan: 2 pieces");
    expect(floorPlanLine({ ...view(planned), plan: { ...plan, pieces: [bed] } })).toBe("Floor plan: 1 piece, clean on try 2");
    // No floor plan: no line (a recording from before floor plans, the one-zone fallback).
    expect(floorPlanLine(view(running))).toBeNull();
    expect(floorPlanLine(view(finished))).toBeNull();
    // A run that stopped while the lead was still trying has no floor plan to report.
    expect(floorPlanLine({ ...view(planning), status: "cancelled" })).toBeNull();
  });

  it("while the lead is trying a floor plan: its zones and pieces on the map in red, and the try in the plan card", () => {
    show(planning);
    const html = tab();
    expect(html).toContain('data-testid="crew-floorplan">Floor plan: try 1, 6 problems to fix</p>');
    expect(html).toContain("The lead is reading the room");
    // The draft's zones are tinted before there is a plan (the spec's colors: no designer has started).
    expect(html).toContain(">Sleep zone</text>");
    expect(html).toContain(`fill="${ZONE_COLORS[0]}"`);
    expect(outlines(html)).toEqual([
      // North is up and 1 m is 64 px here. The bed's front points east (90 degrees): a quarter turn the other way on screen.
      { name: "Twin bed", color: DRAFT_PROBLEM_COLOR, transform: "translate(76.00px, 108.00px) rotate(-90.00deg)" },
      { name: "Desk", color: DRAFT_PROBLEM_COLOR, transform: "translate(101.60px, 108.00px) rotate(0.00deg)" },
    ]);
    // The front edge is the heavier solid line on the piece's own south side (y = +d/2).
    expect(html).toMatch(/<title>Twin bed<\/title><rect x="-32" y="-64" width="64" height="128"[^>]*><\/rect><line x1="-32" y1="64" x2="32" y2="64"[^>]*stroke-width="2.2"/);
    expect(html).not.toContain("crew-map-item");
  });

  it("a try the checks pass is drawn in the lead's color", () => {
    show(clean);
    const html = tab();
    expect(html).toContain("Floor plan: try 2, clean");
    expect(outlines(html).map((o) => o.color)).toEqual(["#5b5bd6", "#5b5bd6"]);
  });

  it("once the plan is in: each piece outlined in its zone's color under the furniture, and the count in the plan card", () => {
    show(planned);
    const html = tab();
    expect(html).toContain('data-testid="crew-floorplan">Floor plan: 2 pieces, clean on try 2</p>');
    expect(outlines(html).map((o) => [o.name, o.color])).toEqual([
      ["Twin bed", "#2f9e6b"],
      ["Desk", ZONE_COLORS[1]],
    ]);
    // Under the furniture: the outlines come before the items in the picture.
    expect(html.indexOf("crew-map-piece")).toBeLessThan(html.indexOf("crew-map-item"));
    expect(html.match(/class="crew-map-item"/g)).toHaveLength(1);
  });

  it("a run without a floor plan (an older recording) shows the map and the plan card as before", () => {
    show(running);
    let html = tab();
    expect(ids(html)).not.toContain("crew-floorplan");
    expect(html).not.toContain("crew-map-piece");
    show(finished, { canUndo: true });
    html = tab();
    expect(ids(html)).not.toContain("crew-floorplan");
    expect(html).not.toContain("crew-map-piece");
  });

  it("a run that stopped while the lead was trying shows no draft", () => {
    const stopped = { ...reduceCrewEvents(planning, { ...initialCrewView(), scene: start }), status: "cancelled" as const };
    useCrew.setState({ view: stopped });
    const html = tab();
    expect(html).not.toContain("crew-map-piece");
    expect(ids(html)).not.toContain("crew-floorplan");
  });

  it("the lead's lane lists what the checks said about a try as problems to fix, not as changes that failed", () => {
    show(clean);
    const html = dock();
    expect(html).toContain("Tried floor plan 1: 6 problems");
    expect(html).toContain("Tried floor plan 2: it works");
    const list = /<ul class="chat-chips crew-chips problems">(.*?)<\/ul>/.exec(html)?.[1] ?? "";
    // Four of the six, each whole in its tooltip, and the rest as a count.
    expect(list.match(/class="chat-chip failed" data-status="failed"/g)).toHaveLength(4);
    expect(list).toContain('title="The desk overlaps the bed by 40 cm"');
    expect(list).toContain('<li class="crew-chips-more">+2 more</li>');
    // Another tool's failed chip stays a change that failed.
    show(running);
    expect(dock()).toContain('<ul class="chat-chips crew-chips">');
    expect(dock()).not.toContain("crew-chips problems");
  });

  it("the lead called back to rework the layout is 'fixing' in its own lane", () => {
    show(
      seq([
        ...planned,
        { t: 3000, type: "phase", phase: "fix", round: 1 },
        { t: 3000, type: "agent.started", agent: { ...leadInfo, task: "Rework the layout" } },
        { t: 3500, type: "plan", plan: { ...floorPlan, pieces: [bed, { ...desk, x: 1.4 }] } },
      ]),
    );
    const html = dock();
    expect(html).toMatch(/data-testid="crew-lane-lead"[^>]*data-status="fixing"/);
    expect(html).toContain("Rework the layout");
    expect(html.match(/data-testid="crew-lane-lead"/g)).toHaveLength(1);
    // The plan it changed is the one on the map.
    expect(outlines(tab())[1].transform).toBe("translate(229.60px, 37.60px) rotate(0.00deg)");
  });

  describe("with the consultant", () => {
    const consultantInfo = { id: "consultant", role: "consultant" as const, name: "Feng shui consultant", color: "#0e8f9c", task: "Review the plan: flow and placement" };
    const leadDone = (t: number, summary: string): CrewEventBody & { t: number } => ({ t, type: "agent.finished", agentId: "lead", status: "done", summary, costUsd: 0.05, secs: 1, turns: 3, toolCalls: 2 });
    const consulted = (t: number, summary: string): CrewEventBody & { t: number } => ({ t, type: "agent.finished", agentId: "consultant", status: "done", summary, costUsd: 0.04, secs: 0.5, turns: 1, toolCalls: 0 });
    const note = "Twin bed (bed in the door's line): Turn the bed so its head is on the north wall.";
    const turned = [{ ...bed, rotationDeg: 0 }, desk];

    // The order the server sends: the lead's tries, the lead done with no plan yet, the consultant with its notes
    // to the lead, the lead again for the changes, and only then the plan.
    const firstPass = seq([...clean, { t: 800, type: "agent.text", agentId: "lead", text: plan.concept }, leadDone(900, "Planned 2 zones, 2 pieces on the floor plan")]);
    const reviewing = seq([
      ...firstPass,
      { t: 1000, type: "agent.started", agent: consultantInfo },
      { t: 1400, type: "agent.text", agentId: "consultant", text: "I'm asking for one change: the bed lies in the door's line." },
      { t: 1400, type: "agent.note", agentId: "consultant", toAgentId: "lead", text: note },
    ]);
    const revising = seq([
      ...reviewing,
      consulted(1500, "Asked the lead for 1 change"),
      { t: 1600, type: "agent.started", agent: { ...leadInfo, task: "Revise the floor plan" } },
      tried(1900, 3, [{ ...bed, rotationDeg: 0, x: 0.3 }, desk], ["The twin bed overlaps the desk by 10 cm"]),
      triedLine(1910, 3, ["The twin bed overlaps the desk by 10 cm"]),
    ]);
    const revised = seq([...revising, tried(2200, 4, turned, []), triedLine(2210, 4, []), leadDone(2400, "Revised the floor plan"), { t: 2500, type: "plan", plan: { ...floorPlan, pieces: turned } }]);
    const lanes = (html: string) => ids(html).filter((id) => id.startsWith("crew-lane-"));

    it("says who has the floor plan while there is no plan yet", () => {
      const view = (events: CrewEvent[]) => reduceCrewEvents(events, { ...initialCrewView(), scene: start });
      expect(planWaitLine([])).toBe("The lead is reading the room and drawing up zones.");
      expect(planWaitLine(view(firstPass).lanes)).toBe("The lead is reading the room and drawing up zones.");
      expect(planWaitLine(view(reviewing).lanes)).toBe("The consultant is reading the lead's floor plan.");
      expect(planWaitLine(view(revising).lanes)).toBe("The lead is revising the floor plan.");
    });

    it("the lead done without a plan yet: the card still speaks from its last try", () => {
      show(firstPass);
      const html = tab();
      expect(html).toContain('data-testid="crew-floorplan">Floor plan: try 2, clean</p>');
      expect(html).toContain("The lead is reading the room");
      expect(outlines(html).map((o) => o.color)).toEqual(["#5b5bd6", "#5b5bd6"]);
      expect(dock()).toMatch(/data-testid="crew-lane-lead"[^>]*data-status="done"/);
    });

    it("the consultant is a lane like any other, in its own color, and its notes to the lead read at both ends", () => {
      show(reviewing);
      const html = dock();
      expect(lanes(html)).toEqual(["crew-lane-lead", "crew-lane-consultant"]);
      expect(html).toMatch(/data-testid="crew-lane-consultant" data-agent="consultant" data-status="working" style="--lane:#0e8f9c"/);
      const lane = /data-testid="crew-lane-consultant".*$/.exec(html)?.[0] ?? "";
      expect(lane).toContain(">Feng shui consultant</strong>");
      expect(lane).toContain('<span class="crew-lane-role">Flow and placement</span>');
      expect(lane).toContain("Review the plan: flow and placement");
      expect(lane).toContain("I&#x27;m asking for one change");
      // The note names its other end, in that lane's color.
      expect(lane).toContain('<b style="color:#5b5bd6">→ Lead designer:</b> Twin bed (bed in the door&#x27;s line): Turn the bed');
      expect(html).toContain('<b style="color:#0e8f9c">← Feng shui consultant:</b> Twin bed (bed in the door&#x27;s line): Turn the bed');
      expect(html).toMatch(/data-testid="crew-lane-lead"[^>]*data-status="done"/);
      // The plan card: the lead's last try is still the floor plan on the map, and the wait is the consultant's.
      const card = tab();
      expect(card).toContain("Floor plan: try 2, clean");
      expect(card).toContain("The consultant is reading the lead&#x27;s floor plan.");
      expect(outlines(card).map((o) => o.color)).toEqual(["#5b5bd6", "#5b5bd6"]);
      expect(card).toContain("Planning the room");
    });

    it("the lead taking in the consultant's changes is revising, not fixing, and its tries count on", () => {
      show(revising);
      const html = dock();
      expect(lanes(html)).toEqual(["crew-lane-lead", "crew-lane-consultant"]);
      expect(html).toMatch(/data-testid="crew-lane-lead" data-agent="lead" data-status="working"/);
      expect(html).toContain('<span class="crew-pill working"><span class="crew-spin" aria-hidden="true"></span>Revising</span>');
      expect(html).not.toContain("Fixing");
      expect(html).not.toContain("fixing");
      expect(html).toContain("Revise the floor plan");
      expect(html).toContain("Tried floor plan 3:");
      expect(html).toContain(">Asked the lead for 1 change<");
      expect(html).toMatch(/data-testid="crew-lane-consultant"[^>]*data-status="done"/);
      const card = tab();
      expect(card).toContain('data-testid="crew-floorplan">Floor plan: try 3, 1 problem to fix</p>');
      expect(card).toContain("The lead is revising the floor plan.");
      expect(outlines(card).map((o) => o.color)).toEqual([DRAFT_PROBLEM_COLOR, DRAFT_PROBLEM_COLOR]);
    });

    it("the plan arrives after the revision: the card counts the tries of both stints", () => {
      show(revised);
      const html = tab();
      expect(html).toContain('data-testid="crew-floorplan">Floor plan: 2 pieces, clean on try 4</p>');
      expect(html).toContain("A warm room in two zones.");
      expect(html).not.toContain("The lead is");
      expect(dock()).toMatch(/data-testid="crew-lane-lead"[^>]*data-status="done"/);
      expect(dock()).toContain(">Revised the floor plan<");
    });

    it("a consultant with nothing to change: the plan follows it, and the lead never comes back", () => {
      show(seq([...reviewing.slice(0, -1), consulted(1500, "The plan sits well: nothing to change"), { t: 1600, type: "plan", plan: floorPlan }]));
      expect(tab()).toContain('data-testid="crew-floorplan">Floor plan: 2 pieces, clean on try 2</p>');
      const html = dock();
      expect(html).toContain(">The plan sits well: nothing to change<");
      expect(html).not.toContain("Revising");
      expect(html).toMatch(/data-testid="crew-lane-lead"[^>]*data-status="done"/);
    });

    it("a revision the checks liked less is dropped: the card speaks of the try the plan was, not of the last one", () => {
      show(seq([...revising, leadDone(2400, "Kept the first floor plan: the revised one did not pass the checks"), { t: 2500, type: "plan", plan: floorPlan }]));
      const html = tab();
      expect(html).toContain('data-testid="crew-floorplan">Floor plan: 2 pieces, clean on try 2</p>');
      expect(html).not.toContain("still had");
    });

    it("no moment of the planning says 'fixing'", () => {
      for (let n = 1; n <= revised.length; n++) {
        show(revised.slice(0, n));
        expect(dock()).not.toMatch(/fixing/i);
        expect(ids(tab())).toContain("crew-plan");
      }
    });
  });

  it("a recording from before styles and the consultant shows what it always did", () => {
    show(planned);
    let html = dock();
    expect(ids(html).filter((id) => id.startsWith("crew-lane-"))).toEqual(["crew-lane-lead", "crew-lane-designer-1"]);
    expect(html).not.toContain("Revising");
    html = tab();
    expect(ids(html)).not.toContain("crew-run-style");
    expect(html).not.toContain("crew-brief-tags");
    expect(html).toContain("Floor plan: 2 pieces, clean on try 2");
    // Before the plan: the wait is the lead's, as it was.
    show(planning);
    expect(tab()).toContain("The lead is reading the room and drawing up zones.");
  });

  it("the checks card lists the floor plan's findings and passed checks like any other", () => {
    show(
      seq([
        ...planned,
        { t: 3100, type: "phase", phase: "inspect", round: 1 },
        {
          t: 3200,
          type: "check",
          round: 1,
          findings: [
            { id: "f1", kind: "use-blocked", severity: "error", message: "The desk chair cannot be pulled out", itemIds: ["chair"], ownerAgentId: "lead" },
            { id: "f2", kind: "tight-path", severity: "warn", message: "The walkway by the bed is 50 cm wide", itemIds: ["bed"] },
            { id: "f3", kind: "skewed", severity: "warn", message: "The desk is 7 degrees off the wall", itemIds: ["desk"] },
            { id: "f4", kind: "crowded", severity: "warn", message: "Furniture covers 58% of the floor", itemIds: [] },
            { id: "f5", kind: "off-plan", severity: "error", message: "The bed stands 40 cm from its place on the floor plan", itemIds: ["bed"], ownerAgentId: "designer-1" },
          ],
          passed: ["Every piece can be used", "Roomy walkways", "Pieces square to the room", "Open floor left", "Built to the floor plan"],
        },
      ]),
    );
    const html = tab();
    expect(html.match(/class="crew-check issue error"/g)).toHaveLength(2);
    expect(html.match(/class="crew-check issue warn"/g)).toHaveLength(3);
    expect(html.match(/class="crew-check pass"/g)).toHaveLength(5);
    expect(html).toContain("The desk chair cannot be pulled out<span class=\"crew-check-owner\"> · Lead designer</span>");
    expect(html).toContain("Built to the floor plan");
    expect(dock()).toMatch(/data-testid="crew-finding" data-state="issues"[^>]*>.*?5 issues → Lead designer: The desk chair cannot be pulled out \(\+4 more\)</);
  });
});
