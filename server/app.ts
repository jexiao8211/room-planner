// Express app factory. Tests use createApp() directly (app.listen(0)); index.ts adds dotenv + listen.
import path from "node:path";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { ApiError, ChatRequest, HealthResponse, ProductSearchRequest, RoomFromPhotosRequest } from "../src/shared/types";
import { type AiProvider, providerSetting, resolveProvider } from "./provider";
import { createMockProvider, type MockOptions } from "./mock";
import { createClaudeProvider, type ClaudeProviderOptions } from "./claude";
import { createSubscriptionProvider, type SubscriptionProviderOptions } from "./subscription";
import { HttpError } from "./errors";
import { ChatRequestSchema, ProductSearchRequestSchema, RoomFromPhotosRequestSchema, zodMessage } from "./schemas";
import { withInferredFilters } from "../src/lib/queryFilters";
import { cleanUrl } from "./sanitize";
import {
  type AiOp,
  PublicGuard,
  SESSION_COOKIE,
  guardConfig,
  guardRoute,
  isPublicMode,
  turnstileVerifier,
  visitorOf,
} from "./guard";

export interface AppOptions {
  /** Environment to read AI_PROVIDER / ANTHROPIC_API_KEY / MOCK_AI from. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Inject a provider (tests). Overrides env-based selection. */
  provider?: AiProvider;
  mock?: MockOptions;
  /** Options for the subscription provider (tests inject a fake query()). */
  subscription?: SubscriptionProviderOptions;
  /** Options for API-key providers, the server's and visitors' own (tests stub fetch). */
  claude?: ClaudeProviderOptions;
  /** Public mode: inject the guard (tests). Built from env when PUBLIC_MODE=1 and this is unset. */
  guard?: PublicGuard;
  /** Public mode: the provider for a visitor's own key (tests). Defaults to a Claude API provider. */
  ownKeyProvider?: (key: string) => AiProvider;
}

/** Pick the provider from AI_PROVIDER (auto | api | subscription | mock); see resolveProvider. */
export function createProvider(opts: AppOptions = {}): AiProvider {
  if (opts.provider) return opts.provider;
  const env = opts.env ?? process.env;
  let kind = resolveProvider(env);
  // Public mode with no server key (AI_PROVIDER=auto): a demo with sample data; visitors can still bring a key.
  if (kind === "subscription" && isPublicMode(env) && providerSetting(env) === "auto") kind = "mock";
  if (kind === "subscription" && isPublicMode(env)) {
    throw new Error(
      "PUBLIC_MODE needs ANTHROPIC_API_KEY (or AI_PROVIDER=mock for a demo): a Claude subscription can't serve other people.",
    );
  }
  if (kind === "api") {
    const key = (env.ANTHROPIC_API_KEY ?? "").trim();
    if (!key) throw new Error("AI_PROVIDER=api needs ANTHROPIC_API_KEY in .env (or use AI_PROVIDER=subscription / auto).");
    return createClaudeProvider(key, opts.claude);
  }
  if (kind === "subscription") return createSubscriptionProvider({ env, ...opts.subscription });
  return createMockProvider(opts.mock);
}

/** Abort upstream work if the client goes away before we answer. */
function abortOnClose(res: Response): AbortSignal {
  const ctrl = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) ctrl.abort();
  });
  return ctrl.signal;
}

