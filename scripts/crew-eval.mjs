// Design crew evals: runs a fixed set of briefs through a LIVE crew, one after another, and scores each run from
// its own event stream. Every run is a real crew on the signed-in Claude subscription, so this spends usage
// (about $1 a run, more with --shop).
//
//   node scripts/crew-eval.mjs                       all scenarios against http://localhost:8787
//   node scripts/crew-eval.mjs --api http://localhost:8797 --only studio --shop
//   node scripts/crew-eval.mjs --from-trace crew-traces/run-abc.json     the brief and start room of a saved run, again
//
// The API must be running with the subscription provider (`npm run dev`). Results go to crew-traces/ (git-ignored):
// one trace per run plus eval-<time>.json, and a table is printed. A run "passes" when it ended done with no
// open finding.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? null : (args[i + 1] ?? "");
};
const API = (flag("--api") ?? "http://localhost:8787").replace(/\/$/, "");
const only = flag("--only");
const shop = args.includes("--shop");
const fromTrace = flag("--from-trace");

const WALLS = { wallColor: "#ebe6dd", floorColor: "#b89874" };
const item = (id, name, x, z, w, d, h, color) => ({ id, name, position: { x, y: 0, z }, rotationY: 0, dims: { w, h, d }, color, mount: "floor", origin: "existing" });

/** Rooms are in meters, centered on the origin: x runs west to east, z north to south. */
const SCENARIOS = [
  {
    id: "bedroom",
    brief: "A calm bedroom with a small work corner",
    scene: {
      room: { name: "Bedroom", width: 4.2, depth: 3.6, height: 2.5, ...WALLS, openings: [
        { id: "door_1", kind: "door", wall: "south", offset: 3.3, width: 0.82, height: 2.03, sill: 0 },
        { id: "win_1", kind: "window", wall: "east", offset: 1, width: 1.2, height: 1.2, sill: 0.9 },
      ] },
      items: [item("item_readingchair", "Reading chair", -0.4, 0.7, 0.75, 0.75, 0.85, "#9a6b4f")],
    },
  },
  {
    id: "office",
    brief: "Home office that doubles as a guest room, warm, under $800",
    budgetUsd: 800,
    scene: {
      room: { name: "Spare room", width: 3.66, depth: 3.35, height: 2.44, ...WALLS, openings: [
        { id: "door_1", kind: "door", wall: "west", offset: 2.6, width: 0.82, height: 2.03, sill: 0 },
        { id: "win_1", kind: "window", wall: "north", offset: 1.83, width: 1.2, height: 1.2, sill: 0.9 },
      ] },
      items: [],
    },
  },
  {
    // Cramped on purpose, with two kept pieces in the way: this one exercises rollbacks, notes and fix rounds.
    id: "studio",
    brief: "Tiny studio for one: a bed, a desk to work at and a dining spot for two. Cozy, lots of plants.",
    scene: {
      room: { name: "Studio", width: 3.4, depth: 3.0, height: 2.5, ...WALLS, openings: [
        { id: "door_1", kind: "door", wall: "west", offset: 2.3, width: 0.82, height: 2.03, sill: 0 },
        { id: "win_1", kind: "window", wall: "north", offset: 1.7, width: 1.4, height: 1.2, sill: 0.9 },
      ] },
      items: [item("item_wardrobe", "Wardrobe", 1.2, -1.2, 1.0, 0.6, 1.9, "#8a6a4a"), item("item_armchair", "Armchair", 0, 0.2, 0.8, 0.8, 0.85, "#7b8a6f")],
    },
  },
];

