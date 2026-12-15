// Design crew, the dock along the bottom of the 3D view: where the run is (phase, time, cost), and one lane per
// agent with what it is saying and doing. Hidden while no run is on screen. It reads the same view a replay and a
// live run both produce, so it never needs to know which one it is showing beyond the mode badge.
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { CrewChip, CrewPhase, CrewRole } from "../../shared/crewTypes";
import { useNow } from "../controls";
import { REPLAY_SPEEDS, useCrew } from "./crewStore";
import { isCrewWorking, type CrewRunView, type Lane, type LaneEntry } from "./crewReducer";
import { formatUsd } from "./CrewTab";
import "./crew.css";

const STEPS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "plan", label: "Plan" },
  { key: "build", label: "Build" },
  { key: "style", label: "Style" },
  { key: "inspect", label: "Inspect" },
  { key: "done", label: "Done" },
];

// Fixing is part of inspecting. While only the shopper is left, inspecting is over and nothing else is current.
const STEP_AT: Record<CrewPhase, number> = { plan: 0, build: 1, style: 2, inspect: 3, fix: 3, shop: 3.5, done: 5 };

export type StepState = "done" | "current" | "halted" | "todo";

/** The five steps of the stepper for a run in `phase`: "halted" is where a run that is no longer working stopped. */
export function stepStates(phase: CrewPhase | null, status: CrewRunView["status"]): StepState[] {
  const working = isCrewWorking({ status });
  const at = status === "done" ? STEPS.length : phase ? (STEP_AT[phase] ?? 0) : 0;
  return STEPS.map((_, i) => (i < at ? "done" : i === at ? (working ? "current" : "halted") : "todo"));
}

/** What each lane does, in a few plain words (the lane's title is the agent's own name). */
const ROLE_WORDS: Record<CrewRole, string> = {
  lead: "Plans the room",
  consultant: "Flow and placement",
  designer: "Furnishes a zone",
  stylist: "Colors, light, details",
  shopper: "Finds a real product",
  inspector: "Checks the layout",
};

const END_WORDS: Record<Exclude<Lane["status"], "working">, string> = {
  done: "Done",
  failed: "Failed",
  cancelled: "Stopped",
  budget: "Out of budget",
  max_turns: "Cut short",
};

const RUN_END_WORDS: Partial<Record<CrewRunView["status"], string>> = {
  done: "Finished",
  failed: "Didn't finish",
  cancelled: "Stopped",
  budget: "Out of budget",
  error: "Stopped",
};

/** "0:07", "2:14". */
function clockText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * Run time in milliseconds that keeps moving between events. The view's own `t` only changes when an event
 * arrives, which would freeze the clock through a long tool call. A replay's clock runs at the replay's speed and
 * never past the next recorded event.
 */
function useRunClock(): number {
  const t = useCrew((s) => s.view.t);
  const working = useCrew((s) => isCrewWorking(s.view));
  const speed = useCrew((s) => (s.replay ? s.replay.speed : 1));
  const nextT = useCrew((s) => (s.replay ? (s.replay.trace.events.find((e) => e && e.seq > s.view.lastSeq)?.t ?? s.view.t) : Infinity));
  const now = useNow(working, 250);
  const anchor = useRef({ t, wall: now });
  if (anchor.current.t !== t) anchor.current = { t, wall: Date.now() };
  if (!working) return t;
  const ahead = Math.max(0, now - anchor.current.wall) * speed;
  return Math.min(t + ahead, Math.max(t, nextT));
}

export function CrewDock() {
  const shown = useCrew((s) => s.view.status !== "idle");
  const starting = useCrew((s) => s.view.status === "starting");
  const [collapsed, setCollapsed] = useState(false);
  // A new run opens the dock again, however the last one was left.
  useEffect(() => {
    if (starting) setCollapsed(false);
  }, [starting]);
  if (!shown) return null;
  return <Dock collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} />;
}

