// Everything a client can ask of the core. The Mac window gets all of it; a phone gets the part that remote.ts lets through.
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kv } from "./db.ts";
import { account, accounts, accountEnv, loadAccounts, prefs, quotaBarApp, saveAccounts, setPrefs } from "./config.ts";
import { DOES, PATIENCE } from "./calls.ts";
import type { Device } from "./devices.ts";
import * as hub from "./hub.ts";
import * as connect from "./connections/connect.ts";
import { connections } from "./connections/index.ts";
import * as machines from "./machines/index.ts";
import * as relay from "./relay.ts";
import * as quota from "./quota.ts";
import { changes, findFiles } from "./git.ts";
import { insights, search } from "./insights.ts";
import { check as verdict } from "./policy.ts";
import { closeTerm, openTerm, resizeTerm, termCount, writeTerm } from "./pty.ts";
import { check as sysCheck, monitors, refreshSystems } from "./systems.ts";
import { DATA, HOME, ensureDir, expand, log, now, openMode, readJson, rid, run, tilde, which, within, writeJson } from "./util.ts";
import { VERSION } from "./version.ts";

export { VERSION };
/** One start of the core. A client that finds another one after a reconnect knows that nothing in flight survived. */
export const RUN = rid();
export interface Client {
  id: string;
  kind: "ui" | "shell" | "phone";
  /** Sessions whose items this client follows. */ subs: Set<string>;
  terms: Set<string>;
  /** Set for phones only. */ device?: Device;
  send(m: unknown): void;
}
export const clients = new Set<Client>();

/** The core stays without a window: asked for at quitting, or because phones may connect. */
let staying = false;
export const stay = (v?: boolean) => (v === undefined ? staying : (staying = v));
let gateOn = () => false;
export const setGate = (f: () => boolean) => {
  gateOn = f;
};

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** Opens Terminal.app with the account's own environment. Nothing is typed or sent for the user. */
async function terminal(p: { uid?: string; account?: string; cwd?: string; login?: boolean }) {
  const s = p.uid ? hub.view(p.uid) : null,
    a = account(s?.account || p.account || "")!;
  if (!a) throw new Error("Unknown account");
  const cwd = s?.cwd || expand(p.cwd || "~"),
    v = verdict({ account: a.id, cwd });
  if (v.refuse) throw new Error(v.refuse);
  if (s && s.owner === "baton") {
    if (s.status !== "idle") throw new Error("Wait for the current turn to finish first.");
    await hub.release(s.uid);
  }
  const bin = which(a.bin) || a.terminal,
    args = !s
      ? ""
      : a.provider === "claude"
        ? ` --resume ${shq(s.id)}`
        : a.provider === "codex"
          ? ` resume ${shq(s.id)}`
          : a.history === "opencode-db"
            ? ` --session ${shq(s.id)}`
            : ` --conversation ${shq(s.id)}`;
  const env =
    a.provider === "claude"
      ? accountEnv(a).CLAUDE_CONFIG_DIR
        ? `export CLAUDE_CONFIG_DIR=${shq(accountEnv(a).CLAUDE_CONFIG_DIR!)}\n`
        : "unset CLAUDE_CONFIG_DIR\n"
      : "";
  const f = join(ensureDir(join(DATA, "run")), `${a.id}.command`);
  writeFileSync(
    f,
    `#!/bin/zsh -l\nzmodload zsh/parameter\nfor v in \${(k)parameters}; do [[ $v == (ANTHROPIC_*|CLAUDE_CODE_*|CLAUDECODE|OPENAI_*|CODEX_*|GEMINI_*|GOOGLE_API*|GOOGLE_GENAI*|DEEPSEEK_*|OPENROUTER_*|MISTRAL_*|XAI_*|AI_GATEWAY*) ]] && unset $v; done\n${env}cd ${shq(cwd)} || exit 1\nclear\nexec ${shq(bin)}${args}\n`,
    { mode: 0o700 },
  );
  const r = await run(["/usr/bin/open", "-a", "Terminal", f]);
  if (r.code) throw new Error("Terminal could not be opened");
  return true;
}
export const boot = () => ({
  version: VERSION,
  home: HOME,
  accounts: accounts.map((a) => ({ ...a, accountFile: undefined })),
  sessions: hub.list(),
  caps: Object.fromEntries(accounts.map((a) => [a.id, hub.capsOf(a.id)])),
  quotas: quota.quotas(),
  prefs,
  links: relay.links(),
  ensembles: relay.ensembles(),
  triggers: relay.triggers(),
  systems: monitors(),
  machines: machines.machines(),
  watches: machines.watched(),
  connections: connections(),
  quotaBar: existsSync(quotaBarApp),
  indexing: !hub.indexed,
  pid: process.pid,
});
export const safePath = (p: string) => {
  const r = realpathSync(expand(p));
  if (!within(r, HOME) && !within(r, "/private/tmp") && !within(r, "/Volumes")) throw new Error("Outside your home folder");
  return r;
};