async function runOne(sc) {
  const brief = { text: sc.brief, shop: sc.shop ?? shop, keepExisting: sc.keepExisting ?? true, ...(sc.budgetUsd ? { budgetUsd: sc.budgetUsd } : {}), ...(sc.style ? { style: sc.style } : {}) };
  const started = await fetch(`${API}/api/crew/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brief, scene: sc.scene, units: "metric" }) });
  const body = await started.json().catch(() => ({}));
  if (!started.ok || body.mode !== "live") throw new Error(`could not start a live run (${started.status}): ${JSON.stringify(body).slice(0, 200)}`);

  const score = { id: sc.id, runId: body.runId, status: "?", secs: 0, costUsd: 0, agents: 0, items: 0, conflicts: 0, notes: 0, fixRounds: 0, checks: 0, firstCheckFindings: null, openFindings: 0, product: "" };
  const res = await fetch(`${API}/api/crew/runs/${body.runId}/events?after=0`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let finished = false;
  while (!finished) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (let i; (i = buf.indexOf("\n\n")) >= 0; ) {
      const data = buf.slice(0, i).split("\n").find((l) => l.startsWith("data:"));
      buf = buf.slice(i + 2);
      if (!data) continue;
      const e = JSON.parse(data.slice(5));
      if (e.type === "agent.started") score.agents = Math.max(score.agents, 0) + (/^(Fix|Inspect again|Rework|Revise|Answer)/.test(e.agent.task) ? 0 : 1);
      else if (e.type === "conflict") score.conflicts++;
      else if (e.type === "agent.note") score.notes++;
      else if (e.type === "phase" && e.phase === "fix") score.fixRounds = Math.max(score.fixRounds, e.round ?? 1);
      else if (e.type === "check") {
        score.checks++;
        score.firstCheckFindings ??= e.findings.length;
      } else if (e.type === "scene") {
        const p = e.scene.items.find((it) => it.product && !sc.scene.items.some((s) => s.id === it.id));
        if (p) score.product = `${p.product.name.slice(0, 40)}${p.product.price != null ? ` ($${p.product.price})` : ""}`;
      } else if (e.type === "run.finished") {
        Object.assign(score, { status: e.status, secs: e.secs, costUsd: e.costUsd, items: e.itemsAdded, openFindings: e.findingsOpen });
        finished = true;
      }
      const t = (e.t / 1000).toFixed(0).padStart(4);
      if (e.type === "phase") console.log(`  ${t}s  ${e.phase}${e.round ? ` ${e.round}` : ""}`);
      else if (e.type === "conflict") console.log(`  ${t}s  conflict (${e.agentId}): ${e.message.slice(0, 110)}`);
      else if (e.type === "agent.note") console.log(`  ${t}s  note ${e.agentId} -> ${e.toAgentId}: ${e.text.replace(/\s+/g, " ").slice(0, 100)}`);
      else if (e.type === "check") console.log(`  ${t}s  check ${e.round}: ${e.findings.length ? e.findings.map((f) => f.message).join("; ").slice(0, 200) : "all clear"}`);
    }
  }
  const trace = await fetch(`${API}/api/crew/runs/${body.runId}/trace`);
  if (trace.ok) fs.writeFileSync(path.join(out, `eval-${sc.id}-${body.runId}.json`), await trace.text());
  return score;
}

const out = path.join(root, "crew-traces");
fs.mkdirSync(out, { recursive: true });
if (fromTrace) {
  const t = JSON.parse(fs.readFileSync(path.resolve(fromTrace), "utf8"));
  SCENARIOS.length = 0;
  SCENARIOS.push({ id: "rerun", brief: t.brief.text, shop: t.brief.shop === true, keepExisting: t.brief.keepExisting !== false, ...(t.brief.budgetUsd ? { budgetUsd: t.brief.budgetUsd } : {}), ...(t.brief.style ? { style: t.brief.style } : {}), scene: t.start });
}
const chosen = SCENARIOS.filter((s) => !only || s.id === only);
if (!chosen.length) {
  console.error(`No scenario "${only}". There are: ${SCENARIOS.map((s) => s.id).join(", ")}`);
  process.exit(1);
}
const scores = [];
for (const sc of chosen) {
  console.log(`\n${sc.id}: ${sc.brief}`);
  try {
    scores.push(await runOne(sc));
  } catch (err) {
    console.log(`  failed to run: ${err.message}`);
    scores.push({ id: sc.id, status: "error", error: String(err.message) });
  }
}

const pass = (s) => s.status === "done" && s.openFindings === 0;
console.log("\n| scenario | result | time | cost | agents | items | rollbacks | notes | fix rounds | first check | open |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
for (const s of scores) {
  if (s.status === "error") console.log(`| ${s.id} | ERROR: ${s.error} | | | | | | | | | |`);
  else console.log(`| ${s.id} | ${pass(s) ? "pass" : s.status === "done" ? "open issues" : s.status} | ${Math.round(s.secs)} s | $${s.costUsd.toFixed(2)} | ${s.agents} | ${s.items} | ${s.conflicts} | ${s.notes} | ${s.fixRounds} | ${s.firstCheckFindings ?? "-"} | ${s.openFindings} |`);
}
const file = path.join(out, `eval-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
fs.writeFileSync(file, JSON.stringify({ api: API, shop, scores }, null, 2));
console.log(`\n${scores.filter(pass).length} of ${scores.length} passed. Saved ${path.relative(root, file)}`);
process.exit(scores.every(pass) ? 0 : 1);
