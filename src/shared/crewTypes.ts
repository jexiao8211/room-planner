// Design crew: the contract between the browser and the API for a multi-agent design run (see CREW-SPEC.md).
// A run is a stream of CrewEvents. The server is the only place actions are executed during a run; the browser
// shows the scene snapshots it is sent. A recorded run (CrewTrace) replays through the same reducer.
import type { PlacedItem, Room, Units } from "./types";

export type CrewRole = "lead" | "consultant" | "designer" | "stylist" | "shopper" | "inspector";

export interface CrewBrief {
  /** What the user wants, in their words ("home office that doubles as a guest room, warm, under $800"). */
  text: string;
  /** Furnishing budget in USD for real products, when the user gave one. */
  budgetUsd?: number;
  /** Find one real product online (slow: about 2-3 minutes). */
  shop: boolean;
  /** A style from crewStyles.ts ("japandi", "cyberpunk"): its guide goes to the whole crew. Absent = the brief's own words decide. */
  style?: string;
  /** Keep the items already in the room (agents may move them inside their zone, never remove or resize them). */
  keepExisting: boolean;
}

/** The plan a run works on: the same shape the app exports. */
export interface CrewScene {
  room: Room;
  items: PlacedItem[];
}

export interface CrewStartRequest {
  brief: CrewBrief;
  scene: CrewScene;
  units: Units;
}

export type CrewMode = "live" | "replay";

/** live: subscribe to /api/crew/runs/:runId/events. replay: fetch /api/crew/replays/:replayId and play it locally. */
export type CrewStartResponse = { mode: "live"; runId: string } | { mode: "replay"; replayId: string };

/** A rectangle of floor, in room coordinates (meters). x1 < x2 (west → east), z1 < z2 (north → south). */
export interface CrewRect {
  x1: number;
  z1: number;
  x2: number;
  z2: number;
}

export interface CrewZone {
  id: string;
  /** "Sleep zone", "Work zone". */
  name: string;
  rect: CrewRect;
  purpose: string;
}

export interface CrewTask {
  id: string;
  role: "designer" | "stylist";
  /** Designers own one zone; the stylist works across the room (no zone). */
  zoneId?: string;
  title: string;
  goal: string;
  /** Items the task must end with ("queen bed", "nightstand"); the inspector checks for them by name. */
  mustHave: string[];
}

export interface CrewShoppingItem {
  /** Search query for one real product ("walnut mid-century desk about 48 in wide"). */
  query: string;
  maxPrice?: number;
  /** Name of the placeholder the product replaces ("Desk"), matched when the search returns. */
  forItemName: string;
}

/**
 * One piece of furniture on the lead's floor plan: where it stands, how big it is and which way it faces. The
 * designers build each piece in its place; the code checks hold the room to it (finding kind "off-plan").
 */
export interface CrewPiece {
  /** Stable for the run: "piece-1". */
  id: string;
  /** "Twin bed", "Desk chair": what the designer names the item (the checks match by the last noun). */
  name: string;
  zoneId: string;
  /** Center on the floor, meters, room coordinates. */
  x: number;
  z: number;
  /** Size before rotation: w across, d front to back, h high. */
  w: number;
  d: number;
  h: number;
  /** Which way its front points: 0 south, 90 east, 180 north, -90 west. */
  rotationDeg: number;
  /** Set when this is an item that was in the room before the run, moved to this place. */
  existingId?: string;
}

export interface CrewPlan {
  /** One or two sentences: the idea of the room. */
  concept: string;
  palette: Array<{ name: string; hex: string }>;
  zones: CrewZone[];
  tasks: CrewTask[];
  shopping?: CrewShoppingItem;
  /**
   * The floor plan: every piece of furniture that stands on the floor. Absent on a run without one (the lead
   * failed, or a recording from before floor plans): the designers then lay out their zones themselves.
   */
  pieces?: CrewPiece[];
}

export interface CrewAgentInfo {
  /** Stable for the run: "lead", "designer-1", "stylist", "shopper", "inspector". */
  id: string;
  role: CrewRole;
  /** Lane title: "Lead designer", "Sleep zone", "Stylist", "Shopper", "Inspector". */
  name: string;
  /** Lane color, hex. Also tints the agent's zone and the items it just touched. */
  color: string;
  zoneId?: string;
  /** What it is doing in this stint ("Furnish the sleep zone", "Fix 2 issues"). */
  task: string;
}