function Dock({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const lanes = useCrew((s) => s.view.lanes);
  const phase = useCrew((s) => s.view.phase);
  const clock = useRunClock();
  const working = useCrew((s) => isCrewWorking(s.view));
  return (
    // data-blocks-update: an automatic reload for a new build (autoUpdate.ts) would cut a running crew off.
    <section className={`crew-dock${collapsed ? " collapsed" : ""}`} data-testid="crew-dock" aria-label="Design crew" data-blocks-update={working ? "" : undefined}>
      <DockHead clock={clock} collapsed={collapsed} onToggle={onToggle} />
      {collapsed ? null : <LaneStrip lanes={lanes} clock={clock} phase={phase} />}
    </section>
  );
}

function PhaseStepper() {
  const phase = useCrew((s) => s.view.phase);
  const status = useCrew((s) => s.view.status);
  const round = useCrew((s) => s.view.round);
  const working = isCrewWorking({ status });
  const states = stepStates(phase, status);
  const fixing = working && phase === "fix";
  return (
    <>
      <ol className="crew-phase" data-testid="crew-phase" data-phase={phase ?? ""} aria-label="Progress">
        {STEPS.map((step, i) => {
          const state = states[i];
          return (
            <li key={step.key} className={`crew-step ${state}`} data-step={step.key} data-state={state} aria-current={state === "current" ? "step" : undefined}>
              <span className="crew-step-dot" aria-hidden="true">
                {state === "done" ? (
                  <svg viewBox="0 0 12 12">
                    <path d="m3 6.2 2 2 4-4.4" />
                  </svg>
                ) : null}
              </span>
              <span className="crew-step-label">
                {step.label}
                {fixing && step.key === "inspect" ? <span className="crew-step-sub"> · fixing{round > 1 ? `, round ${round}` : ""}</span> : null}
              </span>
            </li>
          );
        })}
      </ol>
      {working && phase === "shop" ? <span className="crew-phase-note">Waiting for the shopper</span> : null}
    </>
  );
}

function DockHead({ clock, collapsed, onToggle }: { clock: number; collapsed: boolean; onToggle: () => void }) {
  const status = useCrew((s) => s.view.status);
  const mode = useCrew((s) => s.view.mode);
  const cost = useCrew((s) => s.view.costUsd);
  const finishSecs = useCrew((s) => s.view.finish?.secs);
  const speed = useCrew((s) => s.replay?.speed);
  const lanes = useCrew((s) => s.view.lanes);
  const undone = useCrew((s) => s.undone);
  const example = useCrew((s) => s.replay?.trace.source === "scripted");
  const working = isCrewWorking({ status });
  const endWord = working ? null : undone ? "Undone" : RUN_END_WORDS[status];
  const { cancel, setSpeed } = useCrew.getState();
  // A live run ends when the server says so, a moment after the click: the button answers at once.
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!working) setStopping(false);
  }, [working]);
  const stop = () => {
    setStopping(true);
    void cancel();
  };
  return (
    <header className="crew-dock-head">
      <PhaseStepper />
      {collapsed ? <span className="crew-dock-gap" /> : <LastCheck />}
      {collapsed ? (
        <span className="crew-dots" aria-hidden="true">
          {lanes.map((l) => (
            <i key={l.agent.id} className={l.status === "working" ? "working" : ""} style={{ background: l.agent.color }} title={l.agent.name} />
          ))}
        </span>
      ) : null}
      {endWord ? <span className={`crew-end is-${undone ? "undone" : status}`}>{endWord}</span> : null}
      <span className="crew-dock-stat" data-testid="crew-elapsed" title="Run time">
        {clockText(finishSecs != null ? finishSecs * 1000 : clock)}
      </span>
      {cost > 0 ? (
        <span className="crew-dock-stat" data-testid="crew-cost" title={example ? "Cost so far (an example figure: this recording was scripted)" : "Cost so far"}>
          {formatUsd(cost)}
        </span>
      ) : null}
      {mode === "replay" ? (
        <span className="crew-mode replay" data-testid="crew-mode">
          <span className="crew-mode-word">Replay</span>
          <span className="crew-speeds" role="group" aria-label="Replay speed">
            {REPLAY_SPEEDS.map((n) => (
              <button key={n} type="button" className={`crew-speed${speed === n ? " active" : ""}`} data-testid={`crew-speed-${n}`} aria-pressed={speed === n} onClick={() => setSpeed(n)}>
                {n}×
              </button>
            ))}
          </span>
        </span>
      ) : mode === "live" ? (
        <span className={`crew-mode live${working ? " on" : ""}`} data-testid="crew-mode">
          <i aria-hidden="true" />
          Live
        </span>
      ) : null}
      {working ? (
        <button type="button" className="btn btn-secondary btn-sm crew-cancel" data-testid="crew-cancel" disabled={stopping} onClick={stop}>
          {stopping ? "Stopping…" : "Cancel"}
        </button>
      ) : null}
      <button type="button" className="btn btn-icon btn-sm crew-collapse" data-testid="crew-collapse" aria-expanded={!collapsed} aria-label={collapsed ? "Show the crew" : "Hide the crew"} title={collapsed ? "Show the crew" : "Hide the crew"} onClick={onToggle}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={collapsed ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"} />
        </svg>
      </button>
    </header>
  );
}

