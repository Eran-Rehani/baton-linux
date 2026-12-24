// Any agent that speaks the Agent Client Protocol: Antigravity (`agy acp`), OpenCode (`opencode acp`), and others added in accounts.json.
import { readFileSync } from "node:fs";
import type { Answer, Driver, DriverOpts, Pass, Sink } from "./driver.ts";
import { RpcProcess } from "./rpc-proc.ts";
import { countDiff, cutOut, describeTool, imgOf, makeDiff } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import type { Access, Account, AccountCaps, Img, Item, ModelInfo, Pending, ToolKind } from "./types.ts";
import { clip, expand, log, oneLine, rid as token, shared, which } from "./util.ts";

const clients = new Map<string, AcpClient>();
export function acpClient(a: Account) {
  let c = clients.get(a.id);
  if (!c) clients.set(a.id, (c = new AcpClient(a)));
  return c;
}
export const acpClients = () => [...clients.values()];
const KIND: Record<string, ToolKind> = {
  read: "read",
  edit: "edit",
  delete: "edit",
  move: "edit",
  search: "search",
  execute: "shell",
  think: "other",
  fetch: "web",
  other: "other",
};
/** Mode names differ per agent; the first available one wins. */
const MODES: Record<Access, string[]> = {
  plan: ["plan", "read-only", "ask"],
  ask: ["default", "build", "agent", "ask"],
  edits: ["accept-edits", "acceptEdits", "auto-edit", "build"],
  auto: ["auto", "autoEdit"],
  full: ["yolo", "bypassPermissions", "full-access"],
};
const flat = (o: any[]): any[] =>
  (o || []).flatMap((x) => (Array.isArray(x.options) ? x.options.map((y: any) => ({ ...y, group: x.name })) : [x]));

