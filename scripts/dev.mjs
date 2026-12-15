// Runs the API and the web app together: `npm run dev` (tsx watch + vite dev server) or, with the
// `preview` argument, `npm start` (tsx + vite preview of release/, the last `npm run deploy:local`).
//
// Dev mode takes two optional flags, for a second copy next to one that holds the default ports (5173 / 8787):
//   node scripts/dev.mjs --port 5183 --api-port 8797
// `--port` is the web port (strict: it fails instead of picking another); `--api-port` is the API's, handed to
// both children as API_PORT (the API listens on it, vite proxies /api to it).
//
// The API's stdin is detached on purpose. On Windows, when the API inherited an open pipe as stdin (as it
// does under `concurrently` or any tool that pipes a server's stdio), it froze the moment the Claude
// Agent SDK started its claude.exe child: no child appeared and the event loop stopped answering. With
// stdin ignored (or a real terminal) the same request completes in ~20-40 s.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const isWin = process.platform === "win32";
// The children find server/index.ts, vite.config.ts and .env from the repo root, wherever this was started from.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const preview = args[0] === "preview";

/** The port given after `name`, or null when the flag is absent. A flag without a usable port stops the script. */
function portFlag(name) {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const port = Number(args[i + 1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[dev] ${name} needs a port number (1-65535).`);
    process.exit(1);
  }
  return String(port);
}

const webPort = preview ? null : portFlag("--port");
const apiPort = preview ? null : portFlag("--api-port");
// Without --api-port the children get this process's own environment, as before.
const env = apiPort ? { ...process.env, API_PORT: apiPort } : process.env;
const viteArgs = preview ? ["vite", "preview", "--port", "5173", "--outDir", "release"] : webPort ? ["vite", "--port", webPort, "--strictPort"] : ["vite"];

const children = [
  spawn("npx", preview ? ["tsx", "server/index.ts"] : ["tsx", "watch", "server/index.ts"], { cwd: root, env, stdio: ["ignore", "inherit", "inherit"], shell: isWin }),
  spawn("npx", viteArgs, { cwd: root, env, stdio: "inherit", shell: isWin }),
];

let stopping = false;
function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.exitCode !== null || child.pid === undefined) continue;
    // With shell: true the pid is the shell; kill the whole tree on Windows.
    if (isWin) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill("SIGTERM");
  }
  setTimeout(() => process.exit(code), 500);
}

for (const child of children) child.on("exit", (code) => stopAll(code ?? 0));
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));