/**
 * What the last check found, where the eye already is: the turn of the story (an issue goes back to a designer,
 * the next check passes) otherwise happens in the sidebar, often below its fold. Takes the header's free space.
 */
function LastCheck() {
  const checks = useCrew((s) => s.view.checks);
  const lanes = useCrew((s) => s.view.lanes);
  const latest = checks[checks.length - 1];
  if (!latest) return <span className="crew-dock-gap" />;
  const first = latest.findings[0];
  if (!first) {
    return (
      <span className="crew-finding clear" data-testid="crew-finding" data-state="clear">
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 6.2 2 2 4-4.4" />
        </svg>
        <span className="crew-finding-text">All checks pass</span>
      </span>
    );
  }
  const n = latest.findings.length;
  const owner = first.ownerAgentId ? lanes.find((l) => l.agent.id === first.ownerAgentId)?.agent.name : null;
  // Who it went to comes first: the header is narrow, and the end of the line is what gets cut.
  const text = `${n} ${n === 1 ? "issue" : "issues"}${owner ? ` → ${owner}` : ""}: ${first.message}${n > 1 ? ` (+${n - 1} more)` : ""}`;
  return (
    <span className="crew-finding issues" data-testid="crew-finding" data-state="issues" title={text}>
      <span className="crew-finding-text">{text}</span>
    </span>
  );
}

function LaneStrip({ lanes, clock, phase }: { lanes: Lane[]; clock: number; phase: CrewPhase | null }) {
  const strip = useRef<HTMLDivElement>(null);
  const stints = useRef(new Map<string, number>());
  // A lane that just started (or came back for another stint) is brought into view: with eight agents the strip
  // scrolls sideways, and the one that is working should not be off screen.
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    let started: string | null = null;
    for (const l of lanes) {
      if (l.status === "working" && (stints.current.get(l.agent.id) ?? 0) < l.stints) started = l.agent.id;
      stints.current.set(l.agent.id, l.stints);
    }
    if (!started) return;
    const card = [...el.children].find((c) => (c as HTMLElement).dataset.agent === started) as HTMLElement | undefined;
    if (!card) return;
    const left = card.offsetLeft - 10;
    const right = card.offsetLeft + card.offsetWidth + 10;
    const to = right > el.scrollLeft + el.clientWidth ? right - el.clientWidth : left < el.scrollLeft ? left : null;
    if (to != null) el.scrollTo({ left: to, behavior: reducedMotion() ? "auto" : "smooth" });
  }, [lanes]);

  // Lane names → colors, so a note can name its other end in that lane's color.
  const colors = lanes.map((l) => `${l.agent.name}\u0000${l.agent.color}`).join("\u0001");
  return (
    <div className="crew-lanes" ref={strip}>
      {lanes.length === 0 ? <p className="crew-lanes-empty">The crew is getting ready.</p> : null}
      {lanes.map((lane) => (
        <LaneCard key={lane.agent.id} lane={lane} clock={clock} colors={colors} phase={phase} />
      ))}
    </div>
  );
}