/** Turns session/update notifications into Items. Used for replayed history and live turns alike. */
export class AcpReader {
  private cur: { id: string; k: "user" | "text" | "think"; text: string; ts: number; images: Img[]; key: string } | null = null;
  private n = 0;
  private tag = Math.random().toString(36).slice(2, 7);
  constructor(
    private of: () => Transcript,
    private live: () => boolean,
  ) {}
  private get tr() {
    return this.of();
  }
  /** Ends the current text block; the next chunk starts a new one. */
  cut(): Item[] {
    const c = this.cur;
    this.cur = null;
    if (!c) return [];
    return c.text.trim() || c.images.length ? this.tr.upsert([this.item(c, false)]) : (this.tr.remove(c.id), []);
  }
  private item(c: NonNullable<AcpReader["cur"]>, partial: boolean): Item {
    return {
      k: c.k,
      id: c.id,
      ts: c.ts,
      text: c.text,
      ...(partial ? { partial: true } : {}),
      ...(c.images.length ? { images: c.images } : {}),
    } as Item;
  }
  update(u: any, now = Date.now()): Item[] {
    const t = u.sessionUpdate,
      at = u._meta?.timestamp ? Date.parse(u._meta.timestamp) || now : now;
    const k = t === "agent_message_chunk" ? "text" : t === "agent_thought_chunk" ? "think" : t === "user_message_chunk" ? "user" : null;
    if (k) {
      const key = k + (u.messageId || ""),
        out: Item[] = [];
      if (this.cur && this.cur.key !== key) out.push(...this.cut());
      this.cur ??= { id: `${this.tag}${++this.n}`, k, text: "", ts: at, images: [], key };
      const c = u.content;
      if (c?.type === "text") this.cur.text += c.text;
      else if (c?.type === "image" && c.data) this.cur.images.push(imgOf(c.mimeType, c.data));
      else if (c?.type === "resource_link") this.cur.text += `@${c.name || c.uri} `;
      if (this.live() && k !== "user" && this.cur.text.trim()) out.push(...this.tr.upsert([this.item(this.cur, true)]));
      return out;
    }
    if (t === "tool_call" || t === "tool_call_update") {
      const out = this.cut();
      return [...out, ...this.tr.upsert([this.tool(u, at)])];
    }
    if (t === "plan") {
      const todos = (u.entries || []).map((e: any) => ({ text: e.content, status: e.status }));
      return [
        ...this.cut(),
        ...this.tr.upsert([
          {
            k: "tool",
            id: this.tag + "plan",
            ts: at,
            name: "plan",
            kind: "todo",
            title: `${todos.filter((x: any) => x.status === "completed").length} of ${todos.length} done`,
            todos,
            status: "ok",
          },
        ]),
      ];
    }
    return [];
  }
  tool(u: any, at: number): Item {
    const old = this.tr.get(u.toolCallId) as any,
      given = u.rawInput ?? old?.raw,
      // Antigravity wraps the tools of a server into one of its own; others put the server's name in front.
      wrapped = given && typeof given === "object" && given.ServerName && given.ToolName,
      plain = /^(?:mcp_+)?baton_+(use_connection|connections)$/.exec(u.title || "")?.[1],
      raw = wrapped ? given.Arguments : given,
      st = u.status ?? old?.st,
      name = wrapped
        ? `mcp__${given.ServerName}__${given.ToolName}`
        : plain
          ? `mcp__baton__${plain}`
          : u._meta?.toolName || u._meta?.antigravity?.toolName || old?.name || "";
    const kind: ToolKind = KIND[u.kind] ?? old?.kind ?? "other",
      files = (u.content || []).filter((c: any) => c.type === "diff").map((c: any) => makeDiff(c.path, c.oldText || "", c.newText || ""));
    const text = (u.content || [])
      .filter((c: any) => c.type === "content" && c.content?.type === "text")
      .map((c: any) => c.content.text)
      .join("\n");
    const cmd = raw?.command ?? raw?.CommandLine ?? raw?.cmd,
      v = name ? describeTool(name, raw) : null,
      loc = u.locations?.[0]?.path;
    const title = name.startsWith("mcp__")
      ? v?.title || old?.title || u.title
      : u.title && !/^(bash|edit|write|read|shell)$/i.test(u.title)
        ? u.title
        : old?.title || v?.title || (kind === "shell" && cmd ? String(cmd) : loc) || u.title || name || kind;
    const out = text || (typeof u.rawOutput === "string" ? u.rawOutput : (u.rawOutput?.output ?? u.rawOutput?.stdout ?? ""));
    const x: any = {
      k: "tool",
      id: u.toolCallId,
      ts: old?.ts || at,
      name: name || kind,
      kind: v && v.kind !== "other" ? v.kind : kind,
      title: oneLine(String(title), 160),
      detail: old?.detail ?? v?.detail,
      input: cmd
        ? String(cmd)
        : (v?.input ?? old?.input ?? (raw && kind === "other" ? clip(JSON.stringify(raw, null, 1), 3000) : undefined)),
      status: st === "completed" ? "ok" : st === "failed" ? "err" : "run",
      files: files.length ? files : (v?.files ?? old?.files),
      todos: v?.todos ?? old?.todos,
    };
    if (out && !x.files) Object.assign(x, cutOut(String(out)));
    else if (old?.out) {
      x.out = old.out;
      x.outCut = old.outCut;
    }
    if (st === "completed" || st === "failed") {
      x.end = old?.end || at;
      x.ms = Math.max(0, x.end - x.ts) || undefined;
    }
    Object.defineProperty(x, "raw", { value: given, enumerable: false });
    Object.defineProperty(x, "st", { value: st, enumerable: false });
    return x;
  }
}

