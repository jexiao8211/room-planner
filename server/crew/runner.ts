// One agent loop for the design crew, independent of who runs it: the subscription runner (Claude Agent SDK, the
// same cost-safety options as server/subscription.ts) and the scripted runner (scriptedRunner.ts, no AI) both take
// an AgentSpec and give back an AgentOutcome. A runner never throws for an agent's failure: budget, max turns, SDK
// errors and cancels all come back as a status, so one agent failing cannot end the run.
import { mkdirSync } from "node:fs";
import { z } from "zod";
import type { Options, SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEndStatus } from "../../src/shared/crewTypes";
import { zodMessage } from "../schemas";
import {
  ACCOUNT_MESSAGE,
  AUTH_MESSAGE,
  LIMIT_MESSAGE,
  defaultAgentCwd,
  jsonSchemaFor,
  resultError,
  safeAgentOptions,
  thrownError,
  type QueryFn,
} from "../subscription";

/** Name of the in-process MCP server that carries an agent's tools; the model sees them as mcp__crew__<name>. */
export const CREW_SERVER = "crew";
/** The Agent SDK's own tool through which a structured answer (outputFormat) is handed in. */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

export interface CrewTool {
  /** Bare name ("apply_actions"). */
  name: string;
  description: string;
  input: z.ZodRawShape;
  /** Returns the text the model sees. A throw becomes error text for the model, not a crash. */
  handler: (args: Record<string, unknown>) => Promise<string> | string;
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
  /** Assistant text blocks, trimmed, as they arrive. */
  onText?: (text: string) => void;
  /** Bare tool name and its input, just before the handler runs. */
  onToolUse?: (tool: string, input: unknown) => void;
}

export interface AgentOutcome {
  status: AgentEndStatus;
  /** Final text ("" when structured). */
  text: string;
  /** Validated against spec.schema. */
  structured?: unknown;
  costUsd: number;
  secs: number;
  turns: number;
  toolCalls: number;
  error?: string;
  /** The failure is the account's (login, usage limit, hold): every agent of the run would fail the same way. */
  account?: boolean;
}

export interface AgentRunner {
  kind: "subscription" | "scripted";
  run(spec: AgentSpec, hooks: AgentHooks, signal: AbortSignal): Promise<AgentOutcome>;
}

// ---------- shared by both runners ----------

export function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

/** Run a tool's handler. A throw becomes error text the model can read and react to. */
export async function runTool(tool: CrewTool, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  try {
    return { text: String(await tool.handler(args)), isError: false };
  } catch (err) {
    return { text: `The ${tool.name} tool failed: ${errorText(err)}`, isError: true };
  }
}

/** Check an agent's structured answer against its schema. */
export function parseStructured(schema: z.ZodType, value: unknown): { ok: true; data: unknown } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: false, error: "The agent returned no structured answer." };
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, error: `The agent's structured answer does not fit the expected shape: ${zodMessage(parsed.error)}` };
}

/** A hook that throws (a bug in whoever listens) must not take the agent down with it. */
export function callHook(fn: () => void, log: (line: string) => void): void {
  try {
    fn();
  } catch (err) {
    log(`[crew] hook failed: ${errorText(err)}`);
  }
}

// ---------- subscription runner ----------

/** What an SDK tool handler returns (the MCP CallToolResult, text only). */
export type ToolReply = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

/** The three Agent SDK functions the runner uses, loosely typed so tests can pass fakes. */
export interface CrewSdk {
  query: QueryFn;
  tool: (name: string, description: string, input: z.ZodRawShape, handler: (args: Record<string, unknown>) => Promise<ToolReply>) => unknown;
  createSdkMcpServer: (options: { name: string; alwaysLoad?: boolean; tools: unknown[] }) => unknown;
}

export interface SubscriptionRunnerOptions {
  /** Inject the SDK (tests). Defaults to the real one, loaded on first use. */
  sdk?: CrewSdk;
  /** Environment the child env is filtered from (see agentEnv). Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Working directory for the agent. Defaults to the same empty folder the provider uses. */
  cwd?: string;
  /** One line per agent (id, duration, cost, outcome). Defaults to console.log. */
  log?: (line: string) => void;
  now?: () => number;
}

type Block = { type?: string; text?: unknown };

/** One user turn as streaming input (in-process MCP tools need streaming input). */
async function* userTurn(text: string): AsyncGenerator<SDKUserMessage> {
  yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}

