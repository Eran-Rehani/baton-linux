// Drives one Claude Code session over its stream-json control protocol. The CLI keeps its own login and transcript.
import type { Subprocess } from "bun";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountEnv } from "./config.ts";
import type { Answer, Driver, DriverOpts } from "./driver.ts";
import { ClaudeTranscript, contextMax } from "./claude-index.ts";
import { describeTool } from "./tools.ts";
import type { Access, Account, AccountCaps, Choice, Img, Item, Pending } from "./types.ts";
import { DATA, HOME, agentEnv, clip, ensureDir, jsonLines, log, rid, sleep, which } from "./util.ts";

export const CLAUDE_MODE: Record<Access, string> = {
  plan: "plan",
  ask: "manual",
  edits: "acceptEdits",
  auto: "auto",
  full: "bypassPermissions",
};
export const claudeAccess = (m?: string): Access =>
  m === "plan"
    ? "plan"
    : m === "acceptEdits"
      ? "edits"
      : m === "auto"
        ? "auto"
        : m === "bypassPermissions" || m === "dontAsk"
          ? "full"
          : "ask";
const WINDOWS: Record<string, { id: string; span: number }> = {
  five_hour: { id: "claude.session", span: 300 },
  seven_day: { id: "claude.weekly", span: 10080 },
};

export function capsFromInit(r: any): AccountCaps {
  const hide = new Set([
    "clear",
    "color",
    "focus",
    "doctor",
    "reload-plugins",
    "resume",
    "login",
    "logout",
    "exit",
    "heapdump",
    "__remote-workflow",
    "workflow-launch-exec",
  ]);
  return {
    at: Date.now(),
    access: ["plan", "ask", "edits", "auto", "full"],
    defaultModel: "default",
    models: (r.models || []).map((m: any) => ({
      id: m.value,
      name: m.value === "default" ? "My default" : m.displayName,
      desc: m.value === "default" ? "The model in your Claude Code settings" : m.description,
      efforts: m.supportedEffortLevels,
      isDefault: m.value === "default",
    })),
    commands: (r.commands || [])
      .filter((c: any) => !hide.has(c.name))
      .map((c: any) => ({ name: c.name, desc: clip(c.description || "", 160), hint: c.argumentHint || undefined })),
  };
}

export class ClaudeDriver implements Driver {
  private p?: Subprocess<"pipe", "pipe", "pipe">;
  private waits = new Map<string, { ok: (v: any) => void; no: (e: Error) => void }>();
  private asks = new Map<string, { req: any; pending: Pending; suggestions: any[][] }>();
  private err = "";
  private closing = false;
  private block: { msg: string; index: number; type: string; text: string } | null = null;
  private tasks = new Set<string>();
  private flush: Timer | null = null;
  private started = false;
  constructor(private o: DriverOpts) {}
  get alive() {
    return !!this.p && this.p.exitCode === null && !this.closing;
  }
  get pid() {
    return this.p?.pid;
  }
  private get tr() {
    return this.o.transcript as ClaudeTranscript;
  }