export type CrewFindingKind = "overlap" | "door-blocked" | "window-blocked" | "unreachable" | "out-of-room" | "missing-item" | "budget" | "use-blocked" | "tight-path" | "skewed" | "crowded" | "off-plan" | "review";

export interface CrewFinding {
  id: string;
  kind: CrewFindingKind;
  severity: "error" | "warn";
  /** Plain words: "The desk chair overlaps the desk by 12 cm". */
  message: string;
  itemIds: string[];
  /** The lane that should fix it (the item's owner), when there is one. */
  ownerAgentId?: string;
}

export type CrewPhase = "plan" | "build" | "style" | "inspect" | "fix" | "shop" | "done";

export type ChipStatus = "ok" | "adjusted" | "failed";

/** One line of a lane's feed for a tool call's outcome (same three states as the chat's chips). */
export interface CrewChip {
  status: ChipStatus;
  label: string;
  note?: string;
  swatch?: string;
}

export type AgentEndStatus = "done" | "failed" | "cancelled" | "budget" | "max_turns";
export type RunEndStatus = "done" | "failed" | "cancelled" | "budget";

export type CrewEventBody =
  | { type: "run.started"; runId: string; mode: CrewMode; brief: CrewBrief; budgetCapUsd: number }
  | { type: "phase"; phase: CrewPhase; round?: number }
  /** The plan. Sent again when the lead changes the floor plan later in the run (the pieces it moved). */
  | { type: "plan"; plan: CrewPlan }
  /** A floor plan the lead tried and what the code checks said about it (empty = clean). Drawn as outlines on the floor. */
  | { type: "plan.draft"; agentId: string; attempt: number; zones: CrewZone[]; pieces: CrewPiece[]; problems: string[] }
  | { type: "agent.started"; agent: CrewAgentInfo }
  /** A short line of the agent's own words (a thought between tool calls, or its final sentence). */
  | { type: "agent.text"; agentId: string; text: string }
  /** A tool call and what came back. `summary` is one plain line ("Applied 3 changes", "Checked the layout: 2 issues"). */
  | { type: "agent.tool"; agentId: string; tool: string; summary: string; chips?: CrewChip[] }
  /** A message from one agent to another ("Stylist → Sleep zone: move the bed 20 cm off the window"). */
  | { type: "agent.note"; agentId: string; toAgentId: string; text: string }
  /** The workspace refused something: another agent's item, or a spot outside the agent's zone. */
  | { type: "conflict"; agentId: string; message: string; itemIds: string[] }
  /** The scene after a change. `touched` = ids added or changed by it (for the highlight). */
  | { type: "scene"; agentId?: string; scene: CrewScene; touched: string[] }
  | { type: "check"; round: number; findings: CrewFinding[]; passed: string[] }
  | { type: "agent.finished"; agentId: string; status: AgentEndStatus; summary: string; costUsd: number; secs: number; turns: number; toolCalls: number }
  | {
      type: "run.finished";
      status: RunEndStatus;
      summary: string;
      costUsd: number;
      secs: number;
      itemsAdded: number;
      findingsOpen: number;
      /** How many of those are warnings (the inspector may let a harmless one stand); the rest are errors. */
      warningsOpen?: number;
      /** Sum of the prices of the real products the crew added, when there are any. */
      productSpendUsd?: number;
    }
  | { type: "error"; message: string };

/** seq starts at 1 and has no gaps; t = milliseconds since the run started. */
export type CrewEvent = CrewEventBody & { seq: number; t: number };

/** A recorded run: everything needed to play it back without the server or Claude. */
export interface CrewTrace {
  version: 1;
  id: string;
  title: string;
  recordedAt: string;
  /** "subscription" for a real run; "scripted" for the built-in sample. */
  source: "subscription" | "scripted";
  units: Units;
  brief: CrewBrief;
  /** The scene the run started from. */
  start: CrewScene;
  events: CrewEvent[];
}

/** List entry for GET /api/crew/replays. */
export interface CrewReplayInfo {
  id: string;
  title: string;
  brief: string;
  source: CrewTrace["source"];
  secs: number;
  costUsd: number;
  agents: number;
}

export interface CrewStatusResponse {
  /** live = this server can run a real crew (Claude subscription); otherwise only replays. */
  live: boolean;
  /** A run in progress, if any (one at a time). */
  activeRunId: string | null;
  replays: CrewReplayInfo[];
}
