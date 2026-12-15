// The subscription runner, exercised offline with a fake Agent SDK: a query() that replays scripted messages and
// can call the tools the runner registered, the way the real tool loop does. No real SDK call is ever made
// (server/test-setup.ts also stubs the SDK module for every test file).
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { AUTH_MESSAGE, SUBSCRIPTION_MODEL, agentEnv } from "../subscription";
import { createSubscriptionRunner, type AgentHooks, type AgentSpec, type CrewSdk, type CrewTool, type ToolReply } from "./runner";

// ---------- fakes ----------

interface FakeTool {
  name: string;
  description: string;
  input: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<ToolReply>;
}

interface FakeServer {
  name: string;
  alwaysLoad?: boolean;
  tools: FakeTool[];
}

interface Turn {
  options: Options;
  /** Call a registered tool by the name the model uses (mcp__crew__<name>), as the SDK's tool loop would. */
  callTool: (mcpName: string, args: Record<string, unknown>) => Promise<ToolReply>;
}

type Script = SDKMessage[] | ((turn: Turn) => AsyncGenerator<SDKMessage>);

interface Call {
  options: Options;
  prompt: SDKUserMessage[];
}

function fakeSdk(scripts: Script[]): { sdk: CrewSdk; calls: Call[]; servers: FakeServer[] } {
  const queue = [...scripts];
  const calls: Call[] = [];
  const servers: FakeServer[] = [];
  const sdk: CrewSdk = {
    tool: (name, description, input, handler) => ({ name, description, input, handler }) satisfies FakeTool,
    createSdkMcpServer: (options) => {
      const server = { ...options, tools: options.tools as FakeTool[] };
      servers.push(server);
      return server;
    },
    query: (params) => {
      const script = queue.shift();
      if (!script) throw new Error("unexpected extra query() call");
      const options = params.options ?? {};
      const call: Call = { options, prompt: [] };
      calls.push(call);
      const callTool: Turn["callTool"] = async (mcpName, args) => {
        // dontAsk: a tool that is not on the allow list is refused, never run.
        if (!options.allowedTools?.includes(mcpName)) throw new Error(`${mcpName} is not allowed`);
        const [, serverName, toolName] = /^mcp__(.+?)__(.+)$/.exec(mcpName) ?? [];
        const server = (options.mcpServers as Record<string, FakeServer> | undefined)?.[serverName];
        const found = server?.tools.find((t) => t.name === toolName);
        if (!found) throw new Error(`no tool ${mcpName}`);
        return found.handler(args);
      };
      return (async function* () {
        if (typeof params.prompt !== "string") for await (const m of params.prompt) call.prompt.push(m);
        if (typeof script === "function") yield* script({ options, callTool });
        else yield* script;
      })();
    },
  };
  return { sdk, calls, servers };
}

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

const success = (extra: Record<string, unknown> = {}) =>
  msg({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0.1234, num_turns: 2, session_id: "s", ...extra });
const errorResult = (subtype: string, errors: string[] = [], extra: Record<string, unknown> = {}) =>
  msg({ type: "result", subtype, is_error: true, errors, total_cost_usd: 0.5, num_turns: 7, session_id: "s", ...extra });
const assistant = (content: unknown[]) => msg({ type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: null, session_id: "s" });
const say = (text: string) => assistant([{ type: "text", text }]);

const CWD = path.join(os.tmpdir(), "room-planner-agent-test");
const ENV = {
  PATH: "/usr/bin",
  HOME: "/home/me",
  ANTHROPIC_API_KEY: "sk-must-not-leak",
  ANTHROPIC_BASE_URL: "https://elsewhere.example",
  ANTHROPIC_AUTH_TOKEN: "must-not-leak",
  CLAUDE_CODE_OAUTH_TOKEN: "must-not-leak",
  CLAUDECODE: "1",
};

function runner(sdk: CrewSdk, clock?: () => number) {
  const lines: string[] = [];
  const r = createSubscriptionRunner({ sdk, cwd: CWD, env: ENV, log: (l) => lines.push(l), now: clock });
  return { r, lines };
}

