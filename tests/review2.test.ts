// Regression tests for the second independent review (23 Dec 2026).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { S, TOKEN, call, data, down, h, home, idle, items, portOf, start, th, until, up } from "./harness.ts";

const app = join(import.meta.dir, "../dist/Baton.app/Contents/MacOS/Baton");
const slug = (dir: string, cwd: string) => join(home, dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
beforeAll(async () => {
  // A branched copy: same answers, new file. And three kinds of damage that a history folder can really contain.
  const from = join(slug(".claude-work", th), h.main + ".jsonl"),
    copy = crypto.randomUUID();
  writeFileSync(join(slug(".claude-work", th), copy + ".jsonl"), readFileSync(from, "utf8").replaceAll(h.main, copy));
  mkdirSync(join(slug(".claude", th), `${crypto.randomUUID()}.jsonl`), { recursive: true });
  appendFileSync(
    from,
    '{"type":"assistant","timestamp":"2026-12-23T10:00:00Z","message":{"id":"m","model":"claude-opus-5-6","content":"text","usage":{}}}\n{"type":"user","broken\n',
  );
  // Stored by an older version: rules copied into the file, and a reading of this morning.
  const f = join(data, "accounts.json"),
    a = JSON.parse(readFileSync(f, "utf8"));
  a.find((x: any) => x.id === "claude-work").policy = { allow: [], deny: ["~/extra"], ask: "x" };
  writeFileSync(f, JSON.stringify(a));
  const q = join(home, "Library/Application Support/AIQuotaBar/claude-usage-secondary.json"),
    c = JSON.parse(readFileSync(q, "utf8"));
  writeFileSync(q, JSON.stringify({ ...c, capturedAt: new Date(Date.now() - 3 * 3600e3).toISOString() }));
  rmSync(join(home, "Library/Application Support/AIQuotaBar/history"), { recursive: true });
  // A message that was due while Baton was closed.
  const db = new Database(join(data, "baton.db"), { create: true });
  db.run("CREATE TABLE triggers(id TEXT PRIMARY KEY, at INTEGER, state TEXT, data TEXT)");
  const t = {
    id: "late",
    when: { type: "time", at: Date.now() - 3600e3 },
    do: { type: "send", uid: "claude-work:" + h.main, text: "too late" },
    state: "armed",
    at: 1,
    label: "too late",
    dueAt: Date.now() - 3600e3,
  };
  db.query("INSERT INTO triggers VALUES(?,?,?,?)").run(t.id, 1, "armed", JSON.stringify(t));
  db.close();
  await up();
}, 15000);
afterAll(down);

test("damaged files do not stop the start, and copies are counted once", async () => {
  const b = await call("boot");
  expect(b.indexing).toBe(false);
  expect(b.sessions.filter((s: any) => s.title.startsWith("Stability")).length).toBe(2);
  const i = await call("insights", { days: 0 }),
    p = i.projects.find((x: any) => x.key.endsWith("simulations"));
  const lines = readFileSync(join(slug(".claude-work", th), h.main + ".jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.includes('"assistant"'));
  expect(p.msgs).toBe(new Set(lines.map((l) => JSON.parse(l).message.id)).size);
});
test("built-in refusals survive an old settings file", async () => {
  expect((await call("boot")).accounts.map((x: any) => x.badge)).toEqual(["C1", "C2", "CW", "CX", "AG", "OC", "PI"]);
  const v = await call("verdict", { account: "claude-work", cwd: join(h.wb, "personal-site") });
  expect(v.refuse).toContain("may not be used");
  expect((await call("verdict", { account: "claude-work", cwd: join(home, "extra") })).refuse).toBeTruthy();
  await call("account", { id: "claude-1", set: { label: "First", policy: { deny: [] } } });
  const saved = JSON.parse(readFileSync(join(data, "accounts.json"), "utf8"));
  expect(saved.find((x: any) => x.id === "claude-1")).toMatchObject({ id: "claude-1", label: "First" });
  expect(saved.find((x: any) => x.id === "openai-plus").policy).toBeUndefined();
});
test("an old reading decides nothing", async () => {
  const q = (await call("boot")).quotas.find((x: any) => x.account === "claude-2");
  expect(q.windows.every((w: any) => w.stale)).toBe(true);
  expect(q.headroom).toBeNull();
  // …except when its window ends, which stays true.
  expect((await call("rank", { cwd: th })).find((r: any) => r.account === "claude-2").week).toBe(
    q.windows.find((w: any) => w.span > 1000).resetsAt,
  );
});
test("what was due long ago asks first, and a schedule needs a real date", async () => {
  expect((await call("boot")).triggers.find((t: any) => t.id === "late").state).toBe("missed");
  expect((await items("claude-work:" + h.main)).some((i) => i.text === "too late")).toBe(false);
  await expect(
    call("trigger", { when: { type: "time", at: null }, do: { type: "send", uid: "x", text: "x" }, label: "x" }),
  ).rejects.toThrow("Choose a date");
});
test("changes: every file, whatever its name or content", async () => {
  const d = join(h.wb, "research"),
    git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: d });
  git("init", "-q");
  writeFileSync(join(d, "q.sql"), "-- old comment\nselect 1;\n");
  git("add", ".");
  git("commit", "-qm", "x");
  writeFileSync(join(d, "q.sql"), "select 1;\n");
  writeFileSync(join(d, "סיכום.md"), "שלום\n");
  const c = await call("changes", { cwd: d }),
    f = Object.fromEntries(c.files.map((x: any) => [x.path, [x.add, x.del]]));
  expect(f).toEqual({ "q.sql": [0, 1], "סיכום.md": [1, 0] });
});
test("an image path from a client is not read from disk", async () => {
  await expect(start("claude-2", "x", { images: [{ mime: "image/png", path: join(home, ".claude.json") }] })).rejects.toThrow(
    "no longer available",
  );
  await expect(
    call("send", {
      uid: "claude-work:" + h.main,
      text: "x",
      images: [{ mime: "image/png", path: join(data, "attachments/../accounts.json") }],
    }),
  ).rejects.toThrow("no longer available");
  const r = await fetch(`http://127.0.0.1:${portOf()}/file?path=${encodeURIComponent(join(import.meta.dir, "../docs/images/now.png"))}`, {
    headers: { "x-baton-token": TOKEN },
  });
  expect(r.status).toBe(404); // a picture, but not one of a conversation
});
(existsSync(app) ? test : test.skip)(
  "nothing typed is lost, Escape closes one thing at a time, terminals survive",
  async () => {
    const u = await start("opencode", "hello", { model: "paid/big", confirm: ["metered:paid/big"] });
    await idle(u);
    await call("release", { uid: u });
    const fresh = join(h.wb, "never-used");
    mkdirSync(fresh, { recursive: true });
    const js = `
    const W = (ms) => new Promise((r) => setTimeout(r, ms)), $ = (q) => document.querySelector(q), $$ = (q) => [...document.querySelectorAll(q)], R = {};
    const U = async (f, m = 7000) => { const t = Date.now(); for (;;) { let v; try { v = f(); } catch {} if (v) return v; if (Date.now() - t > m) throw new Error("timeout " + f); await W(20); } };
    const V = (e, v) => { const p = e.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, "value").set.call(e, v); e.setSelectionRange(v.length, v.length); e.dispatchEvent(new Event("input", { bubbles: true })); };
    const K = (e, key, o = {}) => e.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...o }));
    baton.command("open", "${u}");
    const c = await U(() => $(".comp textarea"));
    V(c, "my long message"); await W(40); K(c, "Enter");
    await U(() => $(".sheet")); K($(".sheet"), "Escape");
    await U(() => !$(".sheet")); await W(60);
    R.back = $(".comp textarea").value;
    baton.command("terminal"); await U(() => $(".term-x .xterm-rows, .term-x canvas")); await W(900);
    $(".term-x").dataset.mark = "same";
    baton.command("open", "claude-work:${h.main}"); await U(() => $(".turn")); await W(200);
    baton.command("open", "${u}"); await U(() => $('.term-x[data-mark="same"]')); R.terminal = true;
    baton.command("link", "baton://new?dir=${encodeURIComponent(fresh)}&prompt=Hi");
    const t = await U(() => $(".sheet textarea")); await U(() => $(".ag.on"));
    [...$$(".agents button")].find((b) => b.textContent.includes("Claude 2")).click(); await W(60);
    V(t, "typed carefully"); await W(40); K(t, "Enter");
    await U(() => $$(".sheet").length === 2); K(document.body, "Escape");
    await U(() => $$(".sheet").length === 1); R.kept = $(".sheet textarea").value;
    K(document.body, "Escape"); await U(() => !$(".sheet"));
    baton.command("new"); R.again = (await U(() => $(".sheet textarea"))).value;
    return JSON.stringify(R);`;
    const p = Bun.spawn([app, "--snapshot", `http://127.0.0.1:${portOf()}/?t=${TOKEN}`, "/dev/null", "1280x860", "light", js, "0.05"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(p.stdout).text();
    expect(out.split("\n")[0]).toBe(
      JSON.stringify({ back: "my long message", terminal: true, kept: "typed carefully", again: "typed carefully" }),
    );
  },
  25000,
);
void [S, cpSync, realpathSync];
test("a session shows its running commands and its timers", async () => {
  await call("presence", { uid: null, focused: true }); // the processes are looked at only while someone is there
  const u = await start("claude-1", "background work please");
  await until(() => S.get(u)?.shells === 1, 8000);
  await until(() => S.get(u)?.timers?.length === 1, 8000);
  expect(S.get(u).timers[0].text).toBe("look at the run again");
  expect(Math.abs(S.get(u).timers[0].at - Date.now() - 1200_000)).toBeLessThan(15_000);
}, 15000);
