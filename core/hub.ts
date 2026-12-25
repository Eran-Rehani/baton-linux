// Live state of every session, whoever runs it. The only place that starts, feeds and stops agents.
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { countShells, due } from "./activity.ts";
import { AcpDriver, AcpTranscript, acpClient, acpClients, probeAcp } from "./acp.ts";
import { ClaudeDriver, probeClaude } from "./claude-driver.ts";
import { ClaudeTranscript, SubagentTranscript, indexFile, listFiles, pruneMissing, stale, subagentPath } from "./claude-index.ts";
import { CodexDriver, CodexTranscript, codexClient, codexClients } from "./codex.ts";
import { account, accounts, prefs, profileDir, setPrefs } from "./config.ts";
import { db, fts, kv } from "./db.ts";
import type { Answer, Driver, Pass, Sink } from "./driver.ts";
import { OpenCodeTranscript, ocFirst, ocIds, ocSessions, ocStamp, ocTexts, ocUsage } from "./opencode-db.ts";
import { PiDriver, PiTranscript, listPiFiles, parsePiFile, probePi, scanPiMetas } from "./pi.ts";
import { inhibitSleep } from "./platform.ts";
import { check } from "./policy.ts";
import { Transcript } from "./transcript.ts";
import type { Access, Account, AccountCaps, Img, Item, Pending, Queued, Session, StartSpec, Status, Verdict } from "./types.ts";
import {
  DATA,
  HOME,
  alive,
  clip,
  clock,
  ensureDir,
  expand,
  log,
  now,
  oneLine,
  readJson,
  rid,
  run,
  shared,
  sleep,
  tilde,
  within,
} from "./util.ts";

export class Refused extends Error {
  constructor(public verdict: Verdict) {
    super(verdict.refuse || "Needs confirmation");
  }
}
interface Conf {
  baton?: boolean;
  model?: string;
  effort?: string;
  access?: Access;
  addDirs?: string[];
  doneAt?: number;
  cwd?: string;
  accountSwitch?: boolean;
  title?: string;
  readOnly?: boolean;
  /** What the owner has allowed for the whole session in connected accounts. */ grants?: string[];
}
interface Live {
  uid: string;
  driver?: Driver;
  starting?: Promise<void>;
  tr?: Transcript;
  status: Status;
  text?: string;
  pending: Pending[];
  /** Questions of Baton itself, about connected accounts. */ own: { p: Pending; done: (a: Answer) => void }[];
  queue: Queued[];
  since: number;
  used: number;
  bg: number;
  info: Partial<Session>;
  turnAt: number;
  watchers: number;
  external?: Ext;
  limit?: { resetsAt?: number | null };
  /** Stopped before paid usage, and when the plan's own usage starts again. */ over?: { until?: number | null };
  /** Which process may report. */ gen: number;
  /** Counts presses of Stop. */ stops: number;
  /** Being stopped at the owner's reserve. */ held?: boolean;
  /** The owner pressed Stop in this turn: nothing goes on by itself after it. */ stopped?: boolean;
  delivering: number;
  ensuring?: Promise<Driver>;
  closing?: Promise<void>;
}
interface Ext {
  pid: number;
  status: Status;
  text?: string;
  name?: string;
  since: number;
  prompted: number;
  kind: string;
  tty?: string;
}
type Listener = (e: any) => void;

const listeners = new Set<Listener>();
export const onEvent = (f: Listener) => {
  listeners.add(f);
  return () => listeners.delete(f);
};
export const emit = (e: any) => {
  for (const f of listeners)
    try {
      f(e);
    } catch (x) {
      log("listener", x as Error);
    }
};
const live = new Map<string, Live>(),
  rows = new Map<string, any>(),
  meta = new Map<string, { pinned: number; archived: number; readAt: number; title: string | null; note: string | null; conf: Conf }>(),
  ext = new Map<string, Ext>();
export const turnEnded = new Set<(uid: string, r: { error?: string; limit?: boolean; cancelled?: boolean }) => void>();
export let limitSink: (acc: string, l: Parameters<Sink["limits"]>[0]) => void = () => {};
export const setLimitSink = (f: typeof limitSink) => {
  limitSink = f;
};
/** The way of one agent to the owner's connected accounts. Set by connections/door.ts. */
let passes: { issue(account: string, uid: string): Pass | undefined; end(uid: string): void } = { issue: () => undefined, end: () => {} };
export const setPasses = (p: typeof passes) => {
  passes = p;
};
/** Asked before an agent uses what the owner keeps for themselves; quota.ts knows the numbers. */
let reserveOf: (acc: string, model?: string) => (NonNullable<Verdict["confirm"]>[number] & { until?: number | null })[] = () => [],
  release_: (keys?: string[]) => void = () => {};
/** Messages that cannot go out before the reserve resets. relay.ts turns them into scheduled ones. */
let park: (uid: string, text: string, until: number | null | undefined) => void = () => {};
export const setParking = (f: typeof park) => {
  park = f;
};
/** What goes on by itself after a reset. relay.ts plans it. `goOn` gives back when, or null; `drop`: the owner has gone on already. */
let plan: { goOn(uid: string, until?: number | null): number | null; drop(uid: string): void } = { goOn: () => null, drop: () => {} };
export const setPlan = (p: typeof plan) => {
  plan = p;
};
export const setReserve = (f: typeof reserveOf, g: typeof release_) => {
  reserveOf = f;
  release_ = g;
};
const askReserve = (acc: string, model?: string, confirm?: string[]) => {
  release_(confirm);
  return reserveOf(acc, model).map(({ key, title, text }) => ({ key, title, text }));
};
/** Agents stop where the reserve begins. The conversation stays, and continues after the reset or as soon as the owner says so. */
export function guardReserve(acc: string) {
  for (const l of live.values()) {
    if (!l.driver || l.status !== "working" || rows.get(l.uid)?.account !== acc) continue;
    const r = reserveOf(acc, l.info.model);
    if (!r.length) continue;
    l.driver.interrupt(); // again if it still runs at the next reading
    if (l.held) continue;
    l.held = true;
    note(l.uid, "warn", "Stopped at your reserve", r.map((x) => x.text).join("\n"));
    notify("needs", l.uid, "Stopped at your reserve");
  }
}
/** What each connected client has in front of it right now. */
const viewers = new Map<string, { uid: string | null; focused: boolean; until: number }>();
/** ttl: for phones, which can fall asleep without a word; they repeat their presence. */
export const setPresence = (client: string, p: { uid: string | null; focused: boolean } | null, ttl = Infinity) => {
  if (!p) return void viewers.delete(client);
  viewers.set(client, { uid: p.uid ? String(p.uid) : null, focused: !!p.focused, until: now() + ttl });
  if (p.uid && p.focused) markRead(p.uid);
};
export const viewing = (uid: string) => [...viewers.values()].some((v) => v.focused && v.uid === uid && v.until > now());
/** Is the owner really in front of a screen that shows Baton? A window can be in front of an empty chair. Set by away.ts. */
let someoneThere = async () => true;
export const setSomeoneThere = (f: typeof someoneThere) => {
  someoneThere = f;
};

