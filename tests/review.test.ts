// Regression tests for the independent review of 23 Dec 2026. Each one failed, or could fail, before the fix.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { S, call, data, down, h, has, home, idle, items, last, say, start, th, until, up } from "./harness.ts";
import { claudeSession } from "./home.ts";

beforeAll(async () => {
  // Folders that make the scripted Claude start or close slowly.
  for (const d of ["slowinit", "slowclose"]) {
    mkdirSync(join(th, d), { recursive: true });
    writeFileSync(join(th, d, "." + d), "");
  }
  const id = claudeSession(home, ".claude", th, { title: "Ran with full access", ago: 30, turns: [{ ask: "go", say: "done" }] });
  const f = join(home, ".claude/projects", th.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
  writeFileSync(
    f,
    readFileSync(f, "utf8") + JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId: id }) + "\n",
  );
  await up();
}, 30000);
afterAll(down);

const log = (dir: string) =>
  existsSync(join(home, dir, "starts.log"))
    ? readFileSync(join(home, dir, "starts.log"), "utf8")
        .trim()
        .split("\n")
    : [];
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd });

test("two messages at the same moment start one process", async () => {
  const u = await start("claude-2", "first");
  await has(u, "You said first");
  await call("release", { uid: u });
  const id = u.split(":")[1],
    before = log(".claude-secondary").filter((l) => l.includes(id)).length;
  await Promise.all([call("send", { uid: u, text: "one" }), call("send", { uid: u, text: "two" })]);
  await has(u, "You said one");
  await has(u, "You said two");
  expect(log(".claude-secondary").filter((l) => l.startsWith("start") && l.includes(id)).length).toBe(1 + Math.ceil(before / 2));
});
test("a replaced process neither overlaps with its successor nor silences it", async () => {
  const u = await start("claude-2", "hi", { cwd: join(th, "slowclose") });
  await has(u, "You said hi");
  await call("configure", { uid: u, set: { effort: "high" } }).catch(() => {});
  await call("send", { uid: u, text: "run it" });
  const p = await until(() => S.get(u)?.pending[0], 8000);
  await Bun.sleep(1100); // the old process is gone for good by now
  expect(S.get(u).pending.length).toBe(1);
  await call("answer", { uid: u, id: p.id, answer: { choice: "allow" } });
  await has(u, "Done: hi");
  const l = log(".claude-secondary")
    .filter((x) => x.includes(u.split(":")[1]))
    .map((x) => x.split(" ")[0]);
  expect(l.slice(0, 3)).toEqual(["start", "end", "start"]);
}, 30000);
test("Stop also works while the agent is still starting, and the core counts as busy meanwhile", async () => {
  const u = await start("claude-2", "hi", { cwd: join(th, "slowinit") });
  await has(u, "You said hi");
  await call("release", { uid: u });
  const sent = call("send", { uid: u, text: "do not run this" });
  await until(() => S.get(u)?.status === "starting");
  expect((await call("status")).working.some((w: any) => w.uid === u)).toBe(true);
  await call("interrupt", { uid: u });
  await sent;
  await Bun.sleep(300);
  const it = await items(u);
  expect(it.some((i) => i.k === "note" && i.text === "Stopped before the message was sent" && i.body === "do not run this")).toBe(true);
  expect(it.some((i) => i.text === "You said do not run this")).toBe(false);
  expect(S.get(u).status).toBe("idle");
}, 30000);
test("full access of a terminal session is not inherited", async () => {
  const s = [...S.values()].find((x) => x.title === "Ran with full access")!;
  expect(s.access).toBe("ask");
  await say(s.uid, "continue");
  const a = last(".claude").args.join(" ");
  expect(a).toContain("--permission-mode manual");
  expect(a).not.toContain("dangerously");
});
test("the company account gets the brief of a personal session, never its record", async () => {
  const u = await start("claude-1", "personal but useful at work");
  await has(u, "You said personal but useful at work");
  const own = await call("brief", { uid: u, account: "claude-2" });
  expect(own.text).toContain("## Full record");
  expect(existsSync(own.file)).toBe(false); // written only when handed over
  expect((await call("brief", { uid: u, account: "claude-work" })).text).not.toContain("Full record");
  const n = await call("handoff", { uid: u, account: "claude-work", mode: "brief", text: own.text, file: own.file });
  await idle(n); // even if a client asks for it
  const first = (await items(n))[0].text;
  expect(first).toContain("personal but useful at work");
  expect(first).not.toContain("handoffs/");
  expect(last(".claude-work").args).not.toContain("--add-dir");
  expect(existsSync(own.file)).toBe(false);
  const c2 = await call("handoff", { uid: u, account: "claude-2", mode: "brief", text: own.text, file: own.file });
  await idle(c2);
  expect(existsSync(own.file)).toBe(true);
}, 30000);
test("worktrees and links do not hide a personal project", async () => {
  const cv = join(h.wb, "personal-site"),
    link = join(h.wb, "research/cv");
  symlinkSync(cv, link);
  git(cv, "init", "-q");
  git(cv, "add", ".");
  git(cv, "commit", "-qm", "x");
  const u = await start("claude-1", "x", { cwd: cv, worktree: true });
  await idle(u);
  expect(S.get(u).cwd.startsWith(join(data, "worktrees"))).toBe(true);
  for (const m of ["handoff", "crosscheck"])
    await expect(call(m, { uid: u, account: "claude-work", mode: "brief" })).rejects.toThrow("may not receive");
  for (const cwd of [S.get(u).cwd, link]) await expect(start("claude-work", "x", { cwd })).rejects.toThrow("may not be used");
  await expect(call("terminal", { account: "claude-work", cwd: cv })).rejects.toThrow("may not be used");
}, 30000);
test("a reviewer is write-blocked by the system, not only told so", async () => {
  const c = await call("crosscheck", { uid: "claude-work:" + h.main, account: "claude-1" });
  await idle(c);
  const a = last(".claude").args,
    s = JSON.parse(a[a.indexOf("--settings") + 1]);
  expect(s.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
  expect(s.sandbox.filesystem.denyWrite).toEqual([S.get(c).cwd, home]);
  expect(a).toContain("--strict-mcp-config");
  expect(S.get(c).readOnly).toBe(true);
});
test("continuing with a pay-per-token model asks as well", async () => {
  const key = "metered:paid/big",
    u = await start("opencode", "hello", { model: "paid/big", confirm: [key] });
  await idle(u);
  await call("release", { uid: u });
  await until(() => S.get(u)?.owner === null);
  const e = await call("send", { uid: u, text: "more" }).catch((x) => x);
  expect(e.v?.confirm?.[0].key).toBe(key);
  await call("send", { uid: u, text: "more", confirm: [key] });
  await idle(u);
}, 30000);
