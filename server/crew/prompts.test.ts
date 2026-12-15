import { describe, expect, it } from "vitest";
import type { CrewBrief, CrewPiece, CrewPlan } from "../../src/shared/crewTypes";
import type { PlacedItem, Room } from "../../src/shared/types";
import { CREW_STYLES, crewStyle } from "../../src/shared/crewStyles";
import { floorMap } from "./floorplan";
import {
  CONSULTANT_SYSTEM,
  INSPECTOR_SYSTEM,
  LEAD_SYSTEM,
  SHOPPER_SYSTEM,
  WORKER_SYSTEM,
  consultantPrompt,
  designerPrompt,
  fixPrompt,
  inspectorPrompt,
  leadFixPrompt,
  leadPrompt,
  pieceLine,
  shopperPrompt,
  stylistPrompt,
  type LeadReview,
  type RosterEntry,
} from "./prompts";

const ROOM: Room = { name: "Test room", width: 4, depth: 4, height: 2.5, wallColor: "#eeeeee", floorColor: "#bbbbbb", openings: [] };
const PLAN: CrewPlan = {
  concept: "A reading corner.",
  palette: [{ name: "Oak", hex: "#b98f62" }],
  zones: [{ id: "zone-1", name: "Reading corner", rect: { x1: -2, z1: -2, x2: 2, z2: 2 }, purpose: "reading" }],
  tasks: [{ id: "task-1", role: "designer", zoneId: "zone-1", title: "Furnish the reading corner", goal: "An armchair.", mustHave: ["armchair"] }],
};
const input = (plan: CrewPlan) => ({ brief: { text: "A real armchair under $400", shop: true, keepExisting: true }, plan, room: ROOM, roster: [{ id: "designer-1", name: "Reading corner", role: "designer" as const }], round: 1, fixRoundsLeft: 2 });

describe("inspectorPrompt", () => {
  // A live run spent a fix round on a designer who was told to swap the placeholder for a real product, which only the shopper can do.
  it("tells the inspector which placeholder the shopper will replace, so it is never sent back to a designer", () => {
    const text = inspectorPrompt(input({ ...PLAN, shopping: { query: "boucle armchair", maxPrice: 400, forItemName: "Armchair" } }));
    expect(text).toContain('in place of "Armchair"');
    expect(text).toContain("never send it back to be replaced by a real product");
  });

  it("says nothing about a shopper when the plan has no product to find", () => {
    expect(inspectorPrompt(input(PLAN))).not.toContain("shopper");
  });
});

// ---------- the floor plan in the prompts ----------

const BRIEF: CrewBrief = { text: "A bedroom with a desk", shop: false, keepExisting: true };

/** Two zones, west and east, and a floor plan whose numbers appear nowhere else in a prompt. */
const BED: CrewPiece = { id: "piece-1", name: "Twin bed", zoneId: "zone-1", x: -1.31, z: -1.04, w: 0.97, d: 1.93, h: 0.47, rotationDeg: 0 };
const DESK: CrewPiece = { id: "piece-2", name: "Writing desk", zoneId: "zone-2", x: 1.23, z: -1.69, w: 1.17, d: 0.58, h: 0.74, rotationDeg: 0 };
const TRUNK: CrewPiece = { id: "piece-3", name: "Old trunk", zoneId: "zone-2", x: 1.62, z: 1.44, w: 0.63, d: 0.41, h: 0.46, rotationDeg: -90, existingId: "u_trunk" };

const TWO_ZONES: CrewPlan = {
  concept: "Sleep on the west side, work on the east.",
  palette: [{ name: "Oak", hex: "#b98f62" }],
  zones: [
    { id: "zone-1", name: "Sleep zone", rect: { x1: -2, z1: -2, x2: 0, z2: 2 }, purpose: "sleeping" },
    { id: "zone-2", name: "Work corner", rect: { x1: 0, z1: -2, x2: 2, z2: 2 }, purpose: "working" },
  ],
  tasks: [
    { id: "task-1", role: "designer", zoneId: "zone-1", title: "Furnish the sleep zone", goal: "A low platform bed.", mustHave: ["Twin bed"] },
    { id: "task-2", role: "designer", zoneId: "zone-2", title: "Furnish the work corner", goal: "A desk with slim legs.", mustHave: ["Writing desk"] },
    { id: "task-style", role: "stylist", title: "Style the room", goal: "A rug.", mustHave: [] },
  ],
};
const FLOOR_PLAN: CrewPlan = { ...TWO_ZONES, pieces: [BED, DESK, TRUNK] };

