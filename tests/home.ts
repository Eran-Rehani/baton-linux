// Builds a synthetic home folder: three Claude profiles, Quota Bar caches, automations and a scripted agent. Used by the tests and for screenshots.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const iso = (t: number) => new Date(t).toISOString();
export function claudeSession(
  home: string,
  dir: string,
  cwd: string,
  o: { id?: string; title: string; ago: number; model?: string; turns: { ask: string; steps?: any[]; say: string }[]; origin?: string },
) {
  const id = o.id || crypto.randomUUID(),
    p = join(home, dir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(p, { recursive: true });
  let t = Date.now() - o.ago * 60000 - o.turns.length * 400_000,
    n = 0,
    m = 0;
  const out: any[] = [],
    model = o.model || "claude-opus-5-6",
    base = () => ({
      cwd,
      sessionId: id,
      version: "2.1.357",
      gitBranch: "main",
      entrypoint: o.origin || "cli",
      isSidechain: false,
      userType: "external",
      timestamp: iso((t += 9000 + (n++ % 7) * 6000)),
    });
  let ctx = 21000;
  const usage = (out: number) => ({
    input_tokens: 4,
    output_tokens: out,
    cache_read_input_tokens: (ctx += 2400),
    cache_creation_input_tokens: 1900,
    cache_creation: { ephemeral_1h_input_tokens: 1900, ephemeral_5m_input_tokens: 0 },
  });
  for (const u of o.turns) {
    out.push({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: u.ask }, origin: { kind: "human" }, ...base() });
    for (const s of u.steps || []) {
      const mid = `msg_${id.slice(0, 6)}${++m}`,
        tid = `toolu_${id.slice(0, 6)}${m}`;
      if (s.think) {
        out.push({
          type: "assistant",
          uuid: crypto.randomUUID(),
          apiBlockIndex: 0,
          requestId: mid,
          thinkingDurationMs: 4200,
          message: { id: mid, model, role: "assistant", content: [{ type: "thinking", thinking: s.think }], usage: usage(90) },
          ...base(),
        });
        continue;
      }
      if (s.note) {
        out.push({
          type: "assistant",
          uuid: crypto.randomUUID(),
          apiBlockIndex: 0,
          requestId: mid,
          message: { id: mid, model, role: "assistant", content: [{ type: "text", text: s.note }], usage: usage(60) },
          ...base(),
        });
        continue;
      }
      out.push({
        type: "assistant",
        uuid: crypto.randomUUID(),
        apiBlockIndex: 0,
        requestId: mid,
        message: {
          id: mid,
          model,
          role: "assistant",
          content: [{ type: "tool_use", id: tid, name: s.name, input: s.input }],
          usage: usage(220),
        },
        ...base(),
      });
      if (s.out !== undefined || s.result)
        out.push({
          type: "user",
          uuid: crypto.randomUUID(),
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: s.out ?? "ok", is_error: !!s.err }] },
          toolUseResult: s.result ?? {},
          ...base(),
        });
    }
    const mid = `msg_${id.slice(0, 6)}${++m}`;
    out.push({
      type: "assistant",
      uuid: crypto.randomUUID(),
      apiBlockIndex: 0,
      requestId: mid,
      effort: "high",
      message: { id: mid, model, role: "assistant", content: [{ type: "text", text: u.say }], usage: usage(640) },
      ...base(),
    });
  }
  out.push({ type: "ai-title", aiTitle: o.title, sessionId: id });
  writeFileSync(join(p, id + ".jsonl"), out.map((x) => JSON.stringify(x)).join("\n") + "\n");
  return id;
}
const edit = (f: string, a: string, b: string, line: number) => ({
  name: "Edit",
  input: { file_path: f, old_string: a, new_string: b },
  result: {
    filePath: f,
    structuredPatch: [
      {
        oldStart: line,
        oldLines: 3,
        newStart: line,
        newLines: 4,
        lines: [
          " def step(state, dt=0.04):",
          "-    " + a,
          "+    " + b,
          "+    dt = min(dt, cfl * dx / vmax(state))",
          "     return advance(state, k, dt)",
        ],
      },
    ],
  },
});
export function makeHome(home: string, bun: string, opts: { fakeClaude?: boolean } = {}) {
  const wb = join(home, "workspace"),
    dirs = ["research", "simulations", "report", "personal-site", "projects/ai-quota-bar", "automation/cluster/state"].map((d) =>
      join(wb, d),
    );
  dirs.forEach((d) => {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "AGENTS.md"), "# Notes\n");
  });
  const w = (p: string, v: any) => {
    mkdirSync(join(home, p, ".."), { recursive: true });
    writeFileSync(join(home, p), typeof v === "string" ? v : JSON.stringify(v));
  };
  for (const d of [".claude", ".claude-secondary", ".claude-work"]) {
    mkdirSync(join(home, d, "sessions"), { recursive: true });
    mkdirSync(join(home, d, "projects"), { recursive: true });
  }
  w(".claude.json", {});
  w(".claude-secondary/.claude.json", {});
  w(".claude-work/.claude.json", {});
  const th = join(wb, "simulations"),
    f = join(th, "src/solver.py");
  const main = claudeSession(home, ".claude-work", th, {
    title: "Stability of the drift solver at small time steps",
    ago: 4,
    turns: [
      {
        ask: "The drift solver blows up when the field is strong. Find out why, and fix it without changing the physics. Compare with the reference run before you say it works.",
        steps: [
          {
            think: "The instability appears first at the shortest wavelengths, so I suspect the explicit step violates the CFL condition.",
          },
          { name: "Read", input: { file_path: f }, out: "def step(state, dt=0.04): ..." },
          { name: "Grep", input: { pattern: "vmax|cfl", path: th }, out: "src/solver.py:41: vmax" },
          {
            name: "Bash",
            input: { command: "python3 run.py --case strong --steps 400", description: "Reproduce the blow-up" },
            out: "step 212: max|v| = 8.4e+03\nstep 213: nan",
            err: true,
          },
        ],
        say: "The blow-up is numerical, not physical. The step is fixed at $\\Delta t = 0.04$, but the fastest ions reach\n\n$$v_{\\max} \\simeq \\frac{qE}{m}\\,\\tau_s \\approx 31, \\qquad \\Delta t_{\\rm CFL} = C\\,\\frac{\\Delta x}{v_{\\max}} \\approx 0.016$$\n\nso the scheme violates the CFL condition from step 180 on. I would limit the step instead of adding viscosity, because viscosity would change the momentum balance.",
      },
      {
        ask: "Good. Do it, and keep the old behaviour when the limit is not reached.",
        steps: [
          edit(f, "k = field(state)", "k = field(state)  # E, B at t^n", 40),
          {
            name: "Write",
            input: { file_path: join(th, "tests/test_cfl.py"), content: "def test_limit():\n    assert step(strong, dt=0.04).dt < 0.04\n" },
            result: {
              filePath: join(th, "tests/test_cfl.py"),
              content: "def test_limit():\n    assert step(strong, dt=0.04).dt < 0.04\n",
              structuredPatch: [],
              originalFile: null,
            },
          },
          { name: "Bash", input: { command: "python3 -m pytest -q tests", description: "Run the tests" }, out: "14 passed in 3.21s" },
          {
            name: "Bash",
            input: { command: "python3 compare.py reference.h5 strong.h5", description: "Compare with the reference run" },
            out: "relative L2 difference: 2.1e-04",
          },
          {
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Reproduce the blow-up", status: "completed" },
                { content: "Limit the time step", status: "completed" },
                { content: "Compare with the reference run", status: "completed" },
                { content: "Repeat at double resolution", status: "pending" },
              ],
            },
            out: "ok",
          },
        ],
        say: "The strong-field case now runs to the end. The limiter only acts when it has to:\n\n| Case | Steps limited | Difference from reference |\n|---|---|---|\n| weak field | 0 of 400 | identical, bit for bit |\n| strong field | 221 of 640 | $2.1\\times10^{-4}$ (relative $L_2$) |\n\n```python\ndt = min(dt, cfl * dx / vmax(state))\n```\n\n**Not checked yet:** double resolution. The reference exists only at the base grid, so I cannot say whether $2.1\\times10^{-4}$ is the limiter or the grid.",
      },
    ],
  });
  claudeSession(home, ".claude", join(wb, "projects/ai-quota-bar"), {
    title: "Parse the new usage format",
    ago: 95,
    turns: [
      {
        ask: "The usage line changed. Update the parser and add a regression check.",
        steps: [{ name: "Bash", input: { command: "swift run QuotaCoreChecks" }, out: "1022 checks, 0 failures" }],
        say: "The parser accepts any number of segments before the reset time. All 1022 checks pass.",
      },
    ],
  });
  claudeSession(home, ".claude", join(wb, "research"), {
    title: "Outline of the heat transfer section",
    ago: 60 * 27,
    model: "claude-fable-5-2",
    turns: [
      {
        ask: "Draft an outline for the heating section.",
        say: "Here is an outline with four parts, from the energy equation to the observable consequences.",
      },
    ],
  });
  claudeSession(home, ".claude-secondary", join(wb, "report"), {
    title: "Check the citations in chapter 2",
    ago: 60 * 5,
    model: "claude-sonnet-5-6",
    turns: [{ ask: "Check every citation in chapter 2 against the bibliography.", say: "38 of 40 citations match. Two keys are missing." }],
  });
  claudeSession(home, ".claude-secondary", join(wb, "personal-site"), {
    title: "Two-column layout for the site",
    ago: 60 * 24 * 4,
    turns: [{ ask: "Try a two-column layout.", say: "Done. The PDF is one page." }],
  });
  const live = claudeSession(home, ".claude-secondary", join(wb, "research"), {
    title: "Literature on turbulence closures",
    ago: 1,
    turns: [
      {
        ask: "Collect the papers on turbulence closures since 2015.",
        steps: [{ name: "WebSearch", input: { query: "turbulence closure models review" }, out: "12 results" }],
        say: "I have 12 candidates. Reading the abstracts now.",
      },
    ],
  });
  w(`.claude-secondary/sessions/${process.pid}.json`, {
    pid: process.pid,
    sessionId: live,
    cwd: join(wb, "research"),
    startedAt: Date.now() - 3e6,
    status: "busy",
    statusUpdatedAt: Date.now() - 154_000,
    kind: "interactive",
    name: "Literature on turbulence closures",
  });
  const now = Date.now(),
    q = "Library/Application Support/AIQuotaBar/",
    win = (id: string, r: number, h: number) => ({ id, remainingFraction: r, resetsAt: iso(now + h * 3600e3) });
  w(q + "claude-usage.json", {
    capturedAt: iso(now - 200e3),
    credentialExpiresAt: iso(now + 6.4 * 86400e3),
    windows: [win("claude.session", 0.96, 2.6), win("claude.weekly", 0.13, 9)],
  });
  w(q + "claude-usage-secondary.json", {
    capturedAt: iso(now - 200e3),
    credentialExpiresAt: iso(now + 12 * 86400e3),
    windows: [win("claude.session", 0.49, 1.1), win("claude.weekly", 0.79, 120)],
  });
  w(q + "claude-usage-work.json", {
    capturedAt: iso(now - 100e3),
    credentialExpiresAt: iso(now + 29 * 86400e3),
    windows: [win("claude.session", 0.42, 1.4), win("claude.weekly", 0.9, 30), win("claude.weekly.fable", 0.82, 30)],
  });
  w(q + "openai-rate-limits.json", {
    capturedAt: iso(now - 300e3),
    planType: "plus",
    primary: { usedPercent: 0, resetsAt: iso(now + 5 * 3600e3), windowDurationMins: 300 },
    secondary: { usedPercent: 99, resetsAt: iso(now + 80 * 3600e3), windowDurationMins: 10080 },
  });
  for (const [n, pw] of [
    ["primary", 87],
    ["secondary", 21],
    ["work", 10],
  ] as const) {
    let s = "",
      five = 0;
    for (let i = 7 * 24 * 2; i >= 0; i--) {
      const t = now - i * 1800e3,
        r5 = Math.ceil(t / (5 * 3600e3)) * 5 * 3600e3;
      five = (Math.floor(t / 1800e3) % 10 === 0 ? 0 : five) + ((i * 7 + pw) % 9);
      s +=
        JSON.stringify({
          t: iso(t),
          windows: [
            { id: "claude.session", used_pct: Math.min(96, five), resets_at: iso(r5) },
            { id: "claude.weekly", used_pct: Math.round(pw * (1 - i / (7 * 48)) * 10) / 10, resets_at: iso(now + 40 * 3600e3) },
          ],
        }) + "\n";
    }
    w(q + `history/claude-${n}.jsonl`, s);
  }
  w(
    "workspace/automation/cluster/state/cluster_keepalive.log",
    `${iso(now - 700e3)} master=up jobs=[1:scan_a_x4:RUNNING:14:04 2:scan_b_x4:PENDING:0:00 ]\n`,
  );
  w(
    "workspace/simulations/coordination/ACTIVE.md",
    `# lease\nholder: claude-opus-5.6\naccount: claude-1\nstatus: active\nsince: 2026-12-23 13:53 IST\n`,
  );
  const data = join(home, "Library/Application Support/Baton");
  mkdirSync(data, { recursive: true });
  writeFileSync(
    join(home, "fake-agent"),
    `#!/bin/sh\nexec ${JSON.stringify(bun)} run ${JSON.stringify(join(import.meta.dir, "fake-acp.ts"))}\n`,
    { mode: 0o755 },
  );
  if (opts.fakeClaude)
    writeFileSync(
      join(home, "fake-claude"),
      `#!/bin/sh\nexec ${JSON.stringify(bun)} run ${JSON.stringify(join(import.meta.dir, "fake-claude.ts"))} "$@"\n`,
      { mode: 0o755 },
    );
  const cb = opts.fakeClaude ? { bin: join(home, "fake-claude") } : {};
  writeFileSync(
    join(data, "accounts.json"),
    JSON.stringify([
      { id: "claude-1", ...cb },
      { id: "claude-2", ...cb },
      { id: "claude-work", badge: "Work", ...cb }, // as version 1.0 stored it
      { id: "openai-plus", enabled: false },
      { id: "gemini-antigravity", bin: join(home, "fake-agent"), args: [], quotaKey: "none" },
      { id: "opencode", bin: join(home, "fake-agent"), args: [], history: "acp", metered: ["google/", "paid/"] },
    ]),
  );
  return { main, live, wb };
}
if (import.meta.main) {
  const h = process.argv[2];
  console.log(JSON.stringify(makeHome(h, process.execPath, { fakeClaude: true }))); // never a real agent in a synthetic home
  if (process.argv[3] === "hold") await Bun.sleep(3600e3);
}