interface Open {
  reader: AcpReader;
  driver?: AcpDriver;
  tr: Transcript;
  replay: boolean;
  opts?: any[];
}
export class AcpClient {
  private rpc: RpcProcess | null = null;
  private starting = shared<RpcProcess>();
  readonly open = new Map<string, Open>();
  init: any = null;
  lastCaps: AccountCaps | null = null;
  onCaps: ((c: AccountCaps) => void) | null = null;
  constructor(readonly account: Account) {}
  get alive() {
    return !!this.rpc?.alive;
  }
  get pid() {
    return this.rpc?.pid;
  }
  get idleFor() {
    return this.rpc ? Date.now() - this.rpc.lastUse : Infinity;
  }
  get active() {
    return [...this.open.values()].some((o) => o.driver);
  }
  async conn(): Promise<RpcProcess> {
    if (this.rpc?.alive) return this.rpc;
    return this.starting(async () => {
      {
        const a = this.account,
          bin = which(a.bin);
        if (!bin) throw new Error(`${a.label} is not installed (${a.bin} not found).`);
        const r = new RpcProcess(
          [bin, ...(a.args || [])],
          process.env.HOME!,
          {},
          {
            note: (m, p) => {
              if (m === "session/update") this.update(p);
            },
            request: (id, m, p) => {
              const d = this.open.get(p.sessionId)?.driver;
              if (m === "session/request_permission" && d) d.permission(id, p);
              else if (m === "session/request_permission") r.reply(id, { outcome: { outcome: "cancelled" } });
              else r.refuse(id, "Not supported by Baton");
            },
            exit: (why) => {
              this.rpc = null;
              for (const o of this.open.values()) o.driver?.gone(why);
              this.open.clear();
            },
          },
        );
        this.init = await r.call("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "baton", title: "Baton", version: "1.0.0" },
        });
        this.rpc = r;
        return r;
      }
    });
  }
  private update(p: any) {
    const o = this.open.get(p.sessionId);
    if (!o) return;
    const u = p.update;
    if (u.sessionUpdate === "available_commands_update") {
      this.commands = (u.availableCommands || []).map((c: any) => ({
        name: c.name,
        desc: clip(c.description || "", 160),
        hint: c.input?.hint,
      }));
      if (this.lastCaps) {
        this.lastCaps.commands = this.commands;
        this.onCaps?.(this.lastCaps);
      }
      return;
    }
    if (u.sessionUpdate === "config_option_update") {
      this.options(u.configOptions);
      return;
    }
    const c = o.reader.update(u);
    if (o.driver) o.driver.update(u, c);
  }
  commands: AccountCaps["commands"] = [];
  /** Capabilities come from the options an agent returns when a session is created or resumed. */
  options(opts: any[] | undefined) {
    if (!opts?.length) return;
    const by = (c: string) => opts.find((o) => o.category === c || o.id === c),
      m = by("model"),
      e = by("thought_level"),
      md = by("mode"),
      metered = this.account.metered || [];
    const modes = flat(md?.options).map((o) => o.value),
      efforts = flat(e?.options).map((o) => o.value);
    const models: ModelInfo[] = flat(m?.options).map((o) => {
      const [g, n] = String(o.name).includes(" / ") ? String(o.name).split(" / ") : [undefined, o.name];
      return {
        id: o.value,
        name: n,
        group: o.group || g,
        desc: o.description,
        efforts: efforts.length ? efforts : undefined,
        isDefault: o.value === m.currentValue,
        metered: metered.some((x) => String(o.value).startsWith(x)),
      };
    });
    this.lastCaps = {
      at: Date.now(),
      models,
      commands: this.commands,
      defaultModel: m?.currentValue,
      access: (["plan", "ask", "edits", "auto", "full"] as Access[]).filter((a, i, all) => {
        const v = MODES[a].find((x) => modes.includes(x));
        return v && !all.slice(0, i).some((b) => MODES[b].find((x) => modes.includes(x)) === v);
      }),
    };
    this.onCaps?.(this.lastCaps);
  }
  async list(max = 1500): Promise<any[]> {
    const c = await this.conn(),
      out: any[] = [];
    let cursor: string | undefined;
    if (!this.init?.agentCapabilities?.sessionCapabilities?.list) return [];
    do {
      const r: any = await c.call("session/list", cursor ? { cursor } : {}, 45000);
      out.push(...(r.sessions || []));
      cursor = r.nextCursor;
    } while (cursor && out.length < max);
    return out;
  }
  /** Baton's own tools for a session, in the words of the protocol. */
  servers = (p?: Pass) =>
    p && this.init?.agentCapabilities?.mcpCapabilities?.http
      ? [{ type: "http", name: "baton", url: p.url, headers: [{ name: "Authorization", value: `Bearer ${p.token}` }] }]
      : [];
  /** Replays a stored conversation into `tr` without starting a turn. Baton's tools come only when a session goes on, not for looking. */
  async load(id: string, cwd: string, tr: Transcript, pass?: Pass) {
    const c = await this.conn(),
      o: Open = {
        reader: new AcpReader(
          () => tr,
          () => false,
        ),
        tr,
        replay: true,
      };
    tr.replace([]);
    const prev = this.open.get(id);
    if (prev?.driver) return;
    this.open.set(id, o);
    const r = await c.call("session/load", { sessionId: id, cwd, mcpServers: this.servers(pass) }, 90000);
    o.reader.cut();
    o.replay = false;
    this.options(r?.configOptions);
    o.opts = r?.configOptions;
  }
  async close() {
    await this.rpc?.close();
    this.rpc = null;
    this.open.clear();
  }
}
export class AcpTranscript extends Transcript {
  private done = 0;
  constructor(
    private c: AcpClient,
    private id: string,
    private cwd: () => string,
    private version: () => number,
  ) {
    super();
  }
  override async sync() {
    const v = this.version();
    if (this.done && v <= this.done) return [];
    if (this.c.open.get(this.id)?.driver) return [];
    await this.c.load(this.id, this.cwd(), this);
    this.done = v || Date.now();
    return this.items;
  }
  /** What Baton already streamed counts as loaded. */ mark(v: number) {
    this.done = v;
  }
}

