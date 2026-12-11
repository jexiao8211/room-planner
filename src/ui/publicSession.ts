// Hosted public preview (server PUBLIC_MODE=1): the visitor's own API key and the one-time bot check.
//
// Own key: kept in this browser's localStorage only, sent with each AI request as the x-anthropic-key header (the
// server uses it for that request and never stores it). Bot check: Cloudflare Turnstile runs once per page load,
// its token is exchanged for a session cookie (POST /api/session), and AI calls wait for that before going out.
import type { PublicInfo } from "../shared/types";

const OWN_KEY_STORAGE = "room-planner:own-anthropic-key";
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function getOwnKey(): string {
  return storage()?.getItem(OWN_KEY_STORAGE) ?? "";
}

export function setOwnKey(key: string): void {
  const s = storage();
  const k = key.trim();
  if (k) s?.setItem(OWN_KEY_STORAGE, k);
  else s?.removeItem(OWN_KEY_STORAGE);
  for (const fn of listeners) fn();
}

export function onOwnKeyChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Headers for an AI request: the own key when one is saved. */
export function ownKeyHeaders(): Record<string, string> {
  const k = getOwnKey();
  return k ? { "x-anthropic-key": k } : {};
}

// --- Bot check ---

let ready: Promise<void> = Promise.resolve();
let started = false;

/** Resolves once the session cookie is set (immediately when no bot check is needed). Gives up after 20 s. */
export function sessionReady(): Promise<void> {
  return Promise.race([ready, new Promise<void>((r) => setTimeout(r, 20_000))]);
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

/** Start the bot check once, when /api/health says the server wants one. */
export function startPublicSession(info: PublicInfo | undefined): void {
  if (started || !info?.botCheck || !info.turnstileSiteKey || typeof document === "undefined") return;
  started = true;
  const siteKey = info.turnstileSiteKey;
  ready = (async () => {
    const api = await loadTurnstile();
    const box = document.createElement("div");
    box.className = "turnstile-box";
    document.body.appendChild(box);
    const token = await new Promise<string>((resolve, reject) => {
      api.render(box, {
        sitekey: siteKey,
        appearance: "interaction-only",
        callback: resolve,
        "error-callback": () => reject(new Error("Bot check failed")),
      });
    });
    await fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
    box.remove();
  })().catch(() => {
    // The server answers AI calls with a clear "reload the page" error if the cookie never arrived.
  });
}
