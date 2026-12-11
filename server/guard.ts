// Public-mode protections for a hosted Room Planner (PUBLIC_MODE=1). Off by default, so local use is unchanged.
//
// - Per-visitor limits: a per-minute burst limit and a daily count per operation (chat, room, search), keyed by IP.
// - A daily spend cap across all visitors on the server's own key, from real token usage plus a reservation for
//   calls still running. Set a hard monthly limit in the Anthropic Console as well: this cap lives in memory and
//   restarts with the server.
// - A bot check (Cloudflare Turnstile) when TURNSTILE_SECRET_KEY is set: the browser proves it once and gets a signed
//   session cookie; AI calls without that cookie get 401.
// - Bring your own key: a visitor's own Anthropic key (x-anthropic-key header) skips the limits and the cap, since
//   it spends their money, not the server's. It is used for that one request and never stored or logged.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./errors";

export type AiOp = "chat" | "room" | "search";
export const AI_OPS: readonly AiOp[] = ["chat", "room", "search"];

type Env = Record<string, string | undefined>;

export interface GuardConfig {
  /** Max calls per visitor per UTC day, per operation. */
  perDay: Record<AiOp, number>;
  /** Max AI calls per visitor per rolling minute (all operations together). */
  perMinute: number;
  /** Server-key spend allowed per UTC day, in USD. */
  dailyBudgetUsd: number;
  /** Amount held back while a call runs (released when it ends, when real usage is counted instead). */
  reserveUsd: Record<AiOp, number>;
  /** Prices in USD per million tokens (defaults: Claude Opus 5.5) and per web search. */
  prices: { input: number; output: number; cacheWrite: number; cacheRead: number; perSearch: number };
  allowOwnKey: boolean;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  /** HMAC key for session cookies. Random per process when unset (sessions then end on restart). */
  sessionSecret: string;
  sessionHours: number;
}

function num(v: string | undefined, fallback: number): number {
  const n = Number((v ?? "").trim());
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
}

function isOn(v: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((v ?? "").trim().toLowerCase());
}

export function isPublicMode(env: Env): boolean {
  return isOn(env.PUBLIC_MODE);
}

export function guardConfig(env: Env): GuardConfig {
  return {
    perDay: {
      chat: num(env.LIMIT_CHAT_PER_DAY, 30),
      room: num(env.LIMIT_ROOM_PER_DAY, 5),
      search: num(env.LIMIT_SEARCH_PER_DAY, 3),
    },
    perMinute: num(env.LIMIT_PER_MINUTE, 6),
    dailyBudgetUsd: num(env.DAILY_BUDGET_USD, 5),
    // Held while a call runs, and booked as spent if the visitor leaves mid-call (its real usage never arrives).
    // Sized to the most a call can bill at Opus 5.5 prices: chat is capped at 16k output tokens ($0.32) plus a
    // cached prompt; a room at 32k output ($0.64) plus up to 3 photos. Product search has no tight ceiling (web
    // search continuations), so $2 is about 2.4x a typical search; the Console spend limit is the hard cap.
    reserveUsd: {
      chat: num(env.RESERVE_CHAT_USD, 0.35),
      room: num(env.RESERVE_ROOM_USD, 0.75),
      search: num(env.RESERVE_SEARCH_USD, 2),
    },
    prices: {
      input: num(env.PRICE_INPUT_PER_MTOK, 4),
      output: num(env.PRICE_OUTPUT_PER_MTOK, 20),
      cacheWrite: num(env.PRICE_CACHE_WRITE_PER_MTOK, 5),
      cacheRead: num(env.PRICE_CACHE_READ_PER_MTOK, 0.2),
      perSearch: num(env.PRICE_PER_WEB_SEARCH, 0.01),
    },
    allowOwnKey: env.ALLOW_OWN_KEY === undefined ? true : isOn(env.ALLOW_OWN_KEY),
    turnstileSiteKey: env.TURNSTILE_SITE_KEY?.trim() || undefined,
    turnstileSecretKey: env.TURNSTILE_SECRET_KEY?.trim() || undefined,
    sessionSecret: env.SESSION_SECRET?.trim() || randomBytes(32).toString("hex"),
    sessionHours: num(env.SESSION_HOURS, 12),
  };
}

