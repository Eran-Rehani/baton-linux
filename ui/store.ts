import { batch, computed, signal } from "@preact/signals";
import { byExpiry, outlook } from "./shared/advice.ts";
import { DOES, PATIENCE } from "./shared/calls.ts";
import type { Connection } from "./shared/connections/catalog.ts";
import type { Machine } from "./shared/machines/types.ts";
import type { Account, AccountCaps, Ensemble, Item, Link, Monitor, Prefs, Quota, Session, Trigger, Verdict } from "./shared/types.ts";

// ---------------------------------------------------------------- native shell
const mh = (window as any).webkit?.messageHandlers?.baton;
export const isNative = !!mh;
const waitingNative = new Map<number, (v: any) => void>();
let nn = 0;
export const native = (m: string, p: any = {}) => mh?.postMessage({ m, ...p });
export const nativeCall = <T>(m: string, p: any = {}): Promise<T | null> =>
  mh
    ? new Promise((ok) => {
        waitingNative.set(++nn, ok);
        mh.postMessage({ m, id: nn, ...p });
      })
    : Promise.resolve(null);

// ---------------------------------------------------------------- connection
export class RpcError extends Error {
  constructor(
    m: string,
    public verdict?: Verdict,
  ) {
    super(m);
  }
}
export const online = signal(false);
/** False on a phone that may only look. The core refuses anyway; this hides what would be refused. */
export const mayAct = signal(true);
/** The same interface on the owner's phone: smaller, and only with what remote.ts allows. */
export const isPhone = document.documentElement.classList.contains("phone");
let ws: WebSocket | null = null,
  n = 0,
  /** Failed connections in a row; 0 before the first one. */ tries = 0,
  greeted = false,
  run = "",
  gone: any = 0;
interface Wait {
  ok: (v: any) => void;
  no: (e: Error) => void;
  m: string;
  p: any;
  key?: string;
  at: number;
}
const waits = new Map<number, Wait>();
/** Calls that mean nothing a moment later, or that are made again anyway after a new connection. */
const MOMENT = /^(term|presence$|close$|boot$|open$)/;
const post = (id: number, w: Wait) => ws!.send(JSON.stringify({ id, m: w.m, p: w.p, key: w.key, age: w.key && Date.now() - w.at }));
/**
 * Calls wait while the connection is broken and are sent again afterwards. Those that do something carry a key, so they are done only
 * once, and they are given up after a while: an old instruction must not surprise anybody.
 */
export function rpc<T = any>(m: string, p: any = {}): Promise<T> {
  return new Promise((ok, no) => {
    if (!greeted && tries && MOMENT.test(m)) return no(new Error("Not connected"));
    const id = ++n,
      w: Wait = { ok, no, m, p, key: DOES.has(m) ? crypto.randomUUID() : undefined, at: Date.now() };
    waits.set(id, w);
    if (greeted) post(id, w);
    else if (tries) arm();
  });
}
const lost: (() => void)[] = [];
export const onLost = (f: () => void) => lost.push(f);
const giveUp = (which: (w: Wait) => boolean, why: (w: Wait) => string) => {
  for (const [id, w] of waits)
    if (which(w)) {
      waits.delete(id);
      w.no(new Error(why(w)));
    }
};
const UNSURE = "Check whether this arrived.",
  tired = (w: Wait) => (w.key ? `No connection. ${UNSURE}` : "No connection to Baton");