// ---------------------------------------------------------------- views
const roots = new Map<string, string>();
export function projectOf(cwd: string): string {
  if (!cwd) return "";
  let r = roots.get(cwd);
  if (r) return r;
  if (/^(\/private)?\/(tmp|var\/folders)\//.test(cwd) && !within(cwd, HOME)) r = "scratch";
  else {
    let d = cwd,
      inst = "";
    r = cwd;
    while (d !== HOME && d !== "/" && d.length > 1) {
      if (existsSync(join(d, ".git"))) {
        inst = d;
        break;
      }
      if (!inst && (existsSync(join(d, "AGENTS.md")) || existsSync(join(d, "CLAUDE.md")))) inst = d;
      d = dirname(d);
    }
    if (inst) r = inst;
  }
  roots.set(cwd, r);
  return r;
}
const AUTOMATED = new Set(["sdk-cli", "sdk-ts", "sdk-py", "opencode", "exec", "mcp"]);
export function view(uid: string): Session | null {
  const r = rows.get(uid);
  if (!r) return null;
  const m = meta.get(uid),
    l = live.get(uid),
    x = ext.get(uid),
    c = m?.conf || {},
    i = l?.info || {};
  const own = !!(l?.driver || l?.starting),
    ask = l?.own[0],
    status: Status = ask
      ? "waiting"
      : own || l?.pending.length
        ? l!.status
        : x
          ? x.status
          : l?.status === "error"
            ? "error"
            : r.liveStatus || "idle",
    done = c.doneAt || 0;
  return {
    uid,
    account: r.account,
    id: r.id,
    cwd: r.cwd || "",
    project: projectOf(r.cwd || ""),
    title: m?.title || (r.titleRank > 1 ? r.title : x?.name) || r.title || "Untitled",
    preview: r.preview || "",
    firstPrompt: r.firstPrompt || "",
    model: i.model || r.model || "",
    effort: i.effort || c.effort || r.effort || "",
    access: i.access || c.access || (r.access ? accessOf(r.access) : ""),
    readOnly: c.readOnly || undefined,
    created: r.created,
    updated: Math.max(r.updated || 0, i.updated || 0),
    turns: r.turns,
    tools: r.tools,
    tokIn: r.tokIn,
    tokOut: r.tokOut,
    tokCacheR: r.tokCacheR,
    tokCacheW: r.tokCacheW,
    cost: r.cost,
    ctxUsed: i.ctxUsed ?? r.ctxUsed ?? 0,
    ctxMax: i.ctxMax || r.ctxMax || 0,
    origin: r.origin === "import" ? "import" : c.baton ? "baton" : AUTOMATED.has(r.origin) ? "automated" : r.origin || "",
    parent: r.parent,
    path: r.path,
    pinned: !!m?.pinned,
    archived: !!m?.archived,
    unread: done > (m?.readAt || 0) && status !== "working",
    note: m?.note || undefined,
    status,
    statusText: ask ? `Wants to use ${ask.p.tool}` : own || l?.pending.length ? l!.text : (x?.text ?? (l?.limit ? l.text : undefined)),
    owner: own ? "baton" : x ? "external" : null,
    pid: own ? l!.driver?.pid : x?.pid,
    since: own ? l!.since : x?.since,
    pending: l ? [...l.pending, ...l.own.map((o) => o.p)] : [],
    queue: l?.queue || [],
    branch: r.branch || undefined,
    shells: running(uid, r, l) || undefined,
    grants: c.grants?.length || undefined,
    timers: r.timers && (own || x) ? due(JSON.parse(r.timers), now()) : undefined,
  };
}
const shells = new Map<string, number>();
/** Claude Code's commands are counted as processes; the other agents report theirs as steps. */
const running = (uid: string, r: any, l?: Live) =>
  account(r.account)?.provider === "claude"
    ? shells.get(uid) || 0
    : l?.driver
      ? (l.tr?.items.slice(-80).filter((i) => i.k === "tool" && i.kind === "shell" && i.status === "run").length ?? 0)
      : 0;
/** Looks at the processes of the running Claude sessions. Only while a window or a phone is connected. */
async function lookAtShells() {
  const l = [...ext]
    .map(([uid, x]) => [uid, x.pid] as const)
    .concat(
      [...live.values()]
        .filter((v) => v.driver?.pid && account(rows.get(v.uid)?.account)?.provider === "claude")
        .map((v) => [v.uid, v.driver!.pid!] as const),
    );
  const n = await countShells(l.map((x) => x[1])),
    now_ = new Map(l.map(([uid, pid]) => [uid, n.get(pid) || 0]));
  for (const uid of new Set([...shells.keys(), ...now_.keys()])) {
    const v = now_.get(uid) || 0;
    if (v === (shells.get(uid) || 0)) continue;
    v ? shells.set(uid, v) : shells.delete(uid);
    touch(uid);
  }
}
let lookedAt = 0;
const maybeLook = () => {
  const focused = [...viewers.values()].some((v) => v.focused);
  if (!viewers.size || (!ext.size && !live.size) || now() - lookedAt < (focused ? 2500 : 12_000)) return;
  lookedAt = now();
  lookAtShells().catch((e) => log("shells", e));
};
const lite = (s: Session) => ({ ...s, preview: clip(s.preview, 180), firstPrompt: clip(s.firstPrompt, 180) });
export const all = () => [...rows.keys()].map((u) => view(u)!).filter((s) => s.account && account(s.account)?.enabled);
export const list = () =>
  all()
    .filter((s) => !(s.turns === 0 && s.origin !== "baton" && account(s.account)?.provider === "claude" && s.status !== "working"))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 1500)
    .map(lite);
const dirty = new Set<string>();
let dirtyT: Timer | null = null;
export function touch(uid: string) {
  dirty.add(uid);
  dirtyT ??= setTimeout(() => {
    dirtyT = null;
    const l = [...dirty]
      .map((u) => view(u))
      .filter(Boolean)
      .map((s) => lite(s!));
    dirty.clear();
    if (l.length) emit({ t: "sessions", list: l });
    emit({ t: "badge", n: attention().length });
  }, 60);
}
export const attention = () => [...rows.keys()].map((u) => view(u)!).filter((s) => s.status === "waiting" && account(s.account)?.enabled);

// ---------------------------------------------------------------- stored rows
function loadRow(uid: string) {
  const r = db.query("SELECT * FROM sessions WHERE uid=?").get(uid) as any;
  if (r) {
    const o = rows.get(uid);
    if (o?.liveStatus) r.liveStatus = o.liveStatus;
    rows.set(uid, r);
  } else rows.delete(uid);
  return r;
}
export function loadAll() {
  for (const r of db.query("SELECT * FROM sessions").all() as any[]) rows.set(r.uid, r);
  for (const m of db.query("SELECT * FROM meta").all() as any[]) meta.set(m.uid, { ...m, conf: m.conf ? JSON.parse(m.conf) : {} });
}
function setMeta(
  uid: string,
  p: Partial<{ pinned: number; archived: number; readAt: number; title: string | null; note: string | null; conf: Conf }>,
) {
  const m = { ...(meta.get(uid) || { pinned: 0, archived: 0, readAt: 0, title: null, note: null, conf: {} }), ...p };
  meta.set(uid, m);
  db.query(
    "INSERT INTO meta VALUES(?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET pinned=excluded.pinned,archived=excluded.archived,readAt=excluded.readAt,title=excluded.title,note=excluded.note,conf=excluded.conf",
  ).run(uid, m.pinned, m.archived, m.readAt, m.title, m.note, JSON.stringify(m.conf));
  touch(uid);
}
export const conf = (uid: string) => meta.get(uid)?.conf || {};
const setConf = (uid: string, c: Conf) => setMeta(uid, { conf: { ...conf(uid), ...c } });
export const pin = (uid: string, v: boolean) => setMeta(uid, { pinned: v ? 1 : 0 });
export const archive = (uid: string, v: boolean) => {
  if (v) plan.drop(uid);
  setMeta(uid, { archived: v ? 1 : 0, ...(v ? { pinned: 0 } : {}) });
};
export const rename = (uid: string, title: string) => setMeta(uid, { title: title.trim() || null });
export const annotate = (uid: string, note: string) => setMeta(uid, { note: note.trim() || null });
export function markRead(uid: string) {
  const m = meta.get(uid);
  if ((m?.conf.doneAt || 0) > (m?.readAt || 0)) setMeta(uid, { readAt: now() });
}
export const markUnread = (uid: string) => setMeta(uid, { readAt: 0, conf: { ...conf(uid), doneAt: conf(uid).doneAt || now() } });
function putRow(uid: string, a: Account, id: string, p: { cwd: string; title: string; first?: string; model?: string; origin?: string }) {
  db.query(
    "INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,effort,access,created,updated,origin) VALUES(?,?,?,?,?,1,'',?,?,'','',?,?,?) ON CONFLICT(uid) DO NOTHING",
  ).run(uid, a.id, id, p.cwd, oneLine(p.title, 90), p.first || "", p.model || "", now(), now(), p.origin || "baton");
  loadRow(uid);
  touch(uid);
}

// ---------------------------------------------------------------- transcripts
function L(uid: string): Live {
  let l = live.get(uid);
  if (!l)
    live.set(
      uid,
      (l = {
        uid,
        status: "idle",
        pending: [],
        own: [],
        queue: [],
        since: now(),
        used: now(),
        bg: 0,
        info: {},
        turnAt: 0,
        watchers: 0,
        gen: 0,
        stops: 0,
        delivering: 0,
      }),
    );
  return l;
}
function makeTranscript(uid: string): Transcript {
  const r = rows.get(uid)!,
    a = account(r.account)!,
    ver = () => rows.get(uid)?.updated || 0;
  if (a.provider === "claude") return new ClaudeTranscript(r.path || findClaude(a, r.id) || "");
  if (a.provider === "codex") return new CodexTranscript(codexClient(a), r.id, ver);
  if (a.provider === "pi") return new PiTranscript(r.path || "", ver);
  if (a.history === "opencode-db") return new OpenCodeTranscript(r.id);
  return new AcpTranscript(acpClient(a), r.id, () => r.cwd || HOME, ver);
}
function findClaude(a: Account, id: string): string | null {
  const root = join(profileDir(a), "projects");
  try {
    for (const d of readdirSync(root)) {
      const p = join(root, d, id + ".jsonl");
      if (existsSync(p)) return p;
    }
  } catch {}
  return null;
}
export async function transcript(uid: string, quiet = false): Promise<Transcript> {
  if (!rows.has(uid)) throw new Error("This session no longer exists");
  const l = L(uid);
  l.used = now();
  l.tr ??= makeTranscript(uid);
  if (l.tr instanceof ClaudeTranscript && !l.tr.path) l.tr.path = findClaude(account(rows.get(uid).account)!, rows.get(uid).id) || "";
  const c = await l.tr.sync();
  const big = l.tr.moved || c.length > 300;
  l.tr.moved = false;
  if (quiet || !l.watchers) return l.tr;
  if (big) emit({ t: "reset", uid });
  else if (c.length) emit({ t: "items", uid, items: c });
  return l.tr;
}
const PAGE = 160;
let gcT: Timer | null = null;
const compactSoon = () => {
  if (gcT) clearTimeout(gcT);
  gcT = setTimeout(() => {
    gcT = null;
    Bun.gc(true);
  }, 1500);
};
/** quiet: looking changes nothing, not even the unread mark. */
export async function open(uid: string, quiet = false) {
  const cold = !live.get(uid)?.tr,
    t = await transcript(uid, true);
  if (cold && t.items.length > 800) compactSoon();
  if (!quiet) markRead(uid);
  return { session: view(uid), items: t.items.slice(-PAGE), more: t.items.length > PAGE, total: t.items.length };
}
export async function earlier(uid: string, before: string, until?: string) {
  const t = await transcript(uid),
    i = t.items.findIndex((x) => x.id === before);
  if (i < 0) return { items: [], more: false };
  const j = until ? Math.max(0, t.items.findIndex((x) => x.id === until) - 4) : Math.max(0, i - PAGE);
  return { items: t.items.slice(j, i), more: j > 0 };
}
export const watching = (uid: string, d: number) => {
  const l = L(uid);
  l.watchers = Math.max(0, l.watchers + d);
  l.used = now();
};
export async function subagent(uid: string, agent: string) {
  const r = rows.get(uid),
    p = r?.path && subagentPath(r.path, agent);
  if (!p) throw new Error("No transcript was stored for this subagent");
  const t = new SubagentTranscript(p);
  await t.sync();
  return t.items;
}