const ROSTER: RosterEntry[] = [
  { id: "lead", name: "Lead designer", role: "lead" },
  { id: "designer-1", name: "Sleep zone", role: "designer" },
  { id: "designer-2", name: "Work corner", role: "designer" },
  { id: "stylist", name: "Stylist", role: "stylist" },
  { id: "inspector", name: "Inspector", role: "inspector" },
];

const trunk: PlacedItem = { id: "u_trunk", name: "Old trunk", position: { x: 0.5, y: 0, z: 0.5 }, rotationY: 0, dims: { w: 0.63, h: 0.46, d: 0.41 }, color: "#777777", mount: "floor", parts: [], origin: "existing" };

/** The prompt of the designer of zone `n` (1 or 2). */
const designer = (n: 1 | 2, plan: CrewPlan, map?: string) =>
  designerPrompt({ agent: { id: `designer-${n}`, name: plan.zones[n - 1].name }, brief: BRIEF, plan, room: ROOM, roster: ROSTER, sceneJson: '{"items":[]}', zone: plan.zones[n - 1], task: plan.tasks[n - 1], ...(map ? { map } : {}) });

const times = (text: string, part: string) => text.split(part).length - 1;

describe("pieceLine", () => {
  it("gives a new piece's name, size, center and rotation in numbers", () => {
    const line = pieceLine({ ...DESK, rotationDeg: -90 });
    for (const fact of ["Writing desk", "1.17", "0.58", "0.74", "1.23", "-1.69", "-90"]) expect(line).toContain(fact);
  });

  it("gives a piece that was already in the room its id and its place, not a size to build", () => {
    const line = pieceLine(TRUNK);
    for (const fact of ["Old trunk", "u_trunk", "1.62", "1.44", "-90"]) expect(line).toContain(fact);
    // An existing item keeps its own size: nobody builds it.
    for (const size of ["0.63", "0.41", "0.46"]) expect(line).not.toContain(size);
  });
});

describe("designerPrompt with a floor plan", () => {
  it("lists the designer's own pieces as its own, and a neighbour's only in the plan of the whole room", () => {
    const sleep = designer(1, FLOOR_PLAN);
    const work = designer(2, FLOOR_PLAN);
    // The plan of the whole room shows every piece to everyone; a designer's own are listed again, as what it builds.
    expect(times(sleep, pieceLine(BED))).toBeGreaterThan(times(sleep, pieceLine(DESK)));
    expect(times(work, pieceLine(DESK))).toBeGreaterThan(times(work, pieceLine(BED)));
    // The neighbour's piece is still there to see, exactly as often as the neighbour sees this designer's.
    expect(times(sleep, pieceLine(DESK))).toBe(times(work, pieceLine(BED)));
    // The numbers themselves are there to build from.
    for (const n of ["0.97", "1.93", "-1.31", "-1.04"]) expect(sleep).toContain(n);
  });

  it("tells the designer which kept item was moved into its zone, and not its neighbour", () => {
    expect(times(designer(2, FLOOR_PLAN), pieceLine(TRUNK))).toBeGreaterThan(times(designer(1, FLOOR_PLAN), pieceLine(TRUNK)));
  });

  it("without a floor plan the designer gets its must-have list and no pieces", () => {
    const sleep = designer(1, TWO_ZONES);
    expect(sleep).toContain("Twin bed");
    for (const n of ["0.97", "1.93", "-1.31", "-1.04"]) expect(sleep).not.toContain(n);
  });

  it("lists the lead as someone to write to only when there is a floor plan to write about", () => {
    expect(designer(1, FLOOR_PLAN)).toContain("- Lead designer (lead)");
    expect(designer(1, TWO_ZONES)).not.toContain("(lead)");
    // The neighbour and the stylist are there either way; the designer itself and the inspector never.
    for (const prompt of [designer(1, FLOOR_PLAN), designer(1, TWO_ZONES)]) {
      expect(prompt).toContain("- Work corner (designer-2)");
      expect(prompt).toContain("- Stylist (stylist)");
      expect(prompt).not.toContain("(designer-1)");
      expect(prompt).not.toContain("(inspector)");
    }
  });

  it("shows the floor map it is given", () => {
    const map = floorMap({ room: ROOM, items: [trunk] });
    expect(map).toContain("Old trunk");
    expect(designer(1, FLOOR_PLAN, map)).toContain(map);
  });
});

