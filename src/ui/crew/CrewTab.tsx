// Design crew, sidebar tab: the brief, then (while and after a run) the plan with its mini-map, the checks and the
// result. The live show is the dock over the 3D view (CrewDock.tsx); this tab is the summary next to it.
import { useEffect, useRef, useState } from "react";
import type { CrewBrief, CrewFinding, CrewPhase, CrewReplayInfo } from "../../shared/crewTypes";
import { CREW_STYLES, crewStyle } from "../../shared/crewStyles";
import { inferSearchFilters } from "../../lib/queryFilters";
import { BEFORE_CREW_VERSION, useCrew } from "./crewStore";
import { isCrewWorking, shownDraft, type CrewRunView, type Lane } from "./crewReducer";
import { CrewMiniMap } from "./CrewMiniMap";
import "./crew.css";

const BRIEF_MIN = 3;
const BRIEF_MAX = 1000;

export const CREW_EXAMPLES: ReadonlyArray<{ label: string; text: string }> = [
  { label: "Office + guest room", text: "Home office that doubles as a guest room, warm, under $800" },
  { label: "Calm bedroom", text: "A calm bedroom with a reading corner, soft light and natural wood" },
  { label: "Tiny studio", text: "A small studio: a place to sleep, a place to work and a table for two" },
];

// The form survives switching tabs and comes back filled after "New brief". (style: the id of a crew style, "" for any.)
let draft = { text: "", shop: false, keepExisting: true, style: "" };

/** The brief a filled-in form sends. Text too short to be a brief (a recordings-only server starts anyway) becomes the first example. */
export function briefFromForm(form: typeof draft): CrewBrief {
  const typed = form.text.trim();
  const text = typed.length >= BRIEF_MIN ? typed : CREW_EXAMPLES[0].text;
  // A budget written in the brief ("under $800") is the furnishing budget the checks hold the crew to.
  const budgetUsd = inferSearchFilters(text).maxPrice;
  return { text: text.slice(0, BRIEF_MAX), ...(budgetUsd ? { budgetUsd } : {}), shop: form.shop, ...(form.style ? { style: form.style } : {}), keepExisting: form.keepExisting };
}

