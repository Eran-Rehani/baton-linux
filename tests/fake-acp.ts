#!/usr/bin/env bun
// A scripted ACP agent for tests and screenshots. No model, no network. The prompt text selects the behaviour.
const enc = (o: any) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { useDoor } from "./use-door.ts";
let n = 100;
const doors = new Map<string, any>();
const waits = new Map<number, (v: any) => void>(),
  stop = new Set<string>();
const up = (sessionId: string, update: any) => enc({ method: "session/update", params: { sessionId, update } });
const ask = (method: string, params: any) =>
  new Promise<any>((ok) => {
    waits.set(++n, ok);
    enc({ id: n, method, params });
  });
const opts = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "fast",
    options: [
      { value: "fast", name: "Fast" },
      { value: "deep", name: "Deep" },
      { value: "paid/big", name: "Paid / Big" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "accept-edits", name: "Accept" },
      { value: "plan", name: "Plan" },
    ],
  },
];
const log = new Map<string, any[]>();
const say = (s: string, u: any) => {
  (log.get(s) || log.set(s, []).get(s)!).push(u);
  up(s, u);
};
async function prompt(s: string, text: string) {
  (log.get(s) || log.set(s, []).get(s)!).push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
  if (text.startsWith("mcp ")) {
    const d = doors.get(s)?.[0],
      said = d ? await useDoor(d.url, d.headers[0].value, text) : "no connections";
    say(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } });
    return { stopReason: "end_turn" };
  }
  if (/slow/.test(text)) {
    for (let i = 0; i < 400; i++) {
      if (stop.delete(s)) return { stopReason: "cancelled" };
      say(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `word${i} ` } });
      await Bun.sleep(25);
    }
    return { stopReason: "end_turn" };
  }
  if (/fail/.test(text)) throw new Error("Usage limit reached for this model");
  if (/crash/.test(text)) process.exit(3);
  say(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading the solver before changing the time step." } });
  say(s, {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "src/solver.py",
    kind: "read",
    status: "completed",
    rawInput: { path: "src/solver.py" },
    content: [{ type: "content", content: { type: "text", text: "def step(dt): ..." } }],
  });
  if (/permission/.test(text)) {
    const tc = {
      toolCallId: "e1",
      title: "src/solver.py",
      kind: "edit",
      status: "pending",
      content: [
        {
          type: "diff",
          path: "src/solver.py",
          oldText: "def step(state, dt=0.04):\n    k = field(state)\n    return advance(state, k, dt)\n",
          newText:
            "def step(state, dt=0.04, cfl=0.5):\n    k = field(state)\n    dt = min(dt, cfl * dx / vmax(state))\n    return advance(state, k, dt)\n",
        },
      ],
    };
    say(s, { sessionUpdate: "tool_call", ...tc });
    const r = await ask("session/request_permission", {
      sessionId: s,
      toolCall: tc,
      options: [
        { optionId: "yes", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow edits", kind: "allow_always" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const ok = r?.outcome?.optionId && r.outcome.optionId !== "no";
    say(s, { sessionUpdate: "tool_call_update", toolCallId: "e1", status: ok ? "completed" : "failed" });
    say(s, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: ok ? "Applied the limiter." : "I left the file unchanged." },
    });
    return { stopReason: "end_turn" };
  }
  say(s, {
    sessionUpdate: "plan",
    entries: [
      { content: "Read the solver", status: "completed" },
      { content: "Add a CFL limiter", status: "in_progress" },
      { content: "Compare with the reference run", status: "pending" },
    ],
  });
  for (const w of `Echo: ${text}`.split(/(?<= )/)) say(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: w } });
  up(s, { sessionUpdate: "usage_update", used: 48000, size: 1000000 });
  return { stopReason: "end_turn" };
}
/** For the tests of the door: which keys this process was given, and when. */
const note = (m: string, p: any) => {
  const f = join(process.env.HOME!, "acp-doors.log");
  if (existsSync(f)) appendFileSync(f, JSON.stringify({ m, key: p.mcpServers?.[0]?.headers[0].value.slice(7) }) + "\n");
};
let buf = "";
for await (const c of Bun.stdin.stream() as any) {
  buf += new TextDecoder().decode(c);
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id !== undefined && !m.method) {
      waits.get(m.id)?.(m.result);
      waits.delete(m.id);
      continue;
    }
    (async () => {
      const p = m.params || {};
      let r: any = {};
      try {
        if (/^session\/(new|load|resume|fork)$/.test(m.method)) note(m.method, p);
        switch (m.method) {
          case "initialize":
            r = {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                mcpCapabilities: { http: true },
                sessionCapabilities: { list: {}, resume: {}, close: {}, fork: {} },
              },
            };
            break;
          case "session/list":
            r = { sessions: [] };
            break;
          case "session/new": {
            const id = "fake-" + Math.random().toString(36).slice(2, 10);
            doors.set(id, p.mcpServers);
            r = { sessionId: id, configOptions: opts };
            setTimeout(
              () =>
                up(id, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] }),
              5,
            );
            break;
          }
          case "session/resume":
            doors.set(p.sessionId, p.mcpServers);
            r = { configOptions: opts };
            break;
          case "session/fork":
            r = { sessionId: "fake-fork" + Math.random().toString(36).slice(2, 8), configOptions: opts };
            break;
          case "session/load":
            doors.set(p.sessionId, p.mcpServers);
            for (const u of log.get(p.sessionId) || []) up(p.sessionId, u);
            r = { configOptions: opts };
            break;
          case "session/set_config_option":
            r = { configOptions: opts.map((o) => (o.id === p.configId ? { ...o, currentValue: p.value } : o)) };
            break;
          case "session/prompt":
            r = await prompt(p.sessionId, p.prompt.map((x: any) => x.text || "").join(""));
            break;
          case "session/cancel":
            stop.add(p.sessionId);
            return;
        }
        if (m.id !== undefined) enc({ id: m.id, result: r });
      } catch (e: any) {
        enc({ id: m.id, error: { code: -32000, message: e.message } });
      }
    })();
  }
}
export {};
