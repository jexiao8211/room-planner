# Room Planner handoff (2026-12-12)

Living version: [Room Planner handoff doc](https://claude.ai/artifact/RDXb5K2znoBX2cXqvFbT1A). This file is a snapshot
for a fresh session that only has the repo.

## Where things stand

The public launch code is in [PR 1](https://github.com/jexiao8211/room-planner/pull/1) (branch
`claude/public-launch`), waiting for review. Nothing is deployed yet.

What PR 1 adds, all behind `PUBLIC_MODE=1`:

| Protection | How it works |
|---|---|
| Per-visitor daily limits | 5 rooms, 3 product searches, 30 chat messages per IP per UTC day, plus 6 calls per minute |
| Daily spend cap | $5/day, counted from each call's real token usage. Free calls run to the end even if the visitor leaves, so their bill is counted |
| Bot check | Cloudflare Turnstile once per page load, swapped for a signed session cookie |
| Bring your own key | A visitor can paste their own Anthropic key (kept in their browser only) and skip all limits |
| Safe defaults | Subscription mode refused in public; no server key means demo mode; X-Forwarded-For ignored unless `TRUST_PROXY` is set |
| Hosting | One Node server serves the built app and the API; `Dockerfile`, `render.yaml`, [DEPLOY.md](DEPLOY.md) |

**Tested:** 885 unit tests; the basics, chat, room-from-photo and product-search E2E specs; a production-mode smoke
run (banner, limits, friendly error for a bad server key, demo chat). All automated review findings are fixed.

**Not tested yet:** the Docker image; the API-key path against a real Anthropic key (its costs are unmeasured);
Turnstile with real keys and the hosted site end to end.

Accepted gap: a call whose stream fails mid-way (network error) can go uncounted. The Console workspace's monthly
spend limit is the backstop.

## Steps to go live (account owner)

- [ ] Review and merge PR 1.
- [ ] Anthropic Console: create a workspace, set a monthly spend limit (for example $30), make an API key in it.
- [ ] Cloudflare Turnstile: add a widget (Managed) for the domain plus `localhost`; copy the site and secret keys.
- [ ] Render: New > Blueprint, pick the repo, paste `ANTHROPIC_API_KEY`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`.
      Starter plan ($7/month, stays awake); the free plan sleeps and resets the limits.
- [ ] Open the `.onrender.com` URL, check the banner says "Free today: ...", run one room, one chat, one search, and
      note the real costs in the Console.
- [ ] Optional custom domain. On Cloudflare DNS keep the record DNS only (grey cloud): its proxy cuts requests at
      100 s and a search takes about 2 minutes.

The first live run is also the first check of the Docker image and the API-key path, so expect a small fix or two.

## Architecture and costs

React 19 + three.js in the browser, Express 5 API, three providers: `api` (Anthropic SDK + key), `subscription`
(Claude Agent SDK on the owner's own plan, never for serving others), `mock` (fixtures). All AI calls use
`claude-opus-5-5`. Plan state lives only in localStorage.

Key files: `server/claude.ts`, `server/subscription.ts`, `server/prompts.ts`, `server/schemas.ts` (zod schemas and the
chat action list), `server/postprocess.ts` and `server/sanitize*.ts`, `server/guard.ts` (public mode),
`src/ui/chat/executeActions.ts`, `src/state/store.ts`.

| AI call | How it works | Settings | Time | Cost |
|---|---|---|---|---|
| Room from photos | One vision call (1 to 3 photos), structured output, rescale to a known measurement, sanity checks | effort high, max 32k out | 18 s | ~$0.04 |
| Chat message | One structured call with message, recent turns, compact scene; returns reply + actions | effort low, cached system prompt, max 16k out | 5 to 17 s | ~$0.02 to $0.06 |
| Product search | Research call with web search (up to 8, resumes on pause), then a structuring call, then page checks | effort medium, max 32k + 16k out | ~2 min 20 s | ~$0.83 |

Costs: subscription path, 2026-10-03, one run each, SDK estimates (not a bill). The API-key path is unmeasured.

## Open decisions

| Decision | Options | Current lean |
|---|---|---|
| Launch before or after new LLM work | Go live first, or build first | Go live first: real costs give evals something true to measure |
| Free-tier limits | Keep current limits and $5/day, or tighten | Keep, revisit after a week of Console data |
| Model per call | Opus 5.5 everywhere, or Sonnet 5.5 / Haiku 5.5 for chat or structuring | Decide from an eval's cost vs quality table |
| Saved state | localStorage only, or accounts + server storage | Stay local until someone asks to share a plan |
| First capability | See below | Chat evals first |

## LLM capability ideas, each with an eval

In recommended order. Idea 1 makes every later idea provable.

| # | Idea | What users get | Eval plan | Pass metric | Size |
|---|---|---|---|---|---|
| 1 | Chat eval harness + model choice | Same chat, cheaper/faster if a smaller model holds up | 40 to 60 commands with start scenes and scene checks; run the real chat call, apply with `executeActions`, grade in code; Opus 5.5 vs Sonnet 5.5 vs Haiku 5.5 at a few efforts | Pass rate, $/message, s/message | 2 to 3 days |
| 2 | "Design this room for me" agent | One brief becomes a laid-out room with real products | Tool loop over existing actions + search; 15 briefs; code checks (budget, overlaps, door/walkway clearance ~0.9 m, items present) + LLM judge on a render | Constraint pass rate, judge score, $ and time | 1 to 2 weeks |
| 3 | Look-and-fix loop | Claude fixes floating items, blocked doors, odd scale from a render | 30 seeded broken scenes | Fixed vs newly introduced problems | 3 to 5 days |
| 4 | Better room from photos | Closer true size, fewer manual edits | Rooms of known size rendered in the app's three.js scene + 3 to 5 real rooms with tape-measured truth | Size error %, openings found, furniture recall | 3 to 5 days |
| 5 | Faster, cheaper product search | Under a minute, under $0.30 | 20 constrained queries; code checks price, fit, live link, category; fewer searches, smaller structuring model | Constraint precision, $ and s per search | 3 to 5 days |
| 6 | Taste requests ("make it cozier") | Subjective edits that feel right | 20 vague requests; pairwise LLM judge on before/after renders + 10 human spot checks | Judge win rate, agreement with human | 2 to 3 days |
| 7 | Per-message model routing | Simple commands on a small model | Reuse idea 1's set | Same pass rate as all-Opus at lower $ | 1 to 2 days after idea 1 |

Eval rules: keep sets in `evals/`, one command per run, print a results table, never hit the real API from CI, print
the expected cost before a paid run.

## Starting in a fresh session

`npm install`, `npm test` (Vitest, no network), `npm run e2e` (Playwright, mocks), `npm run dev` (app on
http://localhost:5173, API on 8787); `AI_PROVIDER=mock` for no Claude at all. Read `SPEC.md`, `CHAT-SPEC.md`,
`ROUND3-SPEC.md`, then the README's "How it works".

- Chat actions are checked on the server (`server/sanitizeChat.ts`) and applied as one undo step in the browser;
  reuse the action list in `server/schemas.ts` for new capabilities.
- E2E runs rewrite `docs/screenshots/`; `git checkout -- docs/screenshots` before committing unless intended.
- Tests never call the real API (`server/test-setup.ts`); live checks are manual and their cost is written down.