export function createApp(opts: AppOptions = {}) {
  const env = opts.env ?? process.env;
  const publicMode = isPublicMode(env);
  const guard = publicMode ? (opts.guard ?? buildGuard(env)) : undefined;
  const provider = createProvider(guard ? { ...opts, claude: { ...opts.claude, onUsage: (u) => guard.recordUsage(u) } } : opts);
  const ownKeyProvider = opts.ownKeyProvider ?? ((key: string) => createClaudeProvider(key, { ...opts.claude, onUsage: undefined }));
  const app = express();
  app.disable("x-powered-by");
  if (publicMode) {
    // Behind the host's proxy (TRUST_PROXY=1 on Render, Fly): count visitors by their real IP, not the proxy's.
    app.set("trust proxy", trustProxySetting(env.TRUST_PROXY));
    app.use((_req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
      res.setHeader("X-Frame-Options", "DENY");
      next();
    });
  }
  app.use(express.json({ limit: "25mb" }));

  /** The route's guard (public mode only). */
  const guarded = (op: AiOp): RequestHandler[] => (guard ? [guardRoute(guard, op)] : []);
  /** The visitor's own key wins over the server's provider. */
  const providerFor = (res: Response): AiProvider => (typeof res.locals.ownKey === "string" ? ownKeyProvider(res.locals.ownKey) : provider);
  /** Public-facing wording for upstream key problems (no talk of .env to visitors). */
  const run = async <T>(res: Response, call: (p: AiProvider, signal?: AbortSignal) => Promise<T>): Promise<T> => {
    const own = typeof res.locals.ownKey === "string";
    // A free preview call runs to the end even if the visitor leaves: an aborted stream never reports its usage,
    // and the budget must count what Anthropic bills. Everything else stops when the visitor goes away.
    const free = !!guard && !own;
    const pending = call(providerFor(res), free ? undefined : abortOnClose(res));
    if (free) res.locals.freeCall = pending;
    try {
      return await pending;
    } catch (err) {
      if (publicMode && err instanceof HttpError && /\((401|403)\)/.test(err.message)) {
        if (!own) console.error(`[api] server key problem: ${err.message}`);
        throw own
          ? new HttpError(400, "Your Anthropic API key was rejected. Check it and paste it again.")
          : new HttpError(503, "The free preview can't reach Claude right now. Try again later, or use your own API key.");
      }
      throw err;
    }
  };

  app.get("/api/health", (_req, res) => {
    const body: HealthResponse = { ok: true, mode: provider.mode, provider: provider.kind };
    if (guard) {
      body.public = {
        botCheck: guard.botCheck,
        turnstileSiteKey: guard.botCheck ? guard.config.turnstileSiteKey : undefined,
        ownKey: guard.config.allowOwnKey,
        limits: { ...guard.config.perDay },
      };
    }
    res.json(body);
  });

  if (guard) {
    app.get("/api/quota", (req, res) => {
      res.json(guard.quota(visitorOf(req)));
    });

    // The browser passed the bot check: verify its token once and hand back a signed session cookie.
    app.post("/api/session", async (req, res) => {
      if (guard.botCheck) {
        const token = typeof req.body?.token === "string" ? req.body.token : "";
        if (!token || !(await guard.verifyToken(token, visitorOf(req)))) throw new HttpError(403, "Bot check failed. Reload the page and try again.");
      }
      const session = guard.issueSession();
      res.cookie(SESSION_COOKIE, session.value, { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: session.maxAgeMs, path: "/" });
      res.json({ ok: true });
    });
  }

  app.post("/api/rooms/from-photos", ...guarded("room"), async (req, res) => {
    const parsed = RoomFromPhotosRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const result = await run(res, (p, signal) => p.roomFromPhotos(parsed.data as RoomFromPhotosRequest, signal));
    res.json(result);
  });

  app.post("/api/products/search", ...guarded("search"), async (req, res) => {
    const parsed = ProductSearchRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    // "under $200" / "hanging lamp" in the text count as filters when the form fields are empty.
    const data = parsed.data as ProductSearchRequest;
    const request = data.exactFilters ? data : withInferredFilters(data);
    const result = await run(res, (p, signal) => p.searchProducts(request, signal));
    // Never offer a listing the client asked to leave out (the product it wants alternatives to).
    const excluded = new Set((request.excludeUrls ?? []).map(cleanUrl).filter(Boolean));
    if (excluded.size) result.candidates = result.candidates.filter((c) => !excluded.has(cleanUrl(c.url)));
    res.json(result);
  });

  app.post("/api/chat", ...guarded("chat"), async (req, res) => {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const result = await run(res, (p, signal) => p.chat(parsed.data as ChatRequest, signal));
    res.json(result);
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" } satisfies ApiError);
  });

  // Production: serve the built web app from the same server (STATIC_DIR=dist), so one service hosts everything.
  const staticDir = env.STATIC_DIR?.trim();
  if (staticDir) {
    const root = path.resolve(staticDir);
    app.use(
      express.static(root, {
        index: false,
        setHeaders: (res, file) => {
          // Vite's hashed assets never change; everything else (index.html, version.json) must be re-checked.
          res.setHeader("Cache-Control", file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
        },
      }),
    );
    app.get("/{*page}", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(root, "index.html"));
    });
  }

  // Express 5 forwards rejected async handlers here.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const { status, message } = describeError(err);
    if (status >= 500) console.error(`[api] ${status}: ${message}`);
    if (res.headersSent) return;
    res.status(status).json({ error: message } satisfies ApiError);
  });

  return app;
}

function buildGuard(env: Record<string, string | undefined>): PublicGuard {
  const config = guardConfig(env);
  const guard = new PublicGuard(config, Date.now, config.turnstileSecretKey ? turnstileVerifier(config.turnstileSecretKey) : undefined);
  setInterval(() => guard.sweep(), 5 * 60_000).unref();
  return guard;
}

/**
 * TRUST_PROXY: how many proxies sit in front of the server (a hop count, or "true"/"false"). Default: none, so a
 * client that reaches the server directly can't pick its own IP with X-Forwarded-For. Hosts with a load balancer
 * (Render, Fly) set it to 1.
 */
export function trustProxySetting(v: string | undefined): number | boolean {
  const raw = (v ?? "").trim().toLowerCase();
  if (raw === "true") return true;
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 ? n : false;
}

function describeError(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  // body-parser errors carry `type` and `status`.
  const e = err as { type?: string; status?: number; message?: string };
  if (e?.type === "entity.too.large") return { status: 413, message: "Request body too large (limit 25 MB). Use smaller photos." };
  if (e?.type === "entity.parse.failed") return { status: 400, message: "Request body is not valid JSON." };
  if (typeof e?.status === "number" && e.status >= 400 && e.status < 500) {
    return { status: e.status, message: e.message ?? "Bad request" };
  }
  return { status: 500, message: err instanceof Error ? err.message : "Internal server error" };
}
