// What a paired phone may ask for, and what it gets to see. Everything that is not listed here is refused, so a new function of the core
// stays closed to phones until someone decides otherwise. A phone cannot open terminals, change settings or accounts, trust a folder,
// allow paid models, make lasting permission rules, or raise an agent above the level the owner chose for it on the Mac.
import { onlyOnce, rpc, type Client } from "./api.ts";
import { account, prefs } from "./config.ts";
import { record } from "./devices.ts";
import * as hub from "./hub.ts";
import type { Machine } from "./machines/types.ts";
import { isMetered } from "./policy.ts";
import * as relay from "./relay.ts";
import type { Access, Account, AccountCaps, Choice, Item, Monitor, Pending, Prefs, Session, Trigger } from "./types.ts";
import { HOME, expand, now, tilde } from "./util.ts";

/** A refusal that is part of normal use: shown on the phone, not logged as a fault. */
export class Denied extends Error {
  expected = true;
}
const no = (why: string): never => {
  throw new Denied(why);
};

// ---------------------------------------------------------------- checking what comes in
const text = (v: unknown, max: number, what: string): string =>
  typeof v !== "string" ? no(`Missing: ${what}`) : v.length > max ? no(`Too long: ${what}`) : v;
const maybe = (v: unknown, max: number, what: string) => (v == null || v === "" ? undefined : text(v, max, what));
const session = (v: unknown) => {
  const u = text(v, 200, "session");
  return hub.view(u) ? u : no("This session no longer exists");
};
const agent = (v: unknown): Account => {
  const a = account(text(v, 60, "agent"));
  return a?.enabled && a.installed ? a : no("This agent is not available");
};
/** Only folders in which agents have worked before. New places are opened on the Mac, where the trust question is asked. */
const folder = (v: unknown) => {
  const p = expand(text(v, 1000, "folder"));
  if (!p.startsWith("/")) return no("Choose a folder");
  const known = hub.all().some((s) => s.origin !== "import" && s.origin !== "automated" && (s.cwd === p || s.project === p));
  return known ? p : no("Open a new folder on the Mac first");
};
const LEVELS: Access[] = ["plan", "ask", "edits", "auto", "full"];
/** The highest level a phone may give: what the owner set as this agent's default on the Mac, at least "ask", never full access. */
const top = (id: string) => Math.min(Math.max(LEVELS.indexOf(prefs.defaults[id]?.access ?? "ask"), 1), 3);
/** Always a definite level: what is left out would be filled in by the core with the owner's own default, which may be full access. */
const access = (id: string, v: unknown): Access => {
  if (v == null || v === "") return LEVELS[Math.min(top(id), Math.max(0, LEVELS.indexOf(prefs.defaults[id]?.access ?? "ask")))];
  const n = LEVELS.indexOf(v as Access);
  return n < 0 ? no("Unknown permission level") : n > top(id) ? no("Choose this permission level on the Mac") : LEVELS[n];
};
/** A session into which a phone may put work. What costs money or runs without any question is continued on the Mac. */
const open = (v: unknown) => {
  const uid = session(v),
    s = hub.view(uid)!;
  if (s.access === "full") return no("This session has full access. Lower its level first, or continue it on the Mac.");
  if (isMetered(account(s.account)!, hub.modelOf(uid))) return no("This session's model bills per token. Continue it on the Mac.");
  return uid;
};
const model = (a: Account, v: unknown) => {
  const m = maybe(v, 120, "model");
  if (!m) return undefined;
  if (isMetered(a, m)) return no("This model bills per token. Use it on the Mac.");
  const known = hub.capsOf(a.id)?.models || [];
  return known.some((x) => x.id === m) || m === prefs.defaults[a.id]?.model ? m : no("Unknown model");
};
const pictures = (v: unknown) =>
  Array.isArray(v) && v.length
    ? v
        .slice(0, 8)
        .map((i) => ({ path: text(i?.path, 400, "image"), mime: text(i?.mime, 40, "image"), name: maybe(i?.name, 120, "image") }))
    : undefined;
/** Of all questions the core may ask, only the owner's own reserve can be answered on a phone. */
const yes = (v: unknown) =>
  (Array.isArray(v) ? v.slice(0, 6) : []).map((k) => text(k, 200, "confirmation")).filter((k) => k.startsWith("reserve:"));
