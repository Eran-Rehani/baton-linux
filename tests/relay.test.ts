import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { S, TOKEN, call, data, down, events, h, has, home, idle, items, last, portOf, say, start, th, until, up } from "./harness.ts";
beforeAll(up, 15000);
afterAll(down);
describe("terminal sessions", () => {
  test("seen live, protected, and taken over on request", async () => {
    expect(S.get("claude-2:" + h.live)).toMatchObject({ owner: "external", status: "working" });
    expect(call("takeover", { uid: "claude-2:" + h.live })).rejects.toThrow("still working");
    const s = [...S.values()].find((x) => x.title === "Check the citations in chapter 2")!,
      p = Bun.spawn(["sleep", "60"]);
    writeFileSync(
      join(home, `.claude-secondary/sessions/${p.pid}.json`),
      JSON.stringify({ pid: p.pid, sessionId: s.id, status: "idle", kind: "interactive" }),
    );
    await until(() => S.get(s.uid)?.owner === "external", 7000);
    expect(call("send", { uid: s.uid, text: "x" })).rejects.toThrow("open in another window");
    await call("takeover", { uid: s.uid });
    await p.exited;
    await say(s.uid, "continue");
    expect(S.get(s.uid).owner).toBe("baton");
  }, 15000);
});
describe("relay", () => {
  test("whole conversation moves between personal accounts only", async () => {
    const u = await start("claude-1", "origin");
    await has(u, "You said origin");
    await until(() => S.get(u)?.path);
    const m = await call("handoff", { uid: u, account: "claude-2", mode: "move", instruction: "go on" });
    expect(m).toBe(u.replace("claude-1", "claude-2"));
    await has(m, "You said go on");
    expect(last(".claude-secondary").args).toContain("--allow-account-switch");
    expect((await items(m)).map((i) => i.text)).toEqual(["origin", "You said origin", "go on", "You said go on"]);
    expect(call("handoff", { uid: u, account: "claude-work", mode: "move" })).rejects.toThrow("stay separate");
    expect(
      readdirSync(join(home, ".claude-work/projects"))
        .flatMap((d) => readdirSync(join(home, ".claude-work/projects", d)))
        .some((f) => f.includes(u.split(":")[1])),
    ).toBe(false);
  }, 12000);
  test("cross-check has no edit tools and its result goes back", async () => {
    const main = "claude-work:" + h.main,
      c = await call("crosscheck", { uid: main, account: "claude-1", focus: "units" });
    await idle(c);
    const a = last(".claude").args.join(" ");
    expect(a).toContain("--disallowedTools Edit,Write,NotebookEdit --settings");
    expect(a).toContain("--add-dir");
    expect((await items(c))[0].text).toContain("Focus on: units");
    expect(await call("sendBack", { uid: c })).toBe(main);
    await until(() => S.get(main)?.turns > 2);
    await idle(main);
    expect((await call("boot")).links.some((l: any) => l.kind === "check" && l.to === c)).toBe(true);
  }, 12000);
  test("institutional rules hold on every path", async () => {
    const cv = join(h.wb, "personal-site");
    expect(start("claude-work", "x", { cwd: cv })).rejects.toThrow("may not be used");
    const s = [...S.values()].find((x) => x.title === "Two-column layout for the site")!;
    expect(call("handoff", { uid: s.uid, account: "claude-work", mode: "brief" })).rejects.toThrow("may not receive");
    expect(call("crosscheck", { uid: s.uid, account: "claude-work" })).rejects.toThrow("may not receive");
    const e = await start("claude-work", "x", { cwd: join(h.wb, "projects/ai-quota-bar") }).catch((x) => x);
    expect(e.v.confirm.map((x: any) => x.key.split(":")[0])).toEqual(["folder"]);
    const nu = await start("claude-1", "x", { cwd: join(h.wb, "automation") }).catch((x) => x);
    expect(nu.v.confirm[0].title).toContain("Do you trust");
    const u = await start("claude-1", "x", { cwd: join(h.wb, "automation"), confirm: [nu.v.confirm[0].key] });
    await idle(u);
    await idle(await start("claude-2", "y", { cwd: join(h.wb, "automation/cluster") }));
  });
  test("ensemble, synthesis, triggers", async () => {
    const e = await call("ensemble", {
      prompt: "compare",
      cwd: th,
      isolate: false,
      members: [{ account: "claude-2" }, { account: "gemini-antigravity" }],
    });
    const en = (await call("boot")).ensembles.find((x: any) => x.id === e.id);
    expect(en.members.length).toBe(2);
    for (const m of en.members) await idle(m);
    const s = await call("synthesize", { id: e.id, account: "claude-1" });
    await idle(s);
    expect((await items(s))[0].text).toContain("### Answer B");
    const src = await start("claude-2", "long wait");
    await until(() => S.get(src)?.status === "working");
    const t = await call("trigger", {
      when: { type: "session", uid: src },
      do: { type: "send", uid: s, text: "after that" },
      label: "after",
    });
    expect(t.state).toBe("armed");
    await until(() => events.findLast((x) => x.t === "triggers")?.list.find((x: any) => x.id === t.id)?.state === "fired", 9000);
    await has(s, "You said after that");
  }, 16000);
});
