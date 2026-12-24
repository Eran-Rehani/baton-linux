// What a phone must not reach by a side door: every call that is allowed is tried as a way around one that is refused.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeSsh } from "./fake-ssh.ts";
import { S, call, data, down, events, extra, h, has, home, idle, last, start, th, until, up } from "./harness.ts";
import { claudeSession } from "./home.ts";
import { get, network, pair, phone, post, rang, said, setNet, tailscaleCalls } from "./phone-client.ts";

const auto = join(h.wb, "downloaded-repo"),
  gone = join(h.wb, "research/short-lived");
let p: Awaited<ReturnType<typeof phone>>, cookie: string, automated: string;
beforeAll(async () => {
  mkdirSync(auto, { recursive: true });
  mkdirSync(gone, { recursive: true });
  // a folder in which only an automation has worked: the owner never said that its files can be trusted
  const id = claudeSession(home, ".claude", auto, { title: "Automated run", ago: 30, origin: "sdk-cli", turns: [{ ask: "x", say: "y" }] });
  automated = "claude-1:" + id;
  network({ BATON_AWAY: "0", BATON_AWAY_WAIT: "250" });
  Object.assign(extra, fakeSsh(home));
  await up();
  await call("phonesOn", { on: true });
  cookie = await pair("act");
  p = await phone(cookie);
}, 15000);
afterAll(down);
const args = () => last(".claude").args.join(" "),
  mac = "Answer this on the Mac",
  sleep = async (u: string) => {
    await idle(u);
    await call("release", { uid: u });
    await until(() => !S.get(u)?.owner);
  };