type H = (p: any, c: Client) => any;
export const rpc: Record<string, H> = {
  boot,
  hello: (p, c) => {
    if (c.kind !== "phone") c.kind = p.kind === "shell" ? "shell" : "ui";
    return { version: VERSION, run: RUN };
  },
  open: async (p, c) => {
    if (!c.subs.has(p.uid)) {
      c.subs.add(p.uid);
      hub.watching(p.uid, 1);
    }
    return hub.open(p.uid, c.device?.scope === "view");
  },
  close: (p, c) => {
    if (c.subs.delete(p.uid)) hub.watching(p.uid, -1);
  },
  earlier: (p) => hub.earlier(p.uid, p.before, p.until),
  subagent: (p) => hub.subagent(p.uid, p.agent),
  context: (p) => hub.contextDetail(p.uid),
  start: (p) => hub.start({ ...p, images: hub.uploads(p.images) }),
  send: (p) => hub.send(p.uid, p.text, hub.uploads(p.images), p.mode, p.confirm),
  unqueue: (p) => hub.unqueue(p.uid, p.id),
  interrupt: (p) => hub.interrupt(p.uid),
  answer: (p) => hub.answer(p.uid, p.id, p.answer, p.confirm),
  configure: (p) => hub.configure(p.uid, p.set),
  release: (p) => hub.release(p.uid),
  branch: (p) =>
    hub.branch(p.uid, p.prompt, p.over, p.confirm).then((n) => {
      relay.link("branch", p.uid, n);
      return n;
    }),
  takeover: (p) => hub.takeover(p.uid),
  tty: (p) => hub.ttyOf(p.uid),
  terminal,
  pin: (p) => hub.pin(p.uid, p.v),
  archive: (p) => hub.archive(p.uid, p.v),
  rename: (p) => hub.rename(p.uid, p.title),
  annotate: (p) => hub.annotate(p.uid, p.note),
  read: (p) => hub.markRead(p.uid),
  unread: (p) => hub.markUnread(p.uid),
  presence: (p, c) => hub.setPresence(c.id, p, c.kind === "phone" ? 40_000 : undefined),
  result: (p) => relay.resultOf(p.uid),
  brief: (p) => relay.brief(p.uid, p.account),
  handoff: (p) => relay.handoff(p.uid, p),
  crosscheck: (p) => relay.crosscheck(p.uid, p),
  sendBack: (p) => relay.sendBack(p.uid, p.confirm),
  ensemble: (p) => relay.ensemble({ ...p, images: hub.uploads(p.images) }),
  synthesize: (p) => relay.synthesize(p.id, p),
  winner: (p) => relay.pickWinner(p.id, p.uid),
  dropEnsemble: (p) => relay.deleteEnsemble(p.id),
  exportMd: async (p) => {
    const s = hub.view(p.uid)!,
      f = join(
        ensureDir(join(HOME, "Downloads")),
        `${
          s.title
            .replace(/[^\p{L}\p{N} _-]+/gu, "")
            .slice(0, 60)
            .trim() || "session"
        }.md`,
      );
    writeFileSync(f, await relay.exportMarkdown(p.uid), { mode: 0o600 });
    await run(["/usr/bin/open", "-R", f]);
    return tilde(f);
  },
  trigger: (p, c) => relay.addTrigger(p.when, p.do, p.label, c.device?.id),
  cancelTrigger: (p) => relay.cancelTrigger(p.id),
  fireTrigger: (p) => relay.fire(p.id, false, p.confirm),
  rank: (p) => quota.rank(expand(p.cwd)),
  verdict: (p) => verdict({ ...p, cwd: expand(p.cwd) }),
  refreshQuota: () => quota.probe(),
  quotaHistory: (p) => quota.history(p.account, p.hours),
  caps: (p) => hub.refreshCaps(p.account, p.force ? 0 : undefined),
  search: (p) => search(p.q),
  insights: (p) => insights(p.days),
  changes: (p) => changes(p.uid ? hub.view(p.uid)!.cwd : expand(p.cwd)),
  files: (p) => findFiles(expand(p.cwd), p.q),
  systems: (p) => refreshSystems(p?.force ? 0 : undefined),
  machines: (p) => machines.refresh(p.force === true, p.id),
  machineJob: (p) => machines.jobDetail(p.id, p.job),
  machineLog: (p) => machines.jobLog(p.id, p.job),
  machineWatch: (p) => machines.watch(p),
  machineCancel: (p) => machines.jobCancel(p.id, p.job),
  machineFiles: (p) => machines.files(p.id, p.path),
  machinePreview: (p) => machines.preview(p.id, p.path),
  machineFetch: (p) => machines.fetchFile(p.id, p.path).then(tilde),
  machineScreen: (p) => machines.screen(p.id),
  machineLogin: (p) => machines.login(p.id),
  machineAdd: (p) => machines.add(p),
  machineRemove: (p) => machines.remove(p.id),
  connectionAdd: (p) => connect.add(p),
  connectionLogin: (p) => connect.login(p.id, p),
  connectionCancel: (p) => connect.cancel(p.id),
  connectionSet: (p) => connect.set(p.id, p.set || {}),
  connectionRemove: (p) => connect.remove(p.id),
  connectionInfo: (p) => connect.details(p.id),
  ungrant: (p) => hub.ungrant(p.uid),
  projectAdd: (p) => connect.projectAdd(p.id, p.link, p.name),
  projectRemove: (p) => connect.projectRemove(p.id, p.project),
  check: (p) => sysCheck(p.id),
  prefs: (p) => {
    const r = setPrefs(p);
    if (p.reserve) quota.publish();
    hub.emit({ t: "prefs", prefs: r });
    return r;
  },
  account: (p) => {
    const a = account(p.id)!;
    for (const k of ["label", "badge", "color", "enabled"] as const) if (p.set[k] !== undefined) (a as any)[k] = p.set[k];
    if (p.order) accounts.sort((x, y) => p.order.indexOf(x.id) - p.order.indexOf(y.id));
    saveAccounts();
    loadAccounts();
    hub.emit({ t: "accounts", list: boot().accounts });
  },
  reveal: async (p) => {
    await run(["/usr/bin/open", "-R", safePath(p.path)]);
  },
  openPath: async (p) => {
    const f = safePath(p.path);
    await run(["/usr/bin/open", ...(openMode(f, statSync(f)) === "reveal" ? ["-R"] : []), f]);
  },
  quotabar: async () => {
    await run(["/usr/bin/open", quotaBarApp]);
  },
  folder: (p) => {
    const d = expand(p.path);
    return { ok: existsSync(d) && statSync(d).isDirectory(), git: existsSync(join(d, ".git")), path: d };
  },
  term: (p, c) => {
    const on = (i: string, d: string | null) => c.send({ t: "term", id: i, d }),
      id = p.machine
        ? openTerm(HOME, undefined, p.cols, p.rows, on, machines.shell(p.machine, p.shell))
        : openTerm(expand(p.cwd), p.account, p.cols, p.rows, on);
    c.terms.add(id);
    return id;
  },
  termIn: (p, c) => c.terms.has(p.id) && writeTerm(p.id, p.d),
  termSize: (p, c) => c.terms.has(p.id) && resizeTerm(p.id, p.c, p.r),
  termEnd: (p, c) => {
    if (c.terms.delete(p.id)) closeTerm(p.id);
  },
  ui: (p) => {
    const u = { ...(kv.get("ui") || {}), ...p };
    if (Object.keys(p).length) kv.set("ui", u);
    return u;
  },
  status: () => ({
    working: hub.working().map((l) => ({ uid: l.uid, title: hub.view(l.uid)?.title })),
    armed: relay.armed().length,
    /** Agents that wait for a timer of their own, and jobs whose end is to be reported. */
    timers: hub.timed().length,
    watches: machines.watched().length,
    live: hub.liveInfo(),
    terms: termCount(),
    phones: gateOn(),
  }),
  quit: async (p) => {
    if (p.mode === "background") {
      stay(true);
      return true;
    }
    setTimeout(async () => {
      await stop();
    }, 50);
    return true;
  },
};
const last: (() => Promise<unknown>)[] = [];
/** Something that has to be done before the core ends. */
export const beforeEnd = (f: () => Promise<unknown>) => void last.push(f);
let stopping = false;
export async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.race([Promise.allSettled([hub.shutdown(), ...last.map((f) => f())]), Bun.sleep(9000)]);
  try {
    const c = readJson(join(DATA, "core.json"));
    if (c?.pid === process.pid) writeJson(join(DATA, "core.json"), {});
  } catch {}
  process.exit(0);
}

