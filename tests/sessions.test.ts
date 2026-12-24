import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { S, TOKEN, call, data, down, events, h, has, home, idle, items, last, portOf, say, start, th, until, up } from "./harness.ts";
beforeAll(up, 15000);
afterAll(down);
describe("security", () => {
  const get = (p: string, hd: any = {}) => fetch(`http://127.0.0.1:${portOf()}${p}`, { headers: hd });
  const ok = { "x-baton-token": TOKEN };
  test("nothing without the token, a foreign origin or host", async () => {
    expect((await get("/")).status).toBe(401);
    expect((await get("/?t=wrong")).status).toBe(401);
    expect((await get("/index.html", ok)).status).toBe(200);
    expect((await get("/index.html", { ...ok, origin: "https://evil.example" })).status).toBe(403);
    expect((await get("/index.html", { ...ok, host: "evil.example" })).status).toBe(421);
    expect((await get("/ws", { upgrade: "websocket" })).status).toBe(401);
  });
  test("no path escapes and only images are served", async () => {
    expect((await get("/..%2f..%2fpackage.json", ok)).status).toBe(404);
    expect((await get("/file?path=/etc/passwd", ok)).status).toBe(404);
    expect((await get("/file?path=" + encodeURIComponent(join(home, ".claude.json")), ok)).status).toBe(404);
    expect(
      (await fetch(`http://127.0.0.1:${portOf()}/upload`, { method: "POST", headers: { ...ok, "content-type": "text/html" }, body: "x" }))
        .status,
    ).toBe(415);
  });
  test("unknown and inherited method names are refused", async () => {
    for (const m of ["nope", "constructor", "__proto__", "toString"]) expect(call(m)).rejects.toThrow("Unknown request");
  });
  test("private files", () => {
    for (const f of ["core.json", "baton.db"]) expect(Bun.file(join(data, f)).size).toBeGreaterThan(0);
    expect(statSync(join(data, "core.json")).mode & 0o77).toBe(0);
    expect(statSync(join(data, "baton.db")).mode & 0o77).toBe(0);
  });
});
describe("claude sessions", () => {
  test("approve with a standing rule; right account, no keys", async () => {
    const u = await start("claude-2", "run it", { effort: "high", access: "ask" });
    const p = await until(() => S.get(u)?.pending[0]);
    expect(p).toMatchObject({ type: "permission", title: "Say hi", detail: "echo hi" });
    expect(p.choices.map((c: any) => c.kind)).toEqual(["allow", "always", "always", "deny"]);
    await call("answer", { uid: u, id: p.id, answer: { choice: p.choices[1].id } });
    await idle(u);
    const it = await items(u);
    expect(it.map((i) => i.k)).toEqual(["user", "tool", "text"]);
    expect(it[2].text).toBe("Done: hi +rules");
    const r = last(".claude-secondary");
    expect(r.config).toBe(join(home, ".claude-secondary"));
    expect(r.env).toEqual(["CLAUDE_CONFIG_DIR"]);
    expect(r.args).toContain("--effort");
    expect(r.args.join(" ")).toContain("--permission-mode manual");
  });
  test("deny with a reason", async () => {
    const u = await start("claude-2", "run it");
    const p = await until(() => S.get(u)?.pending[0]);
    await call("answer", { uid: u, id: p.id, answer: { choice: "deny", text: "use printf" } });
    await idle(u);
    const it = await items(u);
    expect(it.at(-1).text).toContain("use printf");
    expect(it[1].status).not.toBe("ok");
  });
  test("question card", async () => {
    const u = await start("claude-1", "question please");
    const p = await until(() => S.get(u)?.pending[0]);
    expect(p.questions[0].options.length).toBe(2);
    await call("answer", { uid: u, id: p.id, answer: { choice: "ok", answers: { "Which one?": "B" } } });
    await idle(u);
    expect((await items(u)).at(-1).text).toContain('"B"');
    expect(last(".claude").config).toBeNull();
  });
  test("interrupt, sleep, wake, crash, recover", async () => {
    const u = await start("claude-2", "long one");
    await until(() => S.get(u)?.status === "working");
    await Bun.sleep(150);
    await call("interrupt", { uid: u });
    await idle(u);
    await call("release", { uid: u });
    await until(() => S.get(u)?.owner === null);
    await say(u, "hello");
    expect(last(".claude-secondary").args).toContain("--resume");
    await call("send", { uid: u, text: "crash" });
    await until(() => S.get(u)?.status === "error");
    await say(u, "again");
    expect((await items(u)).at(-1).text).toBe("You said again");
  }, 12000);
  test("branch copies the history and leaves the original alone", async () => {
    const u = await start("claude-2", "first");
    await has(u, "You said first");
    const before = (await items(u)).length,
      b = await call("branch", { uid: u, prompt: "second" });
    await has(b, "You said first");
    expect((await items(b)).map((i) => i.text)).toEqual(["first", "You said first", "second", "You said second"]);
    expect((await items(u)).length).toBe(before);
  });
  test("usage limit is recognised", async () => {
    const u = await start("claude-2", "limitreached");
    await until(() => S.get(u)?.statusText === "Usage limit reached");
    expect(S.get(u).status).toBe("idle");
  });
  test("paid overage stops the turn", async () => {
    const u = await start("claude-1", "overage long");
    await until(() => events.some((e) => e.t === "notify" && e.uid === u && /overage/.test(e.body)));
    await idle(u);
    expect((await items(u)).some((i) => i.level === "error" && /paid usage/.test(i.text))).toBe(true);
  });
  test("model and permission changes reach a running agent", async () => {
    const u = await start("claude-2", "hi");
    await idle(u);
    await call("configure", { uid: u, set: { model: "opus", access: "edits" } });
    await until(() => S.get(u)?.access === "edits");
    expect(S.get(u).owner).toBe("baton");
    await call("configure", { uid: u, set: { effort: "low" } });
    await until(() => S.get(u)?.owner === null);
    await call("send", { uid: u, text: "x" });
    await until(() => last(".claude-secondary").args.join(" ").includes("--effort low"));
    expect(last(".claude-secondary").args.join(" ")).toContain("--permission-mode acceptEdits");
    await idle(u);
  });
});
