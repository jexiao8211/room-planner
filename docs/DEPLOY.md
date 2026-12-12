# Hosting Room Planner for other people

One server serves both the web app and the API. Public mode (`PUBLIC_MODE=1`, on in the Docker image) adds the
protections a public link needs:

| Protection | What it does | Setting (default) |
|---|---|---|
| Daily limits per visitor | Free calls per IP per UTC day | `LIMIT_ROOM_PER_DAY` (5), `LIMIT_SEARCH_PER_DAY` (3), `LIMIT_CHAT_PER_DAY` (30) |
| Burst limit | AI calls per IP per rolling minute | `LIMIT_PER_MINUTE` (6) |
| Daily spend cap | Free calls stop once today's real token cost on the server key, plus calls still running, reaches the cap | `DAILY_BUDGET_USD` (5) |
| Bot check | Cloudflare Turnstile once per visit; AI calls without its session cookie get 401 | `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` (off until set) |
| Own key | Visitors can paste their own Anthropic key: no limits, their bill. Kept in their browser, sent per request, never stored or logged | `ALLOW_OWN_KEY` (on) |

Without `ANTHROPIC_API_KEY` the public server runs as a demo with sample data (visitors can still bring a key). The
Claude subscription mode is refused in public mode: it is for your own use only.

The limits and the spend counter live in memory, so they reset when the server restarts. **Also set a monthly
spend limit on the key's workspace in the Anthropic Console**: that is the hard backstop.

## Deploy on Render (about 15 minutes)

1. Anthropic Console: create a workspace (for example "room-planner-public"), set its monthly spend limit (for
   example $30), and create an API key in it.
2. Cloudflare dashboard, Turnstile: add a widget for your domain (and `localhost` for testing), mode "Managed".
   Copy the site key and the secret key.
3. Render: New > Blueprint, pick this repository. Render reads `render.yaml` and asks for `ANTHROPIC_API_KEY`,
   `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. `SESSION_SECRET` is generated. The Starter plan stays awake;
   the free plan sleeps when idle (about a minute to wake) and resets the limits each time.
4. Open the `.onrender.com` URL and check the banner says "Free today: ...". Try one room from a photo.
5. Custom domain (optional): Render > Settings > Custom Domains, for example `rooms.datafawn.dev`, then add the
   CNAME it shows at your DNS provider. If the DNS is on Cloudflare, leave the record **DNS only (grey cloud)**:
   Cloudflare's proxy ends requests after 100 seconds and a product search takes about 2 minutes.

Any host that runs a Docker image works the same way (Fly.io, Railway, Cloud Run): build the `Dockerfile`, set the
same variables (with `TRUST_PROXY=1` behind the host's load balancer), and route traffic to port 8080 (or set `PORT`).

## Run the public build on your computer

```bash
npm run build
PUBLIC_MODE=1 STATIC_DIR=dist API_PORT=8080 npx tsx server/index.ts
```

Open http://localhost:8080. Leave out `ANTHROPIC_API_KEY` for the demo, or set it to try real calls (with your own
limits applied).

## All settings

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_MODE` | off (on in Docker) | Turn on the protections above |
| `STATIC_DIR` | unset (`dist` in Docker) | Serve the built web app from this folder |
| `PORT` / `API_PORT` | 8787 | Port to listen on (`API_PORT` wins) |
| `TRUST_PROXY` | none (1 in `render.yaml`) | Proxies in front of the server, so the visitor's real IP is counted. Leave unset when visitors reach the server directly, or they could fake their IP |
| `DAILY_BUDGET_USD` | 5 | Daily spend cap on the server key |
| `RESERVE_ROOM_USD` / `RESERVE_SEARCH_USD` / `RESERVE_CHAT_USD` | 0.75 / 2 / 0.35 | Held against the budget while a call runs, then replaced by the call's real billed usage. Free calls run to the end even if the visitor leaves, so their usage is counted; a call whose stream fails mid-way (a network error) can go uncounted, which is what the Console workspace's monthly spend limit is there for. Sized to the most a room or chat call can bill (its output-token cap); a search has no tight cap, so $2 is about 2.4x a typical one |
| `PRICE_INPUT_PER_MTOK` / `PRICE_OUTPUT_PER_MTOK` | 4 / 20 | Claude Opus 5.5 prices used to count spend |
| `PRICE_CACHE_WRITE_PER_MTOK` / `PRICE_CACHE_READ_PER_MTOK` | 5 / 0.2 | Prompt-cache prices |
| `PRICE_PER_WEB_SEARCH` | 0.01 | Web search price per search |
| `SESSION_SECRET` | random per start | Signs the bot-check cookie |
| `SESSION_HOURS` | 12 | How long a bot check lasts |