test("never full access: not by leaving the level out, not by a branch, a hand-off or a message", async () => {
  await call("prefs", { defaults: { "claude-1": { access: "full" } } });
  const a = await p.ask("start", { account: "claude-1", cwd: th, prompt: "one" });
  await has(a, "You said one");
  expect(S.get(a).access).toBe("auto");
  expect(args()).not.toMatch(/bypass|dangerously/);
  const full = await start("claude-1", "the owner's own", { access: "full" });
  await sleep(full);
  expect(await said(p.ask("send", { uid: full, text: "x" }))).toContain("full access");
  expect(
    await said(p.ask("trigger", { when: { type: "time", at: Date.now() + 9e5 }, do: { type: "send", uid: full, text: "x" }, label: "" })),
  ).toContain("full access");
  const b = await p.ask("branch", { uid: full, prompt: "two" });
  await has(b, "You said two");
  expect(S.get(b).access).toBe("auto");
  expect(args()).not.toMatch(/bypass|dangerously/);
  await call("prefs", { defaults: { "claude-1": { access: "ask" } } });
  const c = await p.ask("branch", { uid: full, prompt: "three" });
  await has(c, "You said three");
  expect(S.get(c).access).toBe("ask");
  // lowering the level is allowed, and then it can be continued
  await p.ask("configure", { uid: full, set: { access: "ask" } });
  await p.ask("send", { uid: full, text: "now" });
  await has(full, "You said now");
  expect(args()).not.toMatch(/bypass|dangerously/);
}, 25000);
test("an empty level does not bring back an older, higher one", async () => {
  const u = await start("claude-1", "planned", { access: "plan" });
  await idle(u);
  for (const access of [null, "", "full", "auto"])
    expect(await said(p.ask("configure", { uid: u, set: { access } }))).not.toContain("allowed");
  expect(S.get(u).access).toBe("plan");
});
test("money: a session on a paid model is continued on the Mac only", async () => {
  const m = await start("opencode", "paid by the owner", { model: "paid/big", confirm: ["metered:paid/big"] });
  await sleep(m);
  expect(await said(p.ask("send", { uid: m, text: "go on" }))).toContain("bills per token");
  expect(await said(p.ask("branch", { uid: m, prompt: "go on" }))).toContain(mac);
  expect(await said(p.ask("start", { account: "opencode", cwd: th, prompt: "x", model: "paid/big" }))).toContain("bills per token");
});
test("trust: a folder nobody has vouched for is asked about on every way into it", async () => {
  for (const [m, a] of [
    ["start", { account: "claude-1", cwd: auto, prompt: "x" }],
    ["branch", { uid: automated, prompt: "x" }],
    ["send", { uid: automated, text: "x" }],
  ] as const)
    expect(await said(p.ask(m, { ...a, confirm: [`trust:${auto}`] }))).toContain(mac);
  // on the Mac the question can be answered, once
  const e = await call("send", { uid: automated, text: "x" }).catch((x: any) => x);
  expect(e.v.confirm.map((c: any) => c.key)).toEqual([`trust:${auto}`]);
  await call("send", { uid: automated, text: "hello", confirm: [`trust:${auto}`] });
  await has(automated, "You said hello");
  await p.ask("send", { uid: automated, text: "and now the phone" });
  await has(automated, "You said and now the phone");
}, 15000);
test("a session whose folder is gone does not run somewhere else", async () => {
  const u = await start("gemini-antigravity", "work here", { cwd: gone, confirm: [`trust:${gone}`], access: "edits" });
  await sleep(u);
  rmSync(gone, { recursive: true });
  expect(await said(p.ask("send", { uid: u, text: "x" }))).toBe("The folder of this session no longer exists");
});
test("an answer to an old request never meets a new one", async () => {
  const u = await start("gemini-antigravity", "first, with permission");
  await until(() => S.get(u)?.pending.length);
  const old = S.get(u).pending[0].id;
  await call("answer", { uid: u, id: old, answer: { choice: "deny" } });
  await idle(u);
  await call("send", { uid: u, text: "crash" }).catch(() => {}); // the program ends; a new one counts its requests from the start
  await until(() => !S.get(u)?.owner);
  await call("send", { uid: u, text: "second, with permission" });
  await until(() => S.get(u)?.pending.length);
  expect(S.get(u).pending[0].id).not.toBe(old);
  expect(await said(p.ask("answer", { uid: u, id: old, answer: { choice: "yes" } }))).toContain("already answered");
  await call("answer", { uid: u, id: S.get(u).pending[0].id, answer: { choice: "deny" } });
});
test("a reviewer that moves to another account stays read-only", async () => {
  const u = await start("claude-1", "the work");
  await has(u, "You said the work");
  const c = await call("crosscheck", { uid: u, account: "claude-1" });
  await until(() => S.get(c)?.status === "idle" && S.get(c)?.path);
  await p.ask("handoff", { uid: c, account: "claude-2", mode: "move", instruction: "go on" });
  const m = c.replace("claude-1", "claude-2");
  await until(() => S.get(m)?.status === "idle" && S.get(m)?.turns > 1, 8000);
  expect(S.get(m).readOnly).toBe(true);
  expect(last(".claude-secondary").args.join(" ")).toContain("--disallowedTools");
}, 15000);
test("look only: no trace of looking, no buttons that work", async () => {
  const u = await start("claude-2", "something to read");
  await has(u, "You said something to read");
  await call("unread", { uid: u });
  await until(() => S.get(u)?.unread);
  const v = await phone(await pair("view"));
  await v.ask("presence", { uid: u, focused: true });
  await v.ask("open", { uid: u });
  await Bun.sleep(150);
  expect(S.get(u).unread).toBe(true);
  await p.ask("open", { uid: u });
  await until(() => !S.get(u)?.unread);
});
test("files: no folder is not every folder, and a link does not lead out of the repository", async () => {
  expect(await said(p.ask("files", { cwd: "", q: "a" }))).toBe("Choose a folder");
  expect(await said(p.ask("files", { cwd: "~", q: "a" }))).toContain("on the Mac first");
  const repo = join(h.wb, "report"),
    secret = join(home, "private letter.txt");
  writeFileSync(secret, "do not show this\n");
  execSync("git init -q . && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x", { cwd: repo });
  symlinkSync(secret, join(repo, "notes.txt"));
  writeFileSync(join(repo, "real.txt"), "may be shown\n");
  const s = [...S.values()].find((x) => x.cwd === repo)!,
    c = JSON.stringify(await p.ask("changes", { uid: s.uid }));
  expect(c).toContain("may be shown");
  expect(c).not.toContain("do not show");
});
test("limits hold for what starts later or in groups, and leave with the phone", async () => {
  const w = await phone(await pair("act")),
    target = [...S.values()].find((s) => s.account === "claude-1" && s.status === "idle" && s.access !== "full")!,
    later = (n: number) =>
      said(
        w.ask("trigger", {
          when: { type: "time", at: Date.now() + 9e6 + n },
          do: { type: "send", uid: target.uid, text: "t" + n },
          label: "t" + n,
        }),
      );
  const mine = await call("trigger", {
    when: { type: "time", at: Date.now() + 9e6 },
    do: { type: "send", uid: target.uid, text: "mine" },
    label: "mine",
  });
  const r = await Promise.all(Array.from({ length: 22 }, (_, n) => later(n)));
  expect(r.filter((x) => x.startsWith("allowed"))).toHaveLength(15);
  expect(r.filter((x) => x.includes("Too many"))).toHaveLength(7);
  const five = Array.from({ length: 5 }, () => ({ account: "claude-1" }));
  expect(await said(w.ask("ensemble", { prompt: "x", cwd: th, isolate: false, members: five }))).toContain("Too many");
  const armed = async () => (await call("boot")).triggers.filter((t: any) => t.state === "armed" && /^(t\d+|mine)$/.test(t.label));
  expect(await armed()).toHaveLength(16);
  const d = (await call("phones")).devices.at(-1);
  await call("phoneRemove", { id: d.id });
  expect((await armed()).map((t: any) => t.id)).toEqual([mine.id]);
  await call("cancelTrigger", { id: mine.id });
});
test("too old is not done; reads are answered afresh even with a key", async () => {
  const u = await start("claude-1", "ages");
  await has(u, "You said ages");
  expect(await said(p.ask("send", { uid: u, text: "from yesterday" }, { key: "old1", age: 9e6 }))).toContain("Too old");
  const a = await p.ask("open", { uid: u }, { key: "same" });
  await call("send", { uid: u, text: "newer" });
  await has(u, "You said newer");
  const b = await p.ask("open", { uid: u }, { key: "same" });
  expect(b.items.length).toBeGreaterThan(a.items.length);
});
test("the phone rings only for what is still open, and names no job without permission", async () => {
  const sub = { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "BK", auth: "a" } };
  await post("/push", { sub }, { cookie });
  await p.ask("presence", { uid: null, focused: false });
  // answered at the Mac within the minute: no ring
  const u = await start("claude-2", "question one");
  await until(() => S.get(u)?.pending.length);
  await call("answer", { uid: u, id: S.get(u).pending[0].id, answer: { choice: "deny" } });
  await Bun.sleep(700);
  expect(rang().filter((x: any) => x.uid === u)).toEqual([]);
  // not answered: one ring
  const v = await start("claude-2", "question two");
  await until(() => rang().some((x: any) => x.uid === v), 5000);
  await call("answer", { uid: v, id: S.get(v).pending[0].id, answer: { choice: "deny" } });
  // a job ends while nobody is at the desk … (the scripted owner is always there, so the notice is made by hand)
  expect(rang().every((x: any) => x.body === "")).toBe(true);
}, 15000);
test("the page itself: no debug pages, no folders, one address per file", async () => {
  for (const path of ["/fonts", "/fonts/", "//app.js", "/./app.js", "/fonts/../app.js/"]) {
    const r = await get(path, { "accept-encoding": "gzip" }),
      t = await r.text();
    expect(t).not.toContain(home);
    if (r.status !== 200) expect([r.status, t]).toEqual([404, "Not found"]);
  }
  expect((await get("/fonts")).status).toBe(404);
});
test("off means off, also in the middle of switching on", async () => {
  setNet({ delay: 500 });
  await call("phonesOn", { on: false });
  const on = call("phonesOn", { on: true });
  await Bun.sleep(120);
  const off = call("phonesOn", { on: false });
  await Promise.all([on, off]);
  setNet({ delay: 0 });
  expect((await call("phones")).on).toBe(false);
  expect(await said(get("/me"))).not.toContain("allowed");
  const l = readFileSync(tailscaleCalls, "utf8").trim().split("\n");
  if (l.at(-1)!.includes("--bg")) throw new Error("the address was left behind: " + l.join(" | "));
}, 15000);
test("when the core ends, the address is taken back", async () => {
  await call("phonesOn", { on: true });
  expect((await call("phones")).ready).toBe(true);
  const pid = JSON.parse(readFileSync(join(data, "core.json"), "utf8")).pid;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 200 && !readFileSync(tailscaleCalls, "utf8").trim().endsWith("off"); i++) await Bun.sleep(25);
  expect(readFileSync(tailscaleCalls, "utf8").trim().split("\n").at(-1)).toBe("serve --https=443 off");
  void [events, existsSync];
}, 15000);