const KNOWN_PROBLEMS = [AUTH_MESSAGE, LIMIT_MESSAGE, ACCOUNT_MESSAGE];

/** Why a run with no usable result failed, in the user's words. Login / limit problems use the provider's messages. */
type Failure = Pick<AgentOutcome, "error" | "account">;

function resultFailure(result: SDKResultMessage | undefined, messages: SDKMessage[]): Failure {
  // resultError words its generic messages for the provider's phases; only its login / limit / account diagnosis is reused.
  const known = resultError("chat", result, messages).message;
  if (KNOWN_PROBLEMS.includes(known)) return { error: known, account: true };
  if (!result) return { error: "Claude Code ended without an answer." };
  if (result.subtype === "error_max_structured_output_retries") return { error: "Claude could not produce a valid structured answer." };
  const detail = result.subtype === "success" ? result.result : result.errors.join("; ");
  return { error: `The agent failed in the Claude Agent SDK${detail.trim() ? `: ${errorText(detail)}` : "."}` };
}

function thrownFailure(err: unknown, stderrTail: string): Failure {
  const known = thrownError("chat", err, stderrTail).message;
  if (KNOWN_PROBLEMS.includes(known)) return { error: known, account: true };
  if ((err as { code?: string } | null)?.code === "ENOENT") return { error: "Could not start Claude Code for the Agent SDK. Run npm install." };
  return { error: `The agent failed in the Claude Agent SDK: ${errorText(err)}` };
}

