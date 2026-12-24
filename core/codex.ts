// Codex through its app-server (one process, many threads). Threads are the same ones the Codex CLI and app use.
import type { Answer, Driver, DriverOpts, Sink } from "./driver.ts";
import { RpcProcess } from "./rpc-proc.ts";
import { countDiff, cutOut, describeTool, fileUrl } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import type { Access, Account, AccountCaps, Choice, Img, Item, Pending } from "./types.ts";
import { clip, log, oneLine, rid as token, shared, which } from "./util.ts";

const POLICY: Record<Access, { approvalPolicy: string; sandbox: string; approvalsReviewer: string }> = {
  plan: { approvalPolicy: "on-request", sandbox: "read-only", approvalsReviewer: "user" },
  ask: { approvalPolicy: "untrusted", sandbox: "workspace-write", approvalsReviewer: "user" },
  edits: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" },
  auto: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" },
  full: { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" },
};
const sandboxPolicy = (s: string) =>
  s === "read-only"
    ? { type: "readOnly", networkAccess: false }
    : s === "danger-full-access"
      ? { type: "dangerFullAccess" }
      : { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };

const clients = new Map<string, CodexClient>();
export function codexClient(a: Account) {
  let c = clients.get(a.id);
  if (!c) clients.set(a.id, (c = new CodexClient(a)));
  return c;
}
export const codexClients = () => [...clients.values()];

export class CodexClient {
  private rpc: RpcProcess | null = null;
  private starting = shared<RpcProcess>();
  private drivers = new Map<string, CodexDriver>();
  onLimits: ((w: any) => void) | null = null;
  constructor(readonly account: Account) {}
  get alive() {
    return !!this.rpc?.alive;
  }
  get pid() {
    return this.rpc?.pid;
  }
  get active() {
    return this.drivers.size > 0;
  }
  get idleFor() {
    return this.rpc ? Date.now() - this.rpc.lastUse : Infinity;
  }
  attach(id: string, d: CodexDriver) {
    this.drivers.set(id, d);
  }
  detach(id: string) {
    this.drivers.delete(id);
  }
  async conn(): Promise<RpcProcess> {
    if (this.rpc?.alive) return this.rpc;
    return this.starting(async () => {
      {
        const bin = which(this.account.bin);
        if (!bin) throw new Error("Codex is not installed (codex not found).");
        const r = new RpcProcess(
          [bin, "app-server"],
          process.env.HOME!,
          {},
          {
            note: (m, p) => {
              if (m === "account/rateLimits/updated") this.limits(p.rateLimits);
              const d = this.drivers.get(p.threadId ?? p.thread?.id);
              d?.note(m, p);
            },
            request: (id, m, p) => {
              const d = this.drivers.get(p.threadId);
              if (d) d.request(id, m, p);
              else r.refuse(id, "No open session for this request");
            },
            exit: (why) => {
              this.rpc = null;
              for (const d of this.drivers.values()) d.gone(why);
              this.drivers.clear();
            },
          },
        );
        await r.call("initialize", {
          clientInfo: { name: "baton", title: "Baton", version: "1.0.0" },
          capabilities: { experimentalApi: false, requestAttestation: false },
        });
        r.notify("initialized");
        this.rpc = r;
        return r;
      }
    });
  }
  limits(s: any) {
    if (!s || (s.limitId && s.limitId !== "codex")) return; // other limits belong to single models
    const w = [
      ["primary", "codex.session"],
      ["secondary", "codex.weekly"],
    ]
      .map(
        ([k, id]) =>
          s[k] && {
            id,
            used: s[k].usedPercent,
            resetsAt: s[k].resetsAt ? s[k].resetsAt * 1000 : null,
            span: s[k].windowDurationMins || (k === "primary" ? 300 : 10080),
          },
      )
      .filter(Boolean);
    this.onLimits?.({ windows: w, blocked: !!s.rateLimitReachedType });
  }
  async readLimits() {
    const r = await (await this.conn()).call("account/rateLimits/read", {});
    this.limits(r.rateLimits);
  }
  async list(): Promise<any[]> {
    const c = await this.conn(),
      out: any[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r: any = await c.call("thread/list", {
        cursor,
        limit: 100,
        sortKey: "updated_at",
        sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
      });
      out.push(...r.data);
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return out;
  }
  /** Full history in small pages: a long thread is over 100 MB of JSON. */
  async turns(id: string, on: (turns: any[]) => void) {
    const c = await this.conn();
    let cursor: string | null = null,
      n = 0;
    try {
      do {
        const r: any = await c.call(
          "thread/turns/list",
          { threadId: id, cursor, limit: 6, itemsView: "full", sortDirection: "asc" },
          45000,
        );
        on(r.data);
        n += r.data.length;
        cursor = r.nextCursor;
      } while (cursor);
      return;
    } catch (e) {
      if (n) throw e;
      log("codex turns/list", (e as Error).message);
    }
    on((await c.call("thread/read", { threadId: id, includeTurns: true }, 45000)).thread.turns);
  }
  async caps(): Promise<AccountCaps> {
    const r = await (await this.conn()).call("model/list", { limit: 100 });
    return {
      at: Date.now(),
      access: ["plan", "ask", "edits", "auto", "full"],
      commands: [
        { name: "compact", desc: "Summarize the conversation to free context" },
        { name: "review", desc: "Review uncommitted changes" },
      ],
      defaultModel: r.data.find((m: any) => m.isDefault)?.id,
      models: r.data
        .filter((m: any) => !m.hidden)
        .map((m: any) => ({
          id: m.id,
          name: m.displayName,
          desc: m.description,
          efforts: (m.supportedReasoningEfforts || []).map((e: any) => e.reasoningEffort ?? e.effort ?? e),
          defaultEffort: m.defaultReasoningEffort,
          isDefault: m.isDefault,
        })),
    };
  }
  async close() {
    await this.rpc?.close();
    this.rpc = null;
  }
}

const text = (c: any[]) =>
  (c || [])
    .map((x) => (x.type === "text" ? x.text : x.type === "mention" ? "@" + x.name : x.type === "skill" ? "$" + x.name : ""))
    .join("");
export function codexItem(i: any, at: number): Item | null {
  const ts = i.startedAtMs || i.completedAtMs || at,
    end = i.completedAtMs || undefined,
    st = (s: string) => (s === "inProgress" ? "run" : s === "completed" ? "ok" : s === "declined" ? "denied" : "err") as any;
  switch (i.type) {
    case "userMessage": {
      const t = text(i.content),
        images: Img[] = (i.content || [])
          .filter((c: any) => c.type === "localImage" || c.type === "image")
          .map((c: any) => ({ mime: "image/png", path: c.path ? fileUrl(c.path) : c.url }));
      return t.trim() || images.length
        ? { k: "user", id: i.clientId || i.id, ts, text: t, images: images.length ? images : undefined }
        : null;
    }
    case "agentMessage":
      return i.text?.trim() ? { k: "text", id: i.id, ts, text: i.text } : null;
    case "reasoning": {
      const t = [...(i.summary || []), ...(i.content || [])].join("\n\n");
      return t.trim() ? { k: "think", id: i.id, ts, text: t } : null;
    }
    case "plan":
      return { k: "tool", id: i.id, ts, name: "plan", kind: "plan", title: "Plan", input: i.text, status: "ok" };
    case "commandExecution": {
      const cmd = i.command.replace(/^\/bin\/(?:zsh|bash) -l?c (['"]?)([\s\S]*)\1$/, "$2");
      return {
        k: "tool",
        id: i.id,
        ts,
        end,
        name: "shell",
        kind: "shell",
        title: oneLine(cmd, 140),
        input: cmd,
        status: i.exitCode ? "err" : st(i.status),
        ms: i.durationMs ?? undefined,
        ...cutOut(i.aggregatedOutput || ""),
      };
    }
    case "fileChange": {
      const files = (i.changes || []).map((c: any) =>
        c.kind?.type === "add" && !/^@@/m.test(c.diff)
          ? countDiff(
              c.path,
              c.diff
                .split("\n")
                .map((l: string) => "+" + l)
                .join("\n"),
            )
          : countDiff(c.path, c.diff),
      );
      return {
        k: "tool",
        id: i.id,
        ts,
        end,
        name: "apply_patch",
        kind: "edit",
        title: files.length === 1 ? files[0].path : `${files.length} files`,
        files,
        status: st(i.status),
      };
    }
    case "mcpToolCall":
      if (i.server === "baton")
        return {
          k: "tool",
          id: i.id,
          ts,
          end,
          name: i.tool,
          status: st(i.status),
          ms: i.durationMs ?? undefined,
          ...describeTool(`mcp__baton__${i.tool}`, i.arguments),
          ...cutOut((i.result?.content || []).map((c: any) => c.text || "").join("\n") || i.error?.message || ""),
        };
      return {
        k: "tool",
        id: i.id,
        ts,
        end,
        name: i.tool,
        kind: "mcp",
        title: i.tool.replace(/_/g, " "),
        detail: i.server,
        input: clip(JSON.stringify(i.arguments, null, 1) || "", 4000),
        status: st(i.status),
        ms: i.durationMs ?? undefined,
        ...cutOut((i.result?.content || []).map((c: any) => c.text || "").join("\n") || i.error?.message || ""),
      };
    case "dynamicToolCall": {
      const v = describeTool(i.tool, i.arguments);
      return {
        k: "tool",
        id: i.id,
        ts,
        end,
        name: i.tool,
        status: st(i.status),
        ...v,
        ...cutOut((i.contentItems || []).map((c: any) => c.text || "").join("\n")),
      };
    }
    case "webSearch":
      return {
        k: "tool",
        id: i.id,
        ts,
        end,
        name: "web_search",
        kind: "web",
        title: i.query || i.action?.query || i.action?.url || "Web search",
        status: "ok",
      };
    case "collabAgentToolCall":
      return {
        k: "tool",
        id: i.id,
        ts,
        end,
        name: String(i.tool),
        kind: "agent",
        title: oneLine(i.prompt || String(i.tool), 120),
        detail: i.model || undefined,
        input: i.prompt ? clip(i.prompt, 6000) : undefined,
        status: st(i.status),
      };
    case "imageView":
      return { k: "tool", id: i.id, ts, name: "view_image", kind: "read", title: i.path, status: "ok" };
    case "contextCompaction":
      return { k: "note", id: i.id, ts, level: "info", text: "Context compacted" };
    case "enteredReviewMode":
      return { k: "note", id: i.id, ts, level: "info", text: "Review started", body: i.review };
    case "exitedReviewMode":
      return { k: "text", id: i.id, ts, text: i.review };
    default:
      return null;
  }
}
export class CodexTranscript extends Transcript {
  private loaded = 0;
  constructor(
    private c: CodexClient,
    private id: string,
    private version: () => number,
  ) {
    super();
  }
  /** Items streamed live stay; stored history is (re)read when the thread changed on disk. */
  override async sync() {
    const v = this.version();
    if (this.loaded && v <= this.loaded) return [];
    const list: Item[] = [];
    await this.c.turns(this.id, (turns) => {
      for (const t of turns) {
        for (const i of t.items) {
          const x = codexItem(i, (t.startedAt || 0) * 1000);
          if (x) list.push(x);
        }
        if (t.error?.message)
          list.push({
            k: "note",
            id: t.id + ":err",
            ts: (t.completedAt || t.startedAt || 0) * 1000,
            level: "error",
            text: clip(t.error.message, 500),
          });
      }
    });
    this.loaded = v || Date.now();
    return this.upsert(list);
  }
}

export class CodexDriver implements Driver {
  private rpc?: RpcProcess;
  private c: CodexClient;
  private id = "";
  private turn: string | null = null;
  /** Asked to stop before the turn had a name. */ private stopSoon = false;
  private asks = new Map<string, { rid: any; method: string; p: any; pending: Pending }>();
  private buf = new Map<string, Item>();
  private timer: Timer | null = null;
  private dead = false;
  private over: any = {};
  constructor(private o: DriverOpts) {
    this.c = codexClient(o.account);
  }
  get alive() {
    return !this.dead && !!this.rpc?.alive;
  }
  get pid() {
    return this.rpc?.pid;
  }
  private get s(): Sink {
    return this.o.sink;
  }
  async start() {
    this.rpc = await this.c.conn();
    const pol = POLICY[this.o.access || "ask"];
    const common: any = { cwd: this.o.cwd, ...pol, ...(this.o.model ? { model: this.o.model } : {}) },
      pass = this.o.pass;
    // Only for this thread. "approve": Codex does not ask, because Baton does, by the rules of the connection.
    if (pass)
      common.config = {
        "mcp_servers.baton": {
          url: pass.url,
          http_headers: { Authorization: `Bearer ${pass.token}` },
          default_tools_approval_mode: "approve",
          tool_timeout_sec: 86_400,
        },
      };
    const r = this.o.resume
      ? await this.rpc.call(
          this.o.fork ? "thread/fork" : "thread/resume",
          { threadId: this.o.resume, ...common, excludeTurns: true },
          60000,
        )
      : await this.rpc.call("thread/start", common, 60000);
    this.id = r.thread.id;
    this.c.attach(this.id, this);
    if (this.o.effort) this.over.effort = this.o.effort;
    if (this.o.title && !this.o.resume)
      this.rpc.call("thread/name/set", { threadId: this.id, name: clip(this.o.title, 80) }).catch(() => {});
    this.s.info({
      nativeId: this.id,
      model: r.model,
      effort: this.o.effort || r.reasoningEffort || undefined,
      cwd: r.cwd,
      access: this.o.access || "ask",
    });
  }
  async send(t: string, images: Img[] | undefined, id: string) {
    const m = t.match(/^\/(compact|review)\b\s*(.*)$/s);
    this.s.status("working", "Thinking");
    if (m?.[1] === "compact") return void (await this.rpc!.call("thread/compact/start", { threadId: this.id }));
    if (m?.[1] === "review")
      return void (await this.rpc!.call("review/start", {
        threadId: this.id,
        target: m[2] ? { type: "custom", instructions: m[2] } : { type: "uncommittedChanges" },
        delivery: "inline",
      }));
    const input: any[] = [
      ...(images || []).map((i) =>
        i.path ? { type: "localImage", path: i.path } : { type: "image", url: `data:${i.mime};base64,${i.data}` },
      ),
      { type: "text", text: t, text_elements: [] },
    ];
    if (this.turn) {
      try {
        await this.rpc!.call("turn/steer", { threadId: this.id, input, expectedTurnId: this.turn, clientUserMessageId: id });
        return;
      } catch (e) {
        log("steer", (e as Error).message);
      }
    }
    this.stopSoon = false;
    const r = await this.rpc!.call("turn/start", { threadId: this.id, input, clientUserMessageId: id, ...this.over }, 60000);
    this.turn = r.turn?.id || this.turn;
    this.over = {};
    if (this.stopSoon) await this.interrupt();
  }
  async interrupt() {
    this.stopSoon = !this.turn;
    if (this.turn) await this.rpc!.call("turn/interrupt", { threadId: this.id, turnId: this.turn }, 10000).catch(() => {});
  }
  async configure(c: { model?: string; effort?: string; access?: Access }) {
    if (c.model) this.over.model = c.model;
    if (c.effort) this.over.effort = c.effort;
    if (c.access) {
      const p = POLICY[c.access];
      Object.assign(this.over, {
        approvalPolicy: p.approvalPolicy,
        approvalsReviewer: p.approvalsReviewer,
        sandboxPolicy: sandboxPolicy(p.sandbox),
      });
    }
    return true; // applied with the next turn
  }
  async close() {
    if (this.dead) return;
    this.dead = true;
    this.c.detach(this.id);
    await this.rpc?.call("thread/unsubscribe", { threadId: this.id }, 3000).catch(() => {});
    this.s.exit(null);
  }
  gone(why: string | null) {
    if (!this.dead) {
      this.dead = true;
      this.s.pending([]);
      this.s.exit(why);
    }
  }

  note(m: string, p: any) {
    const at = Date.now();
    if (m === "turn/started") {
      this.turn = p.turn.id;
      this.s.status("working", "Thinking");
    } else if (m === "turn/completed") {
      this.flush();
      const e = p.turn.error,
        info = e?.codexErrorInfo,
        limit = info === "usageLimitExceeded" || info === "rateLimitExceeded";
      this.turn = null;
      if (e && !limit) this.push({ k: "note", id: p.turn.id + ":err", ts: at, level: "error", text: clip(e.message, 500) });
      this.s.turnEnd({ error: e?.message, limit, cancelled: p.turn.status === "interrupted" });
    } else if (m === "item/started" || m === "item/completed") {
      this.buf.delete(p.item.id);
      const x = codexItem(p.item, at);
      if (x) {
        if (x.k === "text" && m === "item/started") (x as any).partial = true;
        this.push(x);
        if (x.k === "tool" && x.status === "run")
          this.s.status("working", clip(`${x.kind === "shell" ? "Running" : x.kind === "edit" ? "Editing" : "Using"} ${x.title}`, 90));
      }
    } else if (m === "item/agentMessage/delta") this.delta(p.itemId, "text", p.delta);
    else if (m === "item/reasoning/summaryTextDelta" || m === "item/reasoning/textDelta") this.delta(p.itemId, "think", p.delta);
    else if (m === "item/commandExecution/outputDelta") {
      const t = this.o.transcript.get(p.itemId) as any;
      if (t) {
        this.buf.set(p.itemId, { ...t, ...cutOut(((this.buf.get(p.itemId) as any)?.out || t.out || "") + p.delta) });
        this.arm();
      }
    } else if (m === "turn/plan/updated") {
      const todos = p.plan.map((x: any) => ({ text: x.step, status: x.status === "inProgress" ? "in_progress" : x.status }));
      this.push({
        k: "tool",
        id: p.turnId + ":plan",
        ts: at,
        name: "update_plan",
        kind: "todo",
        title: `${todos.filter((t: any) => t.status === "completed").length} of ${todos.length} done`,
        todos,
        status: "ok",
      });
    } else if (m === "thread/tokenUsage/updated") {
      const u = p.tokenUsage;
      this.s.info({ ctxUsed: u.last.totalTokens, ctxMax: u.modelContextWindow || undefined });
    } else if (m === "thread/name/updated" && p.threadName) this.s.info({ title: p.threadName });
    else if (m === "error") {
      if (!p.willRetry) this.push({ k: "note", id: "e" + at, ts: at, level: "error", text: clip(p.error?.message || "Codex error", 500) });
      else this.s.status("working", "Reconnecting");
    } else if (m === "serverRequest/resolved") {
      for (const [k, a] of this.asks)
        if (a.rid === p.requestId) {
          this.asks.delete(k);
          this.emit();
        }
    }
  }
  private push(x: Item) {
    const c = this.o.transcript.upsert([x]);
    if (c.length) this.s.items(c);
  }
  private delta(id: string, k: "text" | "think", d: string) {
    const old = (this.buf.get(id) || this.o.transcript.get(id)) as any;
    this.buf.set(id, { k, id, ts: old?.ts || Date.now(), text: (old?.text || "") + d, partial: true } as Item);
    this.arm();
  }
  private arm() {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 45);
  }
  private flush() {
    if (this.buf.size) {
      const c = this.o.transcript.upsert([...this.buf.values()]);
      if (c.length) this.s.items(c);
    }
  }

  request(rid: any, method: string, p: any) {
    const id = `cx${rid}-${token(6)}`, // numbers start again with every process, so an old answer could meet a new question
      at = Date.now();
    let pending: Pending;
    const std: Choice[] = [
      { id: "accept", label: "Allow", kind: "allow" },
      { id: "acceptForSession", label: "Always in this session", kind: "always" },
      { id: "decline", label: "Deny", kind: "deny" },
    ];
    if (method === "item/commandExecution/requestApproval") {
      const amend = p.proposedExecpolicyAmendment;
      const choices = [...std];
      if (amend)
        choices.splice(2, 0, {
          id: "amend",
          label: "Always for similar commands",
          kind: "always",
          hint: clip(JSON.stringify(amend), 160),
        });
      pending = {
        id,
        at,
        type: "permission",
        tool: "Shell",
        title: oneLine(p.command || p.reason || "Run a command", 140),
        detail: p.command || undefined,
        reason: p.reason || (p.networkApprovalContext ? "Needs network access" : undefined),
        choices,
      };
    } else if (method === "item/fileChange/requestApproval") {
      const t = this.o.transcript.get(p.itemId) as any;
      pending = {
        id,
        at,
        type: "permission",
        tool: "Edit files",
        title: t?.title || "Change files",
        files: t?.files,
        reason: p.reason || undefined,
        choices: std,
      };
    } else if (method === "item/permissions/requestApproval")
      pending = {
        id,
        at,
        type: "permission",
        tool: "Permissions",
        title: p.reason || "Extra permissions",
        detail: clip(JSON.stringify(p.permissions, null, 1), 2000),
        choices: [
          { id: "turn", label: "Allow this turn", kind: "allow" },
          { id: "session", label: "Always in this session", kind: "always" },
          { id: "decline", label: "Deny", kind: "deny" },
        ],
      };
    else if (method === "item/tool/requestUserInput")
      pending = {
        id,
        at,
        type: "question",
        title: "Question",
        choices: [{ id: "deny", label: "Skip", kind: "deny" }],
        questions: p.questions.map((q: any) => ({
          id: q.id,
          header: q.header,
          question: q.question,
          allowOther: q.isOther || !q.options,
          options: (q.options || []).map((x: any) => ({ label: x.label, desc: x.description })),
        })),
      };
    else if (method === "mcpServer/elicitation/request") return this.rpc!.reply(rid, { action: "decline", content: null, _meta: null });
    else return this.rpc!.refuse(rid, "Not supported by Baton");
    this.asks.set(id, { rid, method, p, pending });
    this.emit();
  }
  private emit() {
    const l = [...this.asks.values()].map((a) => a.pending);
    this.s.pending(l);
    if (l.length) this.s.status("waiting", l[0].type === "question" ? "Question for you" : `Wants to use ${l[0].tool}`);
    else if (this.turn) this.s.status("working");
  }
  async answer(id: string, a: Answer) {
    const q = this.asks.get(id);
    if (!q) throw new Error("This request is no longer open");
    this.asks.delete(id);
    const deny = a.choice === "deny" || a.choice === "decline";
    if (q.method === "item/tool/requestUserInput")
      this.rpc!.reply(q.rid, {
        answers: deny
          ? {}
          : Object.fromEntries(q.p.questions.map((x: any) => [x.id, { answers: a.answers?.[x.id] ? [a.answers[x.id]] : [] }])),
      });
    else if (q.method === "item/permissions/requestApproval")
      this.rpc!.reply(q.rid, { permissions: deny ? {} : q.p.permissions, scope: a.choice === "session" ? "session" : "turn" });
    else
      this.rpc!.reply(q.rid, {
        decision:
          a.choice === "amend"
            ? { acceptWithExecpolicyAmendment: { execpolicy_amendment: q.p.proposedExecpolicyAmendment } }
            : deny
              ? "decline"
              : a.choice,
      });
    this.emit();
    if (deny && a.text?.trim()) await this.send(a.text.trim(), undefined, crypto.randomUUID());
  }
}
