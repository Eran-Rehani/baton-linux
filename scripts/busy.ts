// Is the installed Baton doing something that must not be interrupted? Prints "free", "off", or what is going on; exit code 1 when busy.
// --wait stays until Baton is free and says what it is waiting for. --close: see below.
import { homedir } from "node:os";
import { join } from "node:path";

// --close: first ends the access of phones, which also takes back Baton's entry in Tailscale. Used before uninstalling.
const close = process.argv.includes("--close"),
  wait = process.argv.includes("--wait"),
  every = +(process.env.BATON_BUSY_EVERY || 10_000),
  patience = +(process.env.BATON_BUSY_PATIENCE || 4000);
const count = (n: number, what: string) => `${n} agent${n > 1 ? "s" : ""} ${what}`;

/** One look: "off", "free", or in words what must not be interrupted. */
async function look(close: boolean): Promise<string> {
  const base =
    process.env.BATON_DATA ||
    (process.platform === "darwin"
      ? join(homedir(), "Library/Application Support/Baton")
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "baton"));
  const c = await Bun.file(join(base, "core.json"))
    .json()
    .catch(() => null);
  if (!c?.port || !c.token) return "off";
  return new Promise((done) => {
    const ws = new WebSocket(`ws://127.0.0.1:${c.port}/ws`, { headers: { "x-baton-token": c.token } } as any);
    const end = (s: string) => {
      clearTimeout(t);
      ws.onerror = ws.onmessage = null;
      try {
        ws.close();
      } catch {}
      done(s);
    };
    // Nobody listens: Baton is not running. Somebody listens and stays silent: it runs, and is too busy to say what it does.
    const t = setTimeout(() => end("Baton does not answer"), patience);
    ws.onerror = () => end("off");
    ws.onopen = () => ws.send(JSON.stringify(close ? { id: 0, m: "phonesOn", p: { on: false } } : { id: 1, m: "status" }));
    ws.onmessage = (e) => {
      const d = JSON.parse(String(e.data));
      if (close && d.id === 0) return ws.send(JSON.stringify({ id: 1, m: "status" }));
      if (d.id !== 1) return;
      const n = d.r?.working?.length || 0,
        // A timer of an agent lives in its process (hub.ts, `active`): ending Baton would lose it without a word.
        w = d.r?.timers || 0,
        o = d.r?.terms || 0;
      end(n ? count(n, "working") : w ? count(w, "waiting for a timer") : o ? `${o} terminal${o > 1 ? "s" : ""} open` : "free");
    };
  });
}
const idle = (s: string) => s === "free" || s === "off";

if (!wait) {
  const s = await look(close);
  console.log(s);
  process.exit(idle(s) ? 0 : 1);
}
// Free twice in a row: a turn that follows another at once (a queued message, a cross-check sent back) is not cut in between.
let said = "",
  calm = 0;
for (;;) {
  const s = await look(false);
  if (s === "off" || (s === "free" && ++calm > 1)) break;
  if (s !== "free") {
    calm = 0;
    if (s !== said) console.log(`Baton is busy: ${s}. Waiting until that is done; Ctrl-C gives up.`);
    said = s;
  }
  await Bun.sleep(calm ? Math.min(every, 3000) : every);
}
console.log("free");
process.exit(0);
export {};