// ---------------------------------------------------------------- driving
/** Events of a process that was replaced or put to sleep are ignored: they must not touch its successor. */
function sink(uid: string): Sink {
  const l = L(uid),
    me = ++l.gen,
    s = reports(uid, l) as any;
  for (const k of Object.keys(s)) {
    const f = s[k];
    s[k] = (...a: any[]) => {
      if (l.gen === me) f(...a);
    };
  }
  return s;
}
function reports(uid: string, l: Live): Sink {
  return {
    items(items) {
      l.info.updated = now();
      if (l.watchers) emit({ t: "items", uid, items });
    },
    drop(id) {
      l.tr?.remove(id);
      emit({ t: "drop", uid, id });
    },
    status(s, text) {
      if (l.status !== s) {
        l.since = now();
        if (s === "working" && l.status !== "waiting") l.turnAt = now();
      }
      if (l.status === s && l.text === text) return;
      if (l.status === "waiting" && s === "working" && l.pending.length) return;
      if (text || s !== "working") l.text = text;
      else if (l.status === "waiting") l.text = "Working";
      l.status = s;
      touch(uid);
    },
    pending(p) {
      const fresh = p.filter((x) => !l.pending.some((y) => y.id === x.id));
      l.pending = p;
      touch(uid);
      for (const x of fresh)
        notify(
          "needs",
          uid,
          x.type === "question"
            ? x.questions?.[0]?.question || "Has a question"
            : x.type === "plan"
              ? "Plan ready for review"
              : `${x.tool}: ${x.title}`,
          x.id,
        );
    },
    info(p) {
      const { background, title, nativeId, cwd, cost, ...r } = p as any;
      for (const [k, v] of Object.entries(r)) if (v !== undefined) (l.info as any)[k] = v;
      if (background !== undefined) l.bg = background;
      if (title && !(rows.get(uid)?.titleRank > 1)) {
        db.query("UPDATE sessions SET title=?,titleRank=2 WHERE uid=?").run(title, uid);
        loadRow(uid);
      }
      touch(uid);
    },
    caps(c) {
      const a = rows.get(uid)?.account;
      if (a) saveCaps(a, c as AccountCaps);
    },
    limits(x) {
      const a = rows.get(uid)?.account;
      if (!a) return;
      limitSink(a, x);
      if (x.overage && prefs.overageBreaker) {
        l.driver?.interrupt(); // again if it still runs at the next reading
        if (l.over) return;
        l.over = { until: x.resetsAt };
        note(uid, "error", "Stopped: this turn had started to use paid usage beyond the plan.");
        notify("needs", uid, "Stopped before paid overage");
      }
    },
    turnEnd(r) {
      const ms = l.turnAt ? now() - l.turnAt : 0,
        a = rows.get(uid)?.account,
        // Ended by a limit, by the owner's reserve, or before paid usage: then it was not finished.
        cut = r.limit
          ? { until: r.resetsAt }
          : r.cancelled && l.held
            ? { until: reserveOf(a, l.info.model)[0]?.until }
            : r.cancelled
              ? l.over
              : undefined,
        // The owner's Stop counts, whatever else ended the turn in the same moment. And the company's seat reports a stop before
        // paid usage and then waits for the owner, also after the reset: its rule is "stop and report".
        alone = !l.stopped && !(cut && cut === l.over && !!a && account(a)?.group === "institutional");
      l.status = "idle";
      l.text = undefined;
      l.held = false;
      l.over = undefined;
      l.stopped = false;
      l.since = now();
      l.used = now();
      l.info.updated = now();
      if (r.limit) {
        l.limit = { resetsAt: r.resetsAt };
        l.text = "Usage limit reached";
        if (!r.error) r.error = "Usage limit reached";
      } else l.limit = undefined;
      const on = cut && alone ? plan.goOn(uid, cut.until) : null;
      if (on) note(uid, "info", `Goes on by itself after the reset, ${clock(on)}`);
      if (rows.get(uid) && account(rows.get(uid).account)?.provider !== "claude") {
        const said = lastSaid(l, 400),
          n = l.tr?.items.reduce((c, x) => c + (x.k === "user" ? 1 : 0), 0) || 0,
          tl = l.tr?.items.reduce((c, x) => c + (x.k === "tool" ? 1 : 0), 0) || 0;
        db.query(
          "UPDATE sessions SET preview=CASE WHEN ?='' THEN preview ELSE ? END,turns=max(turns,?),tools=max(tools,?),updated=?,ctxUsed=?,ctxMax=?,model=CASE WHEN ?='' THEN model ELSE ? END,effort=? WHERE uid=?",
        ).run(
          said,
          said,
          n,
          tl,
          now(),
          l.info.ctxUsed || 0,
          l.info.ctxMax || 0,
          l.info.model || "",
          l.info.model || "",
          l.info.effort || "",
          uid,
        );
        loadRow(uid);
      }
      if (!r.cancelled) {
        setConf(uid, { doneAt: now() });
        const tell = () =>
          (ms > 8000 || r.error) &&
          notify("done", uid, `${r.error ? clip(r.error, 140) : lastSaid(l) || "Finished"}${on ? `. Goes on by itself ${clock(on)}` : ""}`);
        if (!viewing(uid)) tell();
        else someoneThere().then((yes) => (yes ? markRead(uid) : tell()));
      }
      touch(uid);
      if (l.tr instanceof ClaudeTranscript || l.tr instanceof OpenCodeTranscript)
        setTimeout(() => {
          if (l.tr instanceof OpenCodeTranscript) l.tr.hold = false;
          transcript(uid).catch(() => {});
        }, 400);
      else if (l.tr instanceof AcpTranscript) l.tr.mark(now() + 5000);
      const kept = l.queue.length ? reserveOf(rows.get(uid)?.account, l.info.model) : [];
      if (kept.length) {
        // The messages wait as scheduled ones; pictures cannot, so a message with pictures stays where it is.
        for (const q of l.queue.filter((x) => !x.images?.length)) park(uid, q.text, kept[0].until);
        l.queue = l.queue.filter((x) => x.images?.length);
        touch(uid);
      } else if (l.queue.length && !r.error && !r.cancelled) {
        const q = l.queue.shift()!;
        touch(uid);
        deliver(uid, q).catch((e) => fail(uid, e));
        return;
      }
      for (const f of turnEnded) f(uid, r);
    },
    exit(reason) {
      const d = l.driver;
      l.driver = undefined;
      l.pending = [];
      shut(l);
      l.bg = 0;
      l.held = false;
      // A process that ends without ending its turn must not leave these marks to the next turn.
      l.over = undefined;
      l.stopped = false;
      if (d && reason) {
        l.status = "error";
        l.text = clip(reason.split("\n")[0], 160);
        note(uid, "error", "The agent process stopped", reason);
        if (l.turnAt) notify("done", uid, "Stopped unexpectedly");
      } else if (l.status !== "error") {
        l.status = "idle";
        if (!l.limit) l.text = undefined;
      }
      touch(uid);
    },
  };
}
/**
 * Baton itself asks the owner something for a session: whether its agent may use a connected account. The card looks like the agent's own
 * ones, on the Mac and on the phone. It goes when the agent stops waiting.
 */