function echoTool(seen: unknown[] = []): CrewTool {
  return {
    name: "apply_actions",
    description: "Apply actions to the room",
    input: { actions: z.array(z.object({ type: z.string() })) },
    handler: (args) => {
      seen.push(args);
      return `applied ${(args.actions as unknown[]).length}`;
    },
  };
}

function spec(extra: Partial<AgentSpec> = {}): AgentSpec {
  return {
    agentId: "designer-1",
    system: "You are a designer on a crew.",
    prompt: "Furnish the sleep zone.",
    tools: [echoTool()],
    effort: "low",
    maxTurns: 12,
    budgetUsd: 0.6,
    ...extra,
  };
}

const live = () => new AbortController().signal;

// ---------- options ----------

describe("subscription runner: what reaches query()", () => {
  it("sends every cost-safety option, only the crew's tools and the agent's own limits", async () => {
    const getScene: CrewTool = { name: "get_scene", description: "Look at the room", input: {}, handler: () => "{}" };
    const { sdk, calls, servers } = fakeSdk([[success({ result: "Done." })]]);
    const { r } = runner(sdk);
    expect(r.kind).toBe("subscription");
    const out = await r.run(spec({ tools: [getScene, echoTool()] }), {}, live());
    expect(out.status).toBe("done");

    expect(calls).toHaveLength(1);
    const o = calls[0].options;
    expect(o.model).toBe(SUBSCRIPTION_MODEL);
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.persistSession).toBe(false);
    expect(o.verbatimPrompts).toBe(true);
    expect(o.cwd).toBe(CWD);
    expect(o.systemPrompt).toBe("You are a designer on a crew."); // custom prompt, not the Claude Code preset
    expect(o.maxBudgetUsd).toBe(0.6);
    expect(o.maxTurns).toBe(12);
    expect(o.effort).toBe("low");
    expect(o.abortController).toBeInstanceOf(AbortController);
    expect(typeof o.stderr).toBe("function");
    expect(o.outputFormat).toBeUndefined();

    // Environment: exactly what agentEnv allows. Nothing that could route, label or authenticate the call differently.
    expect(o.env).toEqual(agentEnv(ENV));
    const keys = Object.keys(o.env!);
    expect(keys.filter((k) => /^ANTHROPIC_/i.test(k))).toEqual([]);
    expect(keys.filter((k) => /^CLAUDE/i.test(k)).sort()).toEqual(["CLAUDE_AGENT_SDK_CLIENT_APP", "CLAUDE_CODE_ENTRYPOINT"]);
    expect(JSON.stringify(o.env)).not.toContain("must-not-leak");
    expect(o.env!.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(o.env!.PATH).toBe("/usr/bin");

    // Tools: no built-ins; the only MCP server is the in-process crew server; only its tools are allowed.
    expect(o.tools).toEqual([]);
    expect(o.allowedTools).toEqual(["mcp__crew__get_scene", "mcp__crew__apply_actions"]);
    expect(Object.keys(o.mcpServers!)).toEqual(["crew"]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(servers).toHaveLength(1);
    expect(o.mcpServers!.crew).toBe(servers[0]);
    expect(servers[0].name).toBe("crew");
    expect(servers[0].alwaysLoad).toBe(true);
    expect(servers[0].tools.map((t) => t.name)).toEqual(["get_scene", "apply_actions"]);
    expect(servers[0].tools[1].description).toBe("Apply actions to the room");
    expect(Object.keys(servers[0].tools[1].input)).toEqual(["actions"]);

    // Streaming input: one user turn with the prompt, as is.
    expect(calls[0].prompt).toHaveLength(1);
    expect(calls[0].prompt[0].message).toEqual({ role: "user", content: "Furnish the sleep zone." });
  });

  it("an agent with no tools gets no MCP server at all, and its schema as the output format", async () => {
    const Plan = z.object({ concept: z.string(), kind: z.discriminatedUnion("type", [z.object({ type: z.literal("a") }), z.object({ type: z.literal("b") })]) });
    const { sdk, calls, servers } = fakeSdk([[success({ structured_output: { concept: "Warm", kind: { type: "a" } } })]]);
    const out = await runner(sdk).r.run(spec({ agentId: "lead", tools: [], schema: Plan, effort: "medium", maxTurns: 2, budgetUsd: 0.5 }), {}, live());
    expect(out.status).toBe("done");

    const o = calls[0].options;
    expect(servers).toEqual([]);
    expect(o.mcpServers).toEqual({});
    expect(o.tools).toEqual([]);
    expect(o.allowedTools).toEqual([]);
    expect(o.permissionMode).toBeUndefined();
    expect(o.maxBudgetUsd).toBe(0.5);
    expect(o.maxTurns).toBe(2);
    expect(o.effort).toBe("medium");
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.persistSession).toBe(false);
    expect(o.outputFormat?.type).toBe("json_schema");
    const schema = JSON.stringify((o.outputFormat as { schema: unknown }).schema);
    expect(schema).toContain('"concept"');
    expect(schema).not.toContain("oneOf"); // structured outputs take anyOf
  });

  it("an agent with tools and a schema (the inspector) may also hand in its structured answer under dontAsk", async () => {
    const Verdict = z.object({ verdict: z.string() });
    const runChecks: CrewTool = { name: "run_checks", description: "Run the checks", input: {}, handler: () => "{}" };
    const { sdk, calls } = fakeSdk([[success({ structured_output: { verdict: "pass" } })]]);
    const out = await runner(sdk).r.run(spec({ agentId: "inspector", tools: [runChecks], schema: Verdict, maxTurns: 5, budgetUsd: 0.4 }), {}, live());
    expect(out.status).toBe("done");
    expect(out.structured).toEqual({ verdict: "pass" });

    const o = calls[0].options;
    expect(o.permissionMode).toBe("dontAsk");
    // Its own tool, plus the SDK's answer tool and nothing else: still no built-in tool is allowed.
    expect(o.allowedTools).toEqual(["mcp__crew__run_checks", "StructuredOutput"]);
    expect(o.tools).toEqual([]);
    expect(Object.keys(o.mcpServers!)).toEqual(["crew"]);
    expect(o.outputFormat?.type).toBe("json_schema");
  });

  it.each([
    ["no budget", { budgetUsd: 0 }],
    ["a negative budget", { budgetUsd: -1 }],
    ["a NaN budget", { budgetUsd: Number.NaN }],
    ["no turn limit", { maxTurns: 0 }],
    ["a fractional turn limit", { maxTurns: 1.5 }],
  ])("never starts a call with %s", async (_name, bad) => {
    const { sdk, calls } = fakeSdk([[success()]]);
    const out = await runner(sdk).r.run(spec(bad), {}, live());
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/no valid budget or turn limit/);
    expect(calls).toHaveLength(0);
  });
});