  async start() {
    const { account: a, sink } = this.o,
      bin = which(a.bin);
    if (!bin) throw new Error("Claude Code is not installed (claude not found).");
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--permission-prompt-tool",
      "stdio",
    ];
    if (this.o.resume) {
      args.push("--resume", this.o.resume);
      if (this.o.fork) args.push("--fork-session");
      if (this.o.accountSwitch) args.push("--allow-account-switch");
    }
    if (this.o.newId && (!this.o.resume || this.o.fork)) args.push("--session-id", this.o.newId);
    if (this.o.model && this.o.model !== "default") args.push("--model", this.o.model);
    if (this.o.effort) args.push("--effort", this.o.effort);
    args.push("--permission-mode", CLAUDE_MODE[this.o.access || "ask"]);
    if (this.o.access === "full") args.push("--allow-dangerously-skip-permissions");
    for (const d of this.o.addDirs || []) args.push("--add-dir", d);
    // Read-only is enforced by macOS: commands run in Claude Code's sandbox and cannot write to the project or the home folder.
    if (this.o.readOnly)
      args.push(
        "--strict-mcp-config",
        "--disallowedTools",
        "Edit,Write,NotebookEdit",
        "--settings",
        JSON.stringify({
          sandbox: {
            enabled: true,
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
            filesystem: { denyWrite: [this.o.cwd, HOME] },
          },
        }),
      );
    if (this.o.title && !this.o.resume) args.push("--name", this.o.title);
    const env = accountEnv(a),
      pass = this.o.pass;
    let door = "";
    if (pass) {
      // Baton asks about every use itself, by the rules of the connection. So Claude Code does not ask as well. The key goes through a file
      // that is gone when Claude Code has read it: a command line can be read by everyone on this Mac, and the environment by every
      // command that the agent runs.
      const server = { type: "http", url: pass.url, headers: { Authorization: `Bearer ${pass.token}` }, timeout: 86_400_000 };
      door = join(ensureDir(join(DATA, "run")), `door-${crypto.randomUUID()}.json`);
      writeFileSync(door, JSON.stringify({ mcpServers: { baton: server } }), { mode: 0o600 });
      args.push("--mcp-config", door, "--allowedTools", "mcp__baton");
    }
    this.p = Bun.spawn([bin, ...args], { cwd: this.o.cwd, env: agentEnv(env), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const p = this.p;
    jsonLines(p.stdout, (m) => this.on(m)).catch((e) => log("claude stdout", e));
    (async () => {
      const d = new TextDecoder();
      for await (const c of p.stderr as any) this.err = (this.err + d.decode(c)).slice(-4000);
    })().catch(() => {});
    p.exited.then((code) => {
      const why = this.closing ? null : this.err.trim() || (code ? `Claude Code exited (${code})` : null);
      for (const w of this.waits.values()) w.no(new Error(why || "Claude Code closed"));
      this.waits.clear();
      this.asks.clear();
      this.closing = true;
      sink.pending([]);
      sink.exit(why);
    });
    const init = await this.ask({ subtype: "initialize", hooks: null }, 30000).finally(() => door && rmSync(door, { force: true }));
    this.started = true;
    sink.caps(capsFromInit(init));
  }
  private write(o: any) {
    if (!this.p || this.p.exitCode !== null) throw new Error("Claude Code is not running");
    this.p.stdin.write(JSON.stringify(o) + "\n");
    this.p.stdin.flush();
  }
  private ask(request: any, timeout = 15000): Promise<any> {
    const id = rid();
    return new Promise((ok, no) => {
      const t = setTimeout(() => {
        this.waits.delete(id);
        no(new Error(`Claude Code did not answer (${request.subtype})`));
      }, timeout);
      this.waits.set(id, {
        ok: (v) => {
          clearTimeout(t);
          ok(v);
        },
        no: (e) => {
          clearTimeout(t);
          no(e);
        },
      });
      try {
        this.write({ type: "control_request", request_id: id, request });
      } catch (e) {
        clearTimeout(t);
        this.waits.delete(id);
        no(e as Error);
      }
    });
  }
  async send(text: string, images: Img[] | undefined, id: string) {
    const content: any[] = [];
    for (const i of images || [])
      content.push({
        type: "image",
        source: { type: "base64", media_type: i.mime, data: i.data || readFileSync(i.path!).toString("base64") },
      });
    if (text) content.push({ type: "text", text });
    this.o.sink.status("working", "Thinking");
    this.write({ type: "user", uuid: id, message: { role: "user", content }, parent_tool_use_id: null, session_id: "" });
  }
  async interrupt() {
    await this.ask({ subtype: "interrupt" }, 8000).catch(() => {});
    if (!this.asks.size) return; // nothing was open: saying so would make an idle session look busy
    this.asks.clear();
    this.emitPending();
  }
  async configure(c: { model?: string; effort?: string; access?: Access }) {
    if (c.effort !== undefined) return false; // effort is a launch setting
    if (c.access) {
      if (c.access === "full" && this.o.access !== "full") return false;
      await this.ask({ subtype: "set_permission_mode", mode: CLAUDE_MODE[c.access] === "manual" ? "default" : CLAUDE_MODE[c.access] });
      this.o.access = c.access;
    }
    if (c.model) await this.ask({ subtype: "set_model", model: c.model === "default" ? undefined : c.model });
    return true;
  }
  async context() {
    return this.ask({ subtype: "get_context_usage" }, 12000);
  }
  async close() {
    const p = this.p;
    if (!p || p.exitCode !== null) {
      this.closing = true;
      return;
    }
    this.closing = true;
    try {
      p.stdin.end();
    } catch {}
    if (await Promise.race([p.exited.then(() => true), sleep(4000).then(() => false)])) return;
    p.kill("SIGTERM");
    if (!(await Promise.race([p.exited.then(() => true), sleep(3000).then(() => false)]))) p.kill("SIGKILL");
  }

  // ------------------------------------------------------------ incoming
  private on(m: any) {
    const { sink } = this.o;
    switch (m.type) {
      case "control_response": {
        const r = m.response,
          w = this.waits.get(r?.request_id);
        if (!w) return;
        this.waits.delete(r.request_id);
        if (r.subtype === "success") w.ok(r.response || {});
        else w.no(new Error(String(r.error || "refused")));
        return;
      }
      case "control_request":
        return this.request(m);
      case "control_cancel_request":
        if (this.asks.delete(m.request_id)) this.emitPending();
        return;
      case "stream_event":
        return m.parent_tool_use_id ? undefined : this.stream(m);
      case "assistant":
      case "user": {
        if (m.type === "assistant" && !m.parent_tool_use_id) {
          sink.status("working", this.describe(m));
          const u = m.message?.usage;
          if (u && m.message.model !== "<synthetic>")
            sink.info({
              model: m.message.model,
              ctxUsed:
                (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0),
              ctxMax: contextMax(m.message.model),
            });
          // Stream records carry one block each; its index is the block that is currently open.
          if (this.block && m.message?.id === this.block.msg) {
            m.apiBlockIndex = this.block.index;
            this.stopFlush();
          }
        }
        const c = this.tr.live(m);
        if (c.length) sink.items(c);
        return;
      }
      case "system":
        return this.system(m);
      case "rate_limit_event": {
        const i = m.rate_limit_info || {},
          w = Object.entries(i.unifiedWindows || {})
            .filter(([k]) => WINDOWS[k])
            .map(([k, v]: any) => ({ ...WINDOWS[k], used: v.utilization * 100, resetsAt: v.resetsAt ? v.resetsAt * 1000 : null }));
        // A refusal says when it ends. The answer to the turn does not repeat it.
        if (i.status === "rejected") this.until = i.resetsAt ? i.resetsAt * 1000 : null;
        sink.limits({
          windows: w,
          overage: !!i.isUsingOverage,
          blocked: i.status === "rejected",
          resetsAt: i.resetsAt ? i.resetsAt * 1000 : null,
        });
        return;
      }
      case "result": {
        this.stopFlush();
        this.block = null;
        for (const u of Object.values(m.modelUsage || {}) as any[]) if (u.contextWindow) sink.info({ ctxMax: u.contextWindow });
        const text = typeof m.result === "string" ? m.result : (m.errors || []).join("\n"),
          limit = m.is_error && (m.api_error_status === 429 || /hit your .*limit|usage limit|limit reached/i.test(text));
        sink.turnEnd({
          error:
            m.is_error && !/interrupted/i.test(m.terminal_reason || "") && m.subtype !== "error_during_execution"
              ? clip(text || m.subtype, 400)
              : undefined,
          limit,
          resetsAt: limit ? this.until : undefined,
          cancelled: m.subtype === "error_during_execution",
        });
        return;
      }
    }
  }
  private describe(m: any) {
    const t = (m.message?.content || []).find((b: any) => b.type === "tool_use");
    if (!t) return "Writing";
    const v = describeTool(t.name, t.input);
    return clip(`${VERB[v.kind] || "Using"} ${v.title}`, 90);
  }
  private system(m: any) {
    const { sink } = this.o;
    if (m.subtype === "init") sink.info({ nativeId: m.session_id, model: m.model, access: claudeAccess(m.permissionMode), cwd: m.cwd });
    else if (m.subtype === "status") {
      if (m.permissionMode) {
        this.o.access = claudeAccess(m.permissionMode);
        sink.info({ access: this.o.access });
      }
      if (m.status === "compacting") sink.status("working", "Compacting context");
      else if (m.status === "requesting") sink.status("working", "Thinking");
    } else if (m.subtype === "task_started") {
      this.tasks.add(m.task_id);
      sink.info({ background: this.tasks.size });
    } else if (m.subtype === "task_notification") {
      this.tasks.delete(m.task_id);
      sink.info({ background: this.tasks.size });
    } else {
      const c = this.tr.live(m);
      if (c.length) sink.items(c);
    }
  }
  private stream(m: any) {
    const e = m.event,
      id = m.api_message_id || e.message?.id || this.block?.msg || "";
    if (e.type === "content_block_start") {
      this.stopFlush();
      this.block = { msg: id, index: e.index, type: e.content_block.type, text: "" };
      if (e.content_block.type === "tool_use") this.o.sink.status("working", `Preparing ${e.content_block.name}`);
      else if (e.content_block.type === "thinking") this.o.sink.status("working", "Thinking");
      else this.o.sink.status("working", "Writing");
    } else if (e.type === "content_block_delta" && this.block) {
      const d = e.delta;
      const t = d.type === "text_delta" ? d.text : d.type === "thinking_delta" ? d.thinking : "";
      if (!t) return;
      this.block.text += t;
      this.flush ??= setTimeout(() => {
        this.flush = null;
        this.partial();
      }, 45);
    }
  }
  private partial() {
    const b = this.block;
    if (!b?.text) return;
    const it = {
      k: b.type === "thinking" ? "think" : "text",
      id: `${b.msg}:${b.index}`,
      ts: Date.now(),
      text: b.text,
      partial: true,
    } as Item;
    const old = this.tr.get(it.id);
    if (old) it.ts = old.ts;
    const c = this.tr.upsert([it]);
    if (c.length) this.o.sink.items(c);
  }
  private until: number | null = null;
  private stopFlush() {
    if (this.flush) {
      clearTimeout(this.flush);
      this.flush = null;
    }
  }

  // ------------------------------------------------------------ approvals and questions
  private request(m: any) {
    const r = m.request,
      id = m.request_id;
    if (r.subtype !== "can_use_tool") {
      if (r.subtype === "elicitation") return this.reply(id, { action: "decline" });
      return this.write({
        type: "control_response",
        response: { subtype: "error", request_id: id, error: `Baton does not support ${r.subtype}` },
      });
    }
    const suggestions: any[][] = [];
    let pending: Pending;
    const at = Date.now(),
      v = describeTool(r.tool_name, r.input);
    if (r.tool_name === "AskUserQuestion") {
      pending = {
        id,
        at,
        type: "question",
        title: r.input.questions?.length > 1 ? `${r.input.questions.length} questions` : "Question",
        choices: [{ id: "deny", label: "Skip", kind: "deny" }],
        questions: (r.input.questions || []).map((q: any) => ({
          id: q.question,
          header: q.header,
          question: q.question,
          multi: !!q.multiSelect,
          allowOther: true,
          options: (q.options || []).map((o: any) => ({ label: o.label, desc: o.description, preview: o.preview })),
        })),
      };
    } else if (r.tool_name === "ExitPlanMode") {
      pending = {
        id,
        at,
        type: "plan",
        title: "Plan ready for review",
        plan: r.input.plan || lastText(this.tr.items),
        choices: [
          { id: "plan:auto", label: "Approve · Auto", kind: "allow", hint: "Works on its own and asks only when it is risky" },
          { id: "plan:edits", label: "Approve · Edits", kind: "always", hint: "Edits freely, asks before commands" },
          { id: "plan:ask", label: "Approve · Ask", kind: "always", hint: "Asks before every edit and command" },
          { id: "deny", label: "Keep planning", kind: "deny" },
        ],
      };
    } else {
      const choices: Choice[] = [{ id: "allow", label: "Allow", kind: "allow" }],
        s: any[] = r.permission_suggestions || [];
      const rules = s.filter((x) => x.type !== "setMode"),
        modes = s.filter((x) => x.type === "setMode");
      if (rules.length) {
        const names = rules.flatMap((x) =>
            (x.rules || []).map((y: any) => (y.ruleContent ? `${y.toolName}(${y.ruleContent})` : y.toolName)),
          ),
          dirs = rules.flatMap((x) => x.directories || []);
        const where = rules.some((x) => /Settings$/.test(x.destination)) ? "in this project" : "in this session";
        choices.push({
          id: `s${suggestions.push(rules) - 1}`,
          label: `Always ${where}`,
          kind: "always",
          hint: clip([...names, ...dirs].join(", "), 160),
        });
      }
      for (const x of modes)
        choices.push({
          id: `s${suggestions.push([x]) - 1}`,
          label: x.mode === "acceptEdits" ? "Accept all edits" : `Switch to ${x.mode}`,
          kind: "always",
        });
      choices.push({ id: "deny", label: "Deny", kind: "deny" });
      pending = {
        id,
        at,
        type: "permission",
        tool: r.display_name || r.tool_name,
        title: v.title || r.description || r.tool_name,
        detail: v.input || v.detail || (v.files ? undefined : clip(JSON.stringify(r.input, null, 1), 3000)),
        files: v.files,
        reason: r.decision_reason || (r.blocked_path && `Outside the working folder: ${r.blocked_path}`) || undefined,
        choices,
      };
    }
    this.asks.set(id, { req: r, pending, suggestions });
    this.emitPending();
  }
  private emitPending() {
    const l = [...this.asks.values()].map((a) => a.pending);
    this.o.sink.pending(l);
    if (l.length)
      this.o.sink.status(
        "waiting",
        l[0].type === "question" ? "Question for you" : l[0].type === "plan" ? "Plan ready" : `Wants to use ${l[0].tool}`,
      );
    else if (this.alive) this.o.sink.status("working");
  }
  private reply(id: string, response: any) {
    this.write({ type: "control_response", response: { subtype: "success", request_id: id, response } });
  }
  async answer(id: string, a: Answer) {
    const q = this.asks.get(id);
    if (!q) throw new Error("This request is no longer open");
    const input = q.req.input;
    if (a.choice === "deny")
      this.reply(id, {
        behavior: "deny",
        message:
          a.text?.trim() ||
          (q.pending.type === "question"
            ? "The user skipped the questions. Continue with your best judgment."
            : q.pending.type === "plan"
              ? "The user wants to keep planning."
              : "The user declined this action."),
        interrupt: false,
      });
    else if (q.pending.type === "question") this.reply(id, { behavior: "allow", updatedInput: { ...input, answers: a.answers || {} } });
    else if (a.choice.startsWith("plan:")) {
      const mode = a.choice === "plan:auto" ? "auto" : a.choice === "plan:edits" ? "acceptEdits" : "default";
      this.reply(id, { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] });
      this.o.access = claudeAccess(mode);
      this.o.sink.info({ access: this.o.access });
    } else {
      const s = /^s(\d+)$/.exec(a.choice);
      this.reply(id, { behavior: "allow", updatedInput: input, ...(s ? { updatedPermissions: q.suggestions[+s[1]] } : {}) });
      const mode = s && q.suggestions[+s[1]].find((x) => x.type === "setMode")?.mode;
      if (mode) {
        this.o.access = claudeAccess(mode);
        this.o.sink.info({ access: this.o.access });
      }
    }
    this.asks.delete(id);
    this.emitPending();
  }
}
const lastText = (l: Item[]) => {
  for (let i = l.length - 1; i >= 0; i--) if (l[i].k === "text") return (l[i] as any).text as string;
  return "";
};
export const VERB: Record<string, string> = {
  shell: "Running",
  edit: "Editing",
  write: "Writing",
  read: "Reading",
  search: "Searching",
  web: "Looking up",
  agent: "Delegating",
  todo: "Updating tasks:",
  plan: "Planning",
  ask: "Asking",
  mcp: "Using",
  other: "Using",
};

/** Model and command list of an account, without a model call or a saved session. */
export async function probeClaude(a: Account): Promise<AccountCaps> {
  const bin = which(a.bin);
  if (!bin) return { models: [], commands: [], access: [], at: Date.now(), error: "Claude Code is not installed" };
  const p = Bun.spawn(
    [bin, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
    { cwd: process.env.HOME, env: agentEnv(accountEnv(a)), stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  const kill = setTimeout(() => p.kill(), 20000);
  try {
    p.stdin.write(JSON.stringify({ type: "control_request", request_id: "i", request: { subtype: "initialize", hooks: null } }) + "\n");
    p.stdin.flush();
    const r = await new Promise<any>((ok, no) => {
      jsonLines(p.stdout, (m) => {
        if (m.type === "control_response")
          m.response.subtype === "success" ? ok(m.response.response) : no(new Error(String(m.response.error)));
      }).then(() => no(new Error("closed")));
    });
    return capsFromInit(r);
  } catch (e: any) {
    return { models: [], commands: [], access: [], at: Date.now(), error: String(e.message || e) };
  } finally {
    clearTimeout(kill);
    try {
      p.stdin.end();
    } catch {}
    setTimeout(() => p.exitCode === null && p.kill(), 3000);
  }
}