export function createSubscriptionRunner(opts: SubscriptionRunnerOptions = {}): AgentRunner {
  const log = opts.log ?? ((line: string) => console.log(line));
  const now = opts.now ?? Date.now;
  const cwd = opts.cwd ?? defaultAgentCwd();
  let cwdReady = false;
  let sdk: CrewSdk | undefined = opts.sdk;

  async function loadSdk(): Promise<CrewSdk> {
    if (!sdk) {
      const mod = await import("@anthropic-ai/claude-agent-sdk");
      sdk = {
        query: mod.query as QueryFn,
        // Assigned without a cast on purpose: the compiler checks the handler shape against the real SDK.
        tool: mod.tool,
        // The tool handles are opaque here (unknown[]), which the SDK's own type does not accept.
        createSdkMcpServer: mod.createSdkMcpServer as unknown as CrewSdk["createSdkMcpServer"],
      };
    }
    return sdk;
  }

  async function run(spec: AgentSpec, hooks: AgentHooks, signal: AbortSignal): Promise<AgentOutcome> {
    const started = now();
    let toolCalls = 0;
    let assistantTurns = 0;
    let lastText = "";
    let result: SDKResultMessage | undefined;
    const messages: SDKMessage[] = [];

    const finish = (status: AgentEndStatus, more: Partial<AgentOutcome> = {}, how: string = status): AgentOutcome => {
      const outcome: AgentOutcome = {
        status,
        text: "",
        // No result message (a cancel, a crash) means the SDK reported no cost: 0 is "unknown", not "free".
        costUsd: typeof result?.total_cost_usd === "number" ? result.total_cost_usd : 0,
        secs: Math.max(0, (now() - started) / 1000),
        turns: typeof result?.num_turns === "number" ? result.num_turns : assistantTurns,
        toolCalls,
        ...more,
      };
      log(
        `[crew] ${spec.agentId}: ${outcome.secs.toFixed(1)}s, $${outcome.costUsd.toFixed(4)}, ${how}, ` +
          `${outcome.turns} turn(s), ${toolCalls} tool call(s)`,
      );
      return outcome;
    };

    if (signal.aborted) return finish("cancelled");
    // Cost safety: never start a call without a dollar ceiling and a turn limit.
    if (!(spec.budgetUsd > 0) || !Number.isInteger(spec.maxTurns) || spec.maxTurns < 1) {
      return finish("failed", { error: `Agent ${spec.agentId} has no valid budget or turn limit: not started.` });
    }

    const abortController = new AbortController();
    let onAbort = () => {};
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => {
        abortController.abort();
        resolve("aborted");
      };
    });
    signal.addEventListener("abort", onAbort, { once: true });
    // Last few KB of the CLI's stderr: only to recognize login / limit failures, never logged or returned.
    let stderrTail = "";
    let thrown: { err: unknown } | undefined;

    try {
      const { query, tool, createSdkMcpServer } = await loadSdk();
      if (!cwdReady) {
        mkdirSync(cwd, { recursive: true });
        cwdReady = true;
      }

      const sdkTools = spec.tools.map((t) =>
        tool(t.name, t.description, t.input, async (args): Promise<ToolReply> => {
          // A cancelled agent must not change the shared scene any more.
          if (signal.aborted) return { content: [{ type: "text", text: "The run was cancelled." }], isError: true };
          toolCalls++;
          callHook(() => hooks.onToolUse?.(t.name, args), log);
          const out = await runTool(t, args);
          return { content: [{ type: "text", text: out.text }], ...(out.isError ? { isError: true } : {}) };
        }),
      );

      const options: Options = {
        ...safeAgentOptions({ cwd, env: opts.env }),
        systemPrompt: spec.system,
        // No built-in tools at all; the agent's only tools are the crew's in-process ones.
        tools: [],
        allowedTools: spec.tools.map((t) => `mcp__${CREW_SERVER}__${t.name}`),
        abortController,
        maxBudgetUsd: spec.budgetUsd,
        maxTurns: spec.maxTurns,
        effort: spec.effort,
        stderr: (d: string) => {
          stderrTail = (stderrTail + d).slice(-4000);
        },
      };
      if (spec.tools.length) {
        const server = createSdkMcpServer({ name: CREW_SERVER, alwaysLoad: true, tools: sdkTools });
        options.mcpServers = { [CREW_SERVER]: server as NonNullable<Options["mcpServers"]>[string] };
        options.permissionMode = "dontAsk";
        // "dontAsk" refuses every tool that is not approved by name. An agent with tools and a structured answer
        // (the inspector) hands that answer in through the SDK's own tool, so it is approved too: a refusal there
        // would cost the agent its whole answer. It can do nothing but end the turn with the answer.
        if (spec.schema) options.allowedTools = [...(options.allowedTools ?? []), STRUCTURED_OUTPUT_TOOL];
      }
      if (spec.schema) options.outputFormat = { type: "json_schema", schema: jsonSchemaFor(spec.schema) };

      const stream = query({ prompt: userTurn(spec.prompt), options })[Symbol.asyncIterator]();
      // Stop reading without waiting for the SDK to wind down (after the result, or on a cancel).
      const close = () => void Promise.resolve(stream.return?.()).catch(() => {});
      for (;;) {
        const next = stream.next();
        // Raced against the cancel so a cancelled lane ends at once, even if the child is slow to stop.
        const step = await Promise.race([next, aborted]);
        if (step === "aborted") {
          next.catch(() => {});
          close();
          break;
        }
        if (step.done) break;
        const m = step.value;
        messages.push(m);
        if (m.type === "assistant") {
          assistantTurns++;
          const blocks: Block[] = Array.isArray(m.message.content) ? (m.message.content as Block[]) : [];
          for (const b of blocks) {
            const text = b?.type === "text" && typeof b.text === "string" ? b.text.trim() : "";
            if (!text) continue;
            lastText = text;
            callHook(() => hooks.onText?.(text), log);
          }
        } else if (m.type === "result") {
          result = m;
          close();
          break;
        }
      }
    } catch (err) {
      thrown = { err };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }

    if (signal.aborted) return finish("cancelled", { text: lastText });
    if (thrown) return finish("failed", { text: lastText, ...thrownFailure(thrown.err, stderrTail) }, "threw");
    if (result?.subtype === "error_max_budget_usd") {
      return finish("budget", { text: lastText, error: `Hit its cost ceiling ($${spec.budgetUsd}) before finishing.` }, result.subtype);
    }
    if (result?.subtype === "error_max_turns") {
      return finish("max_turns", { text: lastText, error: `Ran out of steps (${spec.maxTurns}) before finishing.` }, result.subtype);
    }
    if (!result || result.subtype !== "success" || result.is_error) {
      const how = result ? `${result.subtype}${result.is_error ? " (is_error)" : ""}` : "no result";
      return finish("failed", { text: lastText, ...resultFailure(result, messages) }, how);
    }
    if (!spec.schema) return finish("done", { text: result.result.trim() || lastText }, "success");

    let value = result.structured_output;
    if (value === undefined || value === null) {
      try {
        value = JSON.parse(result.result);
      } catch {
        value = undefined;
      }
    }
    const parsed = parseStructured(spec.schema, value);
    if (!parsed.ok) return finish("failed", { error: parsed.error }, "success, unusable answer");
    return finish("done", { structured: parsed.data }, "success");
  }

  return { kind: "subscription", run };
}
