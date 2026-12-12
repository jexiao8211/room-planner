// Entry point: `tsx server/index.ts` (npm run dev:api).
import dotenv from "dotenv";
import { createApp } from "./app";
import { isUnknownProviderSetting, resolveProvider, type ProviderKind } from "./provider";
import { guardConfig, isPublicMode } from "./guard";

dotenv.config({ quiet: true });

// API_PORT locally; hosts such as Render and Fly set PORT.
const port = Number(process.env.API_PORT) || Number(process.env.PORT) || 8787;

const DESCRIBE: Record<ProviderKind, string> = {
  api: "live: Claude API (ANTHROPIC_API_KEY)",
  subscription: "live: your Claude subscription via the Claude Agent SDK (Claude Code login, no API key)",
  mock: "mock: demo data (MOCK_AI=1 or AI_PROVIDER=mock)",
};

if (isUnknownProviderSetting(process.env)) {
  console.warn(`[api] unknown AI_PROVIDER "${process.env.AI_PROVIDER}"; using auto (api | subscription | mock | auto).`);
}

let app: ReturnType<typeof createApp>;
try {
  app = createApp();
} catch (err) {
  console.error(`[api] failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const server = app.listen(port, () => {
  console.log(`[api] listening on http://localhost:${port} (${DESCRIBE[resolveProvider(process.env)]})`);
  if (isPublicMode(process.env)) {
    const c = guardConfig(process.env);
    console.log(
      `[api] public mode: per visitor per day ${c.perDay.chat} chats, ${c.perDay.room} rooms, ${c.perDay.search} searches; ` +
        `$${c.dailyBudgetUsd}/day budget; bot check ${c.turnstileSecretKey ? "on" : "OFF (set TURNSTILE_SECRET_KEY)"}; ` +
        `own keys ${c.allowOwnKey ? "allowed" : "off"}${process.env.STATIC_DIR ? `; serving ${process.env.STATIC_DIR}` : ""}`,
    );
  }
});
// Photo analysis and web research can take a couple of minutes; don't let Node cut them off.
server.requestTimeout = 10 * 60 * 1000;
server.headersTimeout = 65 * 1000;
server.on("error", (err) => {
  console.error(`[api] failed to start: ${err.message}`);
  process.exit(1);
});
