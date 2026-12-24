import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.BATON_DATA = mkdtempSync(join(tmpdir(), "baton-unit-"));
process.env.ANTHROPIC_API_KEY = "x";
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
process.env.OPENAI_API_KEY = "x";
const { ClaudeParser, cleanPrompt } = await import("../core/claude-parse.ts"),
  { makeDiff, describeTool, parsePatchText, cutOut } = await import("../core/tools.ts"),
  util = await import("../core/util.ts"),
  cfg = await import("../core/config.ts"),
  policy = await import("../core/policy.ts"),
  dbm = await import("../core/db.ts"),
  { AcpReader } = await import("../core/acp.ts"),
  { Transcript } = await import("../core/transcript.ts"),
  { codexItem } = await import("../core/codex.ts"),
  quota = await import("../core/quota.ts"),
  advice = await import("../core/advice.ts"),
  activity = await import("../core/activity.ts");
afterAll(() => rmSync(process.env.BATON_DATA!, { recursive: true, force: true }));
beforeAll(() => {
  dbm.openDb(":memory:");
  cfg.loadPrefs();
  cfg.loadAccounts();
  dbm.db.run(
    "CREATE TABLE IF NOT EXISTS quota_samples(account TEXT,window TEXT,at INTEGER,used REAL,resetsAt INTEGER,PRIMARY KEY(account,window,at)) WITHOUT ROWID",
  );
  for (const a of cfg.accounts) a.installed = true;
});
const T = "2026-12-23T10:00:00Z",
  asst = (id: string, b: any, i = 0) => ({
    type: "assistant",
    timestamp: T,
    uuid: id + i,
    apiBlockIndex: i,
    message: { id, model: "claude-opus-5-6", content: [b], usage: {} },
  });
