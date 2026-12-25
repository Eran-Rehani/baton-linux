// Pi coding agent driver (`pi --mode rpc`) and read-only JSONL history indexer (`~/.pi/agent/sessions`).
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Answer, Driver, DriverOpts, Sink } from "./driver.ts";
import { Transcript } from "./transcript.ts";
import type { Account, AccountCaps, Img, Item, ModelInfo, ToolKind } from "./types.ts";
import { HOME, agentEnv, clip, jsonLines, log, oneLine, rid, run, trustedHelper, which } from "./util.ts";

export const PI_SESSIONS = join(HOME, ".pi/agent/sessions");

export interface PiSessionMeta {
  id: string;
  path: string;
  cwd: string;
  title: string;
  preview: string;
  firstPrompt: string;
  model: string;
  effort: string;
  created: number;
  updated: number;
  turns: number;
  tools: number;
  tokIn: number;
  tokOut: number;
  tokCacheR: number;
  tokCacheW: number;
  cost: number | null;
  texts: string[];
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
};

const toolKind = (name: string): ToolKind => {
  const n = name.toLowerCase();
  if (/bash|shell|exec|cmd/.test(n)) return "shell";
  if (/edit|patch|replace/.test(n)) return "edit";
  if (/write|create/.test(n)) return "write";
  if (/read|cat|open/.test(n)) return "read";
  if (/grep|search|find|glob|ls/.test(n)) return "search";
  if (/web|fetch|search_web/.test(n)) return "web";
  if (/mcp/.test(n)) return "mcp";
  return "other";
};

function listJsonl(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    const entries = readdirSync(d, { withFileTypes: true });
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Parse one Pi session JSONL file into summary metadata (read-only). */
export function parsePiFile(path: string): PiSessionMeta | null {
  let raw = "";
  let st: import("node:fs").Stats;
  try {
    st = lstatSync(path);
    if (!st.isFile()) return null;
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n").filter(Boolean);
  let id = "";
  let cwd = HOME;
  let created = st.mtimeMs;
  let updated = st.mtimeMs;
  let model = "";
  let effort = "";
  let firstPrompt = "";
  let preview = "";
  let turns = 0;
  let tools = 0;
  let tokIn = 0;
  let tokOut = 0;
  let tokCacheR = 0;
  let tokCacheW = 0;
  let cost = 0;
  let hasCost = false;
  const texts: string[] = [];

  for (const line of lines) {
    let o: any;
    try {
      o = JSON.parse(line);
      if (!o || typeof o !== "object") continue;
    } catch {
      continue;
    }
    const ts = o.timestamp ? Date.parse(o.timestamp) || 0 : 0;
    if (ts && ts > updated) updated = ts;
    if (o.type === "session") {
      if (typeof o.id === "string") id = o.id;
      if (typeof o.cwd === "string") cwd = o.cwd;
      if (ts) created = ts;
    } else if (o.type === "model_change") {
      if (o.provider && o.modelId) model = `${o.provider}/${o.modelId}`;
      else if (o.modelId) model = String(o.modelId);
    } else if (o.type === "thinking_level_change") {
      if (typeof o.thinkingLevel === "string") effort = o.thinkingLevel;
    } else if (o.type === "message" && o.message) {
      const m = o.message;
      const role = m.role;
      if (role === "user") {
        turns++;
        const t = textOf(m.content).trim();
        if (t) {
          if (!firstPrompt) firstPrompt = clip(t, 400);
          preview = oneLine(t, 160);
          texts.push(t.slice(0, 4000));
        }
      } else if (role === "assistant") {
        if (m.provider && m.model) model = `${m.provider}/${m.model}`;
        if (typeof m.thinkingLevel === "string") effort = m.thinkingLevel;
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
              preview = oneLine(b.text, 160);
              texts.push(b.text.slice(0, 4000));
            } else if (b?.type === "toolCall") {
              tools++;
            }
          }
        }
        const u = m.usage;
        if (u && typeof u === "object") {
          tokIn += Number(u.input || u.inputTokens || 0) || 0;
          tokOut += Number(u.output || u.outputTokens || 0) || 0;
          tokCacheR += Number(u.cacheRead || u.cacheReadTokens || 0) || 0;
          tokCacheW += Number(u.cacheWrite || u.cacheWriteTokens || 0) || 0;
          const c = typeof u.cost === "number" ? u.cost : typeof u.cost?.total === "number" ? u.cost.total : null;
          if (c !== null && Number.isFinite(c)) {
            cost += c;
            hasCost = true;
          }
        }
      }
    }
  }
  if (!id) return null;
  const title = oneLine(firstPrompt || "Pi session", 80);
  return {
    id,
    path,
    cwd,
    title,
    preview: preview || title,
    firstPrompt,
    model,
    effort,
    created,
    updated,
    turns,
    tools,
    tokIn,
    tokOut,
    tokCacheR,
    tokCacheW,
    cost: hasCost ? cost : null,
    texts: texts.slice(-40),
  };
}