function LaneCard({ lane, clock, colors, phase }: { lane: Lane; clock: number; colors: string; phase: CrewPhase | null }) {
  const working = lane.status === "working";
  const secs = lane.secs + (working ? Math.max(0, clock - lane.startedAt) / 1000 : 0);
  // A lane back at work. (The inspector comes back to look again, not to fix: it never changes the room.)
  const again = working && lane.stints > 1 && lane.agent.role !== "inspector";
  // Back at work while the room is still being planned is the lead redrawing its floor plan for the consultant:
  // nothing was wrong with the room, there is no room yet. Any later second stint is a fix the checks sent back.
  const revising = again && phase === "plan";
  const fixing = again && !revising;
  const shopping = phase === "shop" && lane.agent.role === "shopper";
  return (
    <article
      className={`crew-lane is-${lane.status}`}
      data-testid={`crew-lane-${lane.agent.id}`}
      data-agent={lane.agent.id}
      data-status={fixing ? "fixing" : lane.status}
      style={{ "--lane": lane.agent.color } as CSSProperties}
    >
      <span className="crew-lane-bar" aria-hidden="true" />
      <header className="crew-lane-head">
        <div className="crew-lane-row">
          <strong className="crew-lane-name" title={lane.agent.name}>
            {lane.agent.name}
          </strong>
          {lane.status === "working" ? (
            <span className={`crew-pill working${fixing ? " fixing" : ""}`}>
              <span className="crew-spin" aria-hidden="true" />
              {fixing ? "Fixing" : revising ? "Revising" : "Working"}
            </span>
          ) : (
            <span className={`crew-pill ${lane.status}`}>{END_WORDS[lane.status]}</span>
          )}
        </div>
        <div className="crew-lane-row">
          <span className="crew-lane-sub">
            <span className="crew-lane-role">{ROLE_WORDS[lane.agent.role] ?? lane.agent.role}</span>
            {shopping && working ? <span className="crew-lane-badge">Still shopping</span> : null}
          </span>
          {/* A lane that was stopped before it reported back has no time to show. */}
          <span className="crew-lane-meta">{[lane.costUsd > 0 ? formatUsd(lane.costUsd) : "", working || secs > 0 ? `${Math.round(secs)} s` : ""].filter(Boolean).join(" · ")}</span>
        </div>
      </header>
      <LaneFeed feed={lane.feed} colors={colors} />
    </article>
  );
}

/** How many chips one tool call shows before "+2 more": a lane is small, and the summary line has the count. */
const MAX_CHIPS = 4;

/** The lead's tool that has the code check a draft of the floor plan: its chips are that draft's problems. */
const TRY_LAYOUT = "try_layout";

function Chips({ chips, problems }: { chips: CrewChip[]; problems: boolean }) {
  const more = chips.length - MAX_CHIPS;
  return (
    <ul className={`chat-chips crew-chips${problems ? " problems" : ""}`}>
      {chips.slice(0, MAX_CHIPS).map((c, i) => (
        <li key={i} className={`chat-chip${c.status === "failed" ? " failed" : c.status === "adjusted" ? " adjusted" : ""}`} data-status={c.status} title={c.note ? `${c.label} · ${c.note}` : c.label}>
          {c.swatch ? <span className="chat-chip-swatch" style={{ background: c.swatch }} /> : null}
          <span className="chat-chip-label">{c.label}</span>
          {c.note ? <span className="chat-chip-reason">· {c.note}</span> : null}
        </li>
      ))}
      {more > 0 ? <li className="crew-chips-more">+{more} more</li> : null}
    </ul>
  );
}

function Entry({ e, peerColor }: { e: LaneEntry; peerColor?: string }) {
  if (e.kind === "note-out" || e.kind === "note-in") {
    return (
      <li className={`crew-entry note ${e.kind}`} title={e.text}>
        <span className="crew-entry-text">
          <b style={peerColor ? { color: peerColor } : undefined}>
            {e.kind === "note-out" ? "→" : "←"} {e.peer ?? "Crew"}:
          </b>{" "}
          {e.text}
        </span>
      </li>
    );
  }
  return (
    <li className={`crew-entry ${e.kind}`} title={e.kind === "text" || e.kind === "conflict" ? e.text : undefined}>
      <span className="crew-entry-text">{e.text}</span>
      {e.chips?.length ? <Chips chips={e.chips} problems={e.tool === TRY_LAYOUT} /> : null}
    </li>
  );
}

const LaneFeed = memo(function LaneFeed({ feed, colors }: { feed: LaneEntry[]; colors: string }) {
  const box = useRef<HTMLUListElement>(null);
  // Follow the newest entry unless the reader has scrolled back to look at an older one.
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [feed]);
  const colorOf = (name?: string) => {
    if (!name) return undefined;
    const hit = colors.split("\u0001").find((c) => c.startsWith(`${name}\u0000`));
    return hit?.slice(name.length + 1);
  };
  return (
    <ul
      className="crew-feed"
      ref={box}
      onScroll={(ev) => {
        const el = ev.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {feed.map((e) => (
        <Entry key={`${e.seq}:${e.kind}`} e={e} peerColor={colorOf(e.peer)} />
      ))}
    </ul>
  );
});
