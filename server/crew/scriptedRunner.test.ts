// The scripted runner: an agent played by a function, through the same tool handlers and with the same outcome
// rules as the real runner. No AI, no timers unless asked for.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentHooks, AgentSpec, CrewTool } from "./runner";
import { createScriptedRunner, type AgentScript } from "./scriptedRunner";

function tools(log: string[] = []): CrewTool[] {
  return [
    { name: "get_scene", description: "Look at the room", input: {}, handler: () => '{"items":[]}' },
    {
      name: "apply_actions",
      description: "Apply actions to the room",
      input: { actions: z.array(z.object({ type: z.string(), name: z.string().default("Item") })) },
      handler: async (args) => {
        log.push(JSON.stringify(args));
        return `applied ${(args.actions as unknown[]).length}`;
      },
    },
    {
      name: "check_layout",
      description: "Run the checks",
      input: {},
      handler: () => {
        throw new Error("checks exploded");
      },
    },
  ];
}

function spec(agentId: string, extra: Partial<AgentSpec> = {}): AgentSpec {
  return { agentId, system: "system", prompt: "task", tools: tools(), effort: "low", maxTurns: 12, budgetUsd: 0.6, ...extra };
}

const live = () => new AbortController().signal;
const named =
  (text: string): AgentScript =>
  () => ({ text });

describe("scripted runner: which script plays an agent", () => {
  const r = createScriptedRunner({ "designer-2": named("exact"), designer: named("role"), "*": named("anyone") });

  it("the agent's own id first, then its role, then *", async () => {
    expect(r.kind).toBe("scripted");
    expect((await r.run(spec("designer-2"), {}, live())).text).toBe("exact");
    expect((await r.run(spec("designer-1"), {}, live())).text).toBe("role");
    expect((await r.run(spec("designer-12"), {}, live())).text).toBe("role");
    expect((await r.run(spec("stylist"), {}, live())).text).toBe("anyone");
  });

  it("an agent with no part fails with a clear error instead of throwing", async () => {
    const out = await createScriptedRunner({ lead: named("plan") }).run(spec("inspector"), {}, live());
    expect(out).toMatchObject({ status: "failed", error: 'The script has no part for agent "inspector".', toolCalls: 0 });
  });
});

describe("scripted runner: tools", () => {
  it("call() runs the spec's handler with the checked input, after onToolUse, and returns its text", async () => {
    const order: string[] = [];
    const handled: string[] = [];
    const texts: string[] = [];
    const r = createScriptedRunner({
      designer: async (_spec, _hooks, call) => {
        texts.push(await call("get_scene"));
        texts.push(await call("apply_actions", { actions: [{ type: "addShape", name: "Bed" }, { type: "addShape" }] }));
        return { text: "Placed the bed." };
      },
    });
    const hooks: AgentHooks = { onToolUse: (name, input) => order.push(`${name} ${JSON.stringify(input)} (handled so far: ${handled.length})`) };
    const out = await r.run(spec("designer-1", { tools: tools(handled) }), hooks, live());

    expect(texts).toEqual(['{"items":[]}', "applied 2"]);
    // The schema's default was filled in, as the SDK would before the handler sees the input.
    expect(handled).toEqual(['{"actions":[{"type":"addShape","name":"Bed"},{"type":"addShape","name":"Item"}]}']);
    expect(order).toEqual([
      "get_scene {} (handled so far: 0)",
      'apply_actions {"actions":[{"type":"addShape","name":"Bed"},{"type":"addShape","name":"Item"}]} (handled so far: 0)',
    ]);
    expect(out).toEqual({ status: "done", text: "Placed the bed.", costUsd: 0.02, secs: 5, turns: 3, toolCalls: 2 });
  });

  it("a throwing handler comes back as the same error text the real runner gives the model", async () => {
    let text = "";
    const r = createScriptedRunner({
      "*": async (_spec, _hooks, call) => {
        text = await call("check_layout");
        return {};
      },
    });
    const out = await r.run(spec("stylist"), {}, live());
    expect(text).toBe("The check_layout tool failed: checks exploded");
    expect(out).toMatchObject({ status: "done", toolCalls: 1 });
  });

  it("an input that does not fit the tool's schema never reaches the handler", async () => {
    const handled: string[] = [];
    const used: string[] = [];
    let text = "";
    const r = createScriptedRunner({
      "*": async (_spec, _hooks, call) => {
        text = await call("apply_actions", { actions: "all of them" });
        return {};
      },
    });
    const out = await r.run(spec("stylist", { tools: tools(handled) }), { onToolUse: (name) => used.push(name) }, live());
    expect(text).toMatch(/^Invalid input for the apply_actions tool: actions: /);
    expect(handled).toEqual([]);
    expect(used).toEqual([]);
    expect(out).toMatchObject({ status: "done", toolCalls: 0 });
  });

  it("an agent that answers with a structured answer can use its tools first, as the lead does with its floor plans", async () => {
    const tried: string[] = [];
    const Plan = z.object({ concept: z.string(), pieces: z.array(z.string()) });
    const tryLayout: CrewTool = {
      name: "try_layout",
      description: "Check a draft floor plan",
      input: { pieces: z.array(z.string()) },
      handler: (args) => {
        tried.push((args.pieces as string[]).join("+"));
        return JSON.stringify({ ok: (args.pieces as string[]).length > 1 });
      },
    };
    const answers: string[] = [];
    const used: string[] = [];
    const r = createScriptedRunner({
      lead: async (_spec, _hooks, call) => {
        answers.push(await call("try_layout", { pieces: ["Bed"] }));
        answers.push(await call("try_layout", { pieces: ["Bed", "Desk"] }));
        return { structured: { concept: "Calm", pieces: ["Bed", "Desk"] } };
      },
    });
    const out = await r.run(spec("lead", { tools: [tryLayout], schema: Plan }), { onToolUse: (name) => used.push(name) }, live());

    expect(tried).toEqual(["Bed", "Bed+Desk"]);
    expect(answers).toEqual(['{"ok":false}', '{"ok":true}']);
    expect(used).toEqual(["try_layout", "try_layout"]);
    expect(out).toEqual({ status: "done", text: "", structured: { concept: "Calm", pieces: ["Bed", "Desk"] }, costUsd: 0.02, secs: 5, turns: 3, toolCalls: 2 });
  });

  it("calling a tool the agent does not have fails the agent and names the tools it has", async () => {
    const r = createScriptedRunner({ "*": async (_spec, _hooks, call) => ({ text: await call("place_product", { index: 0 }) }) });
    const out = await r.run(spec("shopper"), {}, live());
    expect(out.status).toBe("failed");
    expect(out.error).toBe('The script for shopper failed: shopper has no tool named "place_product" (it has: get_scene, apply_actions, check_layout)');
  });

  it("a script that throws fails its agent, never the caller", async () => {
    const r = createScriptedRunner({
      "*": () => {
        throw new Error("the model lost the plot");
      },
    });
    const out = await r.run(spec("stylist"), {}, live());
    expect(out).toMatchObject({ status: "failed", error: "The script for stylist failed: the model lost the plot" });
  });
});

