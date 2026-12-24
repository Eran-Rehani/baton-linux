#!/usr/bin/env bun
// A scripted Claude Code CLI: stream-json control protocol plus a transcript file, like the real one. No model, no network.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useDoor } from "./use-door.ts";
const a = process.argv.slice(2),
  opt = (n: string) => {
    const i = a.indexOf(n);
    return i < 0 ? undefined : a[i + 1];
  },
  dir = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME!, ".claude"),
  out = (o: any) => process.stdout.write(JSON.stringify(o) + "\n");
if (!a.includes("--no-session-persistence"))
  writeFileSync(
    join(dir, "last-run.json"),
    JSON.stringify({
      args: a,
      env: Object.keys(process.env).filter((k) => /ANTHROPIC|CLAUDE|API_KEY|BATON/.test(k)),
      config: process.env.CLAUDE_CONFIG_DIR || null,
    }),
  );
const doors = opt("--mcp-config") ? JSON.parse(readFileSync(opt("--mcp-config")!, "utf8")).mcpServers : null; // read once, at the start
if (doors) writeFileSync(join(dir, "key.txt"), doors.baton.headers.Authorization.slice(7)); // for the tests of the door
const resume = opt("--resume"),
  fork = a.includes("--fork-session"),
  id = fork || !resume ? opt("--session-id") || crypto.randomUUID() : resume,
  slug = join(dir, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-")),
  file = join(slug, id + ".jsonl");
mkdirSync(slug, { recursive: true });
if (resume && fork)
  for (const d of readdirSync(join(dir, "projects"))) {
    const f = join(dir, "projects", d, resume + ".jsonl");
    if (existsSync(f)) writeFileSync(file, readFileSync(f));
  }
if (resume && !fork && !existsSync(file)) {
  process.stderr.write("No conversation found with session ID: " + resume);
  process.exit(1);
}
const probe = a.includes("--no-session-persistence"),
  slow = (n: string) => !probe && existsSync(join(process.cwd(), "." + n)),
  mark = (w: string) => {
    if (!probe) appendFileSync(join(dir, "starts.log"), `${w} ${id} ${process.pid}\n`);
  };
mark("start");
let mode = opt("--permission-mode") || "default",
  n = 0,
  always = false,
  stop = false;
const model = "claude-opus-5-6",
  rec = (o: any) =>
    appendFileSync(
      file,
      JSON.stringify({
        sessionId: id,
        cwd: process.cwd(),
        timestamp: new Date().toISOString(),
        entrypoint: "sdk-cli",
        isSidechain: false,
        ...o,
      }) + "\n",
    ),
  waits = new Map<string, (v: any) => void>(),
  U = { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 };
const block = (b: any) => {
  const mid = "msg_" + crypto.randomUUID().slice(0, 12),
    m = { id: mid, model, role: "assistant", content: [b], usage: U };
  out({ type: "stream_event", event: { type: "message_start", message: { id: mid } }, api_message_id: mid });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { ...b, text: "" } }, api_message_id: mid });
  if (b.type === "text")
    for (const w of b.text.split(/(?<= )/))
      out({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: w } },
        api_message_id: mid,
      });
  const u = crypto.randomUUID();
  out({ type: "assistant", uuid: u, message: m, session_id: id });
  rec({ type: "assistant", uuid: u, message: m, apiBlockIndex: 0, requestId: mid });
};
/** What a message makes the agent do: one call to Baton's tools, or a small story written down in the folder (for pictures). */
const script = (t: string): string[] | undefined => {
  if (t.startsWith("mcp ")) return [t];
  const f = join(process.cwd(), ".story.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8"))[t] : undefined;
};
async function door(t: string): Promise<string> {
  const s = doors?.baton,
    tid = "toolu_" + crypto.randomUUID().slice(0, 12),
    [, name, ...rest] = t.replace("mcp old ", "mcp ").split(" "),
    halt = new AbortController(),
    watch = setInterval(() => stop && halt.abort(), 20);
  block({ type: "tool_use", id: tid, name: "mcp__baton__" + name, input: rest.length ? JSON.parse(rest.join(" ")) : {} });
  const text = s ? await useDoor(s.url, s.headers.Authorization, t, halt.signal).catch((e) => "stopped: " + e.name) : "no connections";
  clearInterval(watch);
  const x = {
    type: "user",
    uuid: crypto.randomUUID(),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: text }] },
  };
  out({ ...x, session_id: id });
  rec(x);
  return stop ? "" : text;
}
async function turn(t: string) {
  out({ type: "system", subtype: "init", session_id: id, model, permissionMode: mode, cwd: process.cwd() });
  const limit = /^overage/.test(t);
  out({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      isUsingOverage: limit,
      unifiedWindows: { five_hour: { utilization: limit ? 1 : 0.33, resetsAt: Math.floor(Date.now() / 1000) + 7200 } },
    },
  });
  if (limit) await Bun.sleep(400);
  // "limit in 2": refused, and the limit ends in two seconds. "always limit": it runs into the limit again and again.
  if (/^always limit/.test(t)) always = true;
  const secs = always && !/^limit in/.test(t) ? "1" : t.match(/^limit in (\d+)/)?.[1];
  if (secs) {
    const at = Math.ceil(Date.now() / 1000) + +secs;
    out({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: at, unifiedWindows: { five_hour: { utilization: 1, resetsAt: at } } },
    });
    return out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your session limit" });
  }
  if (/^limitreached/.test(t))
    return out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your session limit" });
  if (/^crash/.test(t)) {
    process.stderr.write("boom");
    process.exit(2);
  }
  if (/^(overage )?long/.test(t)) for (let i = 0; i < 200 && !stop; i++) await Bun.sleep(20);
  if (/^(background|Repeat the runs)/.test(t)) {
    // what Claude Code does for a command in the background, and for a timer
    Bun.spawn(["/bin/sh", "-c", ": shell-snapshots/snapshot-zsh-test.sh; sleep 20; :"], { stdout: "ignore", stderr: "ignore" });
    block({
      type: "tool_use",
      id: "toolu_wake",
      name: "ScheduleWakeup",
      input: { delaySeconds: 1200, reason: "look at the run again", prompt: "x" },
    });
  }
  if (stop) {
    stop = false;
    return out({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted" });
  }
  const steps = script(t);
  if (steps) {
    let text = "";
    for (const x of steps) {
      if (!x.startsWith("mcp ")) block({ type: "text", text: (text = x) });
      else if ((text = await door(x)) === "") break;
    }
    if (stop) {
      stop = false;
      return out({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted" });
    }
    if (t.startsWith("mcp ")) block({ type: "text", text });
  } else if (/^(run it|question)/.test(t)) {
    const q = /^question/.test(t),
      tid = "toolu_" + crypto.randomUUID().slice(0, 12),
      name = q ? "AskUserQuestion" : "Bash",
      input = q
        ? { questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A" }, { label: "B" }] }] }
        : { command: "echo hi", description: "Say hi" };
    block({ type: "tool_use", id: tid, name, input });
    const rid = "perm" + ++n;
    const r = await new Promise<any>((ok) => {
      waits.set(rid, ok);
      out({
        type: "control_request",
        request_id: rid,
        request: {
          subtype: "can_use_tool",
          tool_name: name,
          input,
          permission_suggestions: q
            ? []
            : [
                { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "echo *" }], behavior: "allow", destination: "localSettings" },
                { type: "setMode", mode: "acceptEdits", destination: "session" },
              ],
        },
      });
    });
    const ok = r.behavior === "allow",
      res = q ? JSON.stringify(r.updatedInput?.answers) : ok ? "hi" : r.message,
      x = {
        type: "user",
        uuid: crypto.randomUUID(),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: res, is_error: !ok }] },
      };
    out({ ...x, session_id: id });
    rec(x);
    block({ type: "text", text: `${ok ? "Done" : "Refused"}: ${res}${r.updatedPermissions ? " +rules" : ""}` });
  } else block({ type: "text", text: `You said ${t}` });
  out({ type: "result", subtype: "success", is_error: false, result: "ok", modelUsage: { [model]: { contextWindow: 1000000 } } });
}
let buf = "",
  chain: Promise<any> = Promise.resolve();
for await (const c of Bun.stdin.stream() as any) {
  buf += new TextDecoder().decode(c);
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.type === "control_response") {
      waits.get(m.response.request_id)?.(m.response.response);
      waits.delete(m.response.request_id);
    } else if (m.type === "control_request") {
      const r = m.request,
        ok = (v: any = {}) => out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: v } });
      if (r.subtype === "initialize") {
        if (slow("slowinit")) await Bun.sleep(500);
        ok({
          models: [
            { value: "default", displayName: "Default" },
            { value: "opus", displayName: "Opus 5.6", supportedEffortLevels: ["low", "high"] },
          ],
          commands: [{ name: "compact", description: "" }],
        });
      } else if (r.subtype === "interrupt") {
        stop = true;
        ok();
      } else if (r.subtype === "set_permission_mode") {
        mode = r.mode;
        ok({ mode });
      } else ok();
    } else if (m.type === "user") {
      const t = m.message.content.map((b: any) => b.text || "").join(""),
        x = { type: "user", uuid: m.uuid, message: m.message };
      rec(x);
      out({ ...x, session_id: id, isReplay: true });
      chain = chain.then(() => turn(t));
    }
  }
}
await chain;
if (slow("slowclose")) await Bun.sleep(700);
mark("end");