export function askOwner(uid: string, p: Omit<Pending, "id" | "at">, signal: AbortSignal): Promise<Answer> {
  if (!rows.has(uid)) return Promise.reject(new Error("There is no such session, so nobody would see the question"));
  const l = L(uid);
  return new Promise((ok, no) => {
    if (signal.aborted) return no(signal.reason);
    const q = {
        p: { ...p, id: `bt-${rid(12)}`, at: now() },
        done: (a: Answer) => {
          off();
          ok(a);
        },
      },
      gone = () => {
        off();
        no(signal.reason);
      },
      off = () => {
        l.own = l.own.filter((x) => x !== q);
        l.used = now();
        signal.removeEventListener("abort", gone);
        touch(uid);
      };
    signal.addEventListener("abort", gone, { once: true });
    l.own = [...l.own, q];
    touch(uid);
    notify("needs", uid, `${p.tool}: ${p.title}`, q.p.id);
  });
}
export const asks = (uid: string) => !!live.get(uid)?.own.length;
/** Baton's own questions of a session are over: its turn was stopped, or its process has ended. */
const hush = (l: Live) => {
  for (const q of l.own.slice()) q.done({ choice: "cancel" });
};
/** Ends what the process of a session could still do with connected accounts. */
const shut = (l: Live) => {
  hush(l);
  passes.end(l.uid);
};
/** A yes for the whole session. It is kept with the session, not with its process. */
export const grant = (uid: string, key: string) => setConf(uid, { grants: [...new Set([...(conf(uid).grants || []), key])].slice(-200) });
export const ungrant = (uid: string) => setConf(uid, { grants: undefined });
const lastSaid = (l: Live, max = 160) => {
  const i = l.tr?.items || [];
  for (let n = i.length - 1; n >= 0; n--) if (i[n].k === "text") return oneLine((i[n] as any).text.replace(/[#*`_>]/g, ""), max);
  return "";
};
export function note(uid: string, level: "info" | "warn" | "error", text: string, body?: string) {
  const l = L(uid),
    it: Item = { k: "note", id: "b" + crypto.randomUUID().slice(0, 8), ts: now(), level, text, body };
  const c = l.tr?.upsert([it]) || [it];
  emit({ t: "items", uid, items: c });
}
function fail(uid: string, e: any) {
  const l = L(uid);
  l.status = "error";
  l.text = clip(String(e?.message || e), 160);
  note(uid, "error", l.text);
  touch(uid);
}
/** "seen": a window shows this session already, so the Mac says nothing more; the phone may still ring if nobody is there. */
export function notify(kind: "needs" | "done", uid: string, body: string, ask?: string) {
  const s = view(uid);
  if (!s) return;
  if (kind === "needs" ? !prefs.notify.needs : !prefs.notify.done) return;
  const seen = viewing(uid) || undefined;
  emit({ t: "notify", kind, uid, title: s.title, sub: account(s.account)?.label, body: prefs.privacy ? "" : clip(body, 180), seen, ask });
}
/** Detaches the running process. Nothing new starts for this session until it is really gone, so two never write at once. */
function retire(l: Live): Promise<void> {
  const d = l.driver;
  if (!d) return l.closing || Promise.resolve();
  l.gen++;
  l.driver = undefined;
  l.pending = [];
  l.bg = 0;
  shut(l);
  const p: Promise<void> = d
    .close()
    .catch((e) => log("close", e))
    .finally(() => {
      if (l.closing === p) l.closing = undefined;
    });
  return (l.closing = p);
}
/** The running agent of a session, started if needed. Callers at the same moment share one start. */
async function ensure(uid: string, confirm: string[] = []): Promise<Driver> {
  const l = L(uid);
  if (l.driver?.alive) return l.driver;
  return (l.ensuring ??= (async () => {
    await null;
    try {
      await l.closing;
      await l.starting;
      if (l.driver?.alive) return l.driver;
      const r = rows.get(uid),
        a = account(r.account)!,
        c = conf(uid),
        v = check({
          account: a.id,
          cwd: r.cwd,
          model: effective(a, c.model || r.model),
          confirm: r.origin === "import" ? confirm : [...confirm, `folder:${a.id}|${r.cwd}`],
        });
      if (!v.ok && !v.confirm) throw new Refused(v);
      // In another folder it would be another session, with other files around it.
      if (!existsSync(r.cwd)) throw new Error("The folder of this session no longer exists");
      const need = [...(v.confirm || []), ...trustAsk(real(r.cwd), confirm)];
      if (need.length) throw new Refused({ ok: false, confirm: need });
      const x = ext.get(uid);
      if (x && alive(x.pid)) throw new Error("This session is open in another window. Take it over or branch it first.");
      await transcript(uid);
      const cl = a.provider === "claude";
      await launch(uid, a, {
        cwd: r.cwd,
        resume: r.id,
        model: c.model || (cl ? r.model || undefined : undefined),
        effort: c.effort || (cl && /^(low|medium|high|xhigh|max)$/.test(r.effort) ? r.effort : undefined),
        access: c.access || (r.access ? accessOf(r.access) : "ask"),
        addDirs: c.addDirs,
        accountSwitch: c.accountSwitch,
        readOnly: c.readOnly,
      });
      return l.driver!;
    } finally {
      l.ensuring = undefined;
    }
  })());
}
/** The model that will really run, for the pay-per-token question. */
export const modelOf = (uid: string) => {
  const r = rows.get(uid),
    a = r && account(r.account);
  return a ? effective(a, live.get(uid)?.info.model || conf(uid).model || r.model) : undefined;
};
const effective = (a: Account, model?: string) => model || (a.metered?.length ? capsOf(a.id)?.defaultModel : undefined);
async function launch(
  uid: string,
  a: Account,
  o: {
    cwd: string;
    resume?: string;
    newId?: string;
    fork?: boolean;
    model?: string;
    effort?: string;
    access?: Access;
    addDirs?: string[];
    accountSwitch?: boolean;
    title?: string;
    readOnly?: boolean;
  },
) {
  const l = L(uid);
  l.status = "starting";
  l.text = "Starting";
  l.since = now();
  touch(uid);
  if (l.tr instanceof OpenCodeTranscript) l.tr.hold = true;
  const access = o.access || "ask",
    opts = { ...o, account: a, access, pass: o.readOnly ? undefined : passes.issue(a.id, uid), transcript: l.tr!, sink: sink(uid) };
  const d: Driver =
    a.provider === "claude"
      ? new ClaudeDriver(opts)
      : a.provider === "codex"
        ? new CodexDriver(opts)
        : a.provider === "pi"
          ? new PiDriver(opts)
          : new AcpDriver(opts);
  l.starting = (async () => {
    try {
      await d.start();
      l.driver = d;
      if (l.status === "starting") {
        l.status = "idle";
        l.text = undefined;
      }
      l.info.access = access;
      if (o.effort) l.info.effort = o.effort;
    } catch (e) {
      l.gen++;
      shut(l);
      d.close().catch(() => {});
      l.status = "error";
      l.text = clip(String((e as Error).message), 160);
      throw e;
    } finally {
      l.starting = undefined;
      touch(uid);
    }
  })();
  await l.starting;
}
/** Level of a session that ran elsewhere. Full access is never inherited: it has to be given here. */
function accessOf(m: string): Access {
  return m === "plan" ? "plan" : m === "acceptEdits" || m === "edits" ? "edits" : m === "auto" ? "auto" : "ask";
}
async function deliver(uid: string, q: Queued, confirm?: string[]) {
  const l = L(uid);
  l.delivering++;
  try {
    await hand(uid, l, q, confirm);
  } finally {
    l.delivering--;
  }
}
async function hand(uid: string, l: Live, q: Queued, confirm?: string[]) {
  const stops = l.stops,
    d = await ensure(uid, confirm);
  l.used = now();
  if (l.stops !== stops) {
    if (l.status !== "working" && l.status !== "waiting") {
      l.status = "idle";
      l.text = undefined;
    }
    note(uid, "warn", "Stopped before the message was sent", q.text);
    touch(uid);
    return;
  }
  l.limit = undefined;
  if (l.status !== "waiting") {
    l.status = "working";
    l.text = "Sending";
    l.since = now();
    l.turnAt = now();
  }
  const imgs: Img[] | undefined = q.images?.map((i) => ({
    mime: i.mime,
    name: i.name,
    path: i.path?.startsWith("/file?path=") ? i.path : i.path ? "/file?path=" + encodeURIComponent(i.path) : undefined,
  }));
  const c = l.tr!.upsert([{ k: "user", id: q.id, ts: now(), text: q.text, images: imgs?.length ? imgs : undefined }]);
  l.info.updated = now();
  emit({ t: "items", uid, items: c });
  touch(uid);
  await d.send(q.text, q.images, q.id);
}
/** steer: delivered to the running turn when the agent supports it. queue: sent when the current turn is over. */
export async function send(uid: string, text: string, images?: Img[], mode: "steer" | "queue" = "steer", confirm?: string[]) {
  const r = rows.get(uid);
  if (!r) throw new Error("This session no longer exists");
  const l = L(uid),
    a = account(r.account)!,
    q: Queued = { id: crypto.randomUUID(), text, images },
    ask = askReserve(a.id, l.info.model || conf(uid).model || r.model, confirm);
  if (ask.length) throw new Refused({ ok: false, confirm: ask });
  plan.drop(uid);
  if (meta.get(uid)?.archived) setMeta(uid, { archived: 0 });
  setConf(uid, { baton: true });
  markRead(uid);
  if (r.origin === "" || !r.origin) loadRow(uid);
  const busy =
    l.delivering > 0 || ((l.driver || l.ensuring) && (l.status === "working" || l.status === "waiting" || l.status === "starting"));
  if (busy && (mode === "queue" || a.provider === "acp")) {
    l.queue.push(q);
    touch(uid);
    return { queued: true };
  }
  try {
    await deliver(uid, q, confirm);
  } catch (e) {
    if (!(e instanceof Refused)) fail(uid, e);
    throw e;
  }
  return { queued: false };
}
export function unqueue(uid: string, id: string) {
  const l = L(uid),
    q = l.queue.find((x) => x.id === id);
  l.queue = l.queue.filter((x) => x.id !== id);
  touch(uid);
  return q;
}
/** Stop works in every phase: a message still waiting for its agent to start is not sent. */
export async function interrupt(uid: string) {
  const l = L(uid);
  l.queue = [];
  l.stops++;
  if (l.status === "working" || l.status === "waiting") l.stopped = true;
  plan.drop(uid);
  hush(l);
  await l.driver?.interrupt();
  touch(uid);
}
export async function answer(uid: string, id: string, a: Answer, confirm?: string[]) {
  const l = L(uid),
    own = l.own.find((x) => x.p.id === id);
  if (!l.driver && !own) throw new Error("The agent is no longer running");
  if (a.choice !== "deny") {
    // Going on uses quota. Asked here, because otherwise the approved step would be stopped in the middle.
    const ask = askReserve(rows.get(uid).account, l.info.model, confirm);
    if (ask.length) throw new Refused({ ok: false, confirm: ask });
  }
  own ? own.done(a) : await l.driver!.answer(id, a);
  touch(uid);
}
export async function configure(uid: string, c: { model?: string; effort?: string; access?: Access; confirm?: string[] }) {
  const r = rows.get(uid),
    l = L(uid);
  if (c.model) {
    const v = check({ account: r.account, cwd: r.cwd, model: c.model, confirm: r.origin === "import" ? c.confirm : [...(c.confirm || []), `folder:${r.account}|${r.cwd}`] });
    if (!v.ok) throw new Refused(v);
  }
  const { confirm, ...k } = c;
  setConf(uid, k);
  Object.assign(l.info, k);
  touch(uid);
  if (l.driver?.alive && !(await l.driver.configure(k))) {
    if (l.status === "working" || l.status === "waiting") note(uid, "info", "The new setting applies after this turn.");
    const d = l.driver;
    if (l.status === "idle") await retire(l);
    else {
      const off = (u: string) => {
        if (u !== uid) return;
        turnEnded.delete(off);
        if (l.driver === d) retire(l);
      };
      turnEnded.add(off);
    }
    touch(uid);
  }
}
/** Ends the process; the conversation stays and resumes with the next message. */
export async function release(uid: string) {
  const l = live.get(uid);
  if (!l?.driver) return;
  const p = retire(l);
  l.status = "idle";
  l.text = undefined;
  touch(uid);
  await p;
}
/** Headless agents skip their own trust dialog, so Baton asks once per folder. Earlier work by the owner in the folder counts as trust. */
function trusted(cwd: string) {
  if (within(cwd, join(DATA, "worktrees"))) return true;
  for (let d = cwd; d.length > 1 && d !== HOME; d = dirname(d)) {
    if (prefs.policyOk["trust:" + d]) return true;
    for (const r of rows.values()) if (r.origin !== "import" && !AUTOMATED.has(r.origin) && (r.cwd === d || real(r.cwd) === d)) return true;
  }
  return false;
}
/** Folders in which only automations have worked are not trusted yet. A yes is remembered. */
function trustAsk(cwd: string, confirm: string[] = []): NonNullable<Verdict["confirm"]> {
  const key = `trust:${cwd}`;
  if (trusted(cwd)) return [];
  if (confirm.includes(key)) {
    setPrefs({ policyOk: { ...prefs.policyOk, [key]: true } });
    return [];
  }
  return [
    {
      key,
      title: `Do you trust the files in ${tilde(cwd)}?`,
      text: "No agent has worked here before. Agents read this folder's instructions and settings, and those can run commands without asking.",
    },
  ];
}
const reals = new Map<string, string>();
const real = (p: string) => {
  let x = reals.get(p);
  if (x === undefined) {
    try {
      x = realpathSync(p);
    } catch {
      x = p;
    }
    reals.set(p, x);
  }
  return x;
};
let launching = 0;
/** Work in progress in any phase. The core must not end while this is above zero. */ export const active = () =>
  working().length + launching + timed().length;
export async function start(
  spec: StartSpec,
  extra: { resume?: string; fork?: boolean; accountSwitch?: boolean; implied?: boolean } = {},
): Promise<string> {
  launching++;
  try {
    return await begin1(spec, extra);
  } finally {
    launching--;
  }
}
/** What the owner has to be asked before this may start. Throws when it is refused outright. */
export function questions(spec: Pick<StartSpec, "account" | "cwd" | "model" | "confirm" | "prompt">): NonNullable<Verdict["confirm"]> {
  const a = account(spec.account);
  if (!a) throw new Error("Unknown account");
  if (!existsSync(expand(spec.cwd))) throw new Error(`Folder not found: ${tilde(expand(spec.cwd))}`);
  const cwd = realpathSync(expand(spec.cwd)),
    m = spec.model || prefs.defaults[a.id]?.model,
    v = check({ ...spec, cwd, model: effective(a, m) });
  if (!v.ok && !v.confirm) throw new Refused(v);
  return [
    ...(v.confirm || []),
    ...(spec.prompt.trim() ? askReserve(a.id, m, spec.confirm) : []), // without a message nothing is used
    ...(trusted(cwd) || spec.confirm?.includes(`trust:${cwd}`) ? [] : trustAsk(cwd)),
  ];
}
async function begin1(
  spec: StartSpec,
  extra: { resume?: string; fork?: boolean; accountSwitch?: boolean; implied?: boolean },
): Promise<string> {
  const need = questions(spec),
    a = account(spec.account)!;
  let cwd = realpathSync(expand(spec.cwd));
  if (need.length) throw new Refused({ ok: false, confirm: need });
  if (!extra.implied)
    for (const k of spec.confirm || [])
      if (/^(folder|trust):/.test(k)) setPrefs({ policyOk: { ...prefs.policyOk, [k.replace(/^folder:/, "")]: true } });
  if (spec.worktree) cwd = await worktree(cwd, spec.title || spec.prompt);
  const d = prefs.defaults[a.id] || {},
    model = spec.model || d.model,
    effort = spec.effort || d.effort,
    access = spec.access || d.access || "ask",
    title = spec.title || oneLine(spec.prompt, 90) || "New session";
  const c: Conf = {
    baton: true,
    model,
    effort,
    access,
    addDirs: spec.addDirs,
    title: spec.title,
    accountSwitch: extra.accountSwitch,
    readOnly: spec.readOnly,
  };
  let uid: string;
  if (a.provider === "claude") {
    const id = crypto.randomUUID();
    uid = `${a.id}:${id}`;
    putRow(uid, a, id, { cwd, title, first: spec.prompt, model });
    setConf(uid, c);
    L(uid).tr = new ClaudeTranscript("");
    try {
      await launch(uid, a, {
        cwd,
        newId: id,
        resume: extra.resume,
        fork: extra.fork,
        model,
        effort,
        access,
        addDirs: spec.addDirs,
        accountSwitch: extra.accountSwitch,
        title: spec.title,
        readOnly: spec.readOnly,
      });
    } catch (e) {
      drop(uid);
      throw e;
    }
  } else {
    // the agent chooses the id
    const tmp = `${a.id}:new-${crypto.randomUUID()}`;
    putRow(tmp, a, "", { cwd, title, first: spec.prompt, model });
    const l = L(tmp);
    l.tr = new Transcript();
    let native = "";
    const s = sink(tmp),
      info = s.info;
    s.info = (p) => {
      if (p.nativeId) native = p.nativeId;
      info(p);
    };
    const pass = spec.readOnly ? undefined : passes.issue(a.id, tmp);
    const opts = {
      account: a,
      pass,
      cwd,
      model,
      effort,
      access,
      readOnly: spec.readOnly,
      resume: extra.resume,
      fork: extra.fork,
      addDirs: spec.addDirs,
      title: spec.title,
      transcript: l.tr,
      sink: new Proxy(s, { get: (_t, k) => (cur as any)[k] }),
    };
    let cur: Sink = s;
    const drv: Driver =
      a.provider === "codex"
        ? new CodexDriver(opts)
        : a.provider === "pi"
          ? new PiDriver(opts)
          : new AcpDriver(opts);
    try {
      await drv.start();
    } catch (e) {
      drop(tmp);
      passes.end(tmp);
      drv.close().catch(() => {});
      throw e;
    }
    uid = `${a.id}:${native}`;
    if (pass) pass.uid = uid;
    const li = l.info;
    drop(tmp);
    putRow(uid, a, native, { cwd, title, first: spec.prompt, model });
    setConf(uid, c);
    const n = L(uid);
    n.driver = drv;
    n.info = li;
    // Same transcript object, typed for this provider, so later syncs reconcile with stored history.
    n.tr = makeTranscript(uid);
    n.tr.upsert(l.tr.items);
    if (n.tr instanceof OpenCodeTranscript) n.tr.hold = true;
    if (n.tr instanceof AcpTranscript) n.tr.mark(now());
    (opts as any).transcript = n.tr;
    cur = sink(uid);
  }
  if (spec.prompt.trim() || spec.images?.length)
    deliver(uid, { id: crypto.randomUUID(), text: spec.prompt, images: spec.images }).catch((e) => fail(uid, e));
  touch(uid);
  return uid;
}
function drop(uid: string) {
  db.query("DELETE FROM sessions WHERE uid=?").run(uid);
  db.query("DELETE FROM meta WHERE uid=?").run(uid);
  rows.delete(uid);
  meta.delete(uid);
  live.delete(uid);
  emit({ t: "gone", uid });
}
/** Continue in a copy; the original stays untouched. */
export async function branch(uid: string, prompt = "", over: Partial<StartSpec> = {}, confirm: string[] = []): Promise<string> {
  const r = rows.get(uid),
    c = conf(uid);
  if (!r) throw new Error("This session no longer exists");
  const s = view(uid)!,
    m = c.model || r.model || undefined;
  const n = await start(
    {
      account: r.account,
      cwd: r.cwd,
      prompt,
      model: m,
      effort: c.effort,
      access: c.access,
      title: `${s.title} (branch)`,
      readOnly: c.readOnly,
      addDirs: c.addDirs,
      // Imported history carries no owner decisions. Phones pass a shorter list in over.
      confirm: r.origin === "import" ? confirm : [`folder:${r.account}|${r.cwd}`, `trust:${real(r.cwd)}`, `metered:${m}`, ...confirm],
      ...over,
    },
    { resume: r.id, fork: true, implied: true },
  );
  setMeta(n, { title: `${s.title} (branch)` });
  return n;
}
/** Stops the process that holds an external session (a Claude Code terminal), then continues here. */
export async function takeover(uid: string) {
  const x = ext.get(uid);
  if (!x) return;
  if (x.status === "working") throw new Error("The agent is still working in its terminal. Wait for the turn to end, or stop it there.");
  if (!alive(x.pid)) {
    ext.delete(uid);
    touch(uid);
    return;
  }
  process.kill(x.pid, "SIGTERM");
  for (let i = 0; i < 40 && alive(x.pid); i++) await sleep(150);
  if (alive(x.pid)) throw new Error("The terminal session did not close. Exit it there, then try again.");
  ext.delete(uid);
  setConf(uid, { baton: true });
  touch(uid);
}
export async function worktree(cwd: string, label: string): Promise<string> {
  const top = (await run(["git", "-C", cwd, "rev-parse", "--show-toplevel"])).out.trim();
  if (!top) throw new Error("A separate worktree needs a Git repository");
  const slug =
      oneLine(label, 32)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "task",
    id = `${slug}-${crypto.randomUUID().slice(0, 4)}`,
    dir = join(ensureDir(join(DATA, "worktrees")), `${top.split(sep).pop()}-${id}`);
  const r = await run(["git", "-C", top, "worktree", "add", "-b", `baton/${id}`, dir], { timeout: 60000 });
  if (r.code) throw new Error("Could not create a worktree: " + clip(r.err.trim(), 300));
  const sub = cwd.slice(top.length).replace(/^\//, "");
  return sub && existsSync(join(dir, sub)) ? join(dir, sub) : dir;
}
export async function contextDetail(uid: string) {
  const d = live.get(uid)?.driver;
  return d?.context ? d.context() : null;
}

// ---------------------------------------------------------------- capabilities per account
const caps = new Map<string, AccountCaps>();
export const capsOf = (id: string) => caps.get(id) || kv.get<AccountCaps>("caps:" + id);
function saveCaps(id: string, c: AccountCaps) {
  if (!c.models?.length) return;
  caps.set(id, c);
  kv.set("caps:" + id, c);
  emit({ t: "caps", account: id, caps: c });
}
const probing = new Map<string, Promise<AccountCaps>>();
export function refreshCaps(id: string, maxAge = 12 * 3600_000): Promise<AccountCaps> {
  const have = capsOf(id);
  if (have && now() - have.at < maxAge) return Promise.resolve(have);
  const a = account(id)!;
  let p = probing.get(id);
  if (!p) {
    p = (async () => {
      await null;
      try {
        const c =
          a.provider === "claude"
            ? await probeClaude(a)
            : a.provider === "codex"
              ? await codexClient(a).caps()
              : a.provider === "pi"
                ? await probePi(a)
                : await probeAcp(a, ensureDir(join(DATA, "probe")));
        if (c.models.length) saveCaps(id, c);
        return c;
      } catch (e: any) {
        return { models: [], commands: [], access: [], at: now(), error: clip(String(e.message || e), 300) };
      } finally {
        probing.delete(id);
      }
    })();
    probing.set(id, p);
  }
  return p;
}

// ---------------------------------------------------------------- discovery
const claudes = () => accounts.filter((a) => a.provider === "claude" && a.installed && a.enabled);
export async function scanClaude(): Promise<number> {
  let n = 0;
  for (const a of claudes()) {
    const files = listFiles(a);
    for (const f of stale(files)) {
      try {
        const u = await indexFile(f);
        if (!u) continue;
        loadRow(u);
        touch(u);
        n++;
      } catch (e) {
        log("not indexed", (e as Error).message); // gone meanwhile, or unreadable: the next scan tries again
      }
    }
    for (const g of pruneMissing(files, [a.id])) {
      rows.delete(g);
      emit({ t: "gone", uid: g });
    }
  }
  return n;
}
const timers = new Map<string, Timer>();
function fileChanged(a: Account, root: string, name: string) {
  if (!name.endsWith(".jsonl") || !indexed) return; // before that, the scan at the end of the start picks it up
  const path = join(root, name),
    parts = name.split(sep),
    sub = parts.includes("subagents"),
    id = sub ? parts[1] : parts[1]?.slice(0, -6);
  if (!id) return;
  const uid = `${a.id}:${id}`;
  const l = live.get(uid);
  if (!sub && l?.tr && (l.watchers || l.driver)) {
    if (l.tr instanceof ClaudeTranscript && !l.tr.path) l.tr.path = path;
    clearTimeout(timers.get("t" + uid));
    timers.set(
      "t" + uid,
      setTimeout(() => transcript(uid).catch(() => {}), 40),
    );
  }
  if (timers.has(path)) return;
  timers.set(
    path,
    setTimeout(async () => {
      timers.delete(path);
      try {
        const s = statSync(path);
        await indexFile({ path, account: a, uid, sub, size: s.size, mtime: Math.round(s.mtimeMs) });
        loadRow(uid);
        touch(uid);
      } catch {}
    }, 900),
  );
}
/** Claude Code publishes one file per running session with its state. */
export async function readRegistry() {
  const seen = new Set<string>();
  for (const a of claudes()) {
    const dir = join(profileDir(a), "sessions");
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f));
    } catch {}
    for (const f of names) {
      const j = readJson(join(dir, f));
      if (!j?.sessionId || !alive(j.pid)) continue;
      const uid = `${a.id}:${j.sessionId}`;
      const own = live.get(uid)?.driver?.pid;
      if (own === j.pid || [...live.values()].some((l) => l.driver?.pid === j.pid)) continue;
      seen.add(uid);
      const st: Status = j.status === "busy" || j.status === "shell" ? "working" : j.status === "waiting" ? "waiting" : "idle",
        old = ext.get(uid),
        n: Ext = {
          pid: j.pid,
          status: st,
          text: st === "waiting" ? `Waiting: ${j.waitingFor || "needs you"}` : j.status === "shell" ? "Background command" : undefined,
          name: j.name,
          since: j.statusUpdatedAt || j.updatedAt || now(),
          prompted: j.promptedAt || 0,
          kind: j.kind,
          tty: old?.tty,
        };
      if (!rows.has(uid)) {
        const p = findClaude(a, j.sessionId);
        if (p) {
          const s = statSync(p);
          await indexFile({ path: p, account: a, uid, sub: false, size: s.size, mtime: Math.round(s.mtimeMs) });
          loadRow(uid);
        }
      }
      ext.set(uid, n);
      if (!rows.has(uid)) continue;
      if (!old || old.status !== n.status || old.text !== n.text || old.name !== n.name) {
        touch(uid);
        if (old && n.status === "waiting" && prefs.notify.external) notify("needs", uid, `${n.text} (in Terminal)`);
        if (old?.status === "working" && n.status === "idle" && now() - old.since > 60_000) {
          setConf(uid, { doneAt: now() });
          if (prefs.notify.external)
            notify("done", uid, rows.get(uid)?.preview ? oneLine(rows.get(uid).preview, 140) : "Finished in Terminal");
          for (const f2 of turnEnded) f2(uid, {});
        }
        if (n.status === "working" && conf(uid).doneAt) markRead(uid);
      }
    }
  }
  for (const u of [...ext.keys()])
    if (!seen.has(u)) {
      ext.delete(u);
      touch(u);
    }
}
export async function ttyOf(uid: string) {
  const x = ext.get(uid);
  if (!x) return null;
  if (!x.tty) x.tty = (await run(["/bin/ps", "-o", "tty=", "-p", String(x.pid)])).out.trim();
  return x.tty && x.tty !== "??" ? "/dev/" + x.tty : null;
}

function upsertForeign(
  a: Account,
  x: {
    id: string;
    cwd: string;
    title: string;
    created: number;
    updated: number;
    model?: string;
    effort?: string;
    first?: string;
    preview?: string;
    path?: string;
    turns?: number;
    tools?: number;
    t?: number[];
    cost?: number | null;
    origin?: string;
    branch?: string;
  },
  st?: Status,
): boolean {
  const uid = `${a.id}:${x.id}`,
    o = rows.get(uid),
    sig = `${x.updated}|${x.title}|${x.model}`;
  if (o) o.liveStatus = st;
  if (o?.sig === sig) return false;
  db.query(
    `INSERT INTO sessions(uid,account,id,cwd,title,titleRank,preview,firstPrompt,model,effort,created,updated,turns,tools,tokIn,tokOut,tokCacheR,tokCacheW,cost,origin,path,branch,sig) VALUES(?,?,?,?,?,2,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(uid) DO UPDATE SET cwd=excluded.cwd,title=excluded.title,titleRank=2,preview=CASE WHEN excluded.preview='' THEN preview ELSE excluded.preview END,firstPrompt=CASE WHEN excluded.firstPrompt='' THEN firstPrompt ELSE excluded.firstPrompt END,model=CASE WHEN excluded.model='' THEN model ELSE excluded.model END,effort=excluded.effort,updated=excluded.updated,turns=max(turns,excluded.turns),tools=max(tools,excluded.tools),tokIn=excluded.tokIn,tokOut=excluded.tokOut,tokCacheR=excluded.tokCacheR,tokCacheW=excluded.tokCacheW,cost=excluded.cost,path=excluded.path,sig=excluded.sig`,
  ).run(
    uid,
    a.id,
    x.id,
    x.cwd,
    x.title || oneLine(x.first || "", 90) || "Untitled",
    x.preview || "",
    x.first || "",
    x.model || "",
    x.effort || "",
    x.created,
    x.updated,
    x.turns || 0,
    x.tools || 0,
    x.t?.[0] || 0,
    x.t?.[1] || 0,
    x.t?.[2] || 0,
    x.t?.[3] || 0,
    x.cost ?? null,
    x.origin || "",
    x.path || "",
    x.branch || "",
    sig,
  );
  loadRow(uid);
  if (st) rows.get(uid).liveStatus = st;
  touch(uid);
  return true;
}
/** Sessions deleted in their own tool leave the list too. Only for complete lists, and never a session in use. */
function forget(a: Account, ids: Set<string>) {
  if (!ids.size) return;
  for (const [uid, r] of rows) {
    if (r.account !== a.id || !r.id || ids.has(r.id)) continue;
    const l = live.get(uid);
    if (l && (l.driver || l.ensuring || l.delivering || l.watchers)) continue;
    if (now() - r.updated < 120_000) continue;
    fts.clear(uid);
    db.query("DELETE FROM usage WHERE uid=?").run(uid);
    db.query("DELETE FROM sessions WHERE uid=?").run(uid);
    rows.delete(uid);
    live.delete(uid);
    emit({ t: "gone", uid });
  }
}
let ocSince = 0,
  ocAt = 0,
  ocUsedAt = 0;
const piRun = shared<void>();
export const scanPi = () =>
  piRun(async () => {
    const a = accounts.find((x) => x.provider === "pi" && x.enabled);
    if (!a) return;
    let changed = false;
    let metas: Awaited<ReturnType<typeof scanPiMetas>> = null;
    try {
      metas = await scanPiMetas();
    } catch (e) {
      log("pi scan", e as Error);
    }
    if (!metas) return;
    const seenIds = new Set<string>();
    for (const m of metas) {
      const uid = `${a.id}:${m.id}`;
      seenIds.add(uid);
      const ch = upsertForeign(a, {
        id: m.id,
        cwd: m.cwd,
        title: m.title,
        preview: m.preview,
        first: m.firstPrompt,
        created: m.created,
        updated: m.updated,
        model: m.model,
        effort: m.effort,
        turns: m.turns,
        tools: m.tools,
        t: [m.tokIn, m.tokOut, m.tokCacheR, m.tokCacheW],
        cost: m.cost,
        origin: "import", // imported JSONL rows must not implicitly grant folder trust
        path: m.path,
      });
      if (ch) {
        changed = true;
        db.transaction(() => {
          fts.clear(uid);
          for (let i = 0; i < m.texts.length; i++) fts.add(uid, `pi_${i}`, i === 0 ? "user" : "assistant", m.updated, m.texts[i]!);
        })();
      }
    }
    // Reconcile deleted Pi sessions (preserving live sessions) after a complete scan.
    const existing = db.query("SELECT uid FROM sessions WHERE account=? AND origin='import'").all(a.id) as { uid: string }[];
    for (const row of existing) {
      if (!seenIds.has(row.uid) && !live.get(row.uid)?.driver) {
        db.transaction(() => {
          fts.clear(row.uid);
          db.query("DELETE FROM sessions WHERE uid=?").run(row.uid);
        })();
        rows.delete(row.uid);
        changed = true;
      }
    }
    if (changed) emit({ t: "sessions" });
  });
const ocRun = shared<void>();
/** Yields between sessions so the window never waits for it. */
export const scanOpenCode = (full = false) =>
  ocRun(async () => {
    const a = accounts.find((x) => x.history === "opencode-db" && x.enabled);
    if (!a) return;
    const s = ocStamp();
    if (!s || (s === ocAt && !full)) return;
    ocAt = s;
    let t0 = now();
    const breathe = async () => {
      if (now() - t0 > 25) {
        await sleep(1);
        t0 = now();
      }
    };
    if (!ocSince) ocSince = (db.query("SELECT max(updated) m FROM sessions WHERE account=?").get(a.id) as any)?.m || 0;
    let top = ocSince;
    for (const x of ocSessions(ocSince - 200_000)) {
      const m = x.model ? JSON.parse(x.model) : null,
        uid = `${a.id}:${x.id}`,
        busy = x.busy && (!x.idle || x.busy > x.idle) && now() - x.updated < 180_000,
        was = rows.get(uid)?.liveStatus;
      const ch = upsertForeign(
        a,
        {
          id: x.id,
          cwd: x.cwd,
          title: x.title,
          created: x.created,
          updated: x.updated,
          model: m ? `${m.providerID}/${m.id}` : "",
          effort: m?.variant,
          turns: x.turns,
          tools: x.tools,
          t: [x.tin, x.tout, x.tcr, x.tcw],
          cost: x.cost,
          origin: "",
        },
        busy ? "working" : undefined,
      );
      if (!!was !== !!busy) touch(uid);
      if (ch) {
        const t = ocTexts(x.id);
        db.transaction(() => {
          fts.clear(uid);
          for (const y of t) fts.add(uid, y.id, y.role, y.ts, y.text);
        })();
        const last = t.filter((y) => y.role === "assistant").at(-1);
        if (last) {
          db.query("UPDATE sessions SET preview=?,firstPrompt=? WHERE uid=?").run(
            clip(last.text, 400),
            clip(t.find((y) => y.role === "user")?.text || "", 1200),
            uid,
          );
          loadRow(uid);
        }
        if (live.get(uid)?.watchers) transcript(uid).catch(() => {});
      }
      top = Math.max(top, x.updated);
      await breathe();
    }
    ocSince = top;
    if (full || now() - ocUsedAt > 600_000) {
      const last = (db.query("SELECT max(day) d FROM usage WHERE src LIKE 'oc:%'").get() as any)?.d;
      const from = new Date(last ? last + "T00:00:00" : ocFirst());
      from.setHours(0, 0, 0, 0); // whole local days: a day is replaced as one piece, so it must never be split between two queries
      ocUsedAt = now();
      forget(a, new Set(ocIds()));
      const q = db.query(
        "INSERT INTO usage VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(src,day,model) DO UPDATE SET tin=excluded.tin,tout=excluded.tout,tcr=excluded.tcr,tcw=excluded.tcw,cost=excluded.cost,msgs=excluded.msgs",
      );
      while (ocFirst() && from.getTime() < now()) {
        const start = from.getTime();
        from.setDate(from.getDate() + 1); // also right on the days when the clock changes
        const u = ocUsage(start, from.getTime());
        db.transaction(() => {
          for (const r of u)
            if (r.model)
              q.run(
                "oc:" + r.uid,
                `${a.id}:${r.uid}`,
                r.day,
                r.model,
                r.tin || 0,
                r.tout || 0,
                r.tcr || 0,
                r.tcw || 0,
                r.cost ?? null,
                r.msgs,
              );
        })();
        await breathe();
      }
    }
  });
const listed = new Map<string, number>();
const mtime = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};
/** Codex and Antigravity are asked through their own servers, and only when their stores changed. */
export async function scanServers(force = false) {
  for (const a of accounts) {
    if (!a.installed || !a.enabled) continue;
    try {
      if (a.provider === "codex") {
        const st = Math.max(
          mtime(expand("~/.codex/state_5.sqlite")),
          mtime(expand("~/.codex/state_5.sqlite-wal")),
          mtime(expand("~/.codex/session_index.jsonl")),
        );
        if (!force && listed.get(a.id) === st) continue;
        const c = codexClient(a);
        const all = await c.list();
        forget(a, new Set(all.map((t) => t.id)));
        for (const t of all) {
          const at = (t.recencyAt || t.updatedAt) * 1000,
            act = t.path && now() - mtime(t.path) < 15_000;
          const src = typeof t.source === "string" ? t.source : "";
          if (
            upsertForeign(
              a,
              {
                id: t.id,
                cwd: t.cwd,
                title: t.name || oneLine(t.preview || "", 90),
                first: t.preview,
                created: t.createdAt * 1000,
                updated: Math.max(at, t.updatedAt * 1000),
                model: t.model || "",
                effort: t.reasoningEffort || "",
                path: t.path || "",
                origin: src === "exec" ? "exec" : src === "cli" ? "cli" : "",
                branch: t.gitInfo?.branch,
              },
              act ? "working" : undefined,
            )
          )
            texts.push({ a, id: t.id });
        }
        listed.set(a.id, st);
      } else if (a.history === "acp") {
        const dir = a.bin === "agy" ? expand("~/.gemini/antigravity-cli/conversations") : "",
          st = dir ? mtime(dir) : 1;
        if (!force && listed.get(a.id) === st) continue;
        const all = await acpClient(a).list();
        if (all.length < 1500) forget(a, new Set(all.map((s) => s.sessionId)));
        for (const s of all) {
          const u = Date.parse(s.updatedAt) || now();
          upsertForeign(a, {
            id: s.sessionId,
            cwd: s.cwd || HOME,
            title: s.title,
            created: rows.get(`${a.id}:${s.sessionId}`)?.created || u,
            updated: u,
          });
        }
        listed.set(a.id, st);
      }
    } catch (e) {
      log("scan", a.id, (e as Error).message);
    }
  }
  await drainTexts();
}
const texts: { a: Account; id: string }[] = [];
let draining = false;
async function drainTexts() {
  // Codex search text, one thread at a time
  if (draining) return;
  draining = true;
  try {
    while (texts.length) {
      const { a, id } = texts.shift()!,
        uid = `${a.id}:${id}`;
      let last = "",
        n = 0,
        tl = 0;
      fts.clear(uid);
      await codexClient(a).turns(id, (turns) =>
        db.transaction(() => {
          for (const t of turns)
            for (const i of t.items) {
              const at = (t.startedAt || 0) * 1000;
              if (i.type === "userMessage") {
                n++;
                fts.add(uid, i.clientId || i.id, "user", at, i.content.map((c: any) => c.text || "").join(" "));
              } else if (i.type === "agentMessage") {
                last = i.text || last;
                fts.add(uid, i.id, "assistant", at, i.text || "");
              } else if (/commandExecution|fileChange|mcpToolCall/.test(i.type)) tl++;
            }
        })(),
      );
      db.query("UPDATE sessions SET preview=?,turns=?,tools=? WHERE uid=?").run(clip(last, 400), n, tl, uid);
      loadRow(uid);
      touch(uid);
      await sleep(30);
    }
  } catch (e) {
    log("codex texts", (e as Error).message);
  } finally {
    draining = false;
  }
}