const spec = (p: any) => {
  const a = agent(p.account);
  return {
    account: a.id,
    model: model(a, p.model),
    effort: maybe(p.effort, 20, "effort"),
    access: access(a.id, p.access),
    confirm: yes(p.confirm),
  };
};
const PROMPT = 60_000;

/** The buttons a phone offers. Lasting rules and higher levels are given on the Mac. */
export function choices(s: Pick<Session, "account">, p: Pending): Choice[] {
  const level = (c: Choice) =>
      p.type === "plan" && c.id.startsWith("plan:") ? LEVELS.indexOf(c.id.slice(5) as Access) : c.kind === "always" || c.lasting ? 99 : 0,
    l = p.choices.filter((c) => c.kind === "deny" || level(c) <= top(s.account));
  if (l.some((c) => c.kind === "allow")) return l;
  const first = l.find((c) => c.kind !== "deny");
  return l.map((c) => (c === first ? { ...c, kind: "allow" as const } : c));
}
function answer(p: any) {
  const uid = session(p.uid),
    s = hub.view(uid)!,
    q = s.pending.find((x) => x.id === p.id) ?? no("This was already answered"),
    a = p.answer || {},
    c = text(a.choice, 200, "answer"),
    say = maybe(a.text, 8000, "text"),
    confirm = yes(p.confirm);
  if (c === "deny") return { uid, id: q.id, answer: { choice: c, text: say }, confirm };
  if (q.type === "question") {
    if (c !== "ok") return no("Unknown answer");
    const given = a.answers || {};
    return {
      uid,
      id: q.id,
      answer: { choice: c, answers: Object.fromEntries((q.questions || []).map((x) => [x.id, text(given[x.id] ?? "", 8000, "answer")])) },
      confirm,
    };
  }
  return choices(s, q).some((x) => x.id === c)
    ? { uid, id: q.id, answer: { choice: c, text: say }, confirm }
    : no("Choose this on the Mac");
}
function trigger(p: any) {
  if (p.do?.type !== "send") return no("Only messages can be scheduled from a phone");
  const w = p.when || {},
    uid = open(p.do.uid);
  const when =
    w.type === "time" && Number.isFinite(w.at)
      ? { type: "time", at: +w.at }
      : w.type === "quota"
        ? { type: "quota", account: agent(w.account).id, window: text(w.window, 60, "window") }
        : w.type === "session"
          ? { type: "session", uid: session(w.uid) }
          : no("Choose when to send it");
  return { when, do: { type: "send", uid, text: text(p.do.text, PROMPT, "message") }, label: text(p.label ?? "", 200, "label") };
}