export class AcpDriver implements Driver {
  private rpc?: RpcProcess;
  private c: AcpClient;
  private id = "";
  private o_?: Open;
  private asks = new Map<string, { rid: any; p: any; pending: Pending }>();
  private busy = 0;
  private dead = false;
  private opts: any[] = [];
  constructor(private o: DriverOpts) {
    this.c = acpClient(o.account);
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
    const caps = this.c.init?.agentCapabilities || {},
      sc = caps.sessionCapabilities || {},
      base: any = { cwd: this.o.cwd, mcpServers: this.c.servers(this.o.pass) };
    if (this.o.addDirs?.length && sc.additionalDirectories) base.additionalDirectories = this.o.addDirs;
    let r: any;
    if (this.o.resume && this.o.fork) {
      if (!sc.fork) throw new Error(`${this.o.account.label} cannot branch a session`);
      r = await this.rpc.call("session/fork", { sessionId: this.o.resume, ...base }, 60000);
      this.id = r.sessionId;
    } else if (this.o.resume) {
      this.id = this.o.resume;
      const loaded = this.c.open.get(this.id),
        here = !!loaded && !loaded.driver; // already replayed on this connection, for looking
      if (here && !base.mcpServers.length) r = { configOptions: loaded.opts };
      else if (sc.resume)
        r = await this.rpc.call("session/resume", { sessionId: this.id, ...base }, 60000).catch((e) => {
          if (!here) throw e;
          log("acp resume", e.message); // it goes on as it was opened, without the connected accounts
          return { configOptions: loaded.opts };
        });
      else {
        await this.c.load(this.id, this.o.cwd, this.o.transcript, this.o.pass);
        r = {};
      }
    } else {
      r = await this.rpc.call("session/new", base, 60000);
      this.id = r.sessionId;
    }
    this.o_ = {
      reader: new AcpReader(
        () => this.o.transcript,
        () => true,
      ),
      driver: this,
      tr: this.o.transcript,
      replay: false,
    };
    this.c.open.set(this.id, this.o_);
    this.opts = r?.configOptions || [];
    this.c.options(this.opts);
    this.s.info({ nativeId: this.id, cwd: this.o.cwd });
    await this.configure({ model: this.o.model, access: this.o.access });
    if (this.o.effort) await this.configure({ effort: this.o.effort });
    if (this.o.effort || this.o.model) this.s.info({ model: this.o.model, effort: this.o.effort });
  }
  private async set(cat: string, pick: (values: string[]) => string | undefined) {
    const op = this.opts.find((x) => x.category === cat || x.id === cat);
    if (!op) return;
    const v = pick(flat(op.options).map((x) => x.value));
    if (!v || v === op.currentValue) return;
    const r = await this.rpc!.call("session/set_config_option", { sessionId: this.id, configId: op.id, value: v }, 20000);
    op.currentValue = v;
    if (r?.configOptions) {
      this.opts = r.configOptions;
      this.c.options(this.opts);
    }
  }
  async configure(c: { model?: string; effort?: string; access?: Access }) {
    if (c.model) await this.set("model", (v) => v.find((x) => x === c.model));
    if (c.effort) await this.set("thought_level", (v) => v.find((x) => x === c.effort));
    if (c.access) {
      await this.set("mode", (v) => MODES[c.access!].find((m) => v.includes(m)));
      this.s.info({ access: c.access });
    }
    return true;
  }
  async send(text: string, images: Img[] | undefined, _id: string) {
    const prompt: any[] = [
      ...(images || []).map((i) => ({ type: "image", mimeType: i.mime, data: i.data || readFileSync(i.path!).toString("base64") })),
      { type: "text", text },
    ];
    this.s.status("working", "Thinking");
    this.busy++;
    // The answer to session/prompt arrives when the whole turn is over.
    this.rpc!.call("session/prompt", { sessionId: this.id, prompt }, 0).then(
      (r) =>
        this.end({
          cancelled: r?.stopReason === "cancelled",
          error: r?.stopReason === "refusal" ? "The model declined this request" : undefined,
        }),
      (e) => {
        const d = typeof e.data === "string" ? e.data : e.data?.message || e.data?.details || "";
        const msg = clip([e.message, d].filter(Boolean).join(": "), 500);
        if (!this.dead) this.push({ k: "note", id: "e" + Date.now(), ts: Date.now(), level: "error", text: msg });
        this.end({ error: msg, limit: /quota|rate.?limit|exhausted|usage limit/i.test(msg) });
      },
    );
  }
  private end(r: { error?: string; limit?: boolean; cancelled?: boolean }) {
    const c = this.o_?.reader.cut() || [];
    if (c.length) this.s.items(c);
    this.busy = Math.max(0, this.busy - 1);
    if (this.busy || this.dead) return;
    // A cancelled turn can leave tool calls open; close them so nothing looks busy forever.
    const open = this.o.transcript.items
      .filter((x) => x.k === "tool" && x.status === "run")
      .map((x) => ({ ...x, status: r.cancelled ? "denied" : "ok" }) as Item);
    if (open.length) this.s.items(this.o.transcript.upsert(open));
    this.s.turnEnd(r);
  }
  private push(x: Item) {
    this.s.items(this.o.transcript.upsert([x]));
  }
  update(u: any, changed: Item[]) {
    if (changed.length) this.s.items(changed);
    const t = u.sessionUpdate;
    if (t === "usage_update")
      this.s.info({ ctxUsed: u.used, ctxMax: u.size, cost: u.cost?.currency === "USD" ? u.cost.amount : undefined });
    else if (t === "session_info_update" && u.title) this.s.info({ title: u.title });
    else if (t === "current_mode_update") {
      const a = (Object.keys(MODES) as Access[]).find((k) => MODES[k][0] === u.currentModeId || MODES[k].includes(u.currentModeId));
      if (a) this.s.info({ access: a });
    } else if (this.busy && !this.asks.size) {
      if (t === "agent_thought_chunk") this.s.status("working", "Thinking");
      else if (t === "agent_message_chunk") this.s.status("working", "Writing");
      else if (changed.at(-1)?.k === "tool") {
        const x = changed.at(-1) as any;
        if (x.status === "run")
          this.s.status(
            "working",
            clip(
              `${x.kind === "shell" ? "Running" : x.kind === "edit" ? "Editing" : x.kind === "read" ? "Reading" : "Using"} ${x.title}`,
              90,
            ),
          );
      }
    }
  }
  async interrupt() {
    for (const [k, a] of this.asks) {
      this.rpc!.reply(a.rid, { outcome: { outcome: "cancelled" } });
      this.asks.delete(k);
    }
    this.s.pending([]);
    this.rpc?.notify("session/cancel", { sessionId: this.id });
  }
  permission(rid: any, p: any) {
    const id = `ac${rid}-${token(6)}`, // see codex.ts
      tc = p.toolCall || {},
      x = this.o_!.reader.tool(tc, Date.now()) as any;
    const raw = tc.rawInput || {},
      diffs = typeof raw.diff === "string" ? [countDiff(raw.filepath || raw.path || x.title, raw.diff)] : undefined;
    const choices = (p.options || []).map((o: any) => ({
      id: o.optionId,
      label: o.name,
      kind: /^reject/.test(o.kind) ? "deny" : o.kind === "allow_always" ? "always" : "allow",
    }));
    choices.sort((a: any, b: any) => ["allow", "always", "deny"].indexOf(a.kind) - ["allow", "always", "deny"].indexOf(b.kind));
    this.asks.set(id, {
      rid,
      p,
      pending: {
        id,
        at: Date.now(),
        type: "permission",
        tool: { shell: "Shell", edit: "Edit", write: "Write", read: "Read", web: "Web" }[x.kind as string] || x.name,
        title: x.title,
        detail: x.files || diffs ? undefined : x.input,
        files: x.files || diffs,
        choices,
      },
    });
    this.emit();
  }
  private emit() {
    const l = [...this.asks.values()].map((a) => a.pending);
    this.s.pending(l);
    if (l.length) this.s.status("waiting", `Wants to use ${l[0].tool}`);
    else if (this.busy) this.s.status("working");
  }
  async answer(id: string, a: Answer) {
    const q = this.asks.get(id);
    if (!q) throw new Error("This request is no longer open");
    this.asks.delete(id);
    const pick = a.choice === "deny" ? q.pending.choices.find((c) => c.kind === "deny")?.id : a.choice;
    this.rpc!.reply(q.rid, { outcome: pick ? { outcome: "selected", optionId: pick } : { outcome: "cancelled" } });
    this.emit();
  }
  async close() {
    if (this.dead) return;
    this.dead = true;
    const o = this.c.open.get(this.id);
    if (o) o.driver = undefined;
    this.c.open.delete(this.id);
    if (this.c.init?.agentCapabilities?.sessionCapabilities?.close)
      await this.rpc?.call("session/close", { sessionId: this.id }, 4000).catch(() => {});
    this.s.exit(null);
  }
  gone(why: string | null) {
    if (!this.dead) {
      this.dead = true;
      this.s.pending([]);
      this.s.exit(why);
    }
  }
}
/** Models of an ACP agent. Most only tell once a session exists, so an unused one is created in Baton's own folder and closed. */
export async function probeAcp(a: Account, cwd: string): Promise<AccountCaps> {
  const c = acpClient(a);
  try {
    const r = await (await c.conn()).call("session/new", { cwd: expand(cwd), mcpServers: [] }, 45000);
    c.options(r.configOptions);
    const sc = c.init?.agentCapabilities?.sessionCapabilities || {};
    if (sc.delete)
      await (await c.conn()).call("session/delete", { sessionId: r.sessionId }, 8000).catch((e) => log("acp delete", e.message));
    else if (sc.close) await (await c.conn()).call("session/close", { sessionId: r.sessionId }, 8000).catch(() => {});
    return c.lastCaps || { models: [], commands: [], access: ["ask"], at: Date.now() };
  } catch (e: any) {
    return { models: [], commands: [], access: [], at: Date.now(), error: clip(String(e.message || e), 300) };
  }
}
