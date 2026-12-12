import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicInfo } from "../shared/types";

const KEY = "sk-ant-test-key-1234567890";

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(initial));
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

const info = (over: Partial<PublicInfo> = {}): PublicInfo => ({
  botCheck: false,
  ownKey: true,
  limits: { chat: 30, room: 5, search: 3 },
  ...over,
} as PublicInfo);

// Fresh module state (health/ready promises) for every test.
async function load(saved?: string) {
  vi.resetModules();
  vi.stubGlobal("localStorage", fakeStorage(saved ? { "room-planner:own-anthropic-key": saved } : {}));
  return import("./publicSession");
}

describe("prepareAiCall", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for health before deciding, even with a saved key", async () => {
    const s = await load(KEY);
    let headers: Record<string, string> | undefined;
    void s.prepareAiCall().then((h) => (headers = h));
    await vi.advanceTimersByTimeAsync(1000);
    expect(headers).toBeUndefined();
    s.startPublicSession(info());
    await vi.advanceTimersByTimeAsync(0);
    expect(headers).toEqual({ "x-anthropic-key": KEY });
  });

  it("ignores a saved key the host turned off and waits for the session instead", async () => {
    const s = await load(KEY);
    const p = s.prepareAiCall();
    s.startPublicSession(info({ ownKey: false }));
    await expect(p).resolves.toEqual({});
  });

  it("with the bot check on and own keys off, waits for the session even with a saved key", async () => {
    const s = await load(KEY);
    vi.stubGlobal("document", { body: { appendChild: () => {} }, createElement: () => ({ remove: () => {} }) });
    vi.stubGlobal("window", {
      turnstile: { render: (_el: unknown, o: { callback: (t: string) => void }) => void setTimeout(() => o.callback("tok"), 1000) },
    });
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      sent.push(url);
      await new Promise((r) => setTimeout(r, 500)); // slow session response
      return new Response("{}");
    });
    let headers: Record<string, string> | undefined;
    void s.prepareAiCall().then((h) => (headers = h));
    s.startPublicSession(info({ botCheck: true, turnstileSiteKey: "site", ownKey: false }));
    await vi.advanceTimersByTimeAsync(500);
    expect(headers).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    // Turnstile done, POST /api/session still pending: the AI call keeps waiting.
    expect(sent).toEqual(["/api/session"]);
    expect(headers).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(headers).toEqual({});
  });

  it("rejects when health never answers in time", async () => {
    const s = await load();
    const p = s.prepareAiCall(undefined, 5000);
    const check = expect(p).rejects.toBeInstanceOf(s.SessionNotReadyError);
    await vi.advanceTimersByTimeAsync(5000);
    await check;
  });

  it("rejects when the bot check never finishes in time", async () => {
    const s = await load();
    // Turnstile script never loads, so the session exchange stays pending.
    vi.stubGlobal("document", { head: { appendChild: () => {} }, createElement: () => ({}) });
    vi.stubGlobal("window", {});
    s.startPublicSession(info({ botCheck: true, turnstileSiteKey: "site" }));
    const p = s.prepareAiCall(undefined, 5000);
    const check = expect(p).rejects.toBeInstanceOf(s.SessionNotReadyError);
    await vi.advanceTimersByTimeAsync(5000);
    await check;
  });

  it("goes ahead without the saved key when health failed (the host's key setting is unknown)", async () => {
    const s = await load(KEY);
    const p = s.prepareAiCall();
    s.healthUnavailable();
    await expect(p).resolves.toEqual({});
  });

  it("rejects at once on abort", async () => {
    const s = await load();
    const ac = new AbortController();
    const p = s.prepareAiCall(ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});