/** While the connection is broken nothing waits longer than this, however long the break lasts. */
const arm = () => {
  gone ||= setTimeout(() => {
    gone = 0;
    giveUp((w) => Date.now() - w.at > 44_000, tired);
    if (waits.size) arm();
  }, 45_000);
};
/** Another start of the core knows nothing of what was in flight. What was reported as failed is never sent later. */
function greet(r: { run: string }) {
  if (run && r.run !== run)
    giveUp(
      (w) => !!w.key,
      () => `Baton was restarted. ${UNSURE}`,
    );
  giveUp((w) => Date.now() - w.at > PATIENCE, tired); // timers stand still while a phone sleeps
  run = r.run;
  greeted = true;
  clearTimeout(gone);
  gone = 0;
  for (const [id, w] of waits) post(id, w);
}
export function connect() {
  clearTimeout(timer);
  const before = ws;
  ws = null;
  before?.close();
  greeted = false;
  const me = (ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`));
  me.onopen = () => me.send(JSON.stringify({ id: -1, m: "hello", p: { kind: "ui" } }));
  me.onmessage = async (e) => {
    if (ws !== me) return;
    const d = JSON.parse(e.data);
    if (d.t) return event(d);
    if (d.id === -1) {
      if (!d.r) return me.close();
      greet(d.r);
      try {
        await load();
      } catch {
        return me.close(); // half a start is no start: try again
      }
      if (ws !== me) return;
      tries = 0;
      online.value = true;
      const v = view.value;
      if (v.v === "session") openSession(v.uid, true);
      presence();
      return;
    }
    const w = waits.get(d.id);
    if (!w) return;
    waits.delete(d.id);
    d.e ? w.no(new RpcError(d.e, d.v)) : w.ok(d.r);
  };
  me.onclose = (e) => {
    if (ws !== me) return;
    const was = greeted;
    ws = null;
    greeted = false;
    online.value = false;
    tries++;
    giveUp(
      (w) => MOMENT.test(w.m),
      () => "Connection lost",
    );
    arm();
    if (was) lost.forEach((f) => f());
    native("offline");
    if (e.code === 4001) return onRemoved();
    if (e.code === 4002) return; // open in too many places; coming back to this one connects again
    // A refused connection has no reason a page could read. After some tries the phone asks whether it still belongs.
    if (tries === 5) onDoubt();
    timer = setTimeout(connect, Math.min(4000, 300 * 2 ** tries));
  };
}
let timer: any = 0,
  onRemoved = () => {},
  onDoubt = () => {};
/** For the phone: it was removed on the Mac, or it cannot get in and should ask why. */
export const whenRemoved = (removed: () => void, doubt: () => void) => {
  onRemoved = removed;
  onDoubt = doubt;
};
/** A phone that comes back from the background has a dead connection that still looks open. */
export async function wake() {
  const me = ws;
  if (!me || me.readyState > 1 || !greeted) {
    tries = Math.min(tries, 1);
    return connect();
  }
  let there = false;
  const id = ++n;
  waits.set(id, { ok: () => (there = true), no: () => {}, m: "close", p: {}, at: Date.now() });
  me.send(JSON.stringify({ id, m: "hello", p: {} }));
  for (let i = 0; i < 25 && !there && ws === me; i++) await new Promise((r) => setTimeout(r, 100));
  if (!there && ws === me) connect();
}

// ---------------------------------------------------------------- state
export type View =
  | { v: "now" }
  | { v: "session"; uid: string }
  | { v: "capacity" }
  | { v: "relay" }
  | { v: "ensemble"; id: string }
  | { v: "systems" }
  | { v: "machine"; id: string }
  | { v: "connections" }
  | { v: "connection"; id: string }
  | { v: "insights" }
  | { v: "settings" }
  | { v: "sessions" };
export const sessions = signal<Map<string, Session>>(new Map()),
  accounts = signal<Account[]>([]),
  caps = signal<Record<string, AccountCaps | null>>({}),
  quotas = signal<Quota[]>([]),
  prefs = signal<Prefs | null>(null),
  links = signal<Link[]>([]),
  ensembles = signal<Ensemble[]>([]),
  triggers = signal<Trigger[]>([]),
  systems = signal<Monitor[]>([]),
  machines = signal<Machine[]>([]),
  connections = signal<Connection[]>([]),
  /** Jobs whose end is reported. */ watches = signal<{ machine: string; id: string; name: string }[]>([]);
export const view = signal<View>({ v: "now" }),
  indexing = signal(false),
  home = signal(""),
  clock = signal(Date.now()),
  ready = signal(false),
  version = signal("");
export const slow = signal(Date.now()),
  phonesTick = signal(0);
setInterval(() => (clock.value = Date.now()), 1000);
setInterval(() => (slow.value = Date.now()), 15_000);
export const acc = (id: string) => accounts.value.find((a) => a.id === id);
export const quota = (id: string) => quotas.value.find((q) => q.account === id);
export const list = computed(() =>
  [...sessions.value.values()]
    .filter((s) => !s.archived && (s.origin !== "automated" || prefs.value?.showAutomated || s.status !== "idle" || s.pinned))
    .sort((a, b) => b.updated - a.updated),
);
export const needs = computed(() => list.value.filter((s) => s.status === "waiting"));
export const working = computed(() => list.value.filter((s) => s.status === "working" || s.status === "starting"));
export const unread = computed(() => list.value.filter((s) => s.unread && s.status !== "waiting" && s.status !== "working"));

/** The share of a window that agents leave to the owner. */
export const kept = (account: string, span: number) => {
  const r = prefs.value?.reserve[account];
  return r ? (span > 1000 ? r.week : r.five) : 0;
};
/** The subscription to use first: its week ends soonest. */
export const expiring = computed(
  () =>
    quotas.value
      .map((q) => ({
        account: q.account,
        verdict: "ok" as const,
        ...outlook(
          q,
          prefs.value?.defaults[q.account]?.model || caps.value[q.account]?.defaultModel || "",
          prefs.value?.reserve[q.account],
        ),
      }))
      .sort(byExpiry)
      .find((r) => r.state === "ok" && r.week != null)?.account,
);
export const armedCount = computed(() => triggers.value.filter((t) => t.state === "armed" || t.state === "missed").length);

async function load() {
  const b = await rpc("boot");
  batch(() => {
    sessions.value = new Map(b.sessions.map((s: Session) => [s.uid, s]));
    accounts.value = b.accounts;
    caps.value = b.caps;
    quotas.value = b.quotas;
    prefs.value = b.prefs;
    links.value = b.links;
    ensembles.value = b.ensembles;
    triggers.value = b.triggers;
    systems.value = b.systems;
    machines.value = b.machines;
    watches.value = b.watches;
    connections.value = b.connections || [];
    indexing.value = b.indexing;
    home.value = b.home;
    version.value = b.version;
    ready.value = true;
  });
}
function event(d: any) {
  switch (d.t) {
    case "sessions": {
      const m = new Map(sessions.value);
      for (const s of d.list) m.set(s.uid, s);
      sessions.value = m;
      return;
    }
    case "gone": {
      const m = new Map(sessions.value);
      m.delete(d.uid);
      sessions.value = m;
      return;
    }
    case "items":
      return gotItems(d.uid, d.items);
    case "drop": {
      const t = tr.value;
      if (t && t.uid === d.uid) setItems(t.items.filter((i) => i.id !== d.id));
      return;
    }
    case "reset":
      if (tr.value?.uid === d.uid) openSession(d.uid, true);
      return;
    case "quotas":
      quotas.value = d.list;
      return;
    case "caps":
      caps.value = { ...caps.value, [d.account]: d.caps };
      return;
    case "prefs":
      prefs.value = d.prefs;
      return;
    case "accounts":
      accounts.value = d.list;
      return;
    case "links":
      links.value = d.list;
      return;
    case "ensembles":
      ensembles.value = d.list;
      return;
    case "triggers":
      triggers.value = d.list;
      return;
    case "systems":
      systems.value = d.list;
      return;
    case "machines":
      machines.value = d.list;
      return;
    case "watches":
      watches.value = d.list;
      return;
    case "connections":
      connections.value = d.list;
      return;
    case "connected":
      native("front"); // the last step was in the browser
      return toast(`${d.name} is connected`);
    case "indexing":
      indexing.value = d.on;
      return;
    case "phones":
      phonesTick.value++;
      return;
    case "toast":
      toast(d.text, d.level);
      return;
    case "term":
      termSink.get(d.id)?.(d.d);
      return;
    case "notify":
      if (!isNative)
        toast(d.kind === "job" ? `${d.title} ${d.body}` : `${d.title}: ${d.body}`, d.kind === "needs" ? "warn" : "info", {
          label: "Open",
          run: () => go(d.kind === "job" ? { v: "machine", id: d.machine } : { v: "session", uid: d.uid }),
        });
      return;
  }
}
export const termSink = new Map<string, (d: string | null) => void>();

// ---------------------------------------------------------------- open transcript
export interface Tr {
  uid: string;
  items: Item[];
  more: boolean;
  loading: boolean;
  error?: string;
  focus?: string;
}
export const tr = signal<Tr | null>(null);
let frame = 0,
  pendT = 0;
const pend = new Map<string, Item>();
const setItems = (items: Item[]) => {
  if (tr.value) tr.value = { ...tr.value, items };
};
/** Updates are merged by item and drawn once per frame. Frames stop while the window is hidden, so a timer backs them up. */
function gotItems(uid: string, items: Item[]) {
  if (tr.value?.uid !== uid) return;
  for (const i of items) pend.set(i.id, i);
  if (!pendT) {
    pendT = setTimeout(flush, 160) as any;
    frame = requestAnimationFrame(flush);
  }
}
function flush() {
  cancelAnimationFrame(frame);
  clearTimeout(pendT);
  frame = pendT = 0;
  const t = tr.value,
    p = [...pend.values()];
  pend.clear();
  if (!t || t.loading || !p.length) return;
  const next = t.items.slice(),
    pos = new Map(next.map((x, i) => [x.id, i]));
  for (const x of p) {
    const i = pos.get(x.id);
    if (i === undefined) {
      pos.set(x.id, next.length);
      next.push(x);
    } else next[i] = x;
  }
  setItems(next);
}
export async function openSession(uid: string, silent = false, focus?: string) {
  const old = tr.value;
  if (old && old.uid !== uid) rpc("close", { uid: old.uid }).catch(() => {});
  if (!silent || old?.uid !== uid) tr.value = { uid, items: [], more: false, loading: true, focus };
  try {
    const r = await rpc("open", { uid });
    pend.clear();
    if (tr.value?.uid !== uid) return;
    if (r.session) {
      const m = new Map(sessions.value);
      m.set(uid, r.session);
      sessions.value = m;
    }
    tr.value = { uid, items: r.items, more: r.more, loading: false, focus };
    if (focus && !r.items.some((i: Item) => i.id === focus)) await more(focus);
  } catch (e: any) {
    if (tr.value?.uid === uid) tr.value = { uid, items: [], more: false, loading: false, error: e.message };
  }
}
export async function more(until?: string) {
  const t = tr.value;
  if (!t || !t.more || !t.items.length) return;
  const r = await rpc("earlier", { uid: t.uid, before: t.items[0].id, until });
  if (tr.value?.uid === t.uid) tr.value = { ...tr.value, items: [...r.items, ...tr.value.items], more: r.more, focus: until };
}

// ---------------------------------------------------------------- navigation
const back: View[] = [],
  fwd: View[] = [];
export const canBack = signal(false),
  canFwd = signal(false);
function show(v: View, focus?: string) {
  view.value = v;
  if (isPhone) modal.value = null;
  if (v.v === "session") openSession(v.uid, false, focus);
  else if (tr.value) {
    rpc("close", { uid: tr.value.uid }).catch(() => {});
    tr.value = null;
  }
  canBack.value = back.length > 0;
  canFwd.value = fwd.length > 0;
  presence();
}
export function go(v: View, focus?: string) {
  const c = view.value;
  if (JSON.stringify(c) !== JSON.stringify(v)) {
    back.push(c);
    if (back.length > 60) back.shift();
    fwd.length = 0;
    if (isPhone) history.pushState(null, ""); // the swipe from the edge goes back
  }
  show(v, focus);
}
export const goBack = () => (isPhone && back.length ? history.back() : pop());
function pop() {
  const v = back.pop();
  if (v) {
    fwd.push(view.value);
    show(v);
  } else if (isPhone) show({ v: "now" });
}
if (isPhone) window.addEventListener("popstate", pop);
export const goFwd = () => {
  const v = fwd.pop();
  if (v) {
    back.push(view.value);
    show(v);
  }
};
/** Whether macOS lets Baton notify: "ask" (never asked), "on", "off" (refused). */
export const notices = signal<string | null>(null);
let notifier = (ask: boolean): Promise<string | null> =>
  isNative ? nativeCall<string>(ask ? "notifyAsk" : "notifyState") : Promise.resolve(null);
/** The phone has its own way to ask; see Phone.tsx. */
export const setNotifier = (f: typeof notifier) => {
  notifier = f;
};
export const checkNotices = (ask = false) => notifier(ask).then((v) => (notices.value = v));
export const openNoticeSettings = () => native("notifySettings");
window.addEventListener("focus", () => checkNotices());
checkNotices();
/** Whether macOS lets Baton, and with it the agents, use every folder without asking: "on" or "off". Null: not in the Mac's window. */
export const disk = signal<string | null>(null);
const checkDisk = () => isNative && nativeCall<string>("diskState").then((v) => (disk.value = v));
export const openDiskSettings = () => native("diskSettings");
window.addEventListener("focus", checkDisk);
checkDisk();
export const presence = () => {
  const v = view.value,
    focused = isPhone ? document.visibilityState === "visible" : document.hasFocus();
  rpc("presence", { uid: v.v === "session" ? v.uid : null, focused }).catch(() => {});
};
if (isPhone) setInterval(() => document.visibilityState === "visible" && presence(), 25_000);
window.addEventListener("focus", presence);
window.addEventListener("blur", presence);

// ---------------------------------------------------------------- overlays
export interface Toast {
  id: number;
  text: string;
  level: string;
  act?: { label: string; run: () => void };
}
export const toasts = signal<Toast[]>([]);
let tn = 0;
export function toast(text: string, level = "info", act?: Toast["act"]) {
  const id = ++tn;
  toasts.value = [...toasts.value.slice(-3), { id, text, level, act }];
  setTimeout(() => (toasts.value = toasts.value.filter((t) => t.id !== id)), level === "error" ? 9000 : act ? 7000 : 4000);
}
export type Modal =
  | { m: "new"; prompt?: string; cwd?: string; account?: string; multi?: boolean }
  | { m: "handoff"; uid: string }
  | { m: "check"; uid: string }
  | { m: "details"; uid: string }
  | { m: "schedule"; uid?: string; text?: string }
  | { m: "confirm"; title: string; text: string; ok: string; danger?: boolean; run: () => void }
  | { m: "agent"; uid: string; agent: string; title: string }
  | { m: "image"; src: string }
  | { m: "synth"; id: string }
  | { m: "machine" }
  | { m: "connect"; service?: string; id?: string };
export const modal = signal<Modal | null>(null),
  palette = signal(false),
  inspector = signal(true),
  terminal = signal(false),
  sideW = signal(272);
export const act = async (p: Promise<any> | (() => Promise<any>), done?: string) => {
  try {
    const r = await (typeof p === "function" ? p() : p);
    if (done) toast(done);
    return r;
  } catch (e: any) {
    toast(e.message || String(e), "error");
    return undefined;
  }
};
/** Runs a call that the policy may send back for a confirmation. */
export async function guarded<T>(f: (confirm: string[]) => Promise<T>, confirm: string[] = []): Promise<T | undefined> {
  try {
    return await f(confirm);
  } catch (e: any) {
    const need = (e as RpcError).verdict?.confirm;
    if (!need?.length) throw e;
    const ok = await new Promise<boolean>((r) => {
      asks.value = { items: need, done: r };
    });
    if (!ok) return undefined;
    return guarded(f, [...confirm, ...need.map((x) => x.key)]);
  }
}
export const asks = signal<{ items: { title: string; text: string }[]; done: (ok: boolean) => void } | null>(null);
export const drafts = new Map<string, { text: string; images: any[] }>();

(window as any).baton = {
  reply: (id: number, v: any) => {
    waitingNative.get(id)?.(v);
    waitingNative.delete(id);
  },
  command: (c: string, a?: any) => commands[c]?.(a),
  toast: (t: string) => toast(t, "warn"),
  poke: () => (quotas.value = [...quotas.value]), // for tests: everything that depends on capacity is worked out again
};
export const commands: Record<string, (a?: any) => void> = {
  new: () => (modal.value = { m: "new" }),
  palette: () => (palette.value = !palette.value),
  now: () => go({ v: "now" }),
  relay: () => go({ v: "relay" }),
  capacity: () => go({ v: "capacity" }),
  insights: () => go({ v: "insights" }),
  systems: () => go({ v: "systems" }),
  machine: (id: string) => go({ v: "machine", id }),
  connections: () => go({ v: "connections" }),
  connection: (id: string) => go({ v: "connection", id }),
  settings: () => go({ v: "settings" }),
  back: goBack,
  forward: goFwd,
  inspector: () => (inspector.value = !inspector.value),
  terminal: () => (terminal.value = !terminal.value),
  open: (uid: string) => sessions.value.has(uid) && go({ v: "session", uid }),
  stop: () => {
    const v = view.value;
    if (v.v === "session") act(rpc("interrupt", { uid: v.uid }));
  },
  attention: () => {
    const s = needs.value[0] || unread.value[0];
    if (s) go({ v: "session", uid: s.uid });
    else toast("Nothing needs you right now");
  },
  next: () => step(1),
  prev: () => step(-1),
  link: (u: string) => {
    try {
      const x = new URL(u);
      if (x.host === "session") commands.open(decodeURIComponent(x.pathname.slice(1)));
      else if (x.host === "new")
        modal.value = { m: "new", prompt: x.searchParams.get("prompt") || "", cwd: x.searchParams.get("dir") || undefined };
    } catch {}
  },
};
function step(d: number) {
  const l = list.value,
    v = view.value,
    i = v.v === "session" ? l.findIndex((s) => s.uid === v.uid) : -1,
    s = l[Math.max(0, Math.min(l.length - 1, i + d))];
  if (s) go({ v: "session", uid: s.uid });
}