describe("leadPrompt", () => {
  it("includes the room as a floor map, with what already stands in it", () => {
    const map = floorMap({ room: ROOM, items: [trunk] });
    expect(map).toContain("Old trunk");
    const text = leadPrompt({ brief: BRIEF, room: ROOM, sceneJson: '{"items":[]}', map });
    expect(text).toContain(map);
    expect(text).toContain(BRIEF.text);
  });
});

describe("inspectorPrompt with a floor plan", () => {
  const ask = (plan: CrewPlan) => inspectorPrompt({ brief: BRIEF, plan, room: ROOM, roster: ROSTER, round: 1, fixRoundsLeft: 2 });
  /** The crew ids named on a list line of the prompt (the "who can fix things" list is the only one with ids). */
  const fixers = (text: string) => {
    const listed = text.split("\n").filter((line) => line.startsWith("- "));
    return ROSTER.map((r) => r.id).filter((id) => listed.some((line) => new RegExp(`(^|[^\\w-])${id}($|[^\\w-])`).test(line)));
  };

  it("lists the lead as someone who can fix things only when the plan has pieces", () => {
    expect(fixers(ask(FLOOR_PLAN))).toEqual(["lead", "designer-1", "designer-2", "stylist"]);
    expect(fixers(ask(TWO_ZONES))).toEqual(["designer-1", "designer-2", "stylist"]);
    expect(fixers(ask({ ...TWO_ZONES, pieces: [] }))).toEqual(["designer-1", "designer-2", "stylist"]);
  });

  it("shows the inspector the floor plan's pieces", () => {
    const text = ask(FLOOR_PLAN);
    for (const p of [BED, DESK, TRUNK]) expect(text).toContain(pieceLine(p));
    expect(ask(TWO_ZONES)).not.toContain("1.93");
  });
});

// ---------- a picked style ----------