/** "48 s", "2 min 5 s". */
export function formatSecs(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

export function formatUsd(usd: number): string {
  return `$${Math.max(0, usd).toFixed(2)}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The plan card's line about the floor plan. While the lead is drawing it: which try it is on and what the checks
 * said. Once the plan is in: how many pieces, and how the tries went. Null when there is no floor plan to speak of
 * (a run without one, a recording from before floor plans).
 */
export function floorPlanLine(view: Pick<CrewRunView, "status" | "plan" | "draft" | "planTries" | "planProblems">): string | null {
  const draft = shownDraft(view);
  if (draft) return `Floor plan: try ${draft.attempt}, ${draft.problems.length ? `${plural(draft.problems.length, "problem")} to fix` : "clean"}`;
  const pieces = Array.isArray(view.plan?.pieces) ? view.plan.pieces.length : 0;
  if (!pieces) return null;
  // The lead may answer with its best plan when its tries run out: only a last try without problems is "clean".
  const tries = !view.planTries ? "" : view.planProblems ? `, try ${view.planTries} still had ${plural(view.planProblems, "problem")}` : `, clean on try ${view.planTries}`;
  return `Floor plan: ${plural(pieces, "piece")}${tries}`;
}

/** What the plan card says while there is no plan yet: who has the floor plan right now. */
export function planWaitLine(lanes: readonly Pick<Lane, "agent" | "status" | "stints">[]): string {
  if (lanes.some((l) => l.agent.role === "consultant" && l.status === "working")) return "The consultant is reading the lead's floor plan.";
  // The lead at work a second time before there is a plan: the consultant asked for changes.
  if (lanes.some((l) => l.agent.role === "lead" && l.stints > 1)) return "The lead is revising the floor plan.";
  return "The lead is reading the room and drawing up zones.";
}

export function CrewTab() {
  const idle = useCrew((s) => s.view.status === "idle");
  useEffect(() => {
    void useCrew.getState().loadStatus();
  }, []);
  return (
    <div className="tab-body crew-tab" data-testid="crew-tab">
      {idle ? <BriefForm /> : <RunSummary />}
    </div>
  );
}

function Switch({ label, hint, checked, onChange, testId }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; testId: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} className={`crew-switch${checked ? " on" : ""}`} data-testid={testId} onClick={() => onChange(!checked)}>
      <span className="crew-switch-text">
        {label}
        {hint ? <span className="crew-switch-hint"> {hint}</span> : null}
      </span>
      <span className="crew-switch-track" aria-hidden="true">
        <span className="crew-switch-knob" />
      </span>
    </button>
  );
}

/** How many of a style's colors its chip shows: the wall, then the palette from its main tone on. */
const STYLE_DOTS = 4;

/**
 * The form's style row: "Any" (the brief's own words decide) or one of the crew's styles. Picking the picked one
 * again goes back to "Any". No hooks in here: the tests press these buttons without a browser.
 */
export function StylePicker({ picked, onPick }: { picked: string; onPick: (id: string) => void }) {
  const style = crewStyle(picked);
  return (
    <div className="crew-styles">
      <div className="crew-style-row" role="group" aria-label="Style">
        <span className="crew-style-title" aria-hidden="true">
          Style
        </span>
        <button type="button" className={`crew-style${style ? "" : " on"}`} data-testid="crew-style-any" aria-pressed={!style} onClick={() => onPick("")}>
          Any
        </button>
        {CREW_STYLES.map((s) => (
          <button key={s.id} type="button" className={`crew-style${s === style ? " on" : ""}`} data-testid={`crew-style-${s.id}`} aria-pressed={s === style} title={s.blurb} onClick={() => onPick(s === style ? "" : s.id)}>
            {s.label}
            <span className="crew-style-dots" aria-hidden="true">
              {[s.wallColor, ...s.palette.map((c) => c.hex)].slice(0, STYLE_DOTS).map((hex, i) => (
                <i key={i} style={{ background: hex }} />
              ))}
            </span>
          </button>
        ))}
      </div>
      {style ? (
        <p className="crew-quiet" data-testid="crew-style-blurb">
          {style.blurb}
        </p>
      ) : null}
    </div>
  );
}

/** The recordings this server has: picked (recordings-only server) or played at once (next to the live form). */
function Recordings({ list, pickedId, onPick }: { list: CrewReplayInfo[]; pickedId?: string; onPick: (id: string) => void }) {
  return (
    <ul className="crew-recordings" data-testid="crew-recordings">
      {list.map((r) => (
        <li key={r.id}>
          <button type="button" className={`crew-recording${r.id === pickedId ? " on" : ""}`} data-testid={`crew-recording-${r.id}`} aria-pressed={pickedId === undefined ? undefined : r.id === pickedId} onClick={() => onPick(r.id)}>
            <strong>{r.brief || r.title}</strong>
            <span>
              {r.source === "subscription" ? "Recorded live" : "Scripted example"} · {plural(r.agents, "agent")} · {formatSecs(r.secs)}
              {r.source === "subscription" && r.costUsd > 0 ? ` · ${formatUsd(r.costUsd)}` : ""}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function BriefForm() {
  const status = useCrew((s) => s.status);
  const [form, setForm] = useState(draft);
  const set = (patch: Partial<typeof draft>) => {
    draft = { ...draft, ...patch };
    setForm(draft);
  };
  // null = the server has not said yet: offer the real thing until it says otherwise.
  const recordedOnly = status != null && !status.live;
  const replays = status?.replays ?? [];
  const [pickedId, setPickedId] = useState<string | null>(null);
  // A run recorded from a real crew is the better show: it is the one offered first when there is one.
  const preferred = replays.find((r) => r.source === "subscription") ?? replays[0];
  const recorded = recordedOnly ? (replays.find((r) => r.id === pickedId) ?? preferred) : undefined;
  // A recording plays its own brief, budget and options in its own room. The form shows that brief and offers
  // nothing else: whatever was typed or switched here would be thrown away without a word.
  const fixed = recorded?.brief?.trim() || null;
  const text = form.text.trim();
  const ready = text.length >= BRIEF_MIN || recordedOnly;

  const start = () => {
    if (!ready) return;
    if (recorded) {
      void useCrew.getState().playReplay(recorded.id);
      return;
    }
    void useCrew.getState().start(briefFromForm(form));
  };

  return (
    <section className="section crew-form">
      <InterruptedNote />
      <p className="crew-pitch">{fixed ? "A crew of designers furnishes a room from one brief. Watch a recorded run:" : "Write one brief. A crew of designers furnishes this room while you watch."}</p>
      <textarea
        className={`input textarea crew-brief${fixed ? " is-fixed" : ""}`}
        data-testid="crew-brief"
        aria-label={fixed ? "The recorded run's brief" : "Brief"}
        rows={fixed ? 2 : 4}
        maxLength={BRIEF_MAX}
        placeholder="What should this room become?"
        readOnly={!!fixed}
        value={fixed ?? form.text}
        onChange={(e) => {
          if (!fixed) set({ text: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) start();
        }}
      />
      {fixed ? null : (
        <>
          <div className="crew-examples">
            {CREW_EXAMPLES.map((ex) => (
              <button key={ex.label} type="button" className="crew-example" data-testid="crew-example" title={ex.text} onClick={() => set({ text: ex.text })}>
                {ex.label}
              </button>
            ))}
          </div>
          <StylePicker picked={form.style} onPick={(style) => set({ style })} />
          <div className="crew-switches">
            <Switch label="Find a real product" hint="(adds 2-3 min)" checked={form.shop} onChange={(shop) => set({ shop })} testId="crew-shop" />
            <Switch label="Keep what's in the room" checked={form.keepExisting} onChange={(keepExisting) => set({ keepExisting })} testId="crew-keep" />
          </div>
        </>
      )}
      {recordedOnly && replays.length > 1 ? <Recordings list={replays} pickedId={recorded?.id} onPick={setPickedId} /> : null}
      <button type="button" className="btn btn-primary btn-block" data-testid="crew-start" disabled={!ready} onClick={start}>
        {recordedOnly ? "Watch a recorded run" : "Start the crew"}
      </button>
      {recordedOnly ? (
        <p className="crew-form-note" data-testid="crew-recorded-note">
          A live crew needs the Claude subscription, which this server isn't using. You'll watch a recorded run in its own room; one undo brings yours back.
          {fixed ? " The recording has its own brief." : ""}
          {recorded?.source === "scripted" ? " It was scripted for this demo: its products and costs are examples." : ""}
          {recorded?.source === "subscription" ? " It was recorded from a real crew: the agents, the product and the cost are what that run did." : ""}
        </p>
      ) : replays.length ? (
        <>
          <p className="crew-form-note">Or watch a recorded run. It plays in its own room and costs nothing; one undo brings yours back.</p>
          <Recordings list={replays} onPick={(id) => void useCrew.getState().playReplay(id)} />
        </>
      ) : null}
    </section>
  );
}

/** The last run was cut off by a reload: the room may be half furnished and the undo step is gone with the page. */
function InterruptedNote() {
  const interrupted = useCrew((s) => s.interrupted);
  if (!interrupted) return null;
  return (
    <p className="crew-form-note crew-interrupted" data-testid="crew-interrupted" role="status">
      A crew run was cut off when this page closed or reloaded, so the room may be half furnished. Your room from before it is in Versions as "{BEFORE_CREW_VERSION}".{" "}
      <button type="button" className="crew-link" onClick={() => useCrew.getState().dismissInterrupted()}>
        Got it
      </button>
    </p>
  );
}

const PHASE_WORDS: Record<CrewPhase, string> = {
  plan: "Planning the room",
  build: "Furnishing the zones",
  style: "Styling the room",
  inspect: "Checking the layout",
  fix: "Fixing what the checks found",
  shop: "Finding a real product",
  done: "Wrapping up",
};

function RunSummary() {
  const brief = useCrew((s) => s.view.brief);
  const working = useCrew((s) => isCrewWorking(s.view));
  const phase = useCrew((s) => s.view.phase);
  const status = useCrew((s) => s.view.status);
  // (A style this build does not know, from a newer recording, shows no tag.)
  const style = crewStyle(brief?.style);
  return (
    <>
      <section className="section crew-run-head">
        <div className="crew-run-top">
          <h2 className="section-sub">The brief</h2>
          {working ? (
            <span className="crew-run-state" data-testid="crew-run-state">
              <span className="crew-spin" aria-hidden="true" />
              {phase ? PHASE_WORDS[phase] : "Starting"}
            </span>
          ) : null}
        </div>
        {brief?.text ? <p className="crew-brief-text">{brief.text}</p> : null}
        {brief && (brief.shop || brief.budgetUsd || style) ? (
          <p className="crew-brief-tags">
            {style ? (
              <span className="badge badge-neutral" data-testid="crew-run-style">
                {style.label}
              </span>
            ) : null}
            {brief.budgetUsd ? <span className="badge badge-neutral">Budget ${Math.round(brief.budgetUsd)}</span> : null}
            {brief.shop ? <span className="badge badge-neutral">One real product</span> : null}
          </p>
        ) : null}
      </section>
      <PlanCard />
      <ChecksCard />
      {status === "error" ? <ErrorCard /> : !working ? <ResultCard /> : null}
    </>
  );
}

function PlanCard() {
  const plan = useCrew((s) => s.view.plan);
  const floorPlan = useCrew((s) => floorPlanLine(s.view));
  const working = useCrew((s) => isCrewWorking(s.view));
  const waiting = useCrew((s) => planWaitLine(s.view.lanes));
  // The map draws the crew's room: once the run is undone that room is not the one on screen.
  const undone = useCrew((s) => s.undone) && !working;
  return (
    <section className="section crew-plan" data-testid="crew-plan">
      <h2 className="section-sub">The plan</h2>
      {plan?.concept ? (
        <p className="crew-concept">{plan.concept}</p>
      ) : working ? (
        <p className="crew-waiting">
          <span className="crew-spin" aria-hidden="true" />
          {waiting}
        </p>
      ) : null}
      {plan?.palette?.length ? (
        <ul className="crew-palette" aria-label="Colors">
          {plan.palette.map((c, i) => (
            <li key={`${c.hex}-${i}`} title={c.hex}>
              <span className="crew-swatch" style={{ background: c.hex }} />
              {c.name}
            </li>
          ))}
        </ul>
      ) : null}
      {floorPlan ? (
        <p className="crew-quiet" data-testid="crew-floorplan">
          {floorPlan}
        </p>
      ) : null}
      {undone ? null : (
        <div className="crew-map-frame">
          <CrewMiniMap />
        </div>
      )}
    </section>
  );
}

/** Who a finding was sent to, by lane name. */
function ownerName(f: CrewFinding, lanes: Lane[]): string | null {
  return (f.ownerAgentId && lanes.find((l) => l.agent.id === f.ownerAgentId)?.agent.name) || null;
}

const Tick = () => (
  <svg className="crew-check-icon ok" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="7" />
    <path d="m4.8 8.3 2.1 2.1 4.3-4.6" />
  </svg>
);

const Alert = ({ severity }: { severity: CrewFinding["severity"] }) => (
  <svg className={`crew-check-icon ${severity}`} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="7" />
    <path d="M8 4.4v4.2M8 11.2v.4" />
  </svg>
);

function ChecksCard() {
  const checks = useCrew((s) => s.view.checks);
  const lanes = useCrew((s) => s.view.lanes);
  const working = useCrew((s) => isCrewWorking(s.view));
  const latest = checks[checks.length - 1];
  const issues = latest?.findings.length ?? 0;
  const ref = useRef<HTMLElement>(null);
  // What a check found is the turn of the story: it must not land below the fold of the sidebar.
  useEffect(() => {
    if (issues) ref.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [checks.length, issues]);
  if (!checks.length && !working) return null;
  return (
    <section ref={ref} className="section crew-checks" data-testid="crew-checks">
      <h2 className="section-sub">Checks</h2>
      {!latest ? (
        <p className="crew-quiet">Overlaps, blocked doors and walkways are checked once the room is furnished.</p>
      ) : (
        <>
          {checks.slice(0, -1).map((c, i) => (
            <p key={i} className="crew-check-past">
              <span>Check {i + 1}</span>
              {c.findings.length ? `${plural(c.findings.length, "issue")} sent back` : "all clear"}
            </p>
          ))}
          <p className="crew-check-now">
            <span>{checks.length > 1 ? `Check ${checks.length}` : "First check"}</span>
            {latest.findings.length ? plural(latest.findings.length, "issue") : "all clear"}
          </p>
          <ul className="crew-check-list">
            {latest.findings.map((f) => {
              const owner = ownerName(f, lanes);
              return (
                <li key={f.id} className={`crew-check issue ${f.severity}`}>
                  <Alert severity={f.severity} />
                  <span>
                    {f.message}
                    {owner ? <span className="crew-check-owner"> · {owner}</span> : null}
                  </span>
                </li>
              );
            })}
            {latest.passed.map((name) => (
              <li key={name} className="crew-check pass">
                <Tick />
                <span>{name}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const RESULT_TITLE: Record<string, string> = {
  done: "The room is ready",
  cancelled: "Stopped",
  budget: "Stopped at the spending cap",
  failed: "The run didn't finish",
};

function Stat({ label, value, tone }: { label: string; value: string; tone?: "warn" }) {
  return (
    <div className={`crew-stat${tone ? ` ${tone}` : ""}`}>
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

function RunActions({ primary }: { primary?: boolean }) {
  const canUndo = useCrew((s) => s.canUndo);
  // Only a run that reached its end, or a recording, can be played again.
  const canReplay = useCrew((s) => s.view.finish != null || s.replay != null);
  const { undoRun, replayLastRun, dismiss } = useCrew.getState();
  return (
    <>
      <div className="crew-actions">
        <button type="button" className="btn btn-secondary btn-sm" data-testid="crew-undo" disabled={!canUndo} onClick={undoRun}>
          Undo the whole run
        </button>
        {canReplay ? (
          <button type="button" className="btn btn-secondary btn-sm" data-testid="crew-replay" onClick={() => void replayLastRun()}>
            Replay this run
          </button>
        ) : null}
        <button type="button" className={`btn btn-sm ${primary ? "btn-primary" : "btn-accent-soft"}`} data-testid="crew-new" onClick={dismiss}>
          New brief
        </button>
      </div>
    </>
  );
}

const UNDONE_TEXT = "The room is back to how it was before the run.";

/** The real products the shopper put in the room: photo, price and where to buy, so the find is not just a number. */
function ProductCards() {
  const scene = useCrew((s) => s.view.scene);
  const shopped = useCrew((s) => s.view.shopped);
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const found = (scene?.items ?? []).filter((it) => it.product && shopped.includes(it.id));
  if (!found.length) return null;
  return (
    <ul className="crew-products" data-testid="crew-products">
      {found.map((it) => {
        const p = it.product!;
        const { w, h, d } = it.dims;
        const cm = (m: number) => Math.round(m * 100);
        const web = /^https?:\/\//i;
        return (
          <li key={it.id} className="crew-product">
            {p.imageUrl && web.test(p.imageUrl) && !broken.has(it.id) ? (
              <img src={p.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken((b) => new Set(b).add(it.id))} />
            ) : (
              <span className="crew-product-swatch" style={{ background: it.color }} aria-hidden="true" />
            )}
            <div className="crew-product-text">
              <strong title={p.name}>{p.name}</strong>
              <span>
                {p.price != null ? `$${p.price.toFixed(p.price % 1 ? 2 : 0)} · ` : ""}
                {cm(w)} × {cm(d)} × {cm(h)} cm
              </span>
              {web.test(p.url) ? (
                <a href={p.url} target="_blank" rel="noopener noreferrer">
                  {p.retailer || "View product"}
                </a>
              ) : (
                <span>{p.retailer}</span>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function ResultCard() {
  const status = useCrew((s) => s.view.status);
  const finish = useCrew((s) => s.view.finish);
  const t = useCrew((s) => s.view.t);
  const cost = useCrew((s) => s.view.costUsd);
  // A scripted recording spent nothing: its cost is there to show where a run's cost appears, and says so.
  const example = useCrew((s) => s.replay?.trace.source === "scripted");
  // A run that was taken back, however it ended: the card must not call the room ready or say it stays as it is.
  const undone = useCrew((s) => s.undone);
  const ref = useRef<HTMLElement>(null);
  // The payoff must not sit below the fold when the run ends.
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);
  // (Whole seconds as the dock's clock counts them, so a stopped run reads the same in both places.)
  const secs = finish ? finish.secs : Math.floor(t / 1000);
  // A run can end "done" with a finding nobody fixed in the rounds it had: the card must not call that room ready.
  // An error nobody fixed must not be called ready; a warning the inspector let stand is shown as a number, not as a failure.
  const warnings = finish?.warningsOpen ?? 0;
  const errors = (finish?.findingsOpen ?? 0) - warnings;
  const open = status === "done" ? errors : 0;
  return (
    <section ref={ref} className={`crew-result is-${undone ? "undone" : open ? "budget" : status}`} data-testid="crew-result" data-status={status}>
      <h2 className="crew-result-title">{undone ? "Run undone" : open ? `Furnished, with ${plural(open, "issue")} left open` : (RESULT_TITLE[status] ?? "Finished")}</h2>
      <p className="crew-result-summary">{undone ? UNDONE_TEXT : finish?.summary || "The room stays as it is now."}</p>
      {undone ? null : <ProductCards />}
      <div className="crew-stats">
        {finish ? <Stat label={finish.itemsAdded === 1 ? "item added" : "items added"} value={String(finish.itemsAdded)} /> : null}
        <Stat label="run time" value={formatSecs(secs)} />
        {cost > 0 ? <Stat label={example ? "crew cost (example)" : "crew cost"} value={formatUsd(cost)} /> : null}
        {finish?.productSpendUsd ? <Stat label="in products" value={`$${Math.round(finish.productSpendUsd)}`} /> : null}
        {errors > 0 ? <Stat label={errors === 1 ? "open issue" : "open issues"} value={String(errors)} tone="warn" /> : null}
        {warnings > 0 ? <Stat label={warnings === 1 ? "warning left standing" : "warnings left standing"} value={String(warnings)} /> : null}
      </div>
      <RunActions />
    </section>
  );
}

function ErrorCard() {
  const error = useCrew((s) => s.view.error);
  const undone = useCrew((s) => s.undone);
  return (
    <section className="crew-result is-error" data-testid="crew-error" role="alert">
      <h2 className="crew-result-title">The crew stopped</h2>
      <p className="crew-result-summary">{error || "Something went wrong."}</p>
      {undone ? <p className="crew-quiet">{UNDONE_TEXT}</p> : null}
      <RunActions primary />
    </section>
  );
}
