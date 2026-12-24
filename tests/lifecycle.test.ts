// The core lives exactly as long as there is a reason: a window, a working agent, or (in the background) something scheduled.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHome } from "./home.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((d) => rmSync(d, { recursive: true, force: true })));
async function boot(grace = 900) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "baton-life-"))),
    data = join(home, "Library/Application Support/Baton"),
    h = makeHome(home, process.execPath, { fakeClaude: true });
  homes.push(home);
  const core = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../core/main.ts")], {
    env: { PATH: process.env.PATH!, HOME: home, BATON_DATA: data, BATON_GRACE: String(grace) },
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let i = 0; i < 300 && !existsSync(join(data, "core.json")); i++) await Bun.sleep(20);
  await Bun.sleep(80);
  const c = JSON.parse(readFileSync(join(data, "core.json"), "utf8")),
    ws = new WebSocket(`ws://127.0.0.1:${c.port}/ws`, { headers: { "x-baton-token": c.token } } as any),
    waits = new Map<number, any>(),
    S = new Map<string, any>();
  await new Promise((ok) => (ws.onopen = ok));
  let n = 0;
  ws.onmessage = (e) => {
    const d = JSON.parse(String(e.data));
    if (d.t === "sessions") for (const s of d.list) S.set(s.uid, s);
    else if (d.id && !d.t) {
      const w = waits.get(d.id);
      d.e ? w.no(new Error(d.e)) : w.ok(d.r);
    }
  };
  const call = (m: string, p: any = {}) =>
    new Promise<any>((ok, no) => {
      waits.set(++n, { ok, no });
      ws.send(JSON.stringify({ id: n, m, p }));
    });
  for (let i = 0; i < 80 && (await call("boot")).indexing; i++) await Bun.sleep(50);
  return {
    core,
    call,
    ws,
    S,
    th: join(h.wb, "simulations"),
    data,
    ended: (ms: number) => Promise.race([core.exited.then(() => true), Bun.sleep(ms).then(() => false)]),
  };
}

test.concurrent(
  "no window and nothing to do: it ends by itself and removes its key",
  async () => {
    const b = await boot();
    expect(await b.ended(1500)).toBe(false);
    b.ws.close();
    expect(await b.ended(5000)).toBe(true);
    expect(JSON.parse(readFileSync(join(b.data, "core.json"), "utf8")).token).toBeUndefined();
  },
  20000,
);
test.concurrent(
  "the window closes while an agent works: the agent finishes first",
  async () => {
    const b = await boot();
    await b.call("start", { account: "claude-2", cwd: b.th, prompt: "long job" }); // about four seconds
    await Bun.sleep(300);
    await b.call("quit", { mode: "background" });
    b.ws.close();
    expect(await b.ended(2600)).toBe(false);
    expect(await b.ended(9000)).toBe(true);
  },
  25000,
);
test.concurrent(
  "something scheduled keeps it alive in the background; Stop and Quit ends it at once",
  async () => {
    const b = await boot();
    await b.call("trigger", {
      when: { type: "time", at: Date.now() + 3600_000 },
      do: { type: "start", spec: { account: "claude-2", cwd: b.th, prompt: "later" } },
      label: "later",
    });
    await b.call("quit", { mode: "background" });
    b.ws.close();
    expect(await b.ended(3000)).toBe(false);
    const c = JSON.parse(readFileSync(join(b.data, "core.json"), "utf8")),
      ws = new WebSocket(`ws://127.0.0.1:${c.port}/ws`, { headers: { "x-baton-token": c.token } } as any);
    await new Promise((ok) => (ws.onopen = ok));
    ws.send(JSON.stringify({ id: 1, m: "quit", p: { mode: "stop" } }));
    expect(await b.ended(4000)).toBe(true);
  },
  20000,
);
