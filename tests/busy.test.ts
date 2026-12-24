// The guard of install.sh and uninstall.sh: what counts as busy, and waiting until it is over. A scripted core in a home of its own.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "baton-busy-")),
  dir = join(home, "Library/Application Support/Baton"),
  FREE = { working: [], timers: 0, terms: 0 },
  WORK = { ...FREE, working: [{ uid: "a" }] };
let answers: any[] = [FREE], // one per question; the last one stays
  silent = false,
  asked = 0;
const core = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req, s) => (req.headers.get("x-baton-token") === "t0k" && s.upgrade(req) ? undefined : new Response("no", { status: 401 })),
  websocket: {
    message(ws, m) {
      const d = JSON.parse(String(m));
      if (silent) return;
      if (d.m !== "status") return void ws.send(JSON.stringify({ id: d.id, r: true }));
      ws.send(JSON.stringify({ id: d.id, r: answers[Math.min(asked++, answers.length - 1)] }));
    },
  },
});
afterAll(() => {
  core.stop(true);
  rmSync(home, { recursive: true, force: true });
});
mkdirSync(dir, { recursive: true });
const point = (c: object) => writeFileSync(join(dir, "core.json"), JSON.stringify(c)),
  here = () => point({ port: core.port, token: "t0k" });
async function busy(now: any[], ...args: string[]) {
  answers = now;
  asked = 0;
  const p = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../scripts/busy.ts"), ...args], {
    env: { ...process.env, HOME: home, BATON_BUSY_EVERY: "40", BATON_BUSY_PATIENCE: "600" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(p.stdout).text()).trim().split("\n");
  return { code: await p.exited, out, asked };
}

test("free, and off when no core is there", async () => {
  here();
  expect(await busy([FREE])).toMatchObject({ code: 0, out: ["free"] });
  point({});
  expect(await busy([WORK])).toMatchObject({ code: 0, out: ["off"] });
  const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") }),
    port = gone.port;
  await gone.stop(true);
  point({ port, token: "t0k" });
  expect(await busy([WORK])).toMatchObject({ code: 0, out: ["off"] });
});
test("busy: agents that work, agents that wait for a timer of their own, open terminals", async () => {
  here();
  expect(await busy([{ ...WORK, working: [{ uid: "a" }, { uid: "b" }], timers: 1 }])).toMatchObject({ code: 1, out: ["2 agents working"] });
  // The timer lives in the agent's process: ending Baton would lose it without a word.
  expect(await busy([{ ...FREE, timers: 1 }])).toMatchObject({ code: 1, out: ["1 agent waiting for a timer"] });
  expect(await busy([{ ...FREE, terms: 2 }])).toMatchObject({ code: 1, out: ["2 terminals open"] });
});
test("a core that listens and does not answer is busy, not off", async () => {
  here();
  silent = true;
  try {
    expect(await busy([FREE])).toMatchObject({ code: 1, out: ["Baton does not answer"] });
  } finally {
    silent = false;
  }
});
test("--wait stays until Baton is free twice in a row, and says once what it waits for", async () => {
  here();
  const r = await busy([WORK, WORK, FREE, { ...FREE, timers: 2 }, FREE, FREE], "--wait");
  expect(r).toMatchObject({ code: 0, asked: 6 });
  expect(r.out).toEqual([
    "Baton is busy: 1 agent working. Waiting until that is done; Ctrl-C gives up.",
    "Baton is busy: 2 agents waiting for a timer. Waiting until that is done; Ctrl-C gives up.",
    "free",
  ]);
  point({});
  expect(await busy([WORK], "--wait")).toMatchObject({ code: 0, out: ["free"] });
});
