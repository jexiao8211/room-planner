# Design crew spec

One brief ("home office that doubles as a guest room, warm, under $800"), with an optional style, starts a crew
of Claude agents that furnish the room together while the user watches. A lead draws a floor plan and tests it
against the code checks. A feng shui consultant reads the tested plan and may ask for a few moves. One designer
per zone then builds the plan's pieces in parallel, a stylist dresses the room, a shopper finds one real product,
and an inspector reads the code checks and sends problems back to the agent that can fix them.

The shared types are in `src/shared/crewTypes.ts`. That file is the contract: do not change it without need.

```
brief (+ style) ─► Lead: drafts a floor plan, tests each draft with try_layout
                     │
                     ▼
                  Feng shui consultant ─► Lead revises the floor plan (only when changes are asked for)
                     │
                     ▼  plan: zones, tasks, palette, pieces
            ├─► Designer per zone ──┐  (parallel, one shared scene, each builds its pieces of the plan)
            ├─► Shopper (starts with the designers, slow, never blocks the others)
            │                       ▼
            │                    Stylist
            │                       ▼
            │        Code checks + Inspector ◄─► fixes: the lead for the layout, the owner for the rest
            ▼                                    (max 2 rounds)
        run.finished (summary, cost, time, open findings)
```

Terms used below:

- **Zone**: a rectangle of floor that one designer builds in (`CrewZone`).
- **Piece**: one piece of furniture that stands on the floor, as the lead planned it: name, zone, center, size and
  the way it faces (`CrewPiece`).
- **Floor plan**: the list of all pieces (`CrewPlan.pieces`). A **draft** is a floor plan the lead is still trying.
- **Lane**: one agent's column in the dock. A **stint** is one stretch of work in a lane: an agent that is called
  back works a new stint in the same lane.
- **Finding**: one problem reported by a code check or by the inspector (`CrewFinding`).

## Ground rules

- **The server executes all actions during a run.** It holds a headless planner store, applies each agent's
  actions with the same `executeActions` + `sanitizeChatActions` the chat uses, and streams scene snapshots.
  The browser never executes crew actions; it shows the snapshots.
- **Live runs only on the Claude subscription** (`provider.kind === "subscription"`). Any other provider (mock,
  api) plays a bundled replay. This keeps the endpoint from becoming an unguarded spend path.
- **One run at a time.** A second start while one is running gets 409.
- **Cost safety is not optional.** Every Agent SDK call uses the same options as `server/subscription.ts`:
  `settingSources: []`, `strictMcpConfig: true`, `persistSession: false`, `verbatimPrompts: true`,
  `env: agentEnv(...)`, a custom `systemPrompt`, the empty agent `cwd`, `maxBudgetUsd`, `maxTurns`. The only MCP
  server is the in-process crew tool server, and an agent without tools has none. A test asserts these options
  on a fake `query`.
- **Tests never call Claude.** Unit tests inject a fake Agent SDK or the scripted runner. E2E runs in mock mode,
  which plays a bundled replay.
- **Who outranks whom.** The code checks are hard limits. The client's brief outranks the consultant and the
  style guide. The consultant gives advice: a plan redrawn for it is used only when the code checks find no more
  problems in it than in the plan before.
- New code lives in new files (`server/crew/*`, `src/ui/crew/*`, `src/scene/CrewOverlay.tsx`,
  `src/shared/crewTypes.ts`, `src/shared/crewStyles.ts`, `scripts/crew-eval.mjs`, `scripts/make-crew-replay.ts`,
  `e2e/crew.spec.ts`). Edits to existing files stay small (a few lines each): an open PR rewrites `server/app.ts`,
  `src/shared/types.ts`, `src/ui/api.ts` and `src/styles.css`.

## Shared

### `src/shared/crewTypes.ts`

The contract between the browser and the API. A run is a stream of `CrewEvent`s; a recorded run is a `CrewTrace`.

