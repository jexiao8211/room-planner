// Hosted public preview (server PUBLIC_MODE=1): the visitor's own API key and the one-time bot check.
//
// Own key: kept in this browser's localStorage only, sent with each AI request as the x-anthropic-key header (the
// server uses it for that request and never stores it). Bot check: Cloudflare Turnstile runs once per page load,
// its token is exchanged for a session cookie (POST /api/session), and AI calls wait for that before going out.
import type { PublicInfo } from "../shared/types";

const OWN_KEY_STORAGE = "room-planner:own-anthropic-key";
const listeners = new Set<() => void>();
/** Whether the host accepts visitors' own keys (from /api/health; true until it says otherwise). */
let ownKeyAllowed = true;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function notify(): void {
  for (const fn of listeners) fn();
}

/** The saved key, or "" (also "" when the host has turned own keys off). */
export function getOwnKey(): string {
  return ownKeyAllowed ? (storage()?.getItem(OWN_KEY_STORAGE) ?? "") : "";
}

/** The saved key whether or not the host accepts it (so it can still be removed). */
export function getSavedOwnKey(): string {
  return storage()?.getItem(OWN_KEY_STORAGE) ?? "";
}

export function setOwnKey(key: string): void {
  const s = storage();
  const k = key.trim();
  if (k) s?.setItem(OWN_KEY_STORAGE, k);
  else s?.removeItem(OWN_KEY_STORAGE);
  notify();
}

/** Same-tab changes, plus changes made in another tab (the `storage` event). */
export function onOwnKeyChange(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === OWN_KEY_STORAGE || e.key === null) fn();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

/** Headers for an AI request: the own key when one is saved and the host accepts it. */
export function ownKeyHeaders(): Record<string, string> {
  const k = getOwnKey();
  return k ? { "x-anthropic-key": k } : {};
}

// --- Bot check ---

let resolveHealth: () => void = () => {};
/** False when /api/health failed: the host's own-key setting is unknown, so a saved key isn't sent. */
let healthAnswered = false;
/** Pending until /api/health has answered (or failed): only then are the own-key setting and bot check known. */
const healthKnown = new Promise<void>((r) => (resolveHealth = r));
let resolveReady: () => void = () => {};
/** Pending until AI calls may go out: no bot check needed, or the session exchange has finished. */
const ready = new Promise<void>((r) => (resolveReady = r));
let decided = false;

/** How long an AI call waits for health and the bot check before giving up. */
export const SESSION_WAIT_MS = 20_000;

/** The page never got ready to make AI calls (health or the bot check didn't finish in time). */
export class SessionNotReadyError extends Error {
  constructor() {
    super("Please reload the page: the quick bot check didn't finish.");
    this.name = "SessionNotReadyError";
  }
}

function abortError(): DOMException {
  return new DOMException("The request was aborted.", "AbortError");
}

/**
 * Waits until an AI call may go out, then returns the headers to send with it. Health is awaited first, so whether
 * the visitor's own key counts (the host may turn own keys off) is decided only once the host has said so; with an
 * accepted own key the bot check is skipped, otherwise the session cookie is awaited. Rejects with
 * SessionNotReadyError if that takes longer than `timeoutMs` in total, and with an AbortError at once on abort.
 */
export function prepareAiCall(signal?: AbortSignal, timeoutMs = SESSION_WAIT_MS): Promise<Record<string, string>> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<Record<string, string>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(() => reject(new SessionNotReadyError())), timeoutMs);
    const onAbort = () => finish(() => reject(abortError()));
    function finish(fn: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    healthKnown
      .then(() => {
        const headers = () => (healthAnswered ? ownKeyHeaders() : {});
        const own = headers();
        return own["x-anthropic-key"] ? own : ready.then(headers);
      })
      .then((headers) => finish(() => resolve(headers)));
  });
}

/** /api/health failed: don't hold AI calls back (they will fail with the usual offline error). */
export function healthUnavailable(): void {
  resolveHealth();
  resolveReady();
}

interface TurnstileApi {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
}

function loadTurnstile(): Promise<TurnstileApi> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => (w.turnstile ? resolve(w.turnstile) : reject(new Error("Turnstile did not load")));
    s.onerror = () => reject(new Error("Turnstile did not load"));
    document.head.appendChild(s);
  });
}

/** Called with /api/health's `public` block (undefined when running locally). Runs the bot check if one is needed. */
export function startPublicSession(info: PublicInfo | undefined): void {
  const allowed = info ? info.ownKey : true;
  if (allowed !== ownKeyAllowed) {
    ownKeyAllowed = allowed;
    notify();
  }
  healthAnswered = true;
  resolveHealth();
  if (decided) return;
  decided = true;
  if (!info?.botCheck || !info.turnstileSiteKey || typeof document === "undefined") {
    resolveReady();
    return;
  }
  const siteKey = info.turnstileSiteKey;
  (async () => {
    const api = await loadTurnstile();
    const box = document.createElement("div");
    box.className = "turnstile-box";
    document.body.appendChild(box);
    try {
      const token = await new Promise<string>((resolve, reject) => {
        api.render(box, {
          sitekey: siteKey,
          appearance: "interaction-only",
          callback: resolve,
          "error-callback": () => reject(new Error("Bot check failed")),
        });
      });
      await fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
    } finally {
      box.remove();
    }
  })()
    // The server answers AI calls with a clear "reload the page" error if the cookie never arrived.
    .catch(() => {})
    .finally(resolveReady);
}