// ---------------------------------------------------------------- housekeeping
let caf: { kill(): void } | null = null;
export const working = () =>
  [...live.values()].filter(
    (l) => l.delivering > 0 || !!l.starting || !!l.ensuring || (l.driver && (l.status === "working" || l.status === "waiting" || l.bg > 0)),
  );
/** Agents that wait for a timer of their own. The timer lives in their process, so that must neither sleep nor end. */
export const timed = () => [...live.values()].filter((l) => l.driver && hasTimer(l.uid));
const hasTimer = (uid: string) => {
  const t = rows.get(uid)?.timers;
  return !!t && due(JSON.parse(t), now()).length > 0;
};
export function tick() {
  const t = now(),
    idle = prefs.hibernateMin * 60_000;
  for (const l of live.values()) {
    if (
      l.driver &&
      l.status === "idle" &&
      !l.pending.length &&
      l.bg === 0 &&
      idle &&
      t - l.used > idle &&
      !hasTimer(l.uid) &&
      !(viewing(l.uid) && t - l.used < idle * 2)
    )
      release(l.uid).catch(() => {});
    if (l.tr && !l.driver && !l.ensuring && !l.delivering && !l.watchers && t - l.used > (l.tr.items.length > 800 ? 25_000 : 180_000)) {
      const big = l.tr.items.length > 800;
      l.tr = undefined;
      if (big) setTimeout(() => Bun.gc(true), 50);
    }
  }
  for (const c of codexClients()) if (c.alive && !c.active && c.idleFor > 120_000 && !texts.length) c.close();
  for (const c of acpClients()) if (c.alive && !c.active && c.idleFor > 120_000) c.close();
  const busy = prefs.keepAwake && working().length > 0;
  if (busy && !caf) caf = inhibitSleep();
  else if (!busy && caf) {
    caf.kill();
    caf = null;
  }
}
export let indexed = false;
const selfCmd = (arg: string) =>
  /\bbun(\.exe)?$/.test(process.execPath) ? [process.execPath, "run", join(import.meta.dir, "main.ts"), arg] : [process.execPath, arg];