describe("scripted runner: what it reports", () => {
  it("fixed cost and seconds by default; the script's own numbers and status win", async () => {
    const r = createScriptedRunner(
      {
        lead: () => ({}),
        stylist: () => ({ costUsd: 0.31, secs: 42, turns: 9 }),
        shopper: () => ({ status: "budget", error: "Hit its cost ceiling." }),
        inspector: () => ({ status: "max_turns" }),
      },
      { costUsd: 0.1, secs: 3 },
    );
    expect(await r.run(spec("lead"), {}, live())).toEqual({ status: "done", text: "", costUsd: 0.1, secs: 3, turns: 1, toolCalls: 0 });
    expect(await r.run(spec("stylist"), {}, live())).toEqual({ status: "done", text: "", costUsd: 0.31, secs: 42, turns: 9, toolCalls: 0 });
    expect(await r.run(spec("shopper"), {}, live())).toMatchObject({ status: "budget", error: "Hit its cost ceiling.", costUsd: 0.1 });
    expect(await r.run(spec("inspector"), {}, live())).toMatchObject({ status: "max_turns" });
  });

  it("says the closing sentence through onText once, after the lines the script said itself", async () => {
    const said: string[] = [];
    const hooks: AgentHooks = { onText: (t) => said.push(t) };
    const r = createScriptedRunner({
      designer: (_spec, h) => {
        h.onText?.("  Bed on the north wall.  ");
        h.onText?.("   ");
        return { text: "Sleep zone is done." };
      },
      stylist: (_spec, h) => {
        h.onText?.("Room is dressed.");
        return { text: "Room is dressed." };
      },
      lead: () => ({ structured: { concept: "Warm" } }),
    });
    await r.run(spec("designer-1"), hooks, live());
    expect(said).toEqual(["Bed on the north wall.", "Sleep zone is done."]);
    said.length = 0;
    await r.run(spec("stylist"), hooks, live());
    expect(said).toEqual(["Room is dressed."]);
    said.length = 0;
    await r.run(spec("lead"), hooks, live());
    expect(said).toEqual([]);
  });

  it("checks a structured answer against the spec's schema, like the real runner", async () => {
    const Plan = z.object({ concept: z.string(), zones: z.array(z.string()).default([]) });
    const r = createScriptedRunner({
      lead: () => ({ structured: { concept: "Warm and calm" } }),
      inspector: () => ({ structured: { concept: 7 } }),
    });
    const good = await r.run(spec("lead", { schema: Plan }), {}, live());
    expect(good).toMatchObject({ status: "done", text: "", structured: { concept: "Warm and calm", zones: [] } });

    const bad = await r.run(spec("inspector", { schema: Plan }), {}, live());
    expect(bad.status).toBe("failed");
    expect(bad.structured).toBeUndefined();
    expect(bad.error).toMatch(/^The agent's structured answer does not fit the expected shape: concept: /);
  });

  it("a schema agent that returns no structured answer fails, and a structured answer carries no text", async () => {
    const Plan = z.object({ concept: z.string() });
    const said: string[] = [];
    const r = createScriptedRunner({
      lead: () => ({ text: "Here is the plan in prose." }),
      inspector: () => ({ text: "All good.", structured: { concept: "Warm" } }),
      stylist: () => ({ status: "max_turns", text: "Ran out." }),
    });
    const hooks: AgentHooks = { onText: (t) => said.push(t) };
    expect(await r.run(spec("lead", { schema: Plan }), hooks, live())).toMatchObject({
      status: "failed",
      text: "",
      error: "The agent returned no structured answer.",
    });
    expect(await r.run(spec("inspector", { schema: Plan }), hooks, live())).toMatchObject({ status: "done", text: "", structured: { concept: "Warm" } });
    expect(said).toEqual([]);
    // A status the script chose is left alone: only a "done" needs the answer.
    expect(await r.run(spec("stylist", { schema: Plan }), {}, live())).toMatchObject({ status: "max_turns", text: "Ran out." });
  });
});

describe("scripted runner: pauses", () => {
  it("waits stepMs before each tool call and before finishing, through the injected sleep", async () => {
    const slept: number[] = [];
    const r = createScriptedRunner(
      {
        "*": async (_spec, _hooks, call) => {
          await call("get_scene");
          await call.wait(700);
          await call.wait(0);
          await call("apply_actions", { actions: [] });
          return { text: "Done." };
        },
      },
      { stepMs: 250, secs: "waited", sleep: async (ms) => void slept.push(ms) },
    );
    const out = await r.run(spec("stylist"), {}, live());
    expect(slept).toEqual([250, 700, 250, 250]);
    expect(out).toMatchObject({ status: "done", secs: 1.45, toolCalls: 2 });
  });

  it("does not sleep at all by default", async () => {
    const slept: number[] = [];
    const r = createScriptedRunner({ "*": async (_spec, _hooks, call) => ({ text: await call("get_scene") }) }, { sleep: async (ms) => void slept.push(ms) });
    await r.run(spec("stylist"), {}, live());
    expect(slept).toEqual([]);
  });

  it("the default sleep is a real timer that a cancel cuts short", async () => {
    const ac = new AbortController();
    const r = createScriptedRunner({ "*": async (_spec, _hooks, call) => (await call.wait(60_000), { text: "never" }) });
    const started = Date.now();
    const running = r.run(spec("stylist"), {}, ac.signal);
    setTimeout(() => ac.abort(), 10);
    const out = await running;
    expect(out.status).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("scripted runner: cancel", () => {
  it("an already cancelled run does not start its script", async () => {
    let started = false;
    const ac = new AbortController();
    ac.abort();
    const r = createScriptedRunner({ "*": () => ((started = true), {}) });
    const out = await r.run(spec("stylist"), {}, ac.signal);
    expect(out).toMatchObject({ status: "cancelled", toolCalls: 0 });
    expect(started).toBe(false);
  });

  it("a cancel between steps stops the script before its next tool call", async () => {
    const ac = new AbortController();
    const handled: string[] = [];
    const r = createScriptedRunner({
      "*": async (_spec, _hooks, call) => {
        await call("apply_actions", { actions: [{ type: "addShape" }] });
        ac.abort();
        await call("apply_actions", { actions: [{ type: "remove" }] });
        return { text: "never" };
      },
    });
    const said: string[] = [];
    const out = await r.run(spec("stylist", { tools: tools(handled) }), { onText: (t) => said.push(t) }, ac.signal);
    expect(out).toMatchObject({ status: "cancelled", text: "", toolCalls: 1 });
    expect(handled).toHaveLength(1);
    expect(said).toEqual([]);
  });

  it("a script stuck on something that never comes still ends as cancelled", async () => {
    const ac = new AbortController();
    const r = createScriptedRunner({ "*": () => new Promise(() => {}) });
    const running = r.run(spec("stylist"), {}, ac.signal);
    ac.abort();
    expect((await running).status).toBe("cancelled");
  });

  it("a script that ignores the cancel and returns anyway is still cancelled", async () => {
    const ac = new AbortController();
    const r = createScriptedRunner({ "*": () => (ac.abort(), { text: "done regardless" }) });
    expect(await r.run(spec("stylist"), {}, ac.signal)).toMatchObject({ status: "cancelled", text: "" });
  });
});