// ---------------------------------------------------------------- clients
export function join_(c: Client) {
  clients.add(c);
}
export function leave(c: Client) {
  clients.delete(c);
  for (const u of c.subs) hub.watching(u, -1);
  for (const t of c.terms) closeTerm(t);
  hub.setPresence(c.id, null);
}
interface Done {
  at: number;
  r: Promise<unknown>;
}
const once = new Map<string, Map<string, Done>>();
const REMEMBER = 24 * 3600_000,
  KEYS = 300;
/** Runs f at most once per key and client. The answer is kept for the case that the client never got it. */
export function onlyOnce(who: string, key: string, f: () => Promise<unknown>): Promise<unknown> {
  let m = once.get(who);
  if (!m) once.set(who, (m = new Map()));
  const had = m.get(key);
  if (had) return had.r;
  const r = f();
  m.set(key, { at: now(), r });
  // The oldest come first in a Map.
  for (const [k, v] of m)
    if (m.size > KEYS || now() - v.at > REMEMBER) m.delete(k);
    else break;
  return r;
}
/** Runs one request and answers it. */
export async function serveRequest(c: Client, raw: string, go: (m: string, p: any, key: string | null) => Promise<unknown>) {
  let m: any;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (!m || typeof m.m !== "string") return;
  try {
    // "age": how long ago the person asked for it, by the client's own clock.
    if (DOES.has(m.m) && +m.age > PATIENCE * 2) throw Object.assign(new Error("Too old. Check whether this arrived."), { expected: true });
    const key = DOES.has(m.m) && typeof m.key === "string" && m.key.length <= 64 ? m.key : null,
      v = await go(m.m, m.p && typeof m.p === "object" ? m.p : {}, key);
    if (m.id) c.send({ id: m.id, r: v ?? null });
  } catch (e: any) {
    if (e instanceof hub.Refused) return c.send({ id: m.id, e: e.message, v: e.verdict });
    if (!e?.expected) log("rpc", m.m, e as Error);
    if (m.id) c.send({ id: m.id, e: String(e?.message || e) });
  }
}