// ---------------------------------------------------------------- the list
interface Rule {
  /** Changes something: needs the "act" right and is written to the activity list. */ act?: true;
  /** Starts agents, now or later: limited more tightly. */ spawns?: true | ((q: any) => number);
  /** Calls per minute, when lower than the general limit. */ max?: number;
  clean: (p: any, c: Client) => any;
  shape?: (r: any, c: Client) => any;
}
const u = (p: any) => ({ uid: session(p.uid) });
const work = (p: any) => ({ uid: open(p.uid) });
/** One session is on the screen; a few more may still be followed. The oldest is let go. */
function follow(p: any, c: Client) {
  const q = u(p);
  if (!c.subs.has(q.uid) && c.subs.size >= 4) rpc.close({ uid: c.subs.values().next().value }, c);
  return q;
}
const RULES: Record<string, Rule> = {
  hello: { clean: () => ({}) },
  boot: { max: 30, clean: () => ({}), shape: (r) => boot(r) },
  open: { clean: follow, shape: (r) => ({ ...r, session: r.session && forPhone(r.session), items: r.items.map(item) }) },
  close: { clean: u },
  earlier: {
    clean: (p) => ({ ...u(p), before: text(p.before, 200, "position"), until: maybe(p.until, 200, "position") }),
    shape: (r) => ({ ...r, items: r.items.map(item) }),
  },
  subagent: { max: 30, clean: (p) => ({ ...u(p), agent: text(p.agent, 200, "agent") }), shape: (r: Item[]) => r.slice(-200).map(item) },
  result: { clean: u },
  search: { max: 60, clean: (p) => ({ q: text(p.q, 200, "search") }) },
  insights: { max: 20, clean: (p) => ({ days: [7, 30, 90].includes(+p.days) ? +p.days : 0 }) },
  quotaHistory: { clean: (p) => ({ account: agent(p.account).id, hours: Math.min(24 * 14, Math.max(1, +p.hours || 24)) }) },
  rank: { clean: (p) => ({ cwd: text(p.cwd, 1000, "folder") }) },
  caps: { max: 12, clean: (p) => ({ account: agent(p.account).id }), shape: () => null }, // the answer arrives as an event
  changes: { max: 30, clean: u },
  files: {
    max: 120,
    clean: (p) => ({ cwd: folder(p.cwd), q: text(p.q ?? "", 200, "search") }),
  },
  folder: { clean: (p) => ({ path: folder(p.path) }) },
  // A phone that may only look also leaves no trace of looking: no session counts as read or seen because of it.
  presence: {
    clean: (p, c) => ({
      uid: p.uid == null || c.device!.scope !== "act" ? null : text(p.uid, 200, "session"),
      focused: p.focused === true,
    }),
  },
  refreshQuota: { max: 3, clean: () => ({}) },
  systems: { max: 6, clean: () => ({}), shape: (r: Monitor[]) => r.map(monitor) },
  // Machines: how they are, their jobs, and the end of a job's output. Files, terminals, screens and cancelling stay on the Mac.
  machines: { max: 12, clean: () => ({}), shape: (r: Machine[]) => r.map(computer) },
  machineJob: { max: 20, clean: (p) => ({ id: text(p.id, 60, "machine"), job: text(p.job, 40, "job") }) },
  machineLog: { max: 20, clean: (p) => ({ id: text(p.id, 60, "machine"), job: text(p.job, 40, "job") }) },
  machineWatch: { act: true, clean: (p) => ({ id: text(p.id, 60, "machine"), job: text(p.job, 80, "job"), on: p.on === true }) },

  send: {
    act: true,
    max: 20,
    clean: (p) => ({
      ...work(p),
      text: text(p.text, PROMPT, "message"),
      images: pictures(p.images),
      mode: p.mode === "queue" ? "queue" : "steer",
      confirm: yes(p.confirm),
    }),
  },
  start: {
    act: true,
    spawns: true,
    clean: (p) => ({
      ...spec(p),
      cwd: folder(p.cwd),
      prompt: text(p.prompt, PROMPT, "message"),
      images: pictures(p.images),
      worktree: p.worktree === true,
    }),
  },
  answer: { act: true, clean: answer },
  configure: {
    act: true,
    clean: (p) => {
      const uid = session(p.uid),
        a = account(hub.view(uid)!.account)!,
        s = p.set || {},
        set: any = {};
      // Empty values are refused: they would erase the owner's choice, and the session would fall back to an older one.
      if (s.model !== undefined) set.model = model(a, s.model) ?? no("Choose a model");
      if (s.effort !== undefined) set.effort = maybe(s.effort, 20, "effort") ?? no("Choose an effort");
      if (s.access !== undefined) set.access = s.access ? access(a.id, s.access) : no("Choose a permission level");
      return { uid, set };
    },
  },
  interrupt: { act: true, clean: u },
  release: { act: true, clean: u },
  unqueue: { act: true, clean: (p) => ({ ...u(p), id: text(p.id, 80, "message") }) },
  branch: {
    act: true,
    spawns: true,
    clean: (p) => {
      const { uid } = u(p),
        s = hub.view(uid)!,
        level = Math.min(Math.max(0, LEVELS.indexOf((s.access || "ask") as Access)), top(s.account));
      // Trust and money are asked about again; only the folder rule of the session itself carries over.
      return {
        uid,
        prompt: maybe(p.prompt, PROMPT, "message"),
        over: {
          access: LEVELS[level],
          confirm: s.origin === "import" ? yes(p.confirm) : [`folder:${s.account}|${s.cwd}`, ...yes(p.confirm)],
        },
      };
    },
  },
  takeover: { act: true, spawns: true, clean: u },
  pin: { act: true, clean: (p) => ({ ...u(p), v: p.v === true }) },
  archive: { act: true, clean: (p) => ({ ...u(p), v: p.v === true }) },
  rename: { act: true, clean: (p) => ({ ...u(p), title: text(p.title, 200, "title") }) },
  annotate: { act: true, clean: (p) => ({ ...u(p), note: text(p.note, 5000, "note") }) },
  read: { act: true, clean: u },
  unread: { act: true, clean: u },
  brief: {
    max: 20,
    clean: (p) => ({ ...u(p), account: p.account ? agent(p.account).id : undefined }),
    shape: (r) => ({ text: r.text.replace(/\n+## Full record[\s\S]*$/, "") }),
  },
  handoff: {
    act: true,
    spawns: true,
    clean: (p) => ({
      ...u(p),
      ...spec(p),
      mode: p.mode === "move" ? "move" : "brief",
      text: maybe(p.text, 100_000, "brief"),
      instruction: maybe(p.instruction, PROMPT, "instruction"),
    }),
  },
  crosscheck: {
    act: true,
    spawns: true,
    clean: (p) => ({ ...u(p), ...spec({ ...p, access: undefined }), focus: maybe(p.focus, 5000, "focus") }),
  },
  sendBack: {
    act: true,
    clean: (p) => {
      const { uid } = u(p),
        l = relay.links().find((x) => x.to === uid && x.kind === "check");
      if (l) open(l.from);
      return { uid, confirm: yes(p.confirm) };
    },
  },
  ensemble: {
    act: true,
    spawns: (q) => q.members.length,
    clean: (p) => ({
      prompt: text(p.prompt, PROMPT, "message"),
      images: pictures(p.images),
      cwd: folder(p.cwd),
      isolate: p.isolate === true,
      members: (Array.isArray(p.members) ? p.members : []).slice(0, 5).map((m: any) => {
        const { confirm, ...s } = spec(m);
        return s;
      }),
      confirm: yes(p.confirm),
    }),
  },
  synthesize: {
    act: true,
    spawns: true,
    clean: (p) => ({
      id: text(p.id, 40, "comparison"),
      ...spec({ ...p, access: undefined }),
      instruction: maybe(p.instruction, 5000, "text"),
    }),
  },
  winner: { act: true, clean: (p) => ({ id: text(p.id, 40, "comparison"), uid: session(p.uid) }) },
  dropEnsemble: { act: true, clean: (p) => ({ id: text(p.id, 40, "comparison") }) },
  trigger: { act: true, spawns: true, clean: trigger, shape: (r) => ({ dueAt: r.dueAt }) },
  cancelTrigger: { act: true, clean: (p) => ({ id: text(p.id, 40, "message") }) },
  fireTrigger: {
    act: true,
    spawns: true,
    clean: (p) => {
      const id = text(p.id, 40, "message"),
        t = relay.triggers().find((x) => x.id === id && (x.state === "armed" || (x.state === "missed" && x.goOn)));
      if (t?.do.type !== "send") return no("This message is no longer waiting");
      open(t.do.uid);
      return { id, confirm: yes(p.confirm) };
    },
  },
};
export const allowed = () => Object.keys(RULES);

// ---------------------------------------------------------------- limits
const seen = new Map<string, number[]>();
/** At most n calls in the given time, per device and kind of call. */
function under(key: string, n: number, ms: number) {
  const t = now(),
    l = (seen.get(key) || []).filter((x) => x > t - ms);
  if (l.length >= n) return false;
  l.push(t);
  seen.set(key, l);
  return true;
}
/** Runs a request of a phone: known, permitted, within the limits, with cleaned values; the result is trimmed for the phone. */
export async function run(c: Client, m: string, p: any, key: string | null = null): Promise<unknown> {
  const r = Object.hasOwn(RULES, m) ? RULES[m] : undefined,
    d = c.device!;
  if (!r) return no("This works on the Mac only");
  if (r.act && d.scope !== "act") return no("This phone may only look");
  const many = () => no("Too many requests. Wait a moment.");
  if (!under(d.id, 600, 60_000)) return many();
  // A call that was sent again gets its first answer. It is looked up before the narrower limits, which it has passed already.
  if (r.act && key) return onlyOnce(d.id, key, () => run(c, m, p));
  if (r.max && !under(`${d.id}:${m}`, r.max, 60_000)) return many();
  const q = r.clean(p || {}, c);
  if (r.spawns) for (let n = r.spawns === true ? 1 : r.spawns(q); n > 0; n--) if (!under(`${d.id}:*`, 15, 600_000)) return many();
  if (r.act && !["read", "unread"].includes(m)) record(d.id, m, q.uid || q.account || q.id || "");
  try {
    const v = await rpc[m](q, c);
    return r.shape ? r.shape(v, c) : v;
  } catch (e) {
    // Questions about trust, folders or money are for the Mac; the owner's own reserve can be released here.
    if (e instanceof hub.Refused && e.verdict.confirm?.some((x) => !x.key.startsWith("reserve:")))
      return no(`${e.verdict.confirm.find((x) => !x.key.startsWith("reserve:"))!.title} Answer this on the Mac.`);
    throw e;
  }
}

// ---------------------------------------------------------------- what a phone gets to see
const MAX_OUT = 6000;
/** Very long tool output is shortened: phones are often on mobile data. Requests for a decision are never shortened. */
function item(i: Item): Item {
  if (i.k !== "tool") return i;
  const o = { ...i };
  if (o.out && o.out.length > MAX_OUT) {
    o.outCut = Math.max(o.outCut || 0, o.out.length);
    o.out = o.out.slice(0, MAX_OUT) + "\n…";
  }
  if (o.input && o.input.length > MAX_OUT) o.input = o.input.slice(0, MAX_OUT) + "\n…";
  if (o.files?.some((f) => f.diff.length > 20_000))
    o.files = o.files.map((f) => (f.diff.length > 20_000 ? { ...f, diff: f.diff.slice(0, f.diff.lastIndexOf("\n", 20_000)) + "\n⋯" } : f));
  return o;
}
export const forPhone = (s: Session): Session => ({
  ...s,
  path: undefined,
  pid: undefined,
  pending: s.pending.map((p) => ({ ...p, choices: choices(s, p) })),
});
const relevant = (s: Session) => s.origin !== "automated" || s.status !== "idle" || s.pinned;
const monitor = ({ path, action, ...m }: Monitor): Monitor => m;
const computer = (m: Machine): Machine => ({ ...m, can: { shells: [], files: false } });
const settings = (p: Prefs) => ({ ...p, policyOk: {}, allowMetered: false });
const person = (a: Account) => ({
  id: a.id,
  provider: a.provider,
  label: a.label,
  badge: a.badge,
  color: a.color,
  family: a.family,
  group: a.group,
  enabled: a.enabled,
  installed: a.installed,
  history: a.history,
  policy: a.policy?.note ? { note: a.policy.note } : undefined,
  bin: "",
  terminal: "",
});
const abilities = (id: string, c: AccountCaps | null | undefined) =>
  c && { ...c, access: c.access.filter((x) => LEVELS.indexOf(x) <= top(id)), models: c.models.filter((m) => !m.metered) };
const messages = (l: Trigger[]) => l.filter((t) => t.do.type === "send");
function boot(b: any) {
  const list = (b.sessions as Session[]).filter(relevant),
    keep = new Set(b.links.flatMap((l: any) => [l.from, l.to]));
  return {
    version: b.version,
    home: HOME,
    accounts: b.accounts.map(person),
    sessions: list.filter((s, n) => n < 400 || s.pinned || s.status !== "idle" || keep.has(s.uid)).map(forPhone),
    caps: Object.fromEntries(Object.entries(b.caps).map(([k, v]) => [k, abilities(k, v as AccountCaps)])),
    quotas: b.quotas,
    prefs: settings(b.prefs),
    links: b.links,
    ensembles: b.ensembles,
    triggers: messages(b.triggers),
    systems: b.systems.map(monitor),
    machines: b.machines.map(computer),
    watches: b.watches,
    indexing: b.indexing,
  };
}
/** An event as this phone may see it, or null. */
export function event(e: any, c: Client): unknown {
  switch (e.t) {
    case "sessions": {
      const list = e.list.filter(relevant).map(forPhone);
      return list.length ? { t: e.t, list } : null;
    }
    case "items":
      return c.subs.has(e.uid) ? { ...e, items: e.items.map(item) } : null;
    case "drop":
    case "reset":
      return c.subs.has(e.uid) ? e : null;
    case "gone":
    case "badge":
    case "quotas":
    case "links":
    case "watches":
    case "ensembles":
    case "indexing":
    case "toast":
      return e;
    case "notify":
      return e.seen ? null : e;
    case "caps":
      return { t: e.t, account: e.account, caps: abilities(e.account, e.caps) };
    case "prefs":
      return { t: e.t, prefs: settings(e.prefs) };
    case "accounts":
      return { t: e.t, list: e.list.map(person) };
    case "triggers":
      return { t: e.t, list: messages(e.list) };
    case "systems":
      return { t: e.t, list: e.list.map(monitor) };
    case "machines":
      return { t: e.t, list: e.list.map(computer) };
    default:
      return null;
  }
}
/** For the activity list on the Mac. */
export const described = (target: string) => hub.view(target)?.title || (target.startsWith("/") ? tilde(target) : target);
