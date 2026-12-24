import { join } from "node:path";
import { loadAccounts, loadPrefs } from "./config.ts";
import { openDb } from "./db.ts";
import * as hub from "./hub.ts";
import { beginQuota, live } from "./quota.ts";
import { beginRelay } from "./relay.ts";
import { VERSION, stop } from "./api.ts";
import { beginGateway } from "./gateway.ts";
import { beginConnections, credential } from "./connections/connect.ts";
import { beginMachines } from "./machines/index.ts";
import { serve } from "./server.ts";
import { refreshSystems } from "./systems.ts";
import { DATA, alive, ensureDir, loadLoginPath, log, readJson } from "./util.ts";

if (process.argv.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
// Git asks for the key of an Overleaf project. Nothing else happens in this process, and nothing is written down.
const cred = process.argv.indexOf("credential");
if (cred > 0) {
  process.stdout.write(await credential(process.argv[cred + 1] || "", process.argv[cred + 2] || "", await Bun.stdin.text()));
  process.exit(0);
}
ensureDir(DATA);
const cur = readJson(join(DATA, "core.json"));
if (!process.argv.includes("index") && cur?.pid && cur.pid !== process.pid && alive(cur.pid)) {
  try {
    const r = await fetch(`http://127.0.0.1:${cur.port}/index.html`, {
      headers: { "x-baton-token": cur.token },
      signal: AbortSignal.timeout(1500),
    });
    if (r.status !== 401 && r.status !== 421) {
      console.log("already running");
      process.exit(0);
    }
  } catch {}
}
process.on("uncaughtException", (e) => log("uncaught", e));
process.on("unhandledRejection", (e) => log("unhandled", e as Error));
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => stop());
process.on("SIGHUP", () => {});
await loadLoginPath();
loadPrefs();
loadAccounts();
openDb();
hub.setLimitSink((a, l) => live(a, l));
if (!process.argv.includes("index")) beginQuota();
if (process.argv.includes("index")) {
  await hub.indexOnce();
  process.exit(0);
}
beginConnections();
const s = serve();
log("core", VERSION, "port", s.port, "pid", process.pid);
console.log(`ready ${s.port}`);
hub.begin().catch((e) => log("start", e));
beginMachines();
beginRelay();
beginGateway();
refreshSystems().catch(() => {});
setInterval(() => refreshSystems(50_000).catch(() => {}), 60_000);