/** Fast streaming Pi session scanner backed by the Rust `baton-index` helper when installed. */
export async function scanPiMetas(dir = PI_SESSIONS): Promise<PiSessionMeta[] | null> {
  // A missing mount or incomplete scan cannot establish which sessions were deleted.
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const rustBin = trustedHelper("baton-index");
  if (rustBin) {
    const r = await run([rustBin, "scan-pi", dir], { timeout: 30_000, max: 20_000_000 });
    if (r.code === 0 && !r.cut && !r.timedOut) {
      const out: PiSessionMeta[] = [];
      for (const line of r.out.split("\n")) {
        if (!line.trim()) continue;
        try {
          const s = JSON.parse(line);
          if (s && typeof s.id === "string" && s.id.length > 0) {
            out.push({
              id: s.id,
              path: String(s.path || ""),
              cwd: String(s.cwd || HOME),
              title: String(s.title || "Pi session"),
              preview: String(s.preview || s.title || "Pi session"),
              firstPrompt: String(s.first_prompt || ""),
              model: String(s.model || ""),
              effort: String(s.effort || ""),
              created: Number(s.created) || 0,
              updated: Number(s.updated) || 0,
              turns: Number(s.turns) || 0,
              tools: Number(s.tools) || 0,
              tokIn: Number(s.tok_in) || 0,
              tokOut: Number(s.tok_out) || 0,
              tokCacheR: Number(s.tok_cache_r) || 0,
              tokCacheW: Number(s.tok_cache_w) || 0,
              cost: typeof s.cost === "number" ? s.cost : null,
              texts: Array.isArray(s.texts)
                ? s.texts.map((x: any) => (typeof x === "string" ? x : String(x?.text || ""))).filter(Boolean)
                : [],
            });
          } else return null;
        } catch {
          return null;
        }
      }
      return out;
    }
  }
  const out: PiSessionMeta[] = [];
  for (const f of listPiFiles(dir)) {
    const m = parsePiFile(f.path);
    if (!m) return null;
    out.push(m);
  }
  return out;
}

/** List all Pi session JSONL files with mtimes (fast scan). */
export function listPiFiles(dir = PI_SESSIONS): { path: string; mtime: number; size: number }[] {
  const out: { path: string; mtime: number; size: number }[] = [];
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return out;
  for (const path of listJsonl(dir)) {
    let s: import("node:fs").Stats;
    try {
      s = lstatSync(path);
    } catch {
      continue;
    }
    if (!s.isFile()) continue;
    out.push({ path, mtime: s.mtimeMs, size: s.size });
  }
  return out;
}