// ---------- tools and hooks ----------

describe("subscription runner: tools and hooks", () => {
  it("runs a tool call through the spec's handler and tells onToolUse first", async () => {
    const order: string[] = [];
    const tool: CrewTool = {
      ...echoTool(),
      handler: async (args) => {
        order.push(`handler ${(args.actions as unknown[]).length}`);
        return "applied 2";
      },
    };
    const replies: ToolReply[] = [];
    const { sdk } = fakeSdk([
      async function* ({ callTool }) {
        yield say("Placing the bed.");
        replies.push(await callTool("mcp__crew__apply_actions", { actions: [{ type: "addShape" }, { type: "move" }] }));
        yield say("Done.");
        yield success({ result: "Done.", num_turns: 3 });
      },
    ]);
    const hooks: AgentHooks = { onToolUse: (name, input) => order.push(`hook ${name} ${JSON.stringify(input)}`) };
    const out = await runner(sdk).r.run(spec({ tools: [tool] }), hooks, live());

    expect(order).toEqual(['hook apply_actions {"actions":[{"type":"addShape"},{"type":"move"}]}', "handler 2"]);
    expect(replies).toEqual([{ content: [{ type: "text", text: "applied 2" }] }]);
    expect(out).toMatchObject({ status: "done", text: "Done.", toolCalls: 1, turns: 3 });
  });

  it("a throwing handler comes back to the model as error text and the run goes on", async () => {
    const broken: CrewTool = {
      name: "check_layout",
      description: "Run the checks",
      input: {},
      handler: () => {
        throw new Error("workspace exploded\n  at somewhere");
      },
    };
    const replies: ToolReply[] = [];
    const { sdk } = fakeSdk([
      async function* ({ callTool }) {
        replies.push(await callTool("mcp__crew__check_layout", {}));
        replies.push(await callTool("mcp__crew__apply_actions", { actions: [] }));
        yield success({ result: "Finished anyway." });
      },
    ]);
    const out = await runner(sdk).r.run(spec({ tools: [broken, echoTool()] }), {}, live());

    expect(replies[0]).toEqual({ content: [{ type: "text", text: "The check_layout tool failed: workspace exploded at somewhere" }], isError: true });
    expect(replies[1]).toEqual({ content: [{ type: "text", text: "applied 0" }] });
    expect(out).toMatchObject({ status: "done", text: "Finished anyway.", toolCalls: 2 });
    expect(out.error).toBeUndefined();
  });

  it("sends each assistant text block to onText, trimmed, in order, and skips empty ones and tool calls", async () => {
    const said: string[] = [];
    const { sdk } = fakeSdk([
      [
        assistant([{ type: "text", text: "  Looking at the room.\n" }, { type: "tool_use", id: "t1", name: "mcp__crew__get_scene", input: {} }]),
        assistant([{ type: "text", text: "   " }]),
        assistant([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Bed goes on the north wall." }, { type: "text", text: "Done." }]),
        success({ result: "Done.", num_turns: 3 }),
      ],
    ]);
    const out = await runner(sdk).r.run(spec(), { onText: (t) => said.push(t) }, live());
    expect(said).toEqual(["Looking at the room.", "Bed goes on the north wall.", "Done."]);
    expect(out.text).toBe("Done.");
  });

  it("a hook that throws does not take the agent down", async () => {
    const { sdk } = fakeSdk([
      async function* ({ callTool }) {
        yield say("Hello.");
        await callTool("mcp__crew__apply_actions", { actions: [] });
        yield success({ result: "Done." });
      },
    ]);
    const { r, lines } = runner(sdk);
    const boom = () => {
      throw new Error("listener bug");
    };
    const out = await r.run(spec(), { onText: boom, onToolUse: boom }, live());
    expect(out).toMatchObject({ status: "done", text: "Done.", toolCalls: 1 });
    expect(lines.filter((l) => l.includes("hook failed: listener bug"))).toHaveLength(2);
  });
});

// ---------- outcomes ----------

describe("subscription runner: outcome mapping", () => {
  it("success: final text, the SDK's cost and turns, seconds from the clock, one log line", async () => {
    let t = 1_000;
    const { sdk } = fakeSdk([
      async function* () {
        t += 9_500;
        yield say("All set.");
        yield success({ result: " All set. ", total_cost_usd: 0.2468, num_turns: 4 });
      },
    ]);
    const { r, lines } = runner(sdk, () => t);
    const out = await r.run(spec(), {}, live());
    expect(out).toEqual({ status: "done", text: "All set.", costUsd: 0.2468, secs: 9.5, turns: 4, toolCalls: 0 });
    expect(lines).toEqual(["[crew] designer-1: 9.5s, $0.2468, success, 4 turn(s), 0 tool call(s)"]);
  });

  it("error_max_turns → max_turns, with what was spent and the last thing it said", async () => {
    const { sdk } = fakeSdk([[say("Still moving the desk."), errorResult("error_max_turns", [], { num_turns: 12, total_cost_usd: 0.41 })]]);
    const out = await runner(sdk).r.run(spec(), {}, live());
    expect(out).toMatchObject({ status: "max_turns", text: "Still moving the desk.", costUsd: 0.41, turns: 12 });
    expect(out.error).toBe("Ran out of steps (12) before finishing.");
  });

  it("error_max_budget_usd → budget", async () => {
    const { sdk } = fakeSdk([[errorResult("error_max_budget_usd", [], { total_cost_usd: 0.61 })]]);
    const out = await runner(sdk).r.run(spec(), {}, live());
    expect(out).toMatchObject({ status: "budget", text: "", costUsd: 0.61, turns: 7 });
    expect(out.error).toBe("Hit its cost ceiling ($0.6) before finishing.");
  });

  it.each([
    ["error_during_execution", [errorResult("error_during_execution", ["tool loop broke"])], /failed in the Claude Agent SDK: tool loop broke/],
    ["error_max_structured_output_retries", [errorResult("error_max_structured_output_retries")], /could not produce a valid structured answer/],
    ["a success flagged is_error", [success({ is_error: true, result: "API Error: 500 upstream" })], /failed in the Claude Agent SDK: API Error: 500 upstream/],
    ["no result message", [say("Hello.")], /ended without an answer/],
  ])("%s → failed", async (_name, script, error) => {
    const { sdk } = fakeSdk([script]);
    const out = await runner(sdk).r.run(spec(), {}, live());
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(error);
  });

  it("a login problem is reported in the provider's own words", async () => {
    const { sdk } = fakeSdk([[success({ is_error: true, result: "Not logged in · Please run /login" })]]);
    const out = await runner(sdk).r.run(spec(), {}, live());
    expect(out).toMatchObject({ status: "failed", error: AUTH_MESSAGE, account: true });
  });

  it("an SDK error thrown mid-stream → failed, never a rejection", async () => {
    const { sdk } = fakeSdk([
      async function* ({ callTool }) {
        yield say("Starting.");
        await callTool("mcp__crew__apply_actions", { actions: [] });
        throw new Error("Claude Code process exited with code 1");
      },
    ]);
    const { r, lines } = runner(sdk);
    const out = await r.run(spec(), {}, live());
    expect(out).toMatchObject({ status: "failed", text: "Starting.", costUsd: 0, turns: 1, toolCalls: 1 });
    expect(out.error).toBe("The agent failed in the Claude Agent SDK: Claude Code process exited with code 1");
    expect(lines[0]).toContain("threw");
  });

  it("query() throwing before it streams anything → failed", async () => {
    const sdk: CrewSdk = {
      ...fakeSdk([]).sdk,
      query: () => {
        throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
      },
    };
    const out = await runner(sdk).r.run(spec(), {}, live());
    expect(out).toMatchObject({ status: "failed", error: "Could not start Claude Code for the Agent SDK. Run npm install." });
  });

  it("with no SDK injected, the test guard's stub makes the run fail instead of calling Claude", async () => {
    const lines: string[] = [];
    const r = createSubscriptionRunner({ cwd: CWD, env: ENV, log: (l) => lines.push(l) });
    const withTools = await r.run(spec(), {}, live());
    expect(withTools.status).toBe("failed");
    expect(withTools.costUsd).toBe(0);
    const noTools = await r.run(spec({ tools: [] }), {}, live());
    expect(noTools.status).toBe("failed");
    expect(`${withTools.error} ${noTools.error}`).toMatch(/blocked in tests|mock/i);
  });
});

// ---------- cancel ----------

describe("subscription runner: cancel", () => {
  it("an already cancelled run never reaches query()", async () => {
    const { sdk, calls } = fakeSdk([[success()]]);
    const ac = new AbortController();
    ac.abort();
    const out = await runner(sdk).r.run(spec(), {}, ac.signal);
    expect(out).toMatchObject({ status: "cancelled", costUsd: 0, toolCalls: 0 });
    expect(calls).toHaveLength(0);
  });

  it("a cancel mid-run aborts the SDK call and ends the lane at once, even if the SDK never returns", async () => {
    const ac = new AbortController();
    let sdkAbort: AbortSignal | undefined;
    const { sdk } = fakeSdk([
      async function* ({ options }) {
        sdkAbort = options.abortController!.signal;
        yield say("Working on it.");
        ac.abort();
        await new Promise(() => {}); // a child process that is slow to die
        yield success();
      },
    ]);
    const out = await runner(sdk).r.run(spec(), {}, ac.signal);
    expect(out).toMatchObject({ status: "cancelled", text: "Working on it.", costUsd: 0, turns: 1 });
    expect(out.error).toBeUndefined();
    expect(sdkAbort?.aborted).toBe(true);
  });

  it("a cancel that makes the SDK throw is a cancel, not a failure", async () => {
    const ac = new AbortController();
    const { sdk } = fakeSdk([
      async function* () {
        yield say("Working on it.");
        ac.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
    ]);
    const out = await runner(sdk).r.run(spec(), {}, ac.signal);
    expect(out.status).toBe("cancelled");
  });

  it("a tool call that arrives after the cancel does not run its handler", async () => {
    const ac = new AbortController();
    const seen: unknown[] = [];
    const used: string[] = [];
    let late: ToolReply | undefined;
    let lateDone = () => {};
    const lateCall = new Promise<void>((resolve) => (lateDone = resolve));
    const { sdk } = fakeSdk([
      async function* ({ callTool }) {
        await callTool("mcp__crew__apply_actions", { actions: [{ type: "addShape" }] });
        ac.abort();
        late = await callTool("mcp__crew__apply_actions", { actions: [{ type: "remove" }] });
        lateDone();
        yield success();
      },
    ]);
    const out = await runner(sdk).r.run(spec({ tools: [echoTool(seen)] }), { onToolUse: (name) => used.push(name) }, ac.signal);
    await lateCall;
    expect(out).toMatchObject({ status: "cancelled", toolCalls: 1 });
    expect(seen).toEqual([{ actions: [{ type: "addShape" }] }]);
    expect(used).toEqual(["apply_actions"]);
    expect(late).toEqual({ content: [{ type: "text", text: "The run was cancelled." }], isError: true });
  });
});

// ---------- structured output ----------

describe("subscription runner: structured output", () => {
  const Verdict = z.object({ verdict: z.enum(["pass", "fix"]), notes: z.string().default("") });

  it("returns the validated answer (defaults applied) and no text", async () => {
    const { sdk } = fakeSdk([[say("Checked."), success({ result: "ignored", structured_output: { verdict: "pass" } })]]);
    const out = await runner(sdk).r.run(spec({ agentId: "inspector", schema: Verdict }), {}, live());
    expect(out).toMatchObject({ status: "done", text: "", structured: { verdict: "pass", notes: "" } });
    expect(out.error).toBeUndefined();
  });

  it("falls back to JSON in the result text", async () => {
    const { sdk } = fakeSdk([[success({ result: '{"verdict":"fix","notes":"chair blocks the door"}' })]]);
    const out = await runner(sdk).r.run(spec({ schema: Verdict }), {}, live());
    expect(out).toMatchObject({ status: "done", structured: { verdict: "fix", notes: "chair blocks the door" } });
  });

  it("an answer that does not fit the schema → failed, with the field and the reason", async () => {
    const { sdk } = fakeSdk([[success({ structured_output: { verdict: "maybe" }, total_cost_usd: 0.3 })]]);
    const out = await runner(sdk).r.run(spec({ schema: Verdict }), {}, live());
    expect(out.status).toBe("failed");
    expect(out.structured).toBeUndefined();
    expect(out.costUsd).toBe(0.3); // the call was still paid for
    expect(out.error).toMatch(/^The agent's structured answer does not fit the expected shape: verdict: /);
  });

  it("no structured answer at all → failed", async () => {
    const { sdk } = fakeSdk([[success({ result: "Here is my verdict: pass" })]]);
    const out = await runner(sdk).r.run(spec({ schema: Verdict }), {}, live());
    expect(out).toMatchObject({ status: "failed", error: "The agent returned no structured answer." });
  });
});