- `CrewRole`: `lead`, `consultant`, `designer`, `stylist`, `shopper`, `inspector`.
- `CrewBrief`: `text`, `budgetUsd?`, `shop`, `style?` (the id of a style from `crewStyles.ts`; absent means the
  brief's own words decide) and `keepExisting`.
- `CrewPiece`: `id` ("piece-1"), `name`, `zoneId`, center `x` / `z`, size `w` / `d` / `h` before rotation,
  `rotationDeg` (0 faces south, 90 east, 180 north, -90 west) and `existingId?` (set when the piece is an item
  that was in the room before the run, moved to this place).
- `CrewPlan`: `concept`, `palette`, `zones`, `tasks`, `shopping?` and `pieces?`. `pieces` is absent on a run
  without a floor plan (the lead failed, or a recording made before floor plans): the designers then lay out their
  zones themselves.
- `CrewFindingKind`: `overlap`, `door-blocked`, `window-blocked`, `unreachable`, `out-of-room`, `missing-item`,
  `budget` (see `checks.ts`), `use-blocked`, `tight-path`, `skewed`, `crowded` (see "Layout checks"), `off-plan`
  (see "Floor plan") and `review` (the inspector's own).
- Events: `run.started`, `phase`, `plan`, `plan.draft`, `agent.started`, `agent.text`, `agent.tool`,
  `agent.note`, `conflict`, `scene`, `check`, `agent.finished`, `run.finished`, `error`.
  - `plan.draft` carries one floor plan the lead tried: `agentId`, `attempt`, `zones`, `pieces` and `problems`
    (what the code checks said; empty means clean).
  - `plan` is sent when the plan is settled, and again each time the lead changes the floor plan later in the run.

### `src/shared/crewStyles.ts`

A style is a guide for the whole crew, written in what the planner can show. `CREW_STYLES` holds ten, and
`crewStyle(id)` looks one up (undefined for an unknown id).

| id | Label on the chip |
|---|---|
| `japandi` | Japandi |
| `mid-century` | Mid-century |
| `dark-academia` | Dark academia |
| `cyberpunk` | Cyberpunk |
| `art-deco` | Art deco |
| `retro-70s` | 70s lounge |
| `coastal` | Mediterranean |
| `jungle` | Urban jungle |
| `pop` | Memphis pop |
| `industrial` | Industrial loft |

What a `CrewStyle` carries, and where each part goes:

| Field | What it is | Who uses it |
|---|---|---|
| `id`, `label`, `blurb` | The id in the brief, the chip's text, one line under the chips | The form (`StylePicker`), the run's tag, `parseStartRequest` |
| `wallColor`, `floorColor` | The room's colors | The orchestrator: the lead's first batch paints them with `setRoom` |
| `palette` | Main furniture tone first, accents last | `normalizePlan`: it replaces the lead's palette, also in the fallback plan |
| `shapes` | How pieces are built | The guide line for the designers |
| `signature` | The pieces and small things that make the style readable | The guide line that is mostly the stylist's |
| `light` | Lighting mode, lamp kinds, light color | The guide line the stylist sets |
| `avoid` | What would break the style | Everyone |

The whole guide goes into every agent's user turn (`styleLines` in `prompts.ts`). The split above is the wording
of the guide's lines, not a filter.

## Server

### `src/state/store.ts` (small refactor)

Extract the state creator so a store can exist without persistence:

```ts
/** A planner store with no persistence (the crew's headless scene, tests). */
export function createPlannerStore(initial?: Partial<Pick<PlannerState, "room" | "items" | "units">>): StoreApi<PlannerState>
```

`usePlanner` keeps its exact behaviour (same persist options). Use `createStore` from `zustand/vanilla`.

### `server/prompts.ts` (small refactor)

Export `CHAT_ACTION_REFERENCE`: the part of `CHAT_SYSTEM` from "Coordinate system" up to (not including)
"Conversation:". `CHAT_SYSTEM` must stay byte-identical (build it from the pieces; add a test that it did not
change by checking a few landmark substrings and its length before and after).

### `server/subscription.ts` (small refactor)

Export what the crew runner needs so the cost-safety options have one source: `safeAgentOptions(...)` returning
the shared `Options` base (everything in today's `buildOptions` that is not per-call), used by both
`buildOptions` and the crew runner. Existing tests must pass unchanged.

### `server/crew/workspace.ts`

The shared scene and its rules.

```ts
export interface AgentCtx { id: string; role: CrewRole; name: string; zone?: CrewZone }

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

export class Workspace {
  constructor(start: CrewScene, units: Units, opts: { keepExisting: boolean; emit: (e: CrewEventBody) => void });
  /** Compact scene JSON for a prompt or a tool result: chatSceneJson plus, per item, owner (agent name or "user"). */
  sceneJson(): string;
  snapshot(): CrewScene;
  /** The floor seen from above as text (floorMap in floorplan.ts). */
  map(): string;
  /** The plan the room is built to. Its pieces follow the lead's later changes (see apply). */
  setPlan(plan: CrewPlan): void;
  apply(agent: AgentCtx, rawActions: unknown): ApplyOutcome;
  /** Run every code check on the current scene: checks.ts, layout.ts and, with a floor plan, floorplan.ts. */
  check(plan?: CrewPlan, budgetUsd?: number): { findings: CrewFinding[]; passed: string[] };
  ownerOf(itemId: string): string; // agent id, or "user"
  registerAgent(agent: AgentCtx): void; // so notes and owners resolve to names
  findAgent(nameOrId: string): AgentCtx | undefined; // by id or lane name, any case
  /** Emits agent.note. False when the recipient is not registered yet: the note is held and delivered when it is. */
  postNote(from: AgentCtx, toAgentId: string, text: string): boolean;
  /** The agent's unread notes, delivered once. */
  takeInbox(agentId: string): Array<{ from: string; text: string }>;
  /** Results of the shopper's search, and placing one of them (replacing a placeholder when given). */
  setCandidates(list: ProductCandidate[]): void;
  placeCandidate(agent: AgentCtx, index: number, replaceItemId?: string): ApplyOutcome;
}
```

Rules enforced in code (each refusal is returned to the agent in plain words and emitted as a `conflict` event):

1. **Allowed actions.** Crew agents may use: addShape, move, rotate, resize, recolor, rename, remove, duplicate,
   setRoom (wallColor / floorColor only; size and name are dropped), setMount, setHeight, hang, setLighting,
   setLight, setWindow. Everything else (search, addCandidate, previewCandidate, select, camera, undo, setHidden,
   setOpening, saveVersion, restoreVersion) is skipped with a reason. An addShape or duplicate whose placement
   cannot be used is skipped too, instead of landing at a spot the app picks.
2. **Ownership.** An item belongs to the agent that created it; items in the room at the start belong to "user".
   - move / rotate / resize / remove / duplicate / setMount / setHeight / hang: only the owner. A designer may
     also move and rotate a "user" item inside its own zone, or pull one into it from anywhere in the room (rule
     3 rolls the batch back when a "user" item it changed does not end up inside the zone). "user" items are
     never removed or resized while `keepExisting` is true.
   - recolor / rename / setLight: the owner or the stylist.
   - The lead owns the floor plan: it may change any item a crew member made, in any zone. A "user" item it may
     move and rotate; anything more only when `keepExisting` is false.
   - A real product is never resized, by anyone.
   - The inspector never edits.
   A refused action is skipped with a reason that names the owner ("that is Sleep zone's item: send it a note").
3. **Zones.** After a designer's batch runs, every floor item it created or moved must have its center inside
   its zone rect (`ZONE_TOLERANCE`, 0.1 m). If any is outside, the whole batch is rolled back (the store is set
   back to the state before the call), nothing is emitted as a scene change, and `rejected` says which items
   landed where and what the zone's bounds are. The lead, the stylist, the shopper and items on walls or the
   ceiling have no zone rule.
4. **Atomic calls.** `apply` runs synchronously: one agent's batch is applied as a whole before another's.
   `executeActions` resolves overlaps itself (it shifts to the nearest free spot and says so in the chip's note).

What `apply` does for the floor plan, once `setPlan` has been called with a plan that has pieces:

- **A designer's new piece is stood on its planned place** (`planSnaps`). A new floor item whose name equals the
  name of a new piece of the designer's zone (case ignored) is turned to the planned rotation and then moved to
  the planned center, right after the batch and before the zone rule is checked. Each piece takes one item. The
  designer cannot do this reliably itself: the planner keeps an item inside the walls as it is placed, so an item
  placed and then turned ends up off its spot.
- **The lead's changes become the plan.** Before a lead batch, each piece is matched to its item (`matchPieces`).
  After it, `amendPieces` moves, turns, resizes, drops or adds pieces to follow what the lead did. When the pieces
  changed, `plan.pieces` is replaced and the `plan` event is sent again.

After a batch that ran, emit `agent.tool` (tool "apply_actions", summary, chips), then `plan` when the lead's
batch changed the floor plan, then `scene` (snapshot, touched ids) when the scene changed. `touched` = ids of
items created or changed.

`check` runs three sets of checks and returns one list:

1. `runChecks` (`checks.ts`) and `runLayoutChecks` (`layout.ts`) on the current scene. With `keepExisting`, the
   layout checks are told which items the client keeps (`kept`: the "user" items).
2. Only when the plan has pieces: `checkPlan` (`floorplan.ts`) adds the `off-plan` findings. The `missing-item`
   findings of designer tasks are dropped, because a designer's must-haves are its pieces and `checkPlan` says
   which piece is missing. `routeFindings` then decides who acts on each finding about where things stand.
3. `passed` gets "Built to the floor plan" when there is no `off-plan` finding.

### `server/crew/checks.ts`

Pure functions on `(room, items)`; no AI. `runChecks(scene, ctx)` returns `{ findings, passed }` where `passed`
lists the names of checks with no findings (`CHECK_NAMES`: "No overlaps", "Doors clear", "Everything reachable",
...). A check with nothing to look at (no door, no plan, no budget) is left out of `passed`. These checks catch
what is plainly wrong.

| Check | Rule | Severity |
|---|---|---|
| overlap | Two floor items (not hidden, neither resting on / under the other, neither a floor covering under `FLAT_COVERING`, 5 cm tall) whose rotated footprints overlap by more than `OVERLAP_SLACK` (3 cm) in both axes | error |
| door-blocked | A floor item taller than 5 cm inside the door's clearance: the door's width × `DOOR_CLEARANCE` (0.9 m) into the room | error |
| window-blocked | A floor item taller than the sill + `WINDOW_REACH` (0.3 m), within 0.3 m of a window, that covers more than 0.3 m of it or a third of its width, whichever is more | warn |
| unreachable | Grid flood fill (0.1 m cells) from the inside of each door (room center when there is no door), obstacles grown by 0.2 m (one cell short of half a 0.6 m path, so a gap of exactly 0.6 m always passes): a floor item with no reachable cell within arm's reach (0.6 m). Skip floor coverings and stacked items. Light seating (a chair or stool up to 0.9 m wide) is no obstacle: a person pulls it out of the way | warn |
| out-of-room | A footprint more than 2 cm outside the room | error |
| missing-item | A task's `mustHave` name with no matching item (case-insensitive; match on the main noun, e.g. "queen bed" matches "Queen bed" or "Bed"). A real product also counts under the name of the placeholder it replaced | warn |
| budget | Sum of `product.price` over the products the crew added exceeds the brief's budget (a product that was in the room before the run is not counted: the crew may not remove it) | error |

Each finding names the items and, through `ctx.ownerOf`, the lane that should fix it (`laneFor`: the first
item's owner that is an agent; for a "user" item, the designer whose zone it stands in). Finding ids are stable
for the same problem (kind + what it is about), so a later round can tell fixed from still open.

`checks.ts` also exports the geometry the other check files share: `corners`, `penetration`, `floorInFront`,
`isCovering`, `standsOnFloor`, `restsOn`, `isLightSeating`, `unreachableIds`, `mainNoun`, `nameMatches`, `laneFor`
and `finding`.

### Layout checks: `server/crew/layout.ts`

Checks on how a room works as a whole: a room can pass everything in `checks.ts` and still be badly laid out.
Pure functions, no AI. `runLayoutChecks(scene, ctx)` returns `{ findings, passed }` like `runChecks`; `passed`
uses `LAYOUT_CHECK_NAMES` ("Every piece can be used", "Roomy walkways", "Pieces square to the room", "Open floor
left").

`pieceKind(item, alias?)` reads what a piece is from its name and size: `bed`, `sofa`, `lounge` (an armchair),
`chair` (a chair that goes with a desk or table), `desk`, `table`, `storage` or `small`. A real product is read
by the name of the placeholder it replaced. `sideStrip(item, side, depth)` is the strip of floor along one side of
a piece (front = the way it faces); `outside(footprint, room)` is how far a footprint sticks out of the room.

| Check | Rule | Severity |
|---|---|---|
| use-blocked | A piece that cannot be used: another piece, or the wall, stands in the strip of floor on its use side. The depths are `USE_DEPTH` (see below) | error |
| tight-path | A piece (not a chair or a small thing) that can be reached, but only through a squeeze: no route when obstacles and walls are grown by `ROOMY_GROW` (0.3 m), which is a route about 0.75 m wide | warn |
| skewed | A piece turned more than `SKEW_DEG` (4°) off the walls. Not a small square or round thing. Not a chair, an armchair or a small thing set at about 45° in a corner | warn |
| crowded | Furniture covers more of the floor than `coverageLimit` allows. Rugs and things standing on other things are not counted. The finding has no owner | warn |

`USE_DEPTH`, the clear floor each kind needs (meters):

| Kind | Strip | Depth | Does not count as in the way |
|---|---|---|---|
| storage | front | `storage` 0.5 | light seating, small things up to 0.45 m |
| bed | both long sides must be shut for a finding | `bed` 0.45 | small things (a nightstand, a lamp, a plant) |
| sofa, lounge | front | `sofa` 0.45, `lounge` 0.4 | small things and low tables at that depth; within `legs` 0.25 only a footstool |
| desk | front | `desk` 0.65 | chairs and small things |
| chair at a table or desk | back | `chairBack` 0.35 | the table or desk itself |
| chair on its own | front | 0.3, then `legs` 0.25 | as for a sofa |

A `use-blocked` finding goes to the lane of the piece that stands in the way, when that is an agent's.

`coverageLimit(scene, kept?)` is the share of the floor furniture may cover. It is `MAX_COVERAGE` (0.42). When
the client keeps what is in the room, it is the kept items' share plus `KEPT_HEADROOM` (0.1) if that is more,
so the crew can still add a little to a room that was already full. `floorCoverage(scene)` is the share covered
now.

### Floor plan: `server/crew/floorplan.ts`

The lead's floor plan as code sees it. This file judges a draft while it is still numbers, draws the room as
text, matches the built room back to the plan, and says who acts on a finding.

```ts
export const PLAN_MARGIN = 0.05;                      // a plan stays this far under the room's coverage limit
export const PLAN_COVERAGE = MAX_COVERAGE - PLAN_MARGIN;
export const SLOT = { move: 0.2, turnDeg: 12, grow: 0.12 } as const; // how far a built piece may be from its plan
export const PLAN_OWNER = "lead";

export function draftScene(start: CrewScene, pieces: CrewPiece[], removeIds?: string[]): CrewScene;
export function validateDraft(start: CrewScene, zones: CrewZone[], pieces: CrewPiece[], removeIds?: string[], keepExisting?: boolean): { problems: string[]; scene: CrewScene; coverage: number };
export function floorMap(scene: CrewScene): string;
export function matchPieces(pieces: CrewPiece[], scene: CrewScene, ctx): Map<string, PlacedItem>;
export function checkPlan(plan: CrewPlan, scene: CrewScene, ctx: PlanContext): { findings: CrewFinding[]; matched: Map<string, PlacedItem> };
export function routeFindings(findings: CrewFinding[], plan: CrewPlan, scene: CrewScene, matched, ctx): CrewFinding[];
export function amendPieces(plan: CrewPlan, before: Map<string, PlacedItem>, after: CrewScene, created: PlacedItem[]): CrewPiece[] | null;
```

- **`draftScene`**: the room a draft describes. It is the start scene without the removed items (and what stood
  on them), with each existing item the draft lists moved to its planned place and turned (what stands on it
  comes along), and each new piece as a plain box (`pieceItem`, id `plan:<piece id>`).
- **`validateDraft`**: everything the code says about a draft, as plain sentences. Empty means clean. It runs
  `runChecks` and `runLayoutChecks` on `draftScene`, and adds what only a plan can get wrong:
  - a piece that names a zone the plan does not have, or whose center is outside its zone (0.1 m slack);
  - an `existingId` that is not an item in the room;
  - storage or a bed whose back is not against a wall;
  - two pieces with the same name;
  - furniture on more of the floor than `coverageLimit` minus `PLAN_MARGIN`. The margin leaves the stylist room
    for a lamp and a plant.
- **`floorMap`**: the floor from above as text, north at the top, one character per 10 cm. Each piece is a
  letter with a legend line (name, size, facing). "." is free floor, ":" the floor to keep clear inside a door,
  "#" a wall, "=" a door, "~" a window. Rugs are listed under the legend, not drawn. Agents read it as a person
  glances at a plan.
- **`matchPieces`**: which item is which piece. An existing item the plan placed is itself. A new piece is the
  nearest crew-made floor item with the same main noun, no farther than 1.2 m from its place. Closest pairs are
  made first and each item is used once. An exact name wins over a same-noun neighbour.
- **`checkPlan`**: the `off-plan` findings, all errors:

  | Case | Goes to |
  |---|---|
  | A new piece nobody placed | The designer of its zone |
  | A piece more than `SLOT.move` (0.2 m) from its place, turned more than `SLOT.turnDeg` (12°), or more than `SLOT.grow` (0.12 m) wider or deeper than planned | The designer of its zone |
  | Furniture nobody planned, made by a designer or the stylist | Whoever made it |

  A real product and an existing item are not held to the planned size. Small things with a footprint up to
  0.3 m², rugs, things standing on other things, "user" items and what the lead added are never "not planned".
- **`routeFindings`**: who acts on a finding about where things stand (`overlap`, `door-blocked`,
  `window-blocked`, `unreachable`, `use-blocked`, `tight-path`, `skewed`, `crowded`). When one of its items
  belongs to a crew member other than the lead and stands off the plan or is not on it, the finding goes to that
  item's owner, who can simply move it. Otherwise every piece involved stands where the plan put it, so the plan
  is what does not work: the finding goes to the lead (`PLAN_OWNER`). Other kinds keep their owner.
- **`amendPieces`**: the plan after the lead changed the room. A piece follows the item that stood for it
  (moved, turned, resized) and takes the zone it now stands in. A piece whose item the lead removed is dropped.
  Furniture the lead added becomes a new piece (not rugs, and not small things up to 0.3 m²). A piece whose
  item ends within 2 cm of its place, turned and
  sized as drawn, stays as drawn. Returns null when nothing changed.

### Placement advice: `server/crew/placement.ts`

What the classic placement rules (the "command position" rules that feng shui and most interior design guides
share) notice about a room. Pure geometry, no AI. This is advice, not a check: nothing here is a finding and
nothing here fails a run, because a room can break one of these rules for a good reason.

`placementNotes(scene)` returns `PlacementNote[]`: `{ rule, itemId, message }`, where the message is one plain
sentence about what is so, not what to do.

| Rule (`PlacementRule`) | Fires when |
|---|---|
| `bed-in-line` | A bed lies in the straight line of a door |
| `bed-no-view` | The door is behind the head of the bed |
| `bed-under-window` | The head of a bed stands against a wall under a window |
| `bed-one-sided` | A double bed (1.3 m wide or more) has a long side against a wall |
| `desk-back-to-door` | Whoever sits at the desk has their back to a door |
| `seat-back-to-door` | A sofa or armchair has its back to a door |
| `seat-floating` | A sofa or armchair has no wall and no solid piece (0.6 m tall or more) behind it |

Three places use the notes. The lead's `try_layout` tool returns them as `advice`. The consultant gets them as
its observations. `placementCount` counts them for the lead's lane line after a revision.

### `server/crew/runner.ts`

One agent loop, provider-independent.

```ts
export interface CrewTool {
  name: string;                    // "apply_actions"
  description: string;
  input: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<string> | string; // the text the model sees
}

export interface AgentSpec {
  agentId: string;
  system: string;
  prompt: string;
  tools: CrewTool[];
  /** Structured final answer (zod), when the agent returns data instead of prose. */
  schema?: z.ZodType;
  effort: "low" | "medium" | "high";
  maxTurns: number;
  budgetUsd: number;
}

export interface AgentHooks {
  onText?: (text: string) => void;                     // assistant text blocks, trimmed, as they arrive
  onToolUse?: (tool: string, input: unknown) => void;  // before the handler runs
}

export interface AgentOutcome {
  status: AgentEndStatus;
  text: string;            // final text ("" when structured)
  structured?: unknown;    // validated against spec.schema
  costUsd: number;
  secs: number;
  turns: number;
  toolCalls: number;
  error?: string;
}

export interface AgentRunner {
  kind: "subscription" | "scripted";
  run(spec: AgentSpec, hooks: AgentHooks, signal: AbortSignal): Promise<AgentOutcome>;
}

export function createSubscriptionRunner(opts?: { sdk?: CrewSdk; env?; cwd?; log?; now? }): AgentRunner;
```

Subscription runner: the options every call shares come from `safeAgentOptions` (`server/subscription.ts`),
which also sets the model (`SUBSCRIPTION_MODEL`). On top of those it sets the custom `systemPrompt`, `tools: []`
(no built-ins), `allowedTools: ["mcp__crew__<name>", ...]`, `maxBudgetUsd`, `maxTurns`, `effort` and streaming
input (an async generator with one user turn). The Agent SDK is imported lazily; tests inject a fake one as
`sdk`.

- **An agent with tools** gets `createSdkMcpServer({ name: "crew", alwaysLoad: true, tools })` as its only MCP
  server (`CREW_SERVER`) and `permissionMode: "dontAsk"`.
- **An agent with tools and a schema** (the lead, the inspector) hands its structured answer in through the SDK's
  own `StructuredOutput` tool, so that tool is allowed by name too.
- **An agent with no tools** (the consultant) gets no MCP server at all, only its schema as the output format.
- A spec without a positive `budgetUsd` and a whole `maxTurns` of 1 or more is not started.

It never throws for an agent failure: budget, max turns, SDK errors and aborts come back as an `AgentOutcome`
status. A tool handler that throws returns `isError` text to the model.

`server/crew/scriptedRunner.ts`: `createScriptedRunner(script, opts?)` implements `AgentRunner` with no AI. The
script has one function per agent, looked up by agent id, then by role, then `"*"`. The function calls the
spec's tools with canned inputs (through the same handlers, after the same input check) and returns an outcome.
Used by the orchestrator tests and to produce the bundled sample replay.

### `server/crew/prompts.ts` and `server/crew/agents.ts`

`prompts.ts` holds the words: one system prompt per kind of agent, the tool descriptions, and a function that
builds each agent's user turn. `agents.ts` holds the rest: the lanes, each agent's limits, the tools and the
structured answers.

Each agent's limits are in `AGENT_LIMITS`:

| Key | Who | effort | maxTurns | budgetUsd |
|---|---|---|---|---|
| `lead` | The lead drawing the floor plan | high | 12 | 2 |
| `leadRevise` | The lead redrawing after the consultant | medium | 8 | 1 |
| `leadFix` | The lead called back by the inspection | medium | 10 | 1 |
| `consultant` | The feng shui consultant | low | 3 | 0.5 |
| `worker` | A designer, the stylist, a fix stint | low | 12 | 0.6 |
| `shopper` | The shopper | low | 6 | 0.4 |
| `inspector` | The inspector | medium | 6 | 0.6 |

Lane colors are in `LANE_COLORS` (`src/shared/crewLanes.ts`, read by the server and the browser): lead `#5b5bd6`, consultant `#0e8f9c`, designers `#2f9e6b` / `#d9822b` /
`#3b82c4`, stylist `#c2459b`, shopper `#8a6a2f`, inspector `#5f6672`. A plan has at most `MAX_ZONES` (3) zones,
one per designer color. `crewRoster(plan)` lists the lanes of the build: lead, designers, shopper (if any),
stylist, inspector. The consultant's lane comes from `consultantInfo()` and is opened by the orchestrator in the
plan phase only.

- **Prompt caching:** designers, the stylist and fix stints (the lead's too) share one system prompt
  (`WORKER_SYSTEM`: crew rules + how to use the tools + `CHAT_ACTION_REFERENCE`) and one tool list in one order,
  so the cached prefix is shared. Everything role- or task-specific goes in the user turn.
- **Style and precedence in the prompts.** When the brief has a style, `styleLines` adds the style guide to every
  agent's user turn (see `crewStyles.ts`), with the rule "where it and the brief's words disagree, the brief's
  words win". `CONSULTANT_SYSTEM` tells the consultant that the client's brief outranks its principles and that
  the code checks are hard limits while its own word is advice.
- **Lead** (`LEAD_SYSTEM`, tool `try_layout`, structured output `PlanOutSchema`, limits `lead`): gets the brief,
  the scene JSON, the room's size and openings, and the floor map. It answers with a concept, a palette of 3-5
  colors, 1-3 zones as rectangles, one goal per zone, the floor plan (`pieces`: every piece of furniture that
  stands on the floor, at most `MAX_PIECES`, 24), `removeExistingIds` (only used when the client does not keep
  what is in the room), one stylist task, and (only when `brief.shop`) one shopping item with a price cap.
  - `try_layout({ zones, pieces, removeExistingIds? })` has the code judge one draft before the lead answers. It
    runs `validateDraft` and answers `{ ok, problems, floorCoveredPct, advice, triesLeft, note?, zones, map }`:
    `problems` are hard, `advice` is the placement notes, `map` is the draft drawn with `floorMap`. Each call
    emits `plan.draft` and an `agent.tool` line ("Tried floor plan 2: 3 problems" with up to 6 problem chips, or
    "it works"). The lead is given `MAX_PLAN_TRIES` (6) tries: each answer counts down `triesLeft`, and from
    the last one on a draft that still has problems answers with a note to stop and answer. A call past the
    last try is refused ("No tries left"): nothing is tested, drawn or counted.
  - `normalizePlan(raw, scene, brief)` makes a plan the run can rely on from whatever the lead returned. Zones are
    clamped to the room, cut clear of each other, dropped when a side is under `MIN_ZONE_SIDE` (1 m) and capped
    at `MAX_ZONES`. A lone zone becomes the whole room. With no usable zone the plan is one zone, the whole room
    (`fallbackPlan`). A picked style's palette replaces the lead's. When the plan has pieces, each designer's
    `mustHave` is the list of new pieces in its zone. A concept longer than 400 characters ends at its last
    whole sentence (`clipSentences`), because the client reads it in the result.
  - `normalizePieces` makes the pieces sane: finite numbers inside the room, the zone a piece names or stands in,
    unique names, ids `piece-1`, `piece-2`, ... A piece with an `existingId` keeps that item's name and size.
    `planRemovals` keeps only ids of real items, and nothing at all when `keepExisting` is true.
  - `settlePlan(answer, drafts, scene, brief)` picks the plan the run goes on with. It is the lead's answer,
    unless that answer has problems and one of the tested drafts has fewer. Then the tested pieces are used with
    the answer's zones, tasks and words, and the lane gets the line "Kept floor plan N, the one that was tested".
- **Feng shui consultant** (`CONSULTANT_SYSTEM`, no tools, structured output `ConsultSchema`, limits
  `consultant`): `consultantSpec` gives it the brief, the plan, the floor map of the plan as it would stand
  (`draftScene`), and the placement notes as "observations". It judges by six principles in order: the commanding
  position, the way in, quiet and active, balance, seats that talk, breathing room. It answers with one ruling per
  observation (`{ observation, ruling: "change" | "accept", why }`), a verdict, the changes it asks for
  (`{ piece, principle, change }`) and a summary. `readConsult` keeps what the run uses: at most
  `MAX_CONSULT_CHANGES` (3) changes, up to 4 accepted rulings as "Left as it is: ..." lines, and the summary.
- **Lead, second pass** (limits `leadRevise`): `leadSpec` with `review` set. The user turn carries the lead's
  own plan and the consultant's changes. The lead redraws what the changes need and is given `MAX_REVISE_TRIES`
  (3) more tries of `try_layout`. Tries are numbered through the run (`triesSoFar`).
- **Worker tools** (designers, stylist, fix stints):
  - `get_scene()`: `{ you, zone, inbox, scene, map }`: who the agent is, its zone, its unread notes, the scene
    JSON and the floor map.
  - `apply_actions({ actions })`: input schema is an array of `ChatActionOutSchema | { type, ... }`. The chat's
    shapes are the guide the model sees; an action with a field left out still reaches the handler, and
    `Workspace.apply` judges each action on its own. Returns the `ApplyOutcome` as JSON.
  - `check_layout()`: all the code checks, filtered to findings that involve this agent's items or zone.
  - `send_note({ to, text })`: to a designer or the stylist, by name or id. The lead can be written to as well
    when the plan has pieces, since it owns the floor plan.
  Workers are told: look first, apply in one or two batches, read the results (adjusted / failed / rejected),
  run `check_layout`, fix what is yours, and finish with one sentence. A designer is told to build its pieces of
  the floor plan under their exact names, at their planned place and size. Limits `worker`.
- **Lead, fix stint** (`leadFixSpec`, limits `leadFix`): the worker's system prompt and tools, with no zone. The
  user turn (`leadFixPrompt`) gives the findings and the floor map. What the lead changes becomes the floor plan
  (see `Workspace.apply`).
- **Shopper** (`SHOPPER_SYSTEM`; tools `search_products({ query, maxPrice })`, `get_scene`,
  `place_product({ index })`; limits `shopper`): calls the existing `provider.searchProducts` once (it is slow:
  say so in the lane), picks the candidate that fits the price cap and the placeholder's size, and places it with
  `placeCandidate` (replacing the placeholder named exactly `forItemName`, else one whose main noun matches;
  looked up when the search returns). The search has its own caps. At most one search per run.
- **Inspector** (`INSPECTOR_SYSTEM`; tools `run_checks()`, `get_scene()`; structured output `VerdictSchema`;
  limits `inspector`): returns `{ verdict: "pass" | "fix", assignments: [{ agentId, instruction, findingIds }], notes }`.
  `get_scene` answers `{ crew, zones, scene, map }`. It may add at most `MAX_REVIEWS` (2) `review` findings of
  its own that code cannot see (a chair facing the wall, a bed blocking a wardrobe). The orchestrator ignores
  assignments to unknown agents and routes any unassigned error finding to its owner itself.

### `server/crew/orchestrator.ts`

```ts
export interface CrewDeps {
  runner: AgentRunner;
  searchProducts: AiProvider["searchProducts"];
  now?: () => number;
  log?: (line: string) => void;
}
export async function runCrew(req: CrewStartRequest, runId: string, deps: CrewDeps, emit: (e: CrewEventBody) => void, signal: AbortSignal): Promise<void>
```

The plan phase, step 1 below:

```
Lead: "Plan the room"
  try_layout(draft) ──► validateDraft ──► plan.draft event; answer: problems, advice, map
        ▲                                        │
        └── redraw, MAX_PLAN_TRIES tries given ──┘
  answers with the plan
        │
        ▼
settlePlan: the answer, or a tested draft when the answer has more problems
        │
        ▼
Feng shui consultant (no tools): reads the plan, its floor map and the placement notes
        │
        ├── no changes ─────────────────────────────────────────────┐
        ▼ up to MAX_CONSULT_CHANGES changes, as notes to the lead    │
Lead: "Revise the floor plan" (try_layout, MAX_REVISE_TRIES tries)   │
        │                                                            │
        ▼                                                            │
more code problems than the first plan? ── yes: keep the first plan ─┤
        │ no: use the revised plan                                   │
        ▼                                                            ▼
plan event ──► the lead's first batch: remove, paint (style), turn then move kept furniture
```

1. `run.started`, phase `plan`.
   - The lead drafts and tests the floor plan (lane task "Plan the room"). `settlePlan` picks the plan to go on
     with. If the lead fails, the run uses the fallback plan (one zone, no floor plan) and says so in the lane.
   - The consultant runs only when the lead finished and the plan has pieces. Its summary and its accepted
     rulings are `agent.text` lines. Each change it asks for is an `agent.note` from the consultant to the lead.
   - When it asked for changes, the lead works a second stint, "Revise the floor plan". The revised plan is used
     only when `validateDraft` finds no more problems in it than in the first. A lead that fails here keeps the
     first plan. A consultant that fails changes nothing.
   - Emit `plan`. Call `Workspace.setPlan`. The lead's first batch then removes the items the plan takes out,
     sets `wallColor` and `floorColor` when a style was picked, and for each kept item the plan placed: turns it
     (when it is more than 1° off) and then moves it (when it was turned or is more than 2 cm off).
2. Phase `build`: all designers run in parallel. The shopper (when there is a shopping item) starts now too and
   is awaited only at the end.
3. Phase `style`: the stylist.
4. Phase `inspect` round 1: emit `check` (all code checks), run the inspector. `planFixes` turns the findings
   and the verdict into one order per lane. With a floor plan the lead is one of those lanes: its stint reads
   "Rework the layout", the others "Fix N issues" or "Answer a teammate's note". If there is anything to fix:
   phase `fix`, run the lanes with an order in parallel (a new stint in the same lane: `agent.started` again
   with the same id and a new `task`), then round 2 ("Inspect again (round 2)"). At most `MAX_FIX_ROUNDS` (2)
   fix rounds. A note a worker left during the build calls its reader back; a note written during a fix round
   only rides along with an order (once the checks and the inspector are satisfied it is about a room that has
   since changed).
5. Phase `shop` if the shopper is still working; await it. If its product now stands in a neighbour (an error
   finding that was not there at the last check), the lanes it touches get one fix round of the product's own,
   on top of the 2, announced by a `check` event of its own so the fix does not play under "all checks pass".
   Then a final code check (`check` event).
6. Phase `done`, `run.finished` with a one-paragraph summary built in code (concept, counts, checks passed,
   open findings, warnings left standing, spend on the products the crew added), total cost and seconds. The
   total is the agents' cost plus what the product search cost (the search does not count against the run cap);
   the summary says the total is a lower bound when an agent was stopped or broke before reporting its cost.

Harness behaviour:
- **Budget:** each agent has its own cap; the run has one too (`budgetCapUsd`, from `RUN_BUDGET_USD`: $5, or $8
  with shopping). An agent's ceiling is its own cap or what the run has left, whichever is less, where "left"
  is the run cap minus the money spent minus the ceilings of the agents working right now. So agents that start
  together cannot each spend a full cap past the run's. With nothing left an agent is skipped (`agent.finished`
  status "budget") and the run ends with status "budget" after the phases that can still finish. The product
  search's cost is the provider's to cap and is not held against this.
- **Isolation:** one agent failing never ends the run; its lane shows failed and the others carry on. Two
  exceptions end the run as "failed": a login or usage-limit failure in any lane (every later agent would fail
  the same way), and every designer failing with nothing placed in the room.
- **Cancel:** the signal aborts every running agent; lanes finish as "cancelled", then `run.finished` cancelled.
- Every agent's `onText` goes to `agent.text` (clipped to 300 chars); tool calls other than `apply_actions`
  get an `agent.tool` line from the tool's own handler ("Looked at the room", "Checked the layout: 2 issues",
  "Tried floor plan 2: it works").

### `server/crew/routes.ts`

`crewRouter({ provider, runner?, traceDir?, replayDir?, env?, now?, idleMs?, heartbeatMs?, log? })`, mounted in
`server/app.ts` with one line before the `/api` 404 handler.

| Route | Behaviour |
|---|---|
| `GET /api/crew/status` | `CrewStatusResponse`: `live`, `activeRunId` and the bundled `replays` |
| `POST /api/crew/runs` | Validate with `parseStartRequest`; a bad request answers 400. Subscription provider: start a live run, `{ mode: "live", runId }`; 409 when a run is active. Otherwise `{ mode: "replay", replayId }` (the first bundled replay, a run recorded from a real crew before a scripted one); 503 when there is no recording |
| `GET /api/crew/runs/:id/events?after=<seq>` | Server-sent events: every buffered event after `seq` (or after the `Last-Event-ID` header), then live ones; `data:` is the JSON event; a comment heartbeat every `HEARTBEAT_MS` (15 s); ends after `run.finished` |
| `POST /api/crew/runs/:id/cancel` | Abort the run |
| `GET /api/crew/runs/:id/trace` | The `CrewTrace` of a finished run |
| `GET /api/crew/replays` | The bundled recordings as `CrewReplayInfo[]` |
| `GET /api/crew/replays/:id` | A bundled `CrewTrace` |

`parseStartRequest(body)` checks the request and makes it safe to run:

- The brief's text is `BRIEF_CHARS.min` (3) to `BRIEF_CHARS.max` (1000) characters.
- `style` is kept only when `crewStyle` knows the id. An unknown id is dropped, and the run goes on without a
  style.
- `keepExisting` is true unless the request says false.
- The scene goes through `normalizeRoom` / `normalizeItem`, with at most `MAX_ITEMS` (300) items and no side
  of the room over `MAX_ROOM_SIDE` (30 m) and at most `MAX_OPENINGS` (40) doors and windows.

A live run is cancelled when it has had no event-stream listener for `IDLE_MS` (30 s). A finished run's trace is
written to `crew-traces/<runId>.json` (git-ignored; `CREW_TRACE_DIR` overrides). The server keeps its last 5
finished runs in memory. Bundled replays are JSON files in `server/crew/replays/`.

`scripts/make-crew-replay.ts` writes `server/crew/replays/sample.json` by running the orchestrator with the
scripted runner against a small sample room (deterministic; fixed timings). The sample shows the whole flow:

1. The brief picks a style (Japandi), which sets walls, floor and colors.
2. The lead draws a floor plan the checks turn down, then one that works.
3. The consultant asks for one change (the desk has its back to the door) and the lead redraws.
4. Two designers build their pieces at once. A real product takes the place of the planned desk.
5. The stylist adds small things only.
6. The inspector sends one designer back for a piece that stands 45 cm off the plan.

## Browser

### `src/ui/crew/crewApi.ts`

`getCrewStatus()`, `startCrewRun(req)`, `cancelCrewRun(id)`, `getCrewReplay(id)`, `getCrewTrace(runId)`, and
`subscribeCrewEvents(runId, onEvent, onError): () => void` (EventSource; reconnects with `after=<last seq>`).

### `src/ui/crew/crewReducer.ts`

Pure: `applyCrewEvent(state: CrewRunView, e: CrewEvent): CrewRunView`. Unit-tested, no React, no stores.

```ts
export interface LaneEntry { seq: number; t: number; kind: "text" | "tool" | "note-out" | "note-in" | "conflict" | "status"; text: string; chips?: CrewChip[]; peer?: string; tool?: string /* "try_layout" */ }
export interface CrewDraft { agentId: string; attempt: number; zones: CrewZone[]; pieces: CrewPiece[]; problems: string[] }
export interface Lane { agent: CrewAgentInfo; status: "working" | AgentEndStatus; stints: number; feed: LaneEntry[]; costUsd: number; secs: number; turns: number; toolCalls: number; startedAt: number /* t of the current stint */ }
export interface CrewRunView {
  runId: string | null; mode: CrewMode | null; brief: CrewBrief | null;
  status: "idle" | "starting" | "running" | RunEndStatus | "error";
  phase: CrewPhase | null; round: number;
  plan: CrewPlan | null;
  draft: CrewDraft | null;          // the floor plan the lead is trying now, until the plan arrives
  tried: CrewDraft[];               // every floor plan tried, oldest first (at most MAX_TRIED)
  planTries: number;                // how many floor plans were tried
  planProblems: number;             // problems the last try still had (0 = clean)
  lanes: Lane[];                    // in order of first appearance
  checks: Array<{ round: number; findings: CrewFinding[]; passed: string[] }>;
  scene: CrewScene | null;          // latest snapshot
  flashes: Array<{ itemId: string; color: string; t: number }>; // items just touched
  shopped: string[];                // ids of the items the shopper put in the room
  costUsd: number;                  // finished agents' cost so far
  t: number;                        // t of the last event
  finish: Extract<CrewEvent, { type: "run.finished" }> | null;
  error: string | null;
  lastSeq: number;
}
```

How the floor plan's events are read:

- `plan.draft` sets `draft`, adds it to `tried` and counts it in `planTries`; `planProblems` is its problem count.
- `plan` clears `draft`. The plan is matched to the try that has the same pieces (name, place, size and
  rotation). When one matches, `planTries` and `planProblems` become that try's number and problem count: the
  lead may go on with an earlier try than its last. A `plan` sent later in the run (the lead reworked the layout)
  replaces the plan in the same way.
- `shownDraft(view)` is the draft to draw: only while the run is working. `shownFloorPlan(view)` is the draft
  while there is one, otherwise the plan.

Caps: `MAX_FEED` (200 entries a lane), `MAX_FLASHES` (40), `MAX_TRIED` (20).

### `src/ui/crew/crewStore.ts`

Zustand store: `view: CrewRunView`, `status: CrewStatusResponse | null`, `replay: { trace: CrewTrace; speed: 1 | 4 | 16; playing: boolean } | null`,
and actions `loadStatus()`, `start(brief)`, `cancel()`, `playReplay(idOrTrace, speed?)`, `setSpeed(n)`,
`replayLastRun()`, `dismiss()` (back to idle; keeps the room), `undoRun()`. Also `canUndo` (the run's step is on
the undo stack), `undone` (it was undone), `interrupted` with `dismissInterrupted()` (the page closed mid-run
last time), and `leavePage()` (called on `pagehide`: a replay still playing is undone).

Scene handling (both live and replay): before the first snapshot of a run, save an auto version named
"Before design crew" (`BEFORE_CREW_VERSION`; "Before crew replay" for a replay) and call
`usePlanner.getState().checkpoint()` once; then every `scene` event sets `usePlanner.setState({ room, items })`
(items through `normalizeItem`). The whole run is therefore one undo step, and `undoRun()` is
`usePlanner.getState().undo()`. A replay first applies `trace.start` (after the checkpoint). Replay plays events
on timers at `t / speed` (`REPLAY_SPEEDS`: 1, 4, 16); gaps longer than `MAX_REPLAY_GAP_MS` (4 s of recorded
time) are shortened to 4 s (the slow product search). A replay opens at 1×. If the planner's own undo takes the
run's step off the stack mid-run, the next scene takes a new one; a user edit made mid-run is kept as its own
undo step before the next scene replaces it. The workspace on the server is always metric, whatever units the
user reads the plan in.

### UI

Follow the app's look (`src/styles.css` tokens, the chat's chips). Crew styles go in `src/ui/crew/crew.css`.

- **Sidebar tab "Crew"** (`CrewTab.tsx`; add `"crew"` to `SidebarTab` and the tab list, with a dot while a run
  is working). The form, top to bottom:
  - The brief textarea with 3 example briefs as chips (`CREW_EXAMPLES`). There is no budget field: a budget named
    in the brief's words ("under $800") is read from the text (`briefFromForm`).
  - The style row (`StylePicker`): "Any" plus one chip per style in `CREW_STYLES`, each with its label and 4 color
    dots. Picking a style shows its one-line blurb under the row. Picking the picked style again goes back to
    "Any", which leaves the look to the brief's words.
  - "Find a real product (adds 2-3 min)" switch, "Keep what's in the room" switch, primary button "Start the
    crew".

  When the server is not live, the button says "Watch a recorded run", a short note explains why, and the form
  shows the recording's own brief read-only without the examples, the style row and the switches (a recording
  ignores them). After a reload that cut a run off, a note says where the room from before it is ("Before design
  crew" in Versions).
- **While and after a run** the tab shows, top to bottom:
  - The brief, with tags for the picked style, the budget and the product search.
  - The plan card: the concept, the palette swatches, the floor-plan line and the mini-map. Before the plan
    arrives, one line says who is at work (`planWaitLine`): the lead drawing, the consultant reading, or the lead
    revising.
  - The floor-plan line (`floorPlanLine`). While the lead is trying: "Floor plan: try 2, 3 problems to fix" or
    "Floor plan: try 3, clean". Once the plan is in: "Floor plan: 9 pieces, clean on try 3", or how many problems
    that try still had.
  - The mini-map (`CrewMiniMap.tsx`): a top-down SVG of the room with zones tinted in their agent's color and
    items as outlines that update live. The pieces of the floor plan are dashed rectangles with a solid front
    edge. A draft is drawn in one color: the lead's lane color, or red (`DRAFT_PROBLEM_COLOR`) while the checks
    still complain. The settled plan's pieces take their zone's color.
  - The checks card (each check as pass / issue, per round).
  - At the end, the result card (summary, cost, time, items added, "Undo the whole run", "Replay this run", "New
    brief").

  A run that ends "done" with an error still open is titled "Furnished, with N issues left open", never "The
  room is ready". A warning the inspector let stand keeps the "ready" title and shows as a number ("1 warning
  left standing"; `warningsOpen` on `run.finished`). A finding the room already had before the run, about nothing
  but things that were there before it, is named in the summary ("As it was before the crew started: ...") and
  counted as neither.
- The inspector is told which placeholder the shopper will replace, so it never sends it back to a designer (who
  cannot search).
- **Crew dock** (`CrewDock.tsx`, rendered inside the viewport `<main>` in `App.tsx`, bottom edge):
  - A header strip with the phase stepper (Plan · Build · Style · Inspect · Done; the shop phase shows as a badge
    on the shopper lane), elapsed time, cost so far, the last check's result in one line (the lane it went to and
    the first finding, or a tick), mode badge ("Live" / "Replay" with speed buttons 1× 4× 16×), Cancel, and a
    collapse button.
  - Below it one lane card per agent, side by side (horizontal scroll when they don't fit): color bar, name, role,
    status pill, cost and seconds, and a feed of its latest entries (text lines, tool chips with the chat's three
    chip states, notes with the peer's name, conflicts in the warn color), newest at the bottom, auto-scrolled.
  - The status pill reads "Working" with a spinner, then the end status. A lane on its second or later stint
    reads "Revising" while the phase is `plan` (the lead after the consultant) and "Fixing" in any later phase
    (never for the inspector).
  - The consultant has its own lane, with the role line "Flow and placement". Its summary and its "Left as it
    is" rulings are text lines; each change it asks for is a note to the lead.
  - A `try_layout` entry in the lead's lane lists the problems of that try as chips.
  - Lanes appear as agents start. The dock hides when idle. While it shows, the 3D view is shortened by the
    dock's height, so the room stays in view.
- **3D overlay** (`src/scene/CrewOverlay.tsx`, mounted in `Scene.tsx`): while a run is working, each zone is a
  translucent tinted rectangle just above the floor (`ZONE_Y`, 0.01) in its agent's color with the zone's name.
  The pieces of the floor plan (`shownFloorPlan`: the draft being tried, else the plan) are outlines on the floor:
  a line around each footprint and a solid strip along its front edge. An item in `flashes` gets a colored
  outline box that fades over about 1.5 s (`FLASH_SECS`). The camera drifts around the room (2 degrees a second)
  until the user grabs the view; not with reduced motion.
- **Recorded runs** (`Recordings` in `CrewTab.tsx`): every bundled recording is listed with its brief, "Recorded
  live" or "Scripted example", agents, time and (for a live one) cost. On a recordings-only server the list picks
  what "Watch a recorded run" plays, and a run recorded from a real crew is picked first; next to the live form
  a row plays at once.
- **Product card** (`ProductCards` in the result card): each product the shopper placed (the reducer's
  `shopped` ids) with its photo, price, size and a link to the store.
- Test ids:
  - Tab and form: `tab-crew`, `crew-tab`, `crew-brief`, `crew-example`, `crew-style-any`, `crew-style-<id>`,
    `crew-style-blurb`, `crew-shop`, `crew-keep`, `crew-start`, `crew-recorded-note`, `crew-interrupted`,
    `crew-recordings`, `crew-recording-<replayId>`.
  - Run view: `crew-run-state`, `crew-run-style`, `crew-plan`, `crew-floorplan`, `crew-minimap`, `crew-checks`,
    `crew-result`, `crew-products`, `crew-undo`, `crew-replay`, `crew-new`, `crew-error`.
  - Dock: `crew-dock`, `crew-phase`, `crew-elapsed`, `crew-cost`, `crew-finding`, `crew-mode`, `crew-speed-<n>`,
    `crew-cancel`, `crew-collapse`, `crew-lane-<agentId>`.

## Evals

`scripts/crew-eval.mjs` runs three fixed briefs (bedroom, office, a cramped studio with two kept pieces in the
way) through a live crew, one after another, and scores each from its event stream: end status, time, cost,
agents, items, rollbacks, notes, fix rounds, findings at the first check and findings left open. A run passes
when it ends done with nothing open. Traces and the score file go to `crew-traces/`. Every run spends real
subscription usage.

| Flag | What it does |
|---|---|
| `--api <url>` | The server to run against |
| `--only <name>` | One scenario: `bedroom`, `office` or `studio` |
| `--shop` | Turn the product search on |
| `--from-trace <file>` | Run the brief, budget, style and start room of a saved trace again, as the scenario "rerun" |

## Tests

- Unit (Vitest, next to the code). Counts are the tests Vitest ran per file (`npx vitest run server src
  --reporter=json`, the `assertionResults` of each file), so every row of an `it.each` counts.

  | File | Tests | What it covers |
  |---|---|---|
  | `server/crew/workspace.test.ts` | 66 | Ownership, the lead's rights, zone rollback, allowed actions, notes, pieces stood on their planned place, the plan following the lead's changes |
  | `server/crew/checks.test.ts` | 35 | Each check with a passing and a failing layout |
  | `server/crew/layout.test.ts` | 52 | Piece kinds, blocked use, tight paths, skew, coverage and its limit with kept furniture |
  | `server/crew/floorplan.test.ts` | 70 | Draft scenes, draft problems, the floor map, matching, off-plan findings, routing, amended plans |
  | `server/crew/placement.test.ts` | 40 | Each placement rule, facing every wall |
  | `server/crew/agents.test.ts` | 108 | Plan and piece normalizing, the roster, every agent's spec and tools, `try_layout`, `settlePlan`, the consultant's answer, the lead's second pass |
  | `server/crew/clipSentences.test.ts` | 4 | Cutting a text at a sentence end |
  | `server/crew/prompts.test.ts` | 34 | What each user turn lists (the pieces, the floor map, who can be written to), the style guide for each agent, system prompts that stay static |
  | `server/crew/runner.test.ts` | 31 | Runner options on a fake SDK (cost safety, tool wiring, outcome mapping) |
  | `server/crew/scriptedRunner.test.ts` | 19 | The scripted runner |
  | `server/crew/orchestrator.test.ts` | 65 | Phases in order, parallel designers, fix rounds, budget stop, cancel, one failing agent, building to the floor plan, the consultant, a brief with a style |
  | `server/crew/routes.test.ts` | 40 | 400 / 409 / 503, style validation, replay mode on mock, SSE resume with `after`, idle stop, and the bundled sample replay telling its story |
  | `server/prompts.test.ts` | 5 | The chat prompt after the refactor |
  | `src/ui/crew/crewApi.test.ts` | 11 | The API client |
  | `src/ui/crew/crewReducer.test.ts` | 38 | The reducer, drafts and tries included |
  | `src/ui/crew/crewStore.test.ts` | 54 | Live runs, replays, one undo step |
  | `src/ui/crew/crewUi.test.ts` | 47 | The tab's and the dock's pure parts: the style picker, the floor-plan line, lane status, the mini-map's outlines |

  That is 719 tests in these 17 files.
- E2E (`e2e/crew.spec.ts`, mock mode, 2 tests counted as `test(` calls): open the Crew tab, play the sample
  recording at 1×, 4× and 16×, the dock shows lanes, the room fills, the result card appears, "Undo the whole run"
  restores the starting room in one step; and a toolbar undo or a reload in the middle of a run.
