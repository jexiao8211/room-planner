// A runner with no AI: each agent is a small function that calls the spec's tools with canned inputs, through the
// same handlers the real agent would reach, and returns an outcome. The orchestrator's tests use it, and so does
// the script that records the bundled sample replay (which gives it pauses so the replay has natural timing).
import { z } from "zod";
import { zodMessage } from "../schemas";
import { callHook, errorText, parseStructured, runTool, type AgentHooks, type AgentOutcome, type AgentRunner, type AgentSpec } from "./runner";

/**
 * Call one of the spec's tools by its bare name and get back the text the model would see. Checks the input against
 * the tool's schema as the SDK does, fires onToolUse, then runs the handler (a throw becomes error text).
 * `wait` pauses (through the runner's sleep); a cancelled run ends the script at the next call or wait.
 */
export interface ScriptCall {
  (toolName: string, input?: Record<string, unknown>): Promise<string>;
  wait(ms: number): Promise<void>;
}

/** One agent's part. What it returns is laid over the default outcome (done, fixed cost and seconds). */
export type AgentScript = (spec: AgentSpec, hooks: AgentHooks, call: ScriptCall) => Promise<Partial<AgentOutcome>> | Partial<AgentOutcome>;

/** By agent id ("designer-1"), by role ("designer": the id without its number) or "*" for any agent. */
export type CrewScript = Record<string, AgentScript>;

export interface ScriptedRunnerOptions {
  /** Reported per agent unless its script returns its own. Default 0.02. */
  costUsd?: number;
  /** Reported per agent unless its script returns its own. Default 5. "waited" = the time the agent spent in pauses. */
  secs?: number | "waited";
  /** Pause before every tool call and before finishing, in ms. Default 0 (tests run instantly). */
  stepMs?: number;
  /** How a pause is spent. Default: a real timer that ends early on cancel. Inject one to drive a fake clock. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
}

/** Thrown inside a script to unwind it when the run is cancelled. */
class Cancelled extends Error {}

function timerSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** "designer-2" → "designer". */
const roleOf = (agentId: string) => agentId.replace(/-\d+$/, "");

export function createScriptedRunner(script: CrewScript, opts: ScriptedRunnerOptions = {}): AgentRunner {
  const sleep = opts.sleep ?? timerSleep;
  const stepMs = opts.stepMs ?? 0;
  const log = opts.log ?? (() => {});

  async function run(spec: AgentSpec, hooks: AgentHooks, signal: AbortSignal): Promise<AgentOutcome> {
    let toolCalls = 0;
    let waitedMs = 0;
    let lastSaid = "";

    const outcome = (more: Partial<AgentOutcome>): AgentOutcome => ({
      status: "done",
      text: "",
      costUsd: opts.costUsd ?? 0.02,
      secs: opts.secs === "waited" ? waitedMs / 1000 : (opts.secs ?? 5),
      turns: toolCalls + 1,
      toolCalls,
      ...more,
    });
    const stopIfCancelled = () => {
      if (signal.aborted) throw new Cancelled();
    };
    const wait = async (ms: number) => {
      stopIfCancelled();
      if (ms > 0) {
        waitedMs += ms;
        await sleep(ms, signal);
        stopIfCancelled();
      }
    };

    const call: ScriptCall = Object.assign(
      async (toolName: string, input: Record<string, unknown> = {}) => {
        await wait(stepMs);
        const tool = spec.tools.find((t) => t.name === toolName);
        if (!tool) throw new Error(`${spec.agentId} has no tool named "${toolName}" (it has: ${spec.tools.map((t) => t.name).join(", ") || "none"})`);
        // The SDK checks the input against the tool's schema before the handler sees it: do the same, so a canned
        // input that would never reach the handler live does not reach it here either.
        const parsed = z.object(tool.input).safeParse(input);
        if (!parsed.success) return `Invalid input for the ${toolName} tool: ${zodMessage(parsed.error)}`;
        const args = parsed.data as Record<string, unknown>;
        toolCalls++;
        callHook(() => hooks.onToolUse?.(toolName, args), log);
        const out = await runTool(tool, args);
        stopIfCancelled();
        return out.text;
      },
      { wait },
    );
    // The script speaks through the same hooks as a real agent; remember its last line so the final text is not said twice.
    const scriptHooks: AgentHooks = {
      onText: (text) => {
        const line = text.trim();
        if (!line) return;
        lastSaid = line;
        callHook(() => hooks.onText?.(line), log);
      },
      onToolUse: hooks.onToolUse,
    };

    if (signal.aborted) return outcome({ status: "cancelled" });
    const agentScript = script[spec.agentId] ?? script[roleOf(spec.agentId)] ?? script["*"];
    if (!agentScript) return outcome({ status: "failed", error: `The script has no part for agent "${spec.agentId}".` });

    let onAbort = () => {};
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
    });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const playing = (async () => {
        const part = await agentScript(spec, scriptHooks, call);
        await wait(stepMs);
        return part;
      })();
      // Raced against the cancel so a script stuck on something that never comes still ends its lane.
      const part = await Promise.race([playing, aborted]);
      if (part === "aborted" || signal.aborted) {
        playing.catch(() => {});
        return outcome({ status: "cancelled" });
      }

      const result = outcome(part);
      if (result.status === "done" && spec.schema) {
        // Same rule as the real runner: a schema agent that is done has a valid structured answer and no text.
        const parsed = parseStructured(spec.schema, result.structured);
        if (!parsed.ok) return outcome({ ...part, status: "failed", text: "", structured: undefined, error: parsed.error });
        result.structured = parsed.data;
        result.text = "";
      }
      // A real agent's closing sentence arrives as a text block too.
      const closing = result.text.trim();
      if (closing && closing !== lastSaid) callHook(() => hooks.onText?.(closing), log);
      return result;
    } catch (err) {
      if (err instanceof Cancelled || signal.aborted) return outcome({ status: "cancelled" });
      return outcome({ status: "failed", error: `The script for ${spec.agentId} failed: ${errorText(err)}` });
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  return { kind: "scripted", run };
}
