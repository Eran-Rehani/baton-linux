// Claude Code history: ~/.claude*/projects/<slug>/<session>.jsonl (+ <session>/subagents/*.jsonl). Read-only.
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { named, track, type Timer } from "./activity.ts";
import { accounts, profileDir } from "./config.ts";
import { ClaudeParser, cleanPrompt } from "./claude-parse.ts";
import { db, fts } from "./db.ts";
import { Transcript } from "./transcript.ts";
import type { Account, Item } from "./types.ts";
import { clip, expand, oneLine, log, readJson, shared, sleep } from "./util.ts";

const SKIP = new Set([
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "api-request-route",
  "data-flow-records",
  "data-flow-incomplete",
  "session-owner",
  "atis-latch",
  "file-history-snapshot",
  "file-history-delta",
  "queue-operation",
  "call-started",
  "tools-used",
  "derived-from",
  "cost-state",
  "last-prompt",
  "progress",
]);

/** Parse complete lines of [from, size). Returns the offset after the last complete line. */
export async function readRecords(path: string, from: number, on: (r: any) => void, yieldEvery = 6_000_000): Promise<number> {
  const size = statSync(path).size;
  if (size <= from) return from;
  const fd = openSync(path, "r");
  try {
    let pos = from,
      carry: Buffer | null = null,
      done = from;
    const CH = 4 << 20;
    let since = 0;
    while (pos < size) {
      const n = Math.min(CH, size - pos),
        b = Buffer.allocUnsafe(n),
        got = readSync(fd, b, 0, n, pos);
      if (got <= 0) break;
      pos += got;
      let buf: Buffer = carry ? Buffer.concat([carry, b.subarray(0, got)]) : b.subarray(0, got),
        s = 0,
        e: number;
      while ((e = buf.indexOf(10, s)) >= 0) {
        const head = buf.toString("latin1", s, Math.min(e, s + 48)),
          m = head.startsWith('{"type":"') ? head.slice(9, head.indexOf('"', 9)) : "";
        if (e > s + 1 && !(m && SKIP.has(m))) {
          let r: any = null;
          try {
            r = JSON.parse(buf.toString("utf8", s, e));
          } catch {}
          try {
            if (r) on(r);
          } catch (e) {
            log("record skipped", (e as Error).message);
          }
        }
        done += e + 1 - s;
        s = e + 1;
      }
      carry = s < buf.length ? Buffer.from(buf.subarray(s)) : null;
      since += got;
      if (since > yieldEvery) {
        since = 0;
        await sleep(0);
      }
    }
    return done;
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------- prices (API list prices, for an equivalent-cost estimate only)
let prices: Record<string, any> = {},
  pricesAt = 0;
export function loadPrices() {
  if (Date.now() - pricesAt < 600_000 && pricesAt) return;
  pricesAt = Date.now();
  const p: Record<string, any> = {
    "claude-opus-5-5": {
      inputTokens: 4,
      outputTokens: 20,
      promptCacheWriteTokens: 5,
      promptCacheWrite1hTokens: 8,
      promptCacheReadTokens: 0.2,
    },
    "claude-fable-5-2": {
      inputTokens: 8,
      outputTokens: 40,
      promptCacheWriteTokens: 10,
      promptCacheWrite1hTokens: 16,
      promptCacheReadTokens: 0.2,
    },
  };
  for (const a of accounts)
    if (a.provider === "claude" && a.accountFile) Object.assign(p, readJson(expand(a.accountFile))?.additionalModelCostsCache || {}); // price list only
  prices = p;
}
export function priceOf(model: string): any | null {
  const b = model.replace(/\[.*$/, ""),
    c = b.replace(/-\d{8}$/, "");
  // Same model with or without a date. A shorter name is another model: "opus-5" must not get the price of "opus-5-5".
  return prices[b] || prices[c] || Object.entries(prices).find(([k]) => k.replace(/-\d{8}$/, "") === c)?.[1] || null;
}
function costOf(u: any, model: string): number | null {
  let p = priceOf(model);
  if (!p) return null;
  if (u.speed === "fast" && p.fast) p = { ...p, ...p.fast };
  const cc = u.cache_creation || {},
    h1 = cc.ephemeral_1h_input_tokens ?? 0,
    m5 = cc.ephemeral_5m_input_tokens ?? (u.cache_creation_input_tokens || 0) - h1;
  const inp = u.input_tokens || 0,
    cr = u.cache_read_input_tokens || 0;
  if (p.longPrompt && inp + cr + h1 + m5 > (p.longPrompt.abovePromptTokens ?? Infinity)) p = { ...p, ...p.longPrompt };
  return (
    (inp * (p.inputTokens || 0) +
      (u.output_tokens || 0) * (p.outputTokens || 0) +
      m5 * (p.promptCacheWriteTokens || 0) +
      h1 * (p.promptCacheWrite1hTokens || 0) +
      cr * (p.promptCacheReadTokens || 0)) /
      1e6 +
    (u.server_tool_use?.web_search_requests || 0) * (p.webSearchRequests || 0)
  );
}
export function contextMax(model: string) {
  return /(opus|sonnet|fable|haiku)-5|opus-4-[678]|sonnet-4-6|\[1m\]/.test(model) ? 1_000_000 : 200_000;
}
export const localDay = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// ---------------------------------------------------------------- index
interface St {
  t?: string;
  tr: number;
  fp?: string;
  pv?: string;
  m?: string;
  ef?: string;
  ac?: string;
  c?: number;
  u?: number;
  n: number;
  tl: number;
  cx: number;
  o?: string;
  cwd?: string;
  br?: string;
  /** Timers the agent has set for itself. */ tm?: Timer[];
  /** Recent message ids → contribution, because one message spans several records. */ r: [
    string,
    string,
    string,
    number,
    number,
    number,
    number,
    number | null,
  ][];
}
const fresh = (): St => ({ tr: 0, n: 0, tl: 0, cx: 0, r: [] });
export interface FileRef {
  path: string;
  account: Account;
  uid: string;
  sub: boolean;
  size: number;
  mtime: number;
}

export function listFiles(a: Account): FileRef[] {
  const root = join(profileDir(a), "projects"),
    out: FileRef[] = [];
  const add = (path: string, uid: string, sub: boolean) => {
    try {
      const s = statSync(path);
      out.push({ path, account: a, uid, sub, size: s.size, mtime: Math.round(s.mtimeMs) });
    } catch {}
  };
  let slugs: string[] = [];
  try {
    slugs = readdirSync(root);
  } catch {
    return out;
  }
  for (const d of slugs) {
    let names: string[];
    try {
      names = readdirSync(join(root, d));
    } catch {
      continue;
    }
    for (const f of names) {
      if (f.endsWith(".jsonl")) {
        add(join(root, d, f), `${a.id}:${f.slice(0, -6)}`, false);
        continue;
      }
      const sd = join(root, d, f, "subagents");
      if (/^[0-9a-f-]{36}$/.test(f) && existsSync(sd))
        for (const g of readdirSync(sd)) if (g.endsWith(".jsonl")) add(join(sd, g), `${a.id}:${f}`, true);
    }
  }
  return out;
}
export function stale(files: FileRef[]): FileRef[] {
  const known = new Map((db.query("SELECT path,size,mtime FROM files").all() as any[]).map((r) => [r.path, r]));
  return files.filter((f) => {
    const k = known.get(f.path);
    return !k || k.size !== f.size || k.mtime !== f.mtime;
  });
}
/** Index new records of one file. Returns the session uid when something changed. */
const inWork = new Map<string, Promise<string | null>>();
/** One pass per file at a time: two passes from the same offset would count everything twice. */
export function indexFile(f: FileRef): Promise<string | null> {
  const before = inWork.get(f.path) || Promise.resolve(null);
  const p = before
    .catch(() => null)
    .then(() => indexOne(f))
    .finally(() => inWork.get(f.path) === p && inWork.delete(f.path));
  inWork.set(f.path, p);
  return p;
}
async function indexOne(f: FileRef): Promise<string | null> {
  loadPrices();
  const row = db.query("SELECT offset,state,size FROM files WHERE path=?").get(f.path) as any;
  let from = row?.offset || 0,
    st: St = row?.state ? JSON.parse(row.state) : fresh();
  if (row && f.size < row.size) {
    // rewritten: start over
    from = 0;
    st = fresh();
    db.query("DELETE FROM usage WHERE src=?").run(f.path);
    db.query("DELETE FROM seen WHERE src=?").run(f.path);
    if (!f.sub) fts.clear(f.uid);
  }
  const counted = new Set<string>();
  const delta = new Map<string, number[]>(),
    texts: [string, string, number, string][] = [];
  const bump = (day: string, model: string, v: (number | null)[], sign: number, msg: number) => {
    const k = day + "\n" + model,
      d = delta.get(k) || [0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 4; i++) d[i] += sign * (v[i] as number);
    if (v[4] == null) d[6]++;
    else d[4] += sign * v[4]!;
    d[5] += msg;
    delta.set(k, d);
  };
  const end = await readRecords(f.path, from, (r) => {
    const at = r.timestamp ? Date.parse(r.timestamp) : 0;
    if (!f.sub) {
      if (r.type === "custom-title" && r.customTitle) {
        st.t = r.customTitle;
        st.tr = 4;
      } else if (r.type === "agent-name" && r.agentName && st.tr <= 3) {
        st.t = r.agentName;
        st.tr = 3;
      } else if (r.type === "ai-title" && r.aiTitle && st.tr <= 2) {
        st.t = r.aiTitle;
        st.tr = 2;
      } else if (r.type === "permission-mode" && r.permissionMode) st.ac = r.permissionMode;
    }
    if (!at) return;
    st.c ??= at;
    st.u = Math.max(st.u || 0, at);
    if (!f.sub) {
      if (r.cwd && !st.cwd) st.cwd = r.cwd;
      if (r.entrypoint && !st.o) st.o = r.entrypoint;
      if (r.gitBranch) st.br = r.gitBranch;
    }
    if (r.type === "user" && !f.sub && st.tm?.length && Array.isArray(r.message?.content))
      for (const b of r.message.content)
        if (b.type === "tool_result" && st.tm!.some((t) => t.id === b.tool_use_id))
          st.tm = b.is_error ? st.tm!.filter((t) => t.id !== b.tool_use_id) : named(st.tm!, b.tool_use_id, JSON.stringify(b.content));
    if (r.type === "user" && !f.sub && !r.isSidechain && !r.isMeta && !r.isCompactSummary) {
      const c = r.message?.content,
        raw =
          typeof c === "string"
            ? c
            : (c || [])
                .filter((b: any) => b.type === "text")
                .map((b: any) => b.text)
                .join("\n");
      const kind = r.origin?.kind;
      if (raw?.trim() && (!kind || kind === "human" || kind === "sdk") && !/^\[Request interrupted/.test(raw)) {
        const { text } = cleanPrompt(raw);
        if (text) {
          st.n++;
          if (!st.fp && !/^\/(clear|model|login|logout|config|usage|status|effort|exit|resume|mcp)\b/.test(text)) st.fp = clip(text, 1200);
          texts.push([r.uuid, "user", at, text]);
        }
      }
    }
    if (r.type !== "assistant" || !r.message) return;
    const m = r.message,
      u = m.usage,
      main = !f.sub && !r.isSidechain;
    if (main) {
      if (m.model && m.model !== "<synthetic>") st.m = m.model;
      if (r.effort) st.ef = typeof r.effort === "string" ? r.effort : r.effort?.level || st.ef;
      (Array.isArray(m.content) ? m.content : []).forEach((b: any, i: number) => {
        if (b.type === "tool_use") {
          st.tl++;
          if (/^(ScheduleWakeup|Cron(Create|Delete))$/.test(b.name)) st.tm = track(st.tm || [], b, at);
        }
        if (b.type === "text" && b.text?.trim() && m.model !== "<synthetic>") {
          st.pv = clip(b.text.trim(), 400);
          texts.push([`${m.id}:${r.apiBlockIndex ?? i}`, "assistant", at, b.text]);
        }
      });
    }
    if (!u || !m.model || m.model === "<synthetic>") return;
    const v: [number, number, number, number, number | null] = [
      u.input_tokens || 0,
      u.output_tokens || 0,
      u.cache_read_input_tokens || 0,
      u.cache_creation_input_tokens || 0,
      costOf(u, m.model),
    ];
    if (main) st.cx = v[0] + v[1] + v[2] + v[3];
    const day = localDay(at),
      i = st.r.findIndex((x) => x[0] === m.id);
    if (i >= 0) {
      const o = st.r[i];
      bump(o[1], o[2], [o[3], o[4], o[5], o[6], o[7]], -1, -1);
      st.r.splice(i, 1);
    } else if (m.id) {
      if (counted.has(m.id) || db.query("SELECT 1 FROM seen WHERE mid=?").get(m.id)) return; // a copy: counted where it was written
      counted.add(m.id);
    }
    bump(day, m.model, v, 1, 1);
    st.r.push([m.id, day, m.model, ...v]);
    if (st.r.length > 24) st.r.shift();
  });
  db.transaction(() => {
    for (const id of counted) db.query("INSERT OR IGNORE INTO seen VALUES(?,?)").run(id, f.path);
    const q = db.query(
      "INSERT INTO usage VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(src,day,model) DO UPDATE SET tin=tin+excluded.tin,tout=tout+excluded.tout,tcr=tcr+excluded.tcr,tcw=tcw+excluded.tcw,cost=CASE WHEN cost IS NULL OR excluded.cost IS NULL THEN NULL ELSE cost+excluded.cost END,msgs=msgs+excluded.msgs",
    );
    for (const [k, d] of delta) {
      const [day, model] = k.split("\n");
      q.run(f.path, f.uid, day, model, d[0], d[1], d[2], d[3], d[6] ? null : d[4], d[5]);
    }
    for (const [id, role, at, text] of texts) fts.add(f.uid, id, role, at, text);
    db.query(
      "INSERT INTO files VALUES(?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime=excluded.mtime,offset=excluded.offset,state=excluded.state",
    ).run(f.path, f.uid, f.sub ? 1 : 0, f.size, f.mtime, end, JSON.stringify(st));
    if (!f.sub) {
      db.query(
        `INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,effort,access,created,updated,turns,tools,ctxUsed,ctxMax,origin,path,branch,timers) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(uid) DO UPDATE SET cwd=excluded.cwd,title=excluded.title,titleRank=excluded.titleRank,preview=excluded.preview,firstPrompt=excluded.firstPrompt,model=excluded.model,effort=excluded.effort,access=excluded.access,created=excluded.created,updated=excluded.updated,turns=excluded.turns,tools=excluded.tools,ctxUsed=excluded.ctxUsed,ctxMax=excluded.ctxMax,origin=excluded.origin,path=excluded.path,branch=excluded.branch,timers=excluded.timers`,
      ).run(
        f.uid,
        f.account.id,
        f.uid.slice(f.account.id.length + 1),
        st.cwd || "",
        st.t || oneLine(st.fp || "", 90) || "Untitled",
        st.t ? st.tr : 1,
        st.pv || "",
        st.fp || "",
        st.m || "",
        st.ef || "",
        st.ac || "",
        st.c || f.mtime,
        st.u || f.mtime,
        st.n,
        st.tl,
        st.cx,
        st.m ? contextMax(st.m) : 0,
        st.o || "",
        f.path,
        st.br || "",
        st.tm?.length ? JSON.stringify(st.tm) : null,
      );
    }
    const s = db
      .query("SELECT sum(tin) a,sum(tout) b,sum(tcr) c,sum(tcw) d,sum(cost) e,sum(cost IS NULL) f FROM usage WHERE uid=?")
      .get(f.uid) as any;
    db.query("UPDATE sessions SET tokIn=?,tokOut=?,tokCacheR=?,tokCacheW=?,cost=? WHERE uid=?").run(
      s.a || 0,
      s.b || 0,
      s.c || 0,
      s.d || 0,
      s.f ? null : s.e || 0,
      f.uid,
    );
  })();
  return f.uid;
}
/** Sessions whose transcript was deleted by its owner disappear from the index too. */
export function pruneMissing(files: FileRef[], ids: string[]) {
  const have = new Set(files.map((f) => f.path)),
    gone: string[] = [];
  for (const r of db.query("SELECT path,uid,sub FROM files").all() as any[]) {
    if (have.has(r.path) || !ids.some((i) => r.uid.startsWith(i + ":")) || existsSync(r.path)) continue;
    db.query("DELETE FROM files WHERE path=?").run(r.path);
    db.query("DELETE FROM usage WHERE src=?").run(r.path);
    db.query("DELETE FROM seen WHERE src=?").run(r.path);
    if (!r.sub) {
      db.query("DELETE FROM sessions WHERE uid=?").run(r.uid);
      fts.clear(r.uid);
      gone.push(r.uid);
    }
  }
  return gone;
}

// ---------------------------------------------------------------- transcripts
export class ClaudeTranscript extends Transcript {
  private parser = new ClaudeParser();
  private offset = 0;
  private busy = shared<Item[]>();
  constructor(public path: string) {
    super();
  }
  /** Feed a live stream event through the same parser. */
  live(r: any) {
    return this.upsert(this.parser.push(r));
  }
  override sync(): Promise<Item[]> {
    return this.busy(async () => {
      if (!this.path || !existsSync(this.path)) return [];
      if (statSync(this.path).size < this.offset) {
        this.offset = 0;
        this.parser = new ClaudeParser();
        this.replace([]);
        this.moved = true;
      }
      if (this.offset === 0 && this.items.length) {
        // live items came first (new or branched session): put the stored history in front of them
        const p = new ClaudeParser(),
          t = new Transcript();
        this.offset = await readRecords(this.path, 0, (r) => t.upsert(p.push(r)));
        this.parser = p;
        const had = this.items.map((x) => x.id),
          all = [...t.items, ...this.items.filter((x) => !t.get(x.id))];
        this.replace(all);
        if (had.some((id, i) => all[i]?.id !== id)) this.moved = true;
        return this.items;
      }
      const out: Item[] = [];
      this.offset = await readRecords(this.path, this.offset, (r) => {
        const c = this.upsert(this.parser.push(r));
        if (c.length) out.push(...c);
      });
      return out;
    });
  }
}
/** Subagent transcript stored next to the session. */
export function subagentPath(sessionPath: string, agentId: string) {
  const p = join(sessionPath.replace(/\.jsonl$/, ""), "subagents", `agent-${agentId.replace(/[^A-Za-z0-9_-]/g, "")}.jsonl`);
  return existsSync(p) ? p : null;
}
export class SubagentTranscript extends Transcript {
  constructor(private path: string) {
    super();
  }
  override async sync() {
    const p = new ClaudeParser(),
      all: Item[] = [];
    await readRecords(this.path, 0, (r) => {
      delete r.isSidechain;
      all.push(...p.push(r));
    });
    this.replace(all);
    return this.items;
  }
}
