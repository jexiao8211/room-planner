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

let resolveReady: () => void = () => {};
/** Pending until /api/health has answered: only then is it known whether a bot check is needed. */
const ready = new Promise<void>((r) => (resolveReady = r));
let decided = false;

function abortError(): DOMException {
  return new DOMException("The request was aborted.", "AbortError");
}

/**
 * Resolves once AI calls may go out: right away when no bot check is needed, otherwise once the session cookie is
 * set. Gives up waiting after 20 s (the server then answers with a clear error). Rejects at once on abort.
 */
export function sessionReady(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, 20_000);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    function done() {
      cleanup();
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    ready.then(done);
  });
}

/** /api/health failed: don't hold AI calls back (they will fail with the usual offline error). */
export function healthUnavailable(): void {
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