/** USD cost of one Messages API response, from its usage block. */
export function usageCostUsd(usage: Anthropic.Usage, prices: GuardConfig["prices"]): number {
  const perTok = (n: number | null | undefined, perM: number) => ((n ?? 0) * perM) / 1_000_000;
  return (
    perTok(usage.input_tokens, prices.input) +
    perTok(usage.output_tokens, prices.output) +
    perTok(usage.cache_creation_input_tokens, prices.cacheWrite) +
    perTok(usage.cache_read_input_tokens, prices.cacheRead) +
    (usage.server_tool_use?.web_search_requests ?? 0) * prices.perSearch
  );
}

export const OWN_KEY_HEADER = "x-anthropic-key";
export const SESSION_COOKIE = "rp_session";

/** A visitor's own key from the request, or undefined. Only shape-checked here; Anthropic decides if it works. */
export function ownKeyOf(req: Request): string | undefined {
  const raw = req.get(OWN_KEY_HEADER)?.trim();
  if (!raw) return undefined;
  if (!/^sk-ant-[A-Za-z0-9_-]{10,}$/.test(raw)) throw new HttpError(400, "That doesn't look like an Anthropic API key (it should start with sk-ant-).");
  return raw;
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface QuotaView {
  remaining: Record<AiOp, number>;
  limits: Record<AiOp, number>;
  /** False once today's shared budget is spent: free calls stop until tomorrow (UTC). */
  budgetLeft: boolean;
}

export interface Verifier {
  (token: string, ip: string | undefined): Promise<boolean>;
}

/** Cloudflare Turnstile server-side check. */
export function turnstileVerifier(secret: string, fetchImpl: typeof fetch = fetch): Verifier {
  return async (token, ip) => {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    try {
      const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
      const json = (await res.json()) as { success?: boolean };
      return json.success === true;
    } catch {
      return false;
    }
  };
}

export class PublicGuard {
  private day = "";
  private spentUsd = 0;
  private reservedUsd = 0;
  /** visitor -> op -> count, for `day`. */
  private counts = new Map<string, Record<AiOp, number>>();
  /** visitor -> start times (ms) of calls in the last minute. */
  private recent = new Map<string, number[]>();

  constructor(
    readonly config: GuardConfig,
    private readonly now: () => number = Date.now,
    private readonly verify?: Verifier,
  ) {}

  get botCheck(): boolean {
    return Boolean(this.config.turnstileSecretKey && this.verify);
  }

  private rollDay(): void {
    const d = utcDay(this.now());
    if (d === this.day) return;
    this.day = d;
    this.spentUsd = 0;
    this.counts.clear();
  }

  /** Real spend on the server's key (called with each response's usage). */
  recordUsage(usage: Anthropic.Usage): void {
    this.rollDay();
    this.spentUsd += usageCostUsd(usage, this.config.prices);
  }

  spentToday(): number {
    this.rollDay();
    return this.spentUsd;
  }

  quota(visitor: string): QuotaView {
    this.rollDay();
    const used = this.counts.get(visitor);
    const remaining = {} as Record<AiOp, number>;
    for (const op of AI_OPS) remaining[op] = Math.max(0, this.config.perDay[op] - (used?.[op] ?? 0));
    return { remaining, limits: { ...this.config.perDay }, budgetLeft: this.spentUsd + this.reservedUsd < this.config.dailyBudgetUsd };
  }

  /**
   * Admit one free call or throw a 429. Returns a release function to call when the call ends: it frees the
   * reservation, or with `charge` books it as spent (for calls cut off mid-way, whose real usage never arrives
   * although Anthropic bills the tokens already generated). The daily count is spent on admission, so failed calls
   * still count (keeps abuse cheap).
   */
  admit(visitor: string, op: AiOp): (charge?: boolean) => void {
    this.rollDay();
    const t = this.now();
    const window = (this.recent.get(visitor) ?? []).filter((s) => t - s < 60_000);
    if (window.length >= this.config.perMinute) {
      this.recent.set(visitor, window);
      throw new HttpError(429, "Slow down a little: too many requests in the last minute. Try again shortly.");
    }
    const used = this.counts.get(visitor) ?? { chat: 0, room: 0, search: 0 };
    if (used[op] >= this.config.perDay[op]) {
      throw new HttpError(429, `${DAILY_LIMIT_TEXT[op]} Add your own Anthropic API key for unlimited use, or come back tomorrow.`);
    }
    const reserve = this.config.reserveUsd[op];
    if (this.spentUsd + this.reservedUsd + reserve > this.config.dailyBudgetUsd) {
      throw new HttpError(429, "Today's free preview budget is used up. Add your own Anthropic API key to keep going, or come back tomorrow.");
    }
    window.push(t);
    this.recent.set(visitor, window);
    used[op] += 1;
    this.counts.set(visitor, used);
    this.reservedUsd += reserve;
    let released = false;
    return (charge = false) => {
      if (released) return;
      released = true;
      this.reservedUsd = Math.max(0, this.reservedUsd - reserve);
      if (charge) {
        this.rollDay();
        this.spentUsd += reserve;
      }
    };
  }

  /** Drop per-minute entries for visitors gone quiet (keeps memory flat on a long-running server). */
  sweep(): void {
    const t = this.now();
    for (const [k, v] of this.recent) if (!v.some((s) => t - s < 60_000)) this.recent.delete(k);
  }

  // --- Session cookie (bot check passed) ---

  private sign(payload: string): string {
    return createHmac("sha256", this.config.sessionSecret).update(payload).digest("base64url");
  }

  issueSession(): { value: string; maxAgeMs: number } {
    const maxAgeMs = this.config.sessionHours * 3600_000;
    const payload = `${randomBytes(9).toString("base64url")}.${this.now() + maxAgeMs}`;
    return { value: `${payload}.${this.sign(payload)}`, maxAgeMs };
  }

  validSession(value: string | undefined): boolean {
    if (!value) return false;
    const i = value.lastIndexOf(".");
    if (i < 0) return false;
    const payload = value.slice(0, i);
    const sig = Buffer.from(value.slice(i + 1));
    const want = Buffer.from(this.sign(payload));
    if (sig.length !== want.length || !timingSafeEqual(sig, want)) return false;
    const exp = Number(payload.split(".")[1]);
    return Number.isFinite(exp) && exp > this.now();
  }

  async verifyToken(token: string, ip: string | undefined): Promise<boolean> {
    if (!this.verify) return true;
    return this.verify(token, ip);
  }
}

const DAILY_LIMIT_TEXT: Record<AiOp, string> = {
  chat: "You've used today's free chat messages.",
  room: "You've used today's free room-from-photo builds.",
  search: "You've used today's free product searches.",
};

export function cookieValue(req: Request, name: string): string | undefined {
  const header = req.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

/** Who to count a call against: the client IP (Express resolves it through `trust proxy`). */
export function visitorOf(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

/**
 * Express middleware for one AI route. Own-key requests pass straight through (res.locals.ownKey is set for the
 * route). Free requests need a session (when the bot check is on) and a slot from admit(); the slot is released
 * when the response closes.
 */
export function guardRoute(guard: PublicGuard, op: AiOp): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const own = guard.config.allowOwnKey ? ownKeyOf(req) : undefined;
    if (own) {
      res.locals.ownKey = own;
      return next();
    }
    if (guard.botCheck && !guard.validSession(cookieValue(req, SESSION_COOKIE))) {
      throw new HttpError(401, "Please reload the page: the quick bot check didn't finish.");
    }
    const release = guard.admit(visitorOf(req), op);
    // Closed before the answer was fully sent = the visitor left mid-call: count the reservation as spent.
    res.on("close", () => release(!res.writableFinished));
    next();
  };
}
