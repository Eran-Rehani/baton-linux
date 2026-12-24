// Starts a real core with scripted agents in its own home folder. No model, no network.
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHome } from "./home.ts";
export const home = realpathSync(mkdtempSync(join(tmpdir(), "baton-live-"))),
  data = join(home, "Library/Application Support/Baton"),
  h = makeHome(home, process.execPath, { fakeClaude: true }),
  th = join(h.wb, "simulations"),
  TOKEN = "t".repeat(32);
let core: any,
  port = 0,
  ws: WebSocket,
  n = 0;
const waits = new Map<number, any>(),
  S = new Map<string, any>(),
  events: any[] = [];
export { S, events };
export const call = (m: string, p: any = {}) =>
    new Promise<any>((ok, no) => {
      waits.set(++n, { ok, no });
      ws.send(JSON.stringify({ id: n, m, p }));
    }),
  until = async <T>(f: () => T, ms = 6000): Promise<NonNullable<T>> => {
    const t = Date.now();
    for (;;) {
      const r = f();
      if (r) return r as any;
      if (Date.now() - t > ms) throw new Error("timeout: " + f.toString().slice(0, 120));
      await Bun.sleep(15);
    }
  };
export const idle = (u: string) => until(() => S.get(u)?.status === "idle" && S.get(u)),
  start = async (account: string, prompt: string, x: any = {}) => call("start", { account, cwd: th, prompt, ...x }),
  items = async (u: string) => (await call("open", { uid: u })).items as any[],
  /** Sends, then waits until the answer is in the transcript. */ say = async (u: string, text: string, answer = "You said " + text) => {
    await call("send", { uid: u, text });
    return has(u, answer);
  },
  has = async (u: string, text: string, ms = 6000) => {
    const t = Date.now();
    for (;;) {
      const it = await items(u);
      if (it.some((i) => i.text === text) && S.get(u)?.status === "idle") return it;
      if (Date.now() - t > ms) throw new Error(`no "${text}" in ${JSON.stringify(it.map((i) => i.text || i.title))} (${S.get(u)?.status})`);
      await Bun.sleep(25);
    }
  },
  last = (dir: string) => JSON.parse(readFileSync(join(home, dir, "last-run.json"), "utf8"));
/** More environment for the core, set by a test file before up(). */
export const extra: Record<string, string> = {};
export async function up() {
  core = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../core/main.ts")], {
    env: {
      PATH: process.env.PATH!,
      HOME: home,
      BATON_DATA: data,
      BATON_TOKEN: TOKEN,
      BATON_KEEP: "1",
      BATON_TAILSCALE: join(home, "no-tailscale"), // never the real network
      ANTHROPIC_API_KEY: "must-not-leak",
      CLAUDE_CODE_SSE_PORT: "1",
      BATON_UI: existsSync(join(import.meta.dir, "../dist/ui/app.js"))
        ? join(import.meta.dir, "../dist/ui")
        : join(import.meta.dir, "../ui"),
      ...extra,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  await until(() => existsSync(join(data, "core.json")), 9000);
  await Bun.sleep(60);
  port = JSON.parse(readFileSync(join(data, "core.json"), "utf8")).port;
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-baton-token": TOKEN } } as any);
  ws.onmessage = (e) => {
    const d = JSON.parse(String(e.data));
    if (d.t) {
      events.push(d);
      if (d.t === "sessions") for (const s of d.list) S.set(s.uid, s);
      if (d.t === "gone") S.delete(d.uid); // also the names that sessions have until their agent has chosen one
    } else {
      const w = waits.get(d.id);
      waits.delete(d.id);
      d.e ? w.no(Object.assign(new Error(d.e), { v: d.v })) : w.ok(d.r);
    }
  };
  await new Promise((ok) => (ws.onopen = ok));
  for (let i = 0; i < 80 && (await call("boot")).indexing; i++) await Bun.sleep(100);
  for (const s of (await call("boot")).sessions) S.set(s.uid, s);
}
export const down = async () => {
  ws?.close();
  core?.kill();
  await core?.exited;
  rmSync(home, { recursive: true, force: true });
};
export const portOf = () => port;
