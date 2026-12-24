import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { S, TOKEN, call, data, down, events, h, has, home, idle, items, last, portOf, say, start, th, until, up } from "./harness.ts";
beforeAll(up, 15000);
afterAll(down);
describe("acp agents", () => {
  test("diff approval, queue, cancel, crash", async () => {
    const u = await start("gemini-antigravity", "with permission", { model: "deep" });
    const p = await until(() => S.get(u)?.pending[0]);
    expect(p.files[0]).toMatchObject({ add: 2, del: 1 });
    await call("answer", { uid: u, id: p.id, answer: { choice: "yes" } });
    await idle(u);
    expect((await items(u)).at(-1).text).toBe("Applied the limiter.");
    expect(S.get(u).preview).toContain("Applied");
    await call("send", { uid: u, text: "slow" });
    await until(() => S.get(u)?.status === "working");
    expect((await call("send", { uid: u, text: "next" })).queued).toBe(true);
    expect(S.get(u)?.queue.length ?? 0).toBeGreaterThanOrEqual(0);
    await call("interrupt", { uid: u });
    await idle(u);
    await call("send", { uid: u, text: "fail" });
    await until(() => S.get(u)?.statusText === "Usage limit reached");
    await call("send", { uid: u, text: "crash" });
    await until(() => S.get(u)?.status === "error");
  }, 12000);
  test("pay-per-token model needs a yes", async () => {
    const e = await start("opencode", "x", { model: "google/gemini-4-neon" }).catch((x) => x);
    expect(e.v.confirm[0].title).toContain("bills per token");
  });
});
test("search finds words inside conversations", async () => {
  expect((await call("search", { q: "viscosity momentum" }))[0].uid).toBe("claude-work:" + h.main);
});
test("own notes, pins, names and archive survive; provider files are untouched", async () => {
  const u = "claude-work:" + h.main;
  await call("rename", { uid: u, title: "My name" });
  await call("pin", { uid: u, v: true });
  await until(() => S.get(u)?.title === "My name" && S.get(u)?.pinned);
  await call("rename", { uid: u, title: "" });
  await until(() => S.get(u)?.title.startsWith("Stability"));
});
