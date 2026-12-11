import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { HealthResponse, QuotaResponse } from "../src/shared/types";
import { createApp, type AppOptions } from "./app";
import { createMockProvider } from "./mock";
import { HttpError } from "./errors";
import { PublicGuard, guardConfig, usageCostUsd, type Verifier } from "./guard";
import type { AiProvider } from "./provider";

const OWN_KEY = "sk-ant-test-own-key-0123456789";
const PHOTO = { mediaType: "image/jpeg", dataBase64: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U" };
const CHAT = {
  message: "add a desk",
  history: [],
  scene: {
    units: "imperial",
    room: { name: "Bedroom", width: 3.66, depth: 3.35, height: 2.44, wallColor: "#e9e4dc", floorColor: "#b89874", openings: [] },
    items: [],
    selectedId: null,
  },
};

/** One streamed chat answer with the given usage, as server-sent events (the real SDK parses it). */
function chatSse(inputTokens: number, outputTokens: number): string {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const text = JSON.stringify({ reply: "Sure.", actions: [] });
  return (
    ev("message_start", {
      message: { id: "msg_t", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } },
    }) +
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) +
    ev("content_block_stop", { index: 0 }) +
    ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: outputTokens } }) +
    ev("message_stop", {})
  );
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function start(opts: AppOptions): Promise<string> {
  const app = createApp(opts);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function post(base: string, p: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

const mock = () => createMockProvider({ roomDelayMs: 0, searchDelayMs: 0 });

/** A clock the test can move. */
function clock(start = Date.UTC(2026, 11, 11, 12)) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function guardWith(env: Record<string, string>, now: () => number = Date.now, verify?: Verifier) {
  return new PublicGuard(guardConfig({ PUBLIC_MODE: "1", ...env }), now, verify);
}

describe("usageCostUsd", () => {
  it("prices input, output, cache and web searches", () => {
    const prices = guardConfig({}).prices;
    const usage = {
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 1_000_000,
      server_tool_use: { web_search_requests: 5, web_fetch_requests: 0 },
    } as unknown as Anthropic.Usage;
    // $4 input + $2 output + $0.20 cache read + 5 x $0.01 search
    expect(usageCostUsd(usage, prices)).toBeCloseTo(6.25, 6);
  });
});

describe("PublicGuard", () => {
  it("enforces the daily limit per operation and resets the next UTC day", () => {
    const c = clock();
    const g = guardWith({ LIMIT_SEARCH_PER_DAY: "2", LIMIT_PER_MINUTE: "100" }, c.now);
    g.admit("a", "search")();
    g.admit("a", "search")();
    expect(() => g.admit("a", "search")).toThrow(/free product searches/);
    // Other visitors and other operations are unaffected.
    expect(() => g.admit("b", "search")).not.toThrow();
    expect(() => g.admit("a", "chat")).not.toThrow();
    c.advance(24 * 3600_000);
    expect(() => g.admit("a", "search")).not.toThrow();
  });

  it("limits bursts per rolling minute", () => {
    const c = clock();
    const g = guardWith({ LIMIT_PER_MINUTE: "2" }, c.now);
    g.admit("a", "chat");
    g.admit("a", "chat");
    expect(() => g.admit("a", "chat")).toThrow(/Slow down/);
    c.advance(61_000);
    expect(() => g.admit("a", "chat")).not.toThrow();
  });

  it("stops free calls once real spend plus running reservations reach the daily budget", () => {
    const c = clock();
    const g = guardWith({ DAILY_BUDGET_USD: "2", RESERVE_SEARCH_USD: "1.5", LIMIT_PER_MINUTE: "100", LIMIT_SEARCH_PER_DAY: "100" }, c.now);
    const release = g.admit("a", "search");
    // $1.50 held: a second search would go over $2.
    expect(() => g.admit("b", "search")).toThrow(/budget is used up/);
    release();
    g.recordUsage({ input_tokens: 0, output_tokens: 60_000 } as Anthropic.Usage); // $1.20 spent
    expect(g.quota("b").budgetLeft).toBe(true);
    expect(() => g.admit("b", "search")).toThrow(/budget is used up/);
    expect(() => g.admit("b", "chat")).not.toThrow(); // the $0.35 chat reserve still fits
    c.advance(24 * 3600_000);
    expect(g.spentToday()).toBe(0);
  });

  it("reserves at least the most a chat or room call can bill at the default prices", () => {
    const c = guardConfig({});
    const maxOutput = (tokens: number) => (tokens * c.prices.output) / 1_000_000;
    expect(c.reserveUsd.chat).toBeGreaterThanOrEqual(maxOutput(16_000)); // chat max_tokens
    expect(c.reserveUsd.room).toBeGreaterThanOrEqual(maxOutput(32_000)); // room max_tokens
  });

  it("holds the reservation until released, then frees it", () => {
    const g = guardWith({ RESERVE_ROOM_USD: "4", DAILY_BUDGET_USD: "5" });
    const release = g.admit("a", "room");
    expect(() => g.admit("b", "room")).toThrow(/budget is used up/);
    release();
    release();
    expect(g.spentToday()).toBe(0);
    expect(() => g.admit("b", "room")).not.toThrow();
  });

  it("signs sessions and rejects tampered or expired ones", () => {
    const c = clock();
    const g = guardWith({ SESSION_SECRET: "s", SESSION_HOURS: "1" }, c.now);
    const { value } = g.issueSession();
    expect(g.validSession(value)).toBe(true);
    expect(g.validSession(value.replace(/.$/, value.endsWith("A") ? "B" : "A"))).toBe(false);
    expect(g.validSession(undefined)).toBe(false);
    c.advance(3600_001);
    expect(g.validSession(value)).toBe(false);
  });
});

describe("API in public mode", () => {
  it("refuses to serve the Claude subscription to the public", () => {
    expect(() => createApp({ env: { PUBLIC_MODE: "1", AI_PROVIDER: "subscription" } })).toThrow(/PUBLIC_MODE needs ANTHROPIC_API_KEY/);
  });

  it("with no server key, runs as a demo (sample data) instead of the subscription", async () => {
    const base = await start({ env: { PUBLIC_MODE: "1" }, mock: { roomDelayMs: 0, searchDelayMs: 0 } });
    const body = (await (await fetch(`${base}/api/health`)).json()) as HealthResponse;
    expect(body.provider).toBe("mock");
  });

  it("reports the preview rules in /api/health and leaves local health unchanged", async () => {
    const base = await start({ env: { PUBLIC_MODE: "1", LIMIT_CHAT_PER_DAY: "7" }, provider: mock() });
    const body = (await (await fetch(`${base}/api/health`)).json()) as HealthResponse;
    expect(body.public).toEqual({ botCheck: false, ownKey: true, limits: { chat: 7, room: 5, search: 3 } });
    const local = await start({ env: {}, provider: mock() });
    expect(((await (await fetch(`${local}/api/health`)).json()) as HealthResponse).public).toBeUndefined();
  });

  it("answers 429 past the daily limit and shows what's left in /api/quota", async () => {
    const base = await start({ env: { PUBLIC_MODE: "1" }, provider: mock(), guard: guardWith({ LIMIT_ROOM_PER_DAY: "1" }) });
    expect((await post(base, "/api/rooms/from-photos", { photos: [PHOTO] })).status).toBe(200);
    const res = await post(base, "/api/rooms/from-photos", { photos: [PHOTO] });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/own Anthropic API key/);
    const quota = (await (await fetch(`${base}/api/quota`)).json()) as QuotaResponse;
    expect(quota.remaining.room).toBe(0);
    expect(quota.limits.room).toBe(1);
  });

  it("an own key skips the limits and goes to that key's provider", async () => {
    const keys: string[] = [];
    const ownKeyProvider = (key: string): AiProvider => {
      keys.push(key);
      return mock();
    };
    const base = await start({ env: { PUBLIC_MODE: "1" }, provider: mock(), ownKeyProvider, guard: guardWith({ LIMIT_CHAT_PER_DAY: "0" }) });
    expect((await post(base, "/api/chat", CHAT)).status).toBe(429);
    const res = await post(base, "/api/chat", CHAT, { "x-anthropic-key": OWN_KEY });
    expect(res.status).toBe(200);
    expect(keys).toEqual([OWN_KEY]);
    expect((await post(base, "/api/chat", CHAT, { "x-anthropic-key": "not-a-key" })).status).toBe(400);
  });

  it("rewords a rejected own key without mentioning server settings", async () => {
    const failing: AiProvider = {
      ...mock(),
      chat: () => Promise.reject(new HttpError(502, "Anthropic API key rejected (401). Check ANTHROPIC_API_KEY in .env, or set MOCK_AI=1 for demo data.")),
    };
    const base = await start({ env: { PUBLIC_MODE: "1" }, provider: mock(), ownKeyProvider: () => failing });
    const res = await post(base, "/api/chat", CHAT, { "x-anthropic-key": OWN_KEY });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("Your Anthropic API key was rejected. Check it and paste it again.");
  });

  it("with the bot check on, AI calls need the session cookie from POST /api/session", async () => {
    const verify: Verifier = async (token) => token === "good";
    const guard = guardWith({ TURNSTILE_SECRET_KEY: "secret", TURNSTILE_SITE_KEY: "site" }, Date.now, verify);
    const base = await start({ env: { PUBLIC_MODE: "1" }, provider: mock(), guard });
    const health = (await (await fetch(`${base}/api/health`)).json()) as HealthResponse;
    expect(health.public?.botCheck).toBe(true);
    expect(health.public?.turnstileSiteKey).toBe("site");

    expect((await post(base, "/api/chat", CHAT)).status).toBe(401);
    expect((await post(base, "/api/session", { token: "bad" })).status).toBe(403);
    const ok = await post(base, "/api/session", { token: "good" });
    expect(ok.status).toBe(200);
    const cookie = ok.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/rp_session=.*HttpOnly/i);
    const res = await post(base, "/api/chat", CHAT, { cookie: cookie.split(";")[0] });
    expect(res.status).toBe(200);
  });

  it("counts the server key's real token usage toward the daily budget", async () => {
    const guard = guardWith({});
    const stub = (async () => new Response(chatSse(500_000, 50_000), { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const base = await start({ env: { PUBLIC_MODE: "1", ANTHROPIC_API_KEY: "sk-ant-server-key-0123456789" }, guard, claude: { fetch: stub, verifyPages: false, log: () => {} } });
    const res = await post(base, "/api/chat", CHAT);
    expect(res.status).toBe(200);
    // 500k input x $4/M + 50k output x $20/M
    expect(guard.spentToday()).toBeCloseTo(3, 6);
  });

  it("ignores X-Forwarded-For unless TRUST_PROXY says a proxy is in front", async () => {
    const direct = await start({ env: { PUBLIC_MODE: "1" }, provider: mock(), guard: guardWith({ LIMIT_ROOM_PER_DAY: "1" }) });
    expect((await post(direct, "/api/rooms/from-photos", { photos: [PHOTO] }, { "x-forwarded-for": "1.1.1.1" })).status).toBe(200);
    // A new spoofed address doesn't buy a fresh allowance.
    expect((await post(direct, "/api/rooms/from-photos", { photos: [PHOTO] }, { "x-forwarded-for": "2.2.2.2" })).status).toBe(429);

    const proxied = await start({ env: { PUBLIC_MODE: "1", TRUST_PROXY: "1" }, provider: mock(), guard: guardWith({ LIMIT_ROOM_PER_DAY: "1" }) });
    expect((await post(proxied, "/api/rooms/from-photos", { photos: [PHOTO] }, { "x-forwarded-for": "1.1.1.1" })).status).toBe(200);
    expect((await post(proxied, "/api/rooms/from-photos", { photos: [PHOTO] }, { "x-forwarded-for": "2.2.2.2" })).status).toBe(200);
  });

  it("lets a free call the visitor walked away from finish, and counts its real usage", async () => {
    const guard = guardWith({});
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const stub = (async () => {
      started();
      await gate;
      return new Response(chatSse(500_000, 50_000), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const base = await start({ env: { PUBLIC_MODE: "1", ANTHROPIC_API_KEY: "sk-ant-server-key-0123456789" }, guard, claude: { fetch: stub, verifyPages: false, log: () => {} } });
    const ctrl = new AbortController();
    const pending = fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(CHAT), signal: ctrl.signal }).catch(() => null);
    await begun;
    ctrl.abort();
    await pending;
    await new Promise((r) => setTimeout(r, 50));
    // Still running upstream: the reservation is held, nothing counted yet.
    expect(guard.spentToday()).toBe(0);
    finish();
    await new Promise((r) => setTimeout(r, 100));
    // 500k input x $4/M + 50k output x $20/M, from the real usage.
    expect(guard.spentToday()).toBeCloseTo(3, 6);
  });

  it("still stops an own-key call when the visitor leaves", async () => {
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    let aborted!: () => void;
    const wasAborted = new Promise<void>((r) => (aborted = r));
    const slow: AiProvider = {
      ...mock(),
      chat: (_req, signal) =>
        new Promise((_resolve, reject) => {
          started();
          signal?.addEventListener("abort", () => {
            aborted();
            reject(new HttpError(499, "aborted"));
          });
        }),
    };
    const base = await start({ env: { PUBLIC_MODE: "1" }, provider: mock(), ownKeyProvider: () => slow, guard: guardWith({}) });
    const ctrl = new AbortController();
    const pending = fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-anthropic-key": "sk-ant-visitor-key-0123456789" },
      body: JSON.stringify(CHAT),
      signal: ctrl.signal,
    }).catch(() => null);
    await begun;
    ctrl.abort();
    await pending;
    await wasAborted;
  });

  it("serves the built web app from STATIC_DIR, with the API still under /api", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rp-static-"));
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Room Planner</title>");
    writeFileSync(path.join(dir, "assets", "app-abc123.js"), "console.log(1)");
    const base = await start({ env: { PUBLIC_MODE: "1", STATIC_DIR: dir }, provider: mock() });
    const page = await fetch(`${base}/some/deep/link`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Room Planner");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    const asset = await fetch(`${base}/assets/app-abc123.js`);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
  });
});