describe("claude transcript", () => {
  test("pairs a tool call with its result, in either order", () => {
    const p = new ClaudeParser(),
      a = p.push(asst("m1", { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", description: "List" } })) as any[];
    expect(a[0]).toMatchObject({ k: "tool", kind: "shell", title: "List", status: "run" });
    const r = p.push({
      type: "user",
      timestamp: "2026-12-23T10:00:03Z",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "\u001b[31mx\u001b[0m" }] },
      toolUseResult: {},
    }) as any[];
    expect(r[0]).toMatchObject({ id: "t1", status: "ok", out: "x", ms: 3000 });
    const q = new ClaudeParser();
    q.push({
      type: "user",
      timestamp: T,
      message: { content: [{ type: "tool_result", tool_use_id: "t9", content: "late", is_error: true }] },
    });
    expect((q.push(asst("m2", { type: "tool_use", id: "t9", name: "Read", input: { file_path: "/a" } })) as any[])[0]).toMatchObject({
      status: "err",
      out: "late",
    });
  });
  test("shows people's words and hides wrappers", () => {
    expect(cleanPrompt("<system-reminder>secret</system-reminder>Hello").text).toBe("Hello");
    expect(cleanPrompt("<command-name>/compact</command-name><command-args>now</command-args>").text).toBe("/compact now");
    expect(cleanPrompt('<pasted_content id="1">\nabc\n</pasted_content id="1">').text).toBe("abc");
    const p = new ClaudeParser();
    expect(p.push({ type: "user", isMeta: true, uuid: "x", timestamp: T, message: { content: "meta" } })).toEqual([]);
    expect(
      p.push({ type: "user", uuid: "y", timestamp: T, origin: { kind: "peer" }, message: { content: "from a peer" } })[0],
    ).toMatchObject({ k: "note" });
    expect(p.push({ type: "user", uuid: "z", timestamp: T, message: { content: "[Request interrupted by user]" } })[0]).toMatchObject({
      k: "note",
      text: "Interrupted",
    });
  });
  test("keeps a task list across create and update", () => {
    const p = new ClaudeParser();
    p.push(asst("a", { type: "tool_use", id: "c1", name: "TaskCreate", input: { subject: "Fit" } }));
    p.push({ type: "user", timestamp: T, message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "Task #1 created" }] } });
    const u = p.push(asst("b", { type: "tool_use", id: "c2", name: "TaskUpdate", input: { taskId: "1", status: "completed" } })) as any[];
    expect(u[0].todos).toEqual([{ text: "Fit", status: "completed" }]);
  });
  test("subagent records stay out of the main conversation", () =>
    expect(new ClaudeParser().push({ ...asst("s", { type: "text", text: "inner" }), isSidechain: true })).toEqual([]));
});
describe("tools and diffs", () => {
  test("diff counts and numbers", () => {
    const d = makeDiff("f", "a\nb\nc\n", "a\nB\nc\nd\n");
    expect([d.add, d.del]).toEqual([2, 1]);
    expect(d.diff).toContain("-b\n+B\n c\n+d");
    expect(makeDiff("n", "", "x\ny\n")).toMatchObject({ add: 2, del: 0 });
    expect(makeDiff("s", "same", "same").add).toBe(0);
  });
  test("apply_patch envelopes", () =>
    expect(
      parsePatchText("*** Begin Patch\n*** Update File: a.py\n@@\n-x\n+y\n*** Add File: b\n+z\n*** End Patch").map((f) => [
        f.path,
        f.add,
        f.del,
      ]),
    ).toEqual([
      ["a.py", 1, 1],
      ["b", 1, 0],
    ]));
  test("same words for every provider", () => {
    expect(describeTool("shell", { command: ["ls", "-l"] })).toMatchObject({ kind: "shell", title: "ls -l" });
    expect(describeTool("mcp__Google_Drive__search_files", { q: 1 })).toMatchObject({ kind: "mcp", title: "search files" });
    expect(describeTool("todowrite", { todos: [{ content: "a", status: "completed" }] }).todos?.length).toBe(1);
    expect(describeTool("Bash", null as any).kind).toBe("shell");
  });
  test("long output is shortened but its size is told", () => {
    const c = cutOut("x".repeat(50000));
    expect(c.out.length).toBeLessThan(15000);
    expect(c.outCut).toBe(50000);
  });
  test("codex items", () => {
    expect(
      codexItem(
        { type: "commandExecution", id: "1", command: "/bin/zsh -lc 'ls -la'", status: "completed", exitCode: 0, aggregatedOutput: "ok" },
        5,
      ),
    ).toMatchObject({ kind: "shell", input: "ls -la", status: "ok" });
    expect(
      codexItem({ type: "fileChange", id: "2", status: "declined", changes: [{ path: "a", kind: { type: "add" }, diff: "l1\nl2" }] }, 5),
    ).toMatchObject({ status: "denied", files: [{ add: 2, del: 0 }] });
  });
});
describe("acp stream", () => {
  test("chunks join, tools split, updates merge", () => {
    const t = new Transcript(),
      r = new AcpReader(
        () => t,
        () => true,
      );
    r.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
    r.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
    r.update({
      sessionUpdate: "tool_call",
      toolCallId: "1",
      title: "a.py",
      kind: "edit",
      status: "pending",
      content: [{ type: "diff", path: "a.py", oldText: "a", newText: "b" }],
    });
    r.update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
    r.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Bye" } });
    r.cut();
    expect(t.items.map((i: any) => [i.k, i.text || i.status, !!i.partial])).toEqual([
      ["text", "Hello", false],
      ["tool", "ok", false],
      ["text", "Bye", false],
    ]);
    expect((t.items[1] as any).files[0].add).toBe(1);
  });
});
describe("policy", () => {
  const A = (id: string) => cfg.account(id)!,
    wb = util.expand("~/workspace");
  test("Claude Work: work folders yes, personal projects never, others ask", () => {
    expect(policy.folderVerdict(A("claude-work"), wb + "/simulations/research")).toBe("ok");
    expect(policy.folderVerdict(A("claude-work"), wb + "/personal-site/site")).toBe("deny");
    expect(policy.folderVerdict(A("claude-work"), wb + "/projects/x")).toBe("ask");
    expect(policy.folderVerdict(A("claude-work"), wb + "/personal-site-2")).toBe("ask");
    expect(policy.folderVerdict(A("claude-1"), wb + "/personal-site")).toBe("ok");
  });
  test("a refusal cannot be confirmed away", () =>
    expect(
      policy.check({ account: "claude-work", cwd: wb + "/side-projects", confirm: [`folder:claude-work|${wb}/side-projects`] }).refuse,
    ).toContain("may not be used"));
  test("raw history never enters the institutional account", () => {
    expect(policy.canMove(A("claude-1"), A("claude-2"))).toBeNull();
    expect(policy.canMove(A("claude-1"), A("claude-work"))).toBeTruthy();
    expect(policy.canMove(A("claude-work"), A("claude-1"))).toBeTruthy();
    expect(policy.canBrief(A("claude-work"), wb + "/personal-site")).toBeTruthy();
  });
  test("pay-per-token models need a yes", () => {
    const v = policy.check({ account: "opencode", cwd: wb, model: "google/gemini-4-neon" });
    expect(v.ok).toBe(false);
    expect(v.confirm![0].key).toBe("metered:google/gemini-4-neon");
    expect(policy.check({ account: "opencode", cwd: wb, model: "openai/gpt-6.3-astra" }).ok).toBe(true);
  });
});
test("links in agent text open documents, and only show anything that could run", () => {
  const f = (p: string, dir = false, mode = 0o644) => util.openMode(p, { isDirectory: () => dir, mode });
  for (const p of ["/a/notes.md", "/a/fig.png", "/a/run.py.txt"]) expect(f(p)).toBe("open");
  expect(f("/a/data", true)).toBe("open");
  expect(f("/a/run-2026-12", true)).toBe("open");
  for (const p of ["/a/x.command", "/a/x.scpt", "/a/x.fileloc", "/a/x.dmg", "/a/x.mobileconfig", "/a/noextension"])
    expect(f(p)).toBe("reveal");
  expect(f("/a/notes.md", false, 0o755)).toBe("reveal");
  for (const p of ["/a/Report.app", "/a/Report.app/", "/a/x.workflow", "/a/x.prefPane", "/a/x.scptd"])
    expect(f(p, true, 0o755)).toBe("reveal");
});
describe("environment", () => {
  test("no API key or enclosing session reaches an agent", () => {
    const e = util.agentEnv({ CLAUDE_CONFIG_DIR: "/x" });
    expect(e.ANTHROPIC_API_KEY).toBeUndefined();
    expect(e.OPENAI_API_KEY).toBeUndefined();
    expect(e.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(e.CLAUDE_CONFIG_DIR).toBe("/x");
    expect(util.agentEnv(cfg.accountEnv(cfg.account("claude-1")!)).CLAUDE_CONFIG_DIR).toBeUndefined();
  });
});
describe("timers of an agent", () => {
  const T = new Date(2026, 11, 23, 14, 5, 30).getTime(), // a Wednesday
    at = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m).getTime(),
    call = (name: string, input: any, id = "t1") => ({ name, id, input });
  test("next time of a schedule", () => {
    expect(activity.nextTime("*/15 * * * *", T)).toBe(at(23, 14, 15));
    expect(activity.nextTime("5 14 * * *", T)).toBe(at(24, 14, 5));
    expect(activity.nextTime("0 9 * * 1-5", at(25, 10, 0))).toBe(at(28, 9, 0));
    expect(activity.nextTime("0 9 * * 7", T)).toBe(at(27, 9, 0));
    expect(activity.nextTime("30 8 26,28 * 4", T)).toBe(at(24, 8, 30)); // either day counts
    expect(activity.nextTime("0 0 1 1 *", T)).toBeNull(); // more than eight days away
    expect(activity.nextTime("nonsense", T)).toBeNull();
  });
  test("set, replaced, named and cancelled", () => {
    let l = activity.track([], call("ScheduleWakeup", { delaySeconds: 20, reason: "again" }), T);
    expect(l).toEqual([{ id: "wake", at: T + 60_000, text: "again" }]); // never sooner than a minute
    l = activity.track(l, call("ScheduleWakeup", { delaySeconds: 600, reason: "later" }), T);
    expect(l).toHaveLength(1);
    l = activity.track(l, call("CronCreate", { cron: "0 * * * *", recurring: true, prompt: "check" }, "c1"), T);
    l = activity.track(l, call("CronCreate", { cron: "20 14 * * *", recurring: false, prompt: "once" }, "c2"), T);
    l = activity.named(l, "c1", "Scheduled job ab12cd34 (hourly)");
    expect(activity.due(l, T).map((x) => x.at)).toEqual([T + 600_000, at(23, 15, 0), at(23, 14, 20)]);
    expect(activity.due(l, at(23, 14, 30))).toHaveLength(1); // the wake-up and the single one are over
    l = activity.track(l, call("CronDelete", { id: "ab12cd34" }), T);
    l = activity.track(l, call("ScheduleWakeup", { stop: true }), T);
    expect(l.map((x) => x.text)).toEqual(["once"]);
  });
});
describe("capacity", () => {
  test("forecast before the reset, unknown after it", () => {
    const now = Date.now(),
      reset = now + 2 * 3600e3;
    for (let i = 6; i >= 0; i--)
      dbm.db.query("INSERT INTO quota_samples VALUES('claude-2','claude.session',?,?,?)").run(now - i * 600e3, 80 - i * 5, reset);
    quota.live("claude-2", { windows: [{ id: "claude.session", used: 80, resetsAt: reset, span: 300 }] });
    const w = quota.quotaOf("claude-2")!.windows.find((x) => x.id === "claude.session")!;
    expect(w.used).toBe(80);
    expect((w.fullAt! - now) / 60e3).toBeGreaterThan(30);
    expect((w.fullAt! - now) / 60e3).toBeLessThan(50);
    quota.live("claude-work", { windows: [{ id: "claude.session", used: 90, resetsAt: now - 1000, span: 300 }] });
    expect(quota.quotaOf("claude-work")!.windows.find((x) => x.id === "claude.session")!.used).toBeNull();
  });
  const H = 3600e3,
    t0 = Date.now(),
    q = (account: string, week: [number, number] | null, five: [number, number] | null, more: any = {}): any => ({
      account,
      at: t0,
      headroom: 0,
      windows: [
        five && { id: "s", label: "5-hour", span: 300, used: 100 - five[0], resetsAt: t0 + five[1] * H, at: t0 },
        week && { id: "w", label: "Weekly", span: 10080, used: 100 - week[0], resetsAt: t0 + week[1] * H, at: t0 },
      ].filter(Boolean),
      ...more,
    }),
    order = (l: any[], verdict: any = {}) =>
      l
        .map((x) => ({ account: x.account, verdict: verdict[x.account] || "ok", ...advice.outlook(x) }))
        .sort(advice.byExpiry)
        .map((r) => r.account)
        .join(" ");
  test("what expires first is used first: the week, then the 5-hour window, never the amount left", () => {
    expect(order([q("full", [95, 140], [99, 1]), q("low", [13, 9], [40, 4]), q("mid", [50, 60], [50, 0.5])])).toBe("low mid full");
    expect(order([q("later", [90, 48.2], [90, 4]), q("sooner", [20, 48.1], [20, 1])])).toBe("sooner later"); // same week: 5 hours decide
    expect(order([q("fresh", null, null), q("none", null, null, { windows: [] }), q("runs", [60, 100], [60, 3])])).toBe("runs fresh none");
  });
  test("what cannot be used comes after everything that can", () => {
    expect(
      order([
        q("week", [1, 2], [80, 1]),
        q("five", [80, 3], [0, 0.2]),
        q("paid", [50, 4], [50, 1], { overage: true }),
        q("ok", [70, 160], [70, 4]),
      ]),
    ).toBe("ok week five paid");
    expect(order([q("uni", [50, 5], [50, 1]), q("no", [50, 1], [50, 1]), q("ok", [50, 99], [50, 1])], { uni: "ask", no: "deny" })).toBe(
      "ok uni no",
    );
  });
  test("what the owner keeps is not recommended, and only used after everything that is free", () => {
    const cx = q("cx", [18, 2], [70, 1]);
    expect(advice.atReserve(cx, { week: 20, five: 20 }).map((x: any) => x.keep)).toEqual([20]);
    expect(advice.atReserve(cx, { week: 10, five: 80 }).map((x: any) => x.w.label)).toEqual(["5-hour"]);
    expect(advice.atReserve(cx, { week: 0, five: 0 })).toEqual([]);
    expect(advice.atReserve(cx, undefined)).toEqual([]);
    const l = [cx, q("spent", [1, 1], [50, 1]), q("late", [90, 160], [90, 4])].map((x) => ({
      account: x.account,
      verdict: "ok" as const,
      ...advice.outlook(x, "", x.account === "cx" ? { week: 20, five: 20 } : undefined),
    }));
    expect(l.sort(advice.byExpiry).map((r) => `${r.account} ${r.state}`)).toEqual(["late ok", "cx kept", "spent spent"]);
  });
  test("a yes for the reserve survives small differences between readings, and ends with the window", () => {
    const at = Date.now() + 3 * H,
      say = (used: number, resetsAt: number) => {
        Bun.sleepSync(2); // readings of the same moment count as one
        quota.live("claude-1", { windows: [{ id: "claude.session", used, resetsAt, span: 300 }] });
      };
    cfg.prefs.reserve = { "claude-1": { week: 0, five: 30 } };
    say(80, at);
    const ask = quota.reserved("claude-1");
    expect(ask).toHaveLength(1);
    quota.lift(ask.map((x) => x.key));
    expect(quota.reserved("claude-1")).toEqual([]);
    say(81, at + 25 * 60_000);
    expect(quota.reserved("claude-1")).toEqual([]);
    expect(dbm.kv.get("lifted")).toHaveLength(1); // kept for the next start of the core
    say(82, at + 5 * H);
    expect(quota.reserved("claude-1")).toHaveLength(1);
    cfg.prefs.reserve = {};
  });
  test("paid use is over when the window that ran out begins again", () => {
    const say = (resetsAt: number) => {
      Bun.sleepSync(2);
      quota.live("claude-2", { overage: true, windows: [{ id: "claude.session", used: 100, resetsAt, span: 300 }] });
    };
    say(Date.now() + H);
    expect(quota.quotaOf("claude-2")!.overage).toBe(true);
    say(Date.now() - 1000);
    expect(quota.quotaOf("claude-2")!.overage).toBe(false);
  });
  test("a model is judged by its own quota", () => {
    const g = q("ag", [80, 100], [80, 4]);
    g.windows.push(
      { id: "a5", scope: advice.POOL, span: 300, used: 0, resetsAt: t0 + H, at: t0 },
      { id: "aw", scope: advice.POOL, span: 10080, used: 10, resetsAt: t0 + 9 * H, at: t0 },
      { id: "f", scope: "Fable", span: 10080, used: 99, resetsAt: t0 + 20 * H, at: t0 },
    );
    expect(advice.outlook(g, "gemini-pro").week).toBe(t0 + 100 * H);
    expect(advice.outlook(g, "claude-sonnet").week).toBe(t0 + 9 * H);
    expect(advice.outlook(g, "fable-5").state).toBe("spent");
    expect(advice.telling(advice.limits(q("x", [60, 90], [10, 2])))!.span).toBe(300);
    expect(advice.telling(advice.limits(q("x", [60, 90], [50, 2])))!.span).toBe(10080);
  });
  test("ranking puts a refused account last", () => {
    const r = quota.rank(util.expand("~/workspace/personal-site"));
    expect(r.at(-1)).toMatchObject({ account: "claude-work", verdict: "deny" });
  });
});
test("json lines: split anywhere, one huge line stays linear", async () => {
  const got: any[] = [],
    enc = new TextEncoder(),
    big = JSON.stringify({ a: "é".repeat(4_000_000) }),
    all = enc.encode('{"x":1}\nnot json\n' + big + "\n");
  const s = new ReadableStream({
    start(c) {
      for (let i = 0; i < all.length; i += 16384) c.enqueue(all.slice(i, i + 16384));
      c.close();
    },
  });
  const t = performance.now();
  await util.jsonLines(s, (v) => got.push(v));
  expect(got.length).toBe(2);
  expect(got[1].a.length).toBe(4_000_000);
  expect(performance.now() - t).toBeLessThan(2500);
});
test("search text survives odd queries", async () => {
  const { search } = await import("../core/insights.ts");
  for (const q of ['"', "a AND", "NEAR(", "*", "שלום", "x'--"]) expect(Array.isArray(search(q))).toBe(true);
});
test("a price belongs to exactly one model", async () => {
  const ix = await import("../core/claude-index.ts");
  ix.loadPrices();
  expect(ix.priceOf("claude-opus-5-5-20261101")).toBeTruthy();
  expect(ix.priceOf("claude-opus-5-")).toBeNull();
  expect(ix.priceOf("claude-fable")).toBeNull(); // not the price of whichever Fable comes first
});
describe("Baton's own tools in a transcript", () => {
  const use = { connection: "gmail-2", tool: "send_message", arguments: { to: ["a@b.c"], subject: "Runs" } },
    want = { kind: "mcp", title: "send message: Runs", detail: "Gmail 2" };
  test("look the same for every agent", () => {
    expect(describeTool("mcp__baton__use_connection", use)).toMatchObject(want);
    expect(describeTool("mcp__baton__connections", { connection: "github" })).toMatchObject({ kind: "mcp", title: "What Github offers" });
    expect(describeTool("mcp__baton__connections", {})).toMatchObject({ title: "Connected accounts" });
    expect(
      codexItem(
        {
          type: "mcpToolCall",
          id: "1",
          server: "baton",
          tool: "use_connection",
          arguments: use,
          status: "completed",
          result: { content: [{ text: "done" }] },
        },
        1,
      ),
    ).toMatchObject({ ...want, status: "ok", out: "done" });
    const tr = new Transcript(),
      r = new AcpReader(
        () => tr,
        () => true,
      ),
      see = (u: any) => (r.update({ sessionUpdate: "tool_call", kind: "execute", ...u }), tr.items.at(-1));
    // as Antigravity 1.6 reports it, first without and then with its input
    expect(
      see({
        toolCallId: "a",
        title: "MCP Tool use_connection",
        status: "pending",
        rawInput: { ServerName: "baton", ToolName: "use_connection", Arguments: {} },
      }),
    ).toMatchObject({ kind: "mcp" });
    expect(
      see({
        toolCallId: "a",
        title: "MCP Tool use_connection",
        status: "completed",
        rawInput: { ServerName: "baton", ToolName: "use_connection", Arguments: use },
        rawOutput: "done",
      }),
    ).toMatchObject({ ...want, status: "ok", out: "done" });
    expect(see({ toolCallId: "b", title: "baton_use_connection", kind: "other", status: "completed", rawInput: use })).toMatchObject(want);
    expect(see({ toolCallId: "c", title: "Run the tests", status: "completed", rawInput: { command: "make test" } })).toMatchObject({
      kind: "shell",
      title: "Run the tests",
    });
  });
});