/** Read-only Transcript backed by a Pi JSONL session file. */
export class PiTranscript extends Transcript {
  private lastSize = 0;
  private lastMtime = 0;
  constructor(
    private path: string,
    private version?: () => number,
  ) {
    super();
  }
  override async sync(): Promise<Item[]> {
    if (!this.path || !existsSync(this.path)) return [];
    try {
      const s = statSync(this.path);
      if (s.size === this.lastSize && s.mtimeMs === this.lastMtime) return [];
      this.lastSize = s.size;
      this.lastMtime = s.mtimeMs;
    } catch {
      return [];
    }
    const items: Item[] = [];
    const results = new Map<string, { out: string; err: boolean }>();
    let raw = "";
    try {
      raw = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    const lines = raw.split("\n").filter(Boolean);
    for (const line of lines) {
      let o: any;
      try {
        o = JSON.parse(line);
        if (!o || typeof o !== "object") continue;
      } catch {
        continue;
      }
      if (o.type === "message" && o.message?.role === "toolResult" && o.message.toolCallId) {
        results.set(o.message.toolCallId, {
          out: clip(textOf(o.message.content), 8000),
          err: !!o.message.isError,
        });
      }
    }
    let idx = 0;
    for (const line of lines) {
      let o: any;
      try {
        o = JSON.parse(line);
        if (!o || typeof o !== "object") continue;
      } catch {
        continue;
      }
      if (o.type !== "message" || !o.message) continue;
      const m = o.message;
      const ts = o.timestamp ? Date.parse(o.timestamp) || m.timestamp || Date.now() : m.timestamp || Date.now();
      const baseId = String(o.id || `pi_${++idx}`);
      if (m.role === "user") {
        const text = textOf(m.content).trim();
        if (text) items.push({ k: "user", id: baseId, ts, text });
      } else if (m.role === "assistant" && Array.isArray(m.content)) {
        let part = 0;
        for (const b of m.content) {
          part++;
          if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
            items.push({ k: "text", id: `${baseId}_t${part}`, ts, text: b.text, model: m.model ? String(m.model) : undefined });
          } else if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
            items.push({ k: "think", id: `${baseId}_k${part}`, ts, text: b.thinking });
          } else if (b?.type === "toolCall") {
            const callId = String(b.id || `${baseId}_c${part}`);
            const name = String(b.name || "tool");
            const res = results.get(callId);
            items.push({
              k: "tool",
              id: callId,
              ts,
              name,
              kind: toolKind(name),
              title: name,
              input: b.arguments ? JSON.stringify(b.arguments, null, 2) : b.input ? JSON.stringify(b.input, null, 2) : undefined,
              out: res?.out,
              status: res ? (res.err ? "err" : "ok") : "ok",
            });
          }
        }
      }
    }
    return this.upsert(items);
  }
}

/** Probe Pi models & capabilities using official `pi --mode rpc`. */
export async function probePi(a: Account): Promise<AccountCaps> {
  const bin = which(a.bin);
  if (!bin) return { models: [], commands: [], access: ["ask"], at: Date.now(), error: "pi is not installed" };
  const r = await run([bin, "--mode", "rpc", "--no-session"], {
    env: agentEnv(),
    stdin: `${JSON.stringify({ id: "probe_state", type: "get_state" })}\n${JSON.stringify({ id: "probe_models", type: "get_available_models" })}\n`,
    timeout: 10_000,
    max: 500_000,
  });
  const models: ModelInfo[] = [];
  let defaultModel: string | undefined;
  for (const line of r.out.split("\n")) {
    let o: any;
    try {
      o = JSON.parse(line);
      if (!o || typeof o !== "object") continue;
    } catch {
      continue;
    }
    if (o?.type === "response" && o.id === "probe_state" && o.success && o.data?.model) {
      const m = o.data.model;
      defaultModel = m.provider ? `${m.provider}/${m.id}` : String(m.id);
    }
    if (o?.type === "response" && o.id === "probe_models" && o.success && Array.isArray(o.data?.models)) {
      for (const m of o.data.models.slice(0, 60)) {
        if (typeof m?.id !== "string" || !m.id) continue;
        const id = m.provider ? `${m.provider}/${m.id}` : String(m.id);
        const free = m.cost && m.cost.input === 0 && m.cost.output === 0;
        models.push({
          id,
          name: String(m.name || id),
          group: m.provider ? String(m.provider) : undefined,
          metered: free ? false : (a.metered || []).some((p) => id.startsWith(p)),
          isDefault: id === defaultModel,
          efforts: m.reasoning ? ["off", "low", "medium", "high"] : undefined,
        });
      }
    }
  }
  return { models, commands: [], access: ["ask", "edits", "full"], defaultModel, at: Date.now() };
}