describe("a picked style in the prompts", () => {
  const style = crewStyle("dark-academia")!;
  const STYLED: CrewBrief = { ...BRIEF, style: style.id };
  /** Everything the style guide says, as it is written into a brief block. */
  const guide = [style.label, style.blurb, style.wallColor, style.floorColor, style.palette.map((c) => `${c.name} ${c.hex}`).join("; "), style.shapes, style.signature, style.light, style.avoid];
  const REVIEW: LeadReview = { answer: { concept: "First answer." }, changes: [{ piece: "Writing desk", principle: "desk with its back to the door", change: "Turn it onto the east wall." }] };
  const worker = (brief: CrewBrief, id: string, name: string) => ({ agent: { id, name }, brief, plan: FLOOR_PLAN, room: ROOM, roster: ROSTER, sceneJson: '{"items":[]}' });

  /** Every user turn a run sends, by who reads it. */
  const turns = (brief: CrewBrief): Record<string, string> => ({
    lead: leadPrompt({ brief, room: ROOM, sceneJson: '{"items":[]}' }),
    "lead on its second pass": leadPrompt({ brief, room: ROOM, sceneJson: '{"items":[]}', review: REVIEW }),
    consultant: consultantPrompt({ brief, room: ROOM, plan: FLOOR_PLAN, map: "(map)", observations: [] }),
    designer: designerPrompt({ ...worker(brief, "designer-1", "Sleep zone"), zone: FLOOR_PLAN.zones[0], task: FLOOR_PLAN.tasks[0] }),
    stylist: stylistPrompt({ ...worker(brief, "stylist", "Stylist"), task: FLOOR_PLAN.tasks[2] }),
    "designer called back": fixPrompt({ ...worker(brief, "designer-1", "Sleep zone"), role: "designer", zone: FLOOR_PLAN.zones[0], order: { findings: [] } }),
    "lead called back": leadFixPrompt({ ...worker(brief, "lead", "Lead designer"), order: { findings: [] } }),
    shopper: shopperPrompt({ brief, plan: FLOOR_PLAN, shopping: { query: "oak desk", forItemName: "Writing desk" }, room: ROOM, sceneJson: '{"items":[]}' }),
    inspector: inspectorPrompt({ brief, plan: FLOOR_PLAN, room: ROOM, roster: ROSTER, round: 1, fixRoundsLeft: 2 }),
  });
  const WHO = Object.keys(turns(BRIEF));

  it.each(WHO)("the %s reads the whole style guide when the brief names a style", (who) => {
    const text = turns(STYLED)[who];
    expect(text).toContain(`The client picked a style: ${style.label} (${style.blurb}).`);
    for (const part of guide) expect(text).toContain(part);
    // The guide belongs to the brief: it comes right after the client's words, and the words still win.
    expect(text.indexOf("</brief>")).toBeLessThan(text.indexOf("The client picked a style"));
    expect(text).toContain("where it and the brief's words disagree, the brief's words win");
  });

  it.each(WHO)("the %s reads nothing about a style when the brief has none", (who) => {
    const text = turns(BRIEF)[who];
    expect(text).not.toContain("picked a style");
    for (const part of guide) expect(text).not.toContain(part);
    for (const other of CREW_STYLES) expect(text).not.toContain(other.blurb);
  });

  it("a style id nobody knows adds nothing: every prompt is the one of a brief without a style", () => {
    expect(crewStyle("brutalist-barn")).toBeUndefined();
    expect(turns({ ...BRIEF, style: "brutalist-barn" })).toEqual(turns(BRIEF));
    expect(turns({ ...BRIEF, style: "" })).toEqual(turns(BRIEF));
    // And a known one changes all of them.
    const [plain, styled] = [turns(BRIEF), turns(STYLED)];
    for (const who of WHO) expect(styled[who], who).not.toBe(plain[who]);
  });

  it("only the lead is told to answer with the style's palette, on both of its passes", () => {
    const line = "Answer with the style's palette exactly as given";
    const styled = turns(STYLED);
    expect(WHO.filter((who) => styled[who].includes(line))).toEqual(["lead", "lead on its second pass"]);
    const plain = turns(BRIEF);
    expect(WHO.filter((who) => plain[who].includes(line))).toEqual([]);
  });

  it("each style's guide is its own", () => {
    for (const s of CREW_STYLES) {
      const text = leadPrompt({ brief: { ...BRIEF, style: s.id }, room: ROOM, sceneJson: '{"items":[]}' });
      expect(text).toContain(`The client picked a style: ${s.label} (${s.blurb}).`);
      expect(text).toContain(`- Walls ${s.wallColor}, floor ${s.floorColor}`);
      for (const other of CREW_STYLES) if (other !== s) expect(text).not.toContain(other.blurb);
    }
  });

  it("the system prompts stay static: no brief, no style, nothing of a run in them", () => {
    const systems = { LEAD_SYSTEM, WORKER_SYSTEM, CONSULTANT_SYSTEM, INSPECTOR_SYSTEM, SHOPPER_SYSTEM };
    for (const [name, system] of Object.entries(systems)) {
      expect(system, name).not.toContain("picked a style");
      expect(system, name).not.toContain(BRIEF.text);
      expect(system, name).not.toContain("<brief>");
      for (const s of CREW_STYLES) {
        for (const part of [s.blurb, s.shapes, s.signature, s.avoid, s.wallColor, s.floorColor, ...s.palette.map((c) => c.name)]) expect(system, `${name}: ${s.id}: ${part}`).not.toContain(part);
      }
    }
    // What the lead is told about a style in its system prompt is a rule about any style, not a style.
    expect(LEAD_SYSTEM).toContain("When the user turn gives a style guide, its palette replaces this rule");
  });
});