/** Runs in the child: everything heavy once, then exit. */
export async function indexOnce() {
  loadAll();
  await scanClaude();
  await scanOpenCode(true);
  await scanPi();
  await scanServers(true);
  await shutdown();
}
const step = async (name: string, f: () => Promise<unknown>) => {
  try {
    await f();
  } catch (e) {
    log("start:", name, e as Error);
  }
};
export async function begin() {
  loadAll();
  // Codex tells its limits while it works. The reserve depends on hearing them.
  for (const a of accounts) if (a.provider === "codex") codexClient(a).onLimits = (l) => limitSink(a.id, l);
  for (const [uid, q] of Object.entries(kv.get<Record<string, Queued[]>>("unsent") || {})) if (rows.has(uid)) L(uid).queue = q;
  kv.set("unsent", {});
  // Housekeeping first: it must run even if reading the history fails.
  setInterval(() => readRegistry().catch((e) => log("registry", e)), 4000);
  setInterval(() => indexed && scanOpenCode().catch((e) => log("opencode", e)), 5000);
  setInterval(() => indexed && scanPi().catch((e) => log("pi", e)), 10_000);
  setInterval(() => indexed && scanClaude().catch((e) => log("scan", e)), 90_000);
  setInterval(tick, 20_000);
  tidyUploads();
  setInterval(maybeLook, 1000);
  setInterval(() => indexed && scanServers().catch(() => {}), 60_000);
  if (!kv.get("since")) kv.set("since", now());
  for (const a of claudes()) {
    const root = join(profileDir(a), "projects"),
      reg = join(profileDir(a), "sessions");
    try {
      watch(root, { recursive: true }, (_e, f) => f && fileChanged(a, root, String(f)));
    } catch (e) {
      log("watch", root, e as Error);
    }
    try {
      let t: Timer | null = null;
      watch(reg, () => {
        t ??= setTimeout(() => {
          t = null;
          readRegistry().catch(() => {});
        }, 80);
      });
    } catch {}
  }
  // A large backlog (first run, long absence) is indexed by a short-lived child, so this process stays small.
  const back = claudes()
      .flatMap((a) => stale(listFiles(a)))
      .reduce((n, f) => n + f.size, 0),
    foreign = accounts.some(
      (a) => a.provider !== "claude" && a.installed && a.enabled && ![...rows.values()].some((r) => r.account === a.id),
    );
  if (back > 25_000_000 || foreign) {
    emit({ t: "indexing", on: true });
    const t = now();
    await step("registry", readRegistry);
    const c = await run(selfCmd("index"), { timeout: 240_000, env: { ...process.env, BATON_DATA: DATA } as any });
    if (c.code) log("index child", c.code, c.err);
    for (const r of db.query("SELECT uid FROM sessions").all() as any[]) {
      loadRow(r.uid);
      touch(r.uid);
    }
    log("backlog indexed", Math.round(back / 1e6) + " MB", now() - t + " ms");
  }
  await step("history", scanClaude);
  await step("registry", readRegistry);
  indexed = true;
  emit({ t: "indexing", on: false });
  scanOpenCode().catch((e) => log("opencode", e));
  scanPi().catch((e) => log("pi", e));
  setTimeout(
    () =>
      scanServers().then(async () => {
        for (const a of accounts) if (a.installed && a.enabled) await refreshCaps(a.id).catch(() => {});
      }),
    300,
  );
}
export async function shutdown() {
  // Messages that still waited behind a turn come back with the next start. They are shown, not sent.
  kv.set("unsent", Object.fromEntries([...live.values()].filter((l) => l.queue.length).map((l) => [l.uid, l.queue])));
  await Promise.allSettled([...live.values()].map((l) => l.driver?.close()));
  await Promise.allSettled([...codexClients().map((c) => c.close()), ...acpClients().map((c) => c.close())]);
  caf?.kill();
}
/** Images a client may send: only what it uploaded. A path from a client is never read as it comes. */
export function uploads(list: unknown): Img[] | undefined {
  if (!Array.isArray(list) || !list.length) return undefined;
  const dir = join(DATA, "attachments");
  return list.slice(0, 12).map((i: any) => {
    const path = String(i?.path || "");
    if (dirname(path) !== dir || !existsSync(path)) throw new Error("An attached image is no longer available");
    return { mime: String(i.mime || "image/png"), path, name: i.name ? String(i.name).slice(0, 120) : undefined };
  });
}
/** Pictures sent to agents are kept, up to a gigabyte; then the oldest go. The conversations keep their own copies. */
export function tidyUploads(max = 1e9) {
  const dir = join(DATA, "attachments");
  if (!existsSync(dir)) return;
  const l = readdirSync(dir)
    .map((f) => ({ p: join(dir, f), s: statSync(join(dir, f)) }))
    .filter((x) => x.s.isFile())
    .sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
  let n = 0;
  for (const x of l) if ((n += x.s.size) > max) unlinkSync(x.p);
}
export function saveUpload(name: string, mime: string, bytes: Uint8Array): Img {
  const ext2 = (mime.split("/")[1] || "bin").replace(/[^a-z0-9]/g, "").slice(0, 5),
    p = join(ensureDir(join(DATA, "attachments")), `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 4)}.${ext2}`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, bytes, { mode: 0o600 });
  return { mime, path: p, name };
}
export function adopt(uid: string, c: Conf) {
  setConf(uid, { ...c, baton: true });
  if (c.title) setMeta(uid, { title: c.title });
}
export const rowOf = (uid: string) => rows.get(uid);
export const liveInfo = () =>
  [...live.values()].filter((l) => l.driver).map((l) => ({ uid: l.uid, pid: l.driver!.pid, status: l.status, idleMs: now() - l.used }));
