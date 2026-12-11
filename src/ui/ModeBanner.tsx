import { useEffect, useState } from "react";
import type { HealthResponse, PublicInfo, QuotaResponse } from "../shared/types";
import { getHealth, getQuota, isAbort } from "./api";
import { getOwnKey, getSavedOwnKey, healthUnavailable, onOwnKeyChange, setOwnKey, startPublicSession } from "./publicSession";

type Health =
  | { state: "loading" }
  | { state: "ok"; mode: HealthResponse["mode"]; provider?: HealthResponse["provider"]; public?: PublicInfo }
  | { state: "offline" };

/** Polls /api/health once on load (and on retry). Starts the hosted preview's bot check when it asks for one. */
function useHealth(): [Health, () => void] {
  const [health, setHealth] = useState<Health>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    getHealth(ctrl.signal)
      .then((h) => {
        startPublicSession(h.public);
        setHealth({ state: "ok", mode: h.mode, provider: h.provider, public: h.public });
      })
      .catch((e) => {
        if (isAbort(e)) return;
        healthUnavailable();
        setHealth({ state: "offline" });
      });
    return () => ctrl.abort();
  }, [attempt]);
  return [health, () => setAttempt((a) => a + 1)];
}

/** The own key in effect (saved and accepted by the host), plus whether one is saved at all. */
function useOwnKey(): { key: string; saved: boolean } {
  const read = () => ({ key: getOwnKey(), saved: Boolean(getSavedOwnKey()) });
  const [state, setState] = useState(read);
  useEffect(() => onOwnKeyChange(() => setState(read())), []);
  return state;
}

export function ModeBanner() {
  const [health, retry] = useHealth();
  const [dismissed, setDismissed] = useState(false);
  if (health.state === "offline") {
    return (
      <div className="banner banner-error" data-testid="mode-banner" data-mode="offline" role="alert">
        <strong>{import.meta.env.DEV ? "API offline — run npm run dev" : "Server unreachable"}</strong>
        <span className="banner-sub">
          {import.meta.env.DEV
            ? "Photo analysis and product search need the local server. You can still plan by hand."
            : "Photo analysis, chat and product search are unavailable for now. You can still plan by hand."}
        </span>
        <button className="banner-btn" data-testid="health-retry-btn" onClick={retry}>
          Retry
        </button>
      </div>
    );
  }
  if (health.state !== "ok") return null;
  if (health.public) return <PublicBanner info={health.public} mock={health.mode === "mock"} />;
  if (dismissed) return null;
  if (health.mode === "mock") {
    return (
      <div className="banner banner-info" data-testid="mode-banner" data-mode="mock" role="status">
        <strong>Demo mode</strong>
        <span className="banner-sub">
          Demo data is on because MOCK_AI or AI_PROVIDER=mock is set. Remove it (and restart) for real photo analysis
          and product search with your Claude subscription (signed-in Claude Code) or an ANTHROPIC_API_KEY.
        </span>
        <button className="banner-btn" aria-label="Dismiss banner" onClick={() => setDismissed(true)}>
          Dismiss
        </button>
      </div>
    );
  }
  if (health.provider === "subscription") {
    return (
      <div className="banner banner-info banner-slim" data-testid="mode-banner" data-mode="subscription" role="status">
        <span className="banner-sub">Using your Claude subscription (Agent SDK credit)</span>
        <button className="banner-btn" aria-label="Dismiss banner" onClick={() => setDismissed(true)}>
          Dismiss
        </button>
      </div>
    );
  }
  return null;
}

/** The hosted preview: what's free today, the privacy line, and the own-key box. */
function PublicBanner({ info, mock }: { info: PublicInfo; mock: boolean }) {
  const { key: ownKey, saved: keySaved } = useOwnKey();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [quota, setQuota] = useState<QuotaResponse | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (ownKey || mock) return;
    const ctrl = new AbortController();
    const load = () =>
      getQuota(ctrl.signal)
        .then(setQuota)
        .catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => {
      ctrl.abort();
      clearInterval(t);
    };
  }, [ownKey, mock]);

  if (editing) {
    return (
      <form
        className="banner banner-info banner-slim"
        data-testid="mode-banner"
        data-mode="public-key"
        onSubmit={(e) => {
          e.preventDefault();
          setOwnKey(draft);
          setDraft("");
          setEditing(false);
        }}
      >
        <span className="banner-sub">
          Paste your Anthropic API key. It stays in this browser and is sent only with your own requests; the server
          never stores it.{" "}
          <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">
            Get a key
          </a>
        </span>
        <input
          className="banner-input"
          type="password"
          autoComplete="off"
          placeholder="sk-ant-..."
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          data-testid="own-key-input"
          autoFocus
        />
        <button className="banner-btn" type="submit" disabled={!draft.trim().startsWith("sk-ant-")}>
          Save
        </button>
        <button className="banner-btn" type="button" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </form>
    );
  }

  if (ownKey) {
    return (
      <div className="banner banner-info banner-slim" data-testid="mode-banner" data-mode="public-own-key" role="status">
        <span className="banner-sub">Using your own Anthropic API key, with no daily limits. Photos aren't stored.</span>
        <button className="banner-btn" onClick={() => setOwnKey("")}>
          Remove key
        </button>
      </div>
    );
  }

  const left = quota?.remaining ?? info.limits;
  const free = mock
    ? "Demo mode: rooms and products are sample data."
    : quota && !quota.budgetLeft
      ? "Today's free preview budget is used up."
      : `Free today: ${plural(left.room, "room from photos", "rooms from photos")}, ${plural(left.search, "product search", "product searches")}, ${plural(left.chat, "chat message", "chat messages")}.`;
  return (
    <div className="banner banner-info banner-slim" data-testid="mode-banner" data-mode={mock ? "public-mock" : "public"} role="status">
      <span className="banner-sub">
        {free}
        {!collapsed && !mock && " Your photos go to Claude to build the room and aren't stored; your plan stays in this browser."}
      </span>
      {!info.ownKey && keySaved && (
        <button className="banner-btn" onClick={() => setOwnKey("")} title="This site no longer accepts visitors' own keys">
          Remove saved key
        </button>
      )}
      {info.ownKey && (
        <button className="banner-btn" onClick={() => setEditing(true)} data-testid="own-key-btn">
          {mock ? "Use my API key for real results" : "Use my own API key"}
        </button>
      )}
      {!collapsed && (
        <button className="banner-btn" aria-label="Shorten banner" onClick={() => setCollapsed(true)}>
          OK
        </button>
      )}
    </div>
  );
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