/** Live driver for Pi using official `pi --mode rpc`. */
export class PiDriver implements Driver {
  private p: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">> | null = null;
  private reqId = 0;
  private curText = "";
  private curItemId: string | null = null;
  private _alive = false;
  private _busy = false;
  private closing = false;
  private prompts = new Set<string>();
  private pendingRpc = new Map<string, { command: string; resolve: (v: any) => void; reject: (e: Error) => void }>();
  private sink: Sink;
  private tr: Transcript;
  private opts: DriverOpts;

  constructor(opts: DriverOpts) {
    this.opts = opts;
    this.sink = opts.sink;
    this.tr = opts.transcript;
  }
  get alive() {
    return this._alive;
  }
  get pid() {
    return this.p?.pid;
  }
  private async writeRpc(msg: Record<string, unknown>) {
    const input = this.p?.stdin;
    if (!input || !this._alive) throw new Error("pi process is not running");
    input.write(JSON.stringify(msg) + "\n");
    await input.flush();
  }
  private rejectPending(err: Error) {
    this.prompts.clear();
    for (const rpc of this.pendingRpc.values()) rpc.reject(err);
    this.pendingRpc.clear();
  }
  async start(): Promise<void> {
    if (this.p || this.closing) throw new Error("Pi driver already started or closed");
    if (this.opts.readOnly || this.opts.access === "plan") {
      throw new Error("Pi RPC does not enforce read-only or plan-mode sandboxing yet");
    }
    const bin = which(this.opts.account.bin);
    if (!bin) throw new Error("pi binary not found");
    const args = ["--mode", "rpc"];
    if (this.opts.resume) args.push(this.opts.fork ? "--fork" : "--session", this.opts.resume);
    if (this.opts.model) args.push("--model", this.opts.model);
    if (this.opts.effort) args.push("--thinking", this.opts.effort);

    const p = Bun.spawn([bin, ...args], {
      cwd: this.opts.cwd,
      env: agentEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.p = p;
    this._alive = true;

    const stdout = jsonLines(p.stdout, (v) => this.handle(v)).catch(() => {
      this.rejectPending(new Error("Pi RPC output unavailable"));
      p.kill();
    });
    // Drain without retaining provider diagnostics, which can include login details.
    p.stderr.pipeTo(new WritableStream()).catch(() => {});
    p.exited.then(async (code) => {
      // A final response may still be buffered when the exit signal arrives.
      await Promise.race([stdout, Bun.sleep(100)]);
      this._alive = false;
      const err = new Error(`pi exited (${code})`);
      this.rejectPending(err);
      if (!this.closing) this.sink.exit(code === 0 ? null : err.message);
    });
    try {
      const { data } = await this.callRpc({ type: "get_state" }, 10_000);
      if (!this._alive || p.exitCode !== null) throw new Error("Pi closed during startup");
      if (typeof data?.sessionId !== "string" || !data.sessionId.trim()) throw new Error("Pi returned no session ID");
      const m = data.model;
      this.sink.info({
        nativeId: data.sessionId,
        model: m?.provider ? `${m.provider}/${m.id}` : m?.id,
        effort: data.thinkingLevel,
        ctxMax: m?.contextWindow,
      });
    } catch (err) {
      await this.close();
      throw err;
    }
    this.sink.status("idle");
  }
  private handle(v: any) {
    if (!v || typeof v !== "object") return;
    if (!this._alive) return;
    if (v.type === "response" && typeof v.id === "string") {
      const rpc = this.pendingRpc.get(v.id);
      if (rpc) {
        this.pendingRpc.delete(v.id);
        if (v.command !== rpc.command || v.success !== true) rpc.reject(new Error(`Pi ${rpc.command} failed`));
        else rpc.resolve(v);
      } else if (this.prompts.delete(v.id) && (v.command !== "prompt" || v.success !== true)) {
        if (this._busy) return;
        this.sink.status("idle");
        this.sink.turnEnd({ error: "Pi rejected the prompt" });
      }
      return;
    }
    if (v.type === "agent_start") {
      this._busy = true;
      this.curText = "";
      this.curItemId = null;
      this.sink.status("working");
      return;
    }
    if (v.type === "message_update") {
      const e = v.assistantMessageEvent;
      if (e?.type === "text_delta" && typeof e.delta === "string") {
        this.curText += e.delta;
        this.curItemId ??= rid(8);
        const it: Item = { k: "text", id: this.curItemId, ts: Date.now(), text: this.curText, partial: true };
        this.sink.items(this.tr.upsert([it]));
      }
      return;
    }
    if ((v.type === "message_end" || v.type === "agent_end") && this.curItemId && this.curText) {
      const it: Item = { k: "text", id: this.curItemId, ts: Date.now(), text: this.curText, partial: false };
      this.sink.items(this.tr.upsert([it]));
      this.curText = "";
      this.curItemId = null;
    }
    if (v.type === "agent_end" && this._busy) {
      this._busy = false;
      this.prompts.clear();
      this.sink.status("idle");
      this.sink.turnEnd({});
      return;
    }
  }
  async send(text: string, images: Img[] | undefined, id: string): Promise<void> {
    if (!this._alive) throw new Error("pi process is not running");
    this.sink.items(this.tr.upsert([{ k: "user", id, ts: Date.now(), text, ...(images?.length ? { images } : {}) }]));
    this.sink.status("working");
    const imgBlocks = (images || [])
      .filter((img) => img.data)
      .map((img) => ({ type: "image", mimeType: img.mime, data: img.data }));
    const promptId = `p_${++this.reqId}`;
    this.prompts.add(promptId);
    try {
      await this.writeRpc({
        id: promptId,
        type: "prompt",
        message: text,
        ...(imgBlocks.length ? { images: imgBlocks } : {}),
        ...(this._busy ? { streamingBehavior: "steer" } : {}),
      });
    } catch (err) {
      this.prompts.delete(promptId);
      throw err;
    }
  }
  async interrupt(): Promise<void> {
    await this.callRpc({ type: "abort" });
  }
  async answer(_id: string, _a: Answer): Promise<void> {
    // Pi RPC runs without host-answered permission prompts by default.
  }
  private callRpc(msg: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
    const id = `r_${++this.reqId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) reject(new Error(`pi rpc ${String(msg.type)} timed out`));
      }, timeoutMs);
      this.pendingRpc.set(id, {
        command: String(msg.type),
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.writeRpc({ ...msg, id }).catch(() => {
        const rpc = this.pendingRpc.get(id);
        this.pendingRpc.delete(id);
        rpc?.reject(new Error("Pi RPC write failed"));
      });
    });
  }
  async configure(c: { model?: string; effort?: string; access?: DriverOpts["access"] }): Promise<boolean> {
    if (c.access && c.access !== this.opts.access) return false;
    if (c.model) {
      const [provider, ...rest] = c.model.split("/");
      const modelId = rest.join("/");
      if (!provider || !modelId) return false;
      await this.callRpc({ type: "set_model", provider, modelId });
    }
    if (c.effort) await this.callRpc({ type: "set_thinking_level", level: c.effort });
    return true;
  }
  async close(): Promise<void> {
    this.closing = true;
    this._alive = false;
    this._busy = false;
    this.rejectPending(new Error("Pi driver closed"));
    try {
      this.p?.stdin?.end();
    } catch {}
    try {
      this.p?.kill();
    } catch {}
  }
}
