// What the owner keeps for their own use: agents stop there, ask before going on, and scheduled messages wait for the reset.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { S, call, data, down, events, has, idle, items, start, th, until, up } from "./harness.ts";
beforeAll(() => {
  writeFileSync(join(data, "prefs.json"), JSON.stringify({ floorPct: 30, theme: "dark" })); // as version 1.0 left it
  return up();
}, 15000);
afterAll(down);
const rank = async (id: string) => (await call("rank", { cwd: th })).find((r: any) => r.account === id);
const refused = (p: Promise<any>) =>
  p.then(
    () => null,
    (e: any) => e.v?.confirm,
  );

test("only the OpenAI subscription has a reserve, and the old common floor is gone", async () => {
  const p = (await call("boot")).prefs;
  expect(p.reserve).toEqual({ "openai-plus": { week: 20, five: 20 } });
  expect(p.floorPct).toBeUndefined();
  expect(p.theme).toBe("dark");
});
test("a running turn stops at the reserve; going on takes one yes until the reset", async () => {
  await call("prefs", { reserve: { "claude-1": { week: 0, five: 70 } } });
  const u = await start("claude-1", "long job"); // its reading says 96 % left; the turn itself reports 67 %
  await until(() => events.some((e) => e.t === "notify" && e.uid === u && e.body.includes("reserve")));
  await idle(u);
  const n = (await items(u)).find((i) => i.k === "note");
  expect(n.text).toBe("Stopped at your reserve");
  expect(n.body).toContain("you keep 70%");
  expect((await rank("claude-1")).state).toBe("kept");
  const ask = await refused(call("send", { uid: u, text: "go on" }));
  expect(ask.map((c: any) => c.title)).toEqual(["Use your reserve?"]);
  expect((await items(u)).some((i) => i.text === "go on")).toBe(false);
  const confirm = ask.map((c: any) => c.key);
  await call("send", { uid: u, text: "go on", confirm });
  await has(u, "You said go on");
  await call("send", { uid: u, text: "and on" }); // not asked again
  await has(u, "You said and on");
  const v = await start("claude-1", "a new one");
  await has(v, "You said a new one");
}, 20000);
test("a scheduled message waits for the reset, and can be sent now after a yes", async () => {
  await call("prefs", { reserve: { "claude-2": { week: 0, five: 99 } } });
  const target = [...S.values()].find((s) => s.account === "claude-2" && s.status === "idle")!,
    before = (await call("boot")).quotas.find((q: any) => q.account === "claude-2").windows.find((w: any) => w.span === 300).resetsAt;
  expect(await refused(start("claude-2", "new"))).toHaveLength(1);
  const first = await start("claude-1", "first");
  const t = await call("trigger", {
    when: { type: "session", uid: first },
    do: { type: "send", uid: target.uid, text: "later" },
    label: "later",
  });
  await has(first, "You said first");
  const mine = async () => (await call("boot")).triggers.find((x: any) => x.id === t.id);
  let x = await mine();
  for (let i = 0; i < 100 && !(x.dueAt > 0); i++) {
    await Bun.sleep(30);
    x = await mine();
  }
  expect(x).toMatchObject({ state: "armed", when: { type: "time" } });
  expect(Math.abs(x.dueAt - before - 60_000)).toBeLessThan(5000);
  const ask = await refused(call("fireTrigger", { id: t.id }));
  expect(ask).toHaveLength(1);
  expect((await mine()).state).toBe("armed");
  await call("fireTrigger", { id: t.id, confirm: ask.map((c: any) => c.key) });
  await has(target.uid, "You said later");
  expect((await mine()).state).toBe("fired");
}, 20000);
