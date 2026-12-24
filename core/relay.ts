// Coordination between agents: hand-offs, cross-checks, ensembles and triggers.
import { cpSync, constants, existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { account, prefs, profileDir } from "./config.ts";
import { db } from "./db.ts";
import { changes } from "./git.ts";
import * as hub from "./hub.ts";
import { usableAt } from "./advice.ts";
import { canBrief, canMove, crosses, folderVerdict, isMetered } from "./policy.ts";
import { quotaOf, reserved } from "./quota.ts";
import type { Ensemble, Item, Link, StartSpec, Trigger, TriggerDo, TriggerWhen } from "./types.ts";
import { DATA, clip, ensureDir, log, now, oneLine, rid, tilde, within } from "./util.ts";

// ---------------------------------------------------------------- links
export const links = (): Link[] =>
  (db.query("SELECT * FROM links ORDER BY at").all() as any[]).map((l) => ({
    id: l.id,
    kind: l.kind,
    from: l.a,
    to: l.b,
    at: l.at,
    data: l.data ? JSON.parse(l.data) : undefined,
  }));
export function link(kind: Link["kind"], from: string, to: string, data?: any) {
  db.query("INSERT INTO links VALUES(?,?,?,?,?,?)").run(rid(), kind, from, to, now(), data ? JSON.stringify(data) : null);
  hub.emit({ t: "links", list: links() });
}

// ---------------------------------------------------------------- briefs
const lastAnswer = (l: Item[]) => {
  const out: string[] = [];
  for (let i = l.length - 1; i >= 0; i--) {
    const x = l[i];
    if (x.k === "text") out.unshift(x.text);
    else if (x.k === "user") break;
    else if (x.k === "tool" && out.length) break;
  }
  return out.join("\n\n");
};
/** The last answer of a session, without subscribing to it. */
export const resultOf = async (uid: string) => lastAnswer((await hub.transcript(uid, true)).items);
export async function exportMarkdown(uid: string): Promise<string> {
  const s = hub.view(uid)!,
    t = await hub.transcript(uid),
    a = account(s.account)!,
    out = [`# ${s.title}`, "", `${a.label} · ${s.model} · ${tilde(s.cwd)} · session ${s.id}`, ""];
  for (const x of t.items) {
    if (x.k === "user") out.push(`\n## User (${new Date(x.ts).toLocaleString("en-GB")})\n`, x.text);
    else if (x.k === "text") out.push("\n### Agent\n", x.text);
    else if (x.k === "tool") {
      out.push(`\n- **${x.name}** ${x.title}${x.status === "err" ? " (failed)" : x.status === "denied" ? " (denied)" : ""}`);
      if (x.kind === "shell" && x.input) out.push("  ```sh\n  " + clip(x.input, 1500).replace(/\n/g, "\n  ") + "\n  ```");
      if (x.out && x.kind !== "read") out.push("  ```\n  " + clip(x.out, 1200).replace(/\n/g, "\n  ") + "\n  ```");
      for (const f of x.files || []) out.push(`  ${f.path} (+${f.add} −${f.del})`);
    } else if (x.k === "note") out.push(`\n_${x.text}_`);
  }
  return out.join("\n") + "\n";
}
const RECORDS = join(DATA, "handoffs"),
  RECORD = "## Full record";
/** The record is written when it is really handed over, and never for an account that must not have it. */
async function record(uid: string, to: string, file?: string): Promise<string[] | undefined> {
  if (!file || !within(file, RECORDS) || file.includes("..") || crosses(account(hub.view(uid)!.account)!, account(to)!)) return undefined;
  ensureDir(dirname(file));
  writeFileSync(file, await exportMarkdown(uid), { mode: 0o600 });
  return [dirname(file)];
}
/** Built from the transcript itself, so it costs nothing and works when the source account has no quota left. */
export async function brief(uid: string, target?: string): Promise<{ text: string; file?: string }> {
  const s = hub.view(uid)!,
    t = await hub.transcript(uid),
    a = account(s.account)!,
    to = target ? account(target) : undefined,
    keep = !!to && crosses(a, to),
    users = t.items.filter((x) => x.k === "user") as any[],
    files = new Map<string, [number, number]>();
  let todos: any[] = [];
  for (const x of t.items)
    if (x.k === "tool") {
      if (x.status === "ok")
        for (const f of x.files || []) {
          const c = files.get(f.path) || [0, 0];
          files.set(f.path, [c[0] + f.add, c[1] + f.del]);
        }
      if (x.todos) todos = x.todos;
    }
  const file = keep ? undefined : join(RECORDS, `${new Date().toISOString().slice(0, 10)}-${rid(5)}`, "transcript.md");
  const g = await changes(s.cwd),
    out: string[] = [
      `This continues work that another agent (${a.label}, ${s.model || "model unknown"}) did in this folder. Treat its statements as claims to check, not as facts.`,
      "",
      "## Original request",
      clip(users[0]?.text || s.firstPrompt || s.title, 3000),
    ];
  const later = users.slice(1).slice(-6);
  if (later.length)
    out.push("", "## Later instructions (latest last)", ...later.map((u) => "- " + clip(u.text.replace(/\n+/g, "\n  "), 900)));
  const last = lastAnswer(t.items);
  if (last) out.push("", "## Where it stands (the agent's last message)", clip(last, 6000));
  const open = todos.filter((x) => x.status !== "completed");
  if (open.length)
    out.push("", "## Open to-dos", ...open.map((x) => `- [ ] ${x.text}${x.status === "in_progress" ? " (in progress)" : ""}`));
  if (files.size)
    out.push("", "## Files changed in that session", ...[...files].slice(0, 40).map(([p, c]) => `- ${tilde(p)} (+${c[0]} −${c[1]})`));
  if (g.repo)
    out.push(
      "",
      "## Repository now",
      `${tilde(g.repo)}, branch ${g.branch}, ${g.files.length ? `${g.files.length} uncommitted files` : "clean"}`,
    );
  if (file) out.push("", RECORD, `Readable transcript (only if you need details): ${file}`);
  return { text: out.join("\n"), file };
}
/** mode move: same conversation on another Claude account. mode brief: a new session that starts from a written summary. */
export async function handoff(
  uid: string,
  o: {
    account: string;
    mode: "move" | "brief";
    text?: string;
    instruction?: string;
    file?: string;
    model?: string;
    effort?: string;
    access?: any;
    confirm?: string[];
  },
): Promise<string> {
  const s = hub.view(uid)!,
    from = account(s.account)!,
    to = account(o.account)!;
  if (!to) throw new Error("Unknown account");
  if (o.mode === "move") {
    const no = canMove(from, to);
    if (no) throw new Error(no);
    if (s.status === "working" || s.status === "waiting") throw new Error("Wait for the current turn to finish, or stop it first.");
    const v = folderVerdict(to, s.cwd);
    if (v === "deny") throw new Error(`${to.label} may not be used in this folder.`);
    if (!s.path || !existsSync(s.path)) throw new Error("The stored conversation was not found.");
    const dst = join(profileDir(to), "projects", basename(dirname(s.path)), basename(s.path)),
      nu = `${to.id}:${s.id}`;
    if (existsSync(dst)) throw new Error(`${to.label} already has a copy of this conversation.`);
    await hub.release(uid);
    ensureDir(dirname(dst));
    cpSync(s.path, dst, { mode: constants.COPYFILE_FICLONE });
    const side = s.path.replace(/\.jsonl$/, "");
    if (existsSync(side) && readdirSync(side).length)
      cpSync(side, dst.replace(/\.jsonl$/, ""), { recursive: true, mode: constants.COPYFILE_FICLONE });
    await hub.scanClaude();
    hub.adopt(nu, {
      accountSwitch: true,
      model: o.model,
      effort: o.effort || s.effort || undefined,
      access: o.access,
      title: s.title,
      readOnly: hub.conf(uid).readOnly, // a reviewer stays a reviewer
      addDirs: hub.conf(uid).addDirs,
    });
    link("move", uid, nu);
    stay(uid);
    if (o.instruction?.trim()) hub.send(nu, o.instruction.trim()).catch((e) => log("handoff send", e));
    return nu;
  }
  const no = canBrief(to, s.cwd);
  if (no) throw new Error(no);
  const b = o.text ? { text: o.text, file: o.file } : await brief(uid, to.id);
  if (crosses(from, to)) b.text = b.text.replace(new RegExp(`\\n+${RECORD}[\\s\\S]*$`), "");
  if (hub.view(uid)!.cwd && !existsSync(s.cwd)) throw new Error("The folder of this session no longer exists");
  const dirs = await record(uid, to.id, b.file);
  const nu = await hub.start({
    account: to.id,
    cwd: s.cwd,
    prompt: `${b.text}\n\n## Your task\n${o.instruction?.trim() || "Continue from here. First check the current state yourself, then carry on with the open work."}`,
    title: s.title,
    model: o.model,
    effort: o.effort,
    access: o.access,
    confirm: o.confirm,
    addDirs: dirs,
  });
  link("handoff", uid, nu);
  stay(uid);
  return nu;
}
/** The level at which each agent only reads: Claude in a write-blocked sandbox without connectors (there its auto mode is safe and does not interrupt), Codex in its read-only one, OpenCode as its plan agent. Antigravity has none and asks before every change. */
const reads = (a: ReturnType<typeof account>) =>
  (a?.provider === "codex" || a?.history === "opencode-db" ? "plan" : a?.provider === "claude" ? "auto" : "ask") as "plan" | "ask" | "auto";
/** An independent second opinion, normally from another model family. The reviewer gets no edit tools. */
export async function crosscheck(
  uid: string,
  o: { account: string; focus?: string; model?: string; effort?: string; confirm?: string[] },
): Promise<string> {
  const s = hub.view(uid)!,
    to = account(o.account)!,
    no = canBrief(to, s.cwd);
  if (no) throw new Error(no);
  const t = await hub.transcript(uid),
    b = await brief(uid, to.id),
    dirs = await record(uid, to.id, b.file),
    users = t.items.filter((x) => x.k === "user") as any[];
  const prompt = [
    `Give an independent second opinion on another AI agent's work in this folder. Work read-only: do not change, create or delete files, and submit nothing.`,
    "",
    "## What was asked",
    clip(users.at(-1)?.text || s.firstPrompt, 4000),
    users.length > 1 ? `\n(Original request of the session: ${clip(oneLine(users[0].text, 800), 800)})` : "",
    "",
    "## What the agent reports",
    clip(lastAnswer(t.items) || "(no final message)", 9000),
    "",
    dirs ? `Full transcript, if you need it: ${b.file}` : "",
    "",
    "## Your job",
    "Check the claims against the files, data and code themselves. Do not rely on the report. You can run commands, but writing to this folder is blocked. Look for errors, unsupported conclusions, missing cases and simpler alternatives.",
    o.focus?.trim() ? `Focus on: ${o.focus.trim()}` : "",
    "",
    "Answer with: **Verdict** (confirmed, partly confirmed or not confirmed, in one sentence); **Problems**, most serious first, each with its evidence; **Not verified**, what you could not check and why; **Next step**, the single most useful one.",
  ]
    .filter((x) => x !== "")
    .join("\n");
  const nu = await hub.start({
    account: to.id,
    cwd: s.cwd,
    prompt,
    title: `Check: ${s.title}`,
    model: o.model,
    effort: o.effort,
    access: reads(to),
    readOnly: true,
    confirm: o.confirm,
    addDirs: dirs,
  });
  link("check", uid, nu);
  return nu;
}
/** Returns a cross-check's result to the agent that did the work. */
export async function sendBack(uid: string, confirm?: string[]) {
  const l = links().find((x) => x.to === uid && x.kind === "check");
  if (!l) throw new Error("This session is not a cross-check");
  const t = await hub.transcript(uid),
    a = account(hub.view(uid)!.account)!;
  await hub.send(
    l.from,
    `An independent reviewer (${a.label}, ${hub.view(uid)!.model}) checked your last result. Assess each point on its merits: verify it, fix what is right, and say why where you disagree.\n\n${clip(lastAnswer(t.items), 14000)}`,
    undefined,
    "steer",
    confirm,
  );
  return l.from;
}

// ---------------------------------------------------------------- ensembles
export const ensembles = (): Ensemble[] =>
  (db.query("SELECT data FROM ensembles ORDER BY at DESC LIMIT 100").all() as any[]).map((r) => JSON.parse(r.data));
const saveEns = (e: Ensemble) => {
  db.query("INSERT INTO ensembles VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(e.id, e.at, JSON.stringify(e));
  hub.emit({ t: "ensembles", list: ensembles() });
};
export async function ensemble(o: {
  prompt: string;
  cwd: string;
  members: Partial<StartSpec>[];
  isolate: boolean;
  images?: any;
  confirm?: string[];
}): Promise<{ id: string; errors: string[] }> {
  const e: Ensemble = {
      id: rid(),
      title: oneLine(o.prompt, 80),
      prompt: o.prompt,
      project: hub.projectOf(o.cwd),
      members: [],
      at: now(),
      isolated: o.isolate,
    },
    errors: string[] = [];
  // Everything that has to be asked is asked at once and before the first agent starts.
  const ask = new Map<string, any>();
  for (const m of o.members)
    try {
      for (const q of hub.questions({ account: m.account!, cwd: o.cwd, model: m.model, prompt: o.prompt, confirm: o.confirm }))
        ask.set(q.key, q);
    } catch {} // refused outright: reported for that agent below
  if (ask.size) throw new hub.Refused({ ok: false, confirm: [...ask.values()] });
  const r = await Promise.allSettled(
    o.members.map((m) =>
      hub.start({
        cwd: o.cwd,
        prompt: o.prompt,
        images: o.images,
        title: e.title,
        worktree: o.isolate,
        readOnly: !o.isolate,
        confirm: o.confirm,
        ...m,
        access: o.isolate ? m.access || "ask" : reads(account(m.account!)),
        account: m.account!,
      } as StartSpec),
    ),
  );
  r.forEach((x, i) =>
    x.status === "fulfilled"
      ? e.members.push(x.value)
      : errors.push(`${account(o.members[i].account!)?.label}: ${(x.reason as Error).message}`),
  );
  if (!e.members.length) {
    const first = (r[0] as any).reason;
    throw first instanceof hub.Refused ? first : new Error(errors.join("\n"));
  }
  saveEns(e);
  return { id: e.id, errors };
}
export async function synthesize(
  id: string,
  o: { account: string; model?: string; effort?: string; instruction?: string; confirm?: string[] },
) {
  const e = ensembles().find((x) => x.id === id)!,
    parts: string[] = [];
  let n = 0;
  const cwd = hub.view(e.members[0])!.cwd;
  for (const m of e.members) {
    const s = hub.view(m);
    if (!s) continue;
    const no = canBrief(account(o.account)!, s.cwd);
    if (no) throw new Error(no);
    const t = await hub.transcript(m);
    parts.push(
      `### Answer ${String.fromCharCode(65 + n++)}\n${clip(lastAnswer(t.items) || "(no answer)", 14000)}${e.isolated ? `\n(Its working copy: ${s.cwd})` : ""}`,
    );
  }
  const nu = await hub.start({
    account: o.account,
    cwd: e.isolated ? e.project : cwd,
    prompt: `Several agents answered the same request independently. Compare the answers, check the points where they disagree against the files or by reasoning, and produce the best single answer.\n\n## Request\n${e.prompt}\n\n${parts.join("\n\n")}\n\n## Your output\nThe final answer first. Then, briefly: where the answers disagreed and how you settled it, and anything that remains uncertain.${o.instruction?.trim() ? "\n\n" + o.instruction.trim() : ""}`,
    title: `Synthesis: ${e.title}`,
    model: o.model,
    effort: o.effort,
    access: "ask",
    readOnly: true,
    confirm: o.confirm,
  });
  e.synthesis = nu;
  saveEns(e);
  for (const m of e.members) link("synthesis", m, nu);
  return nu;
}
export function pickWinner(id: string, uid: string) {
  const e = ensembles().find((x) => x.id === id)!;
  e.winner = e.winner === uid ? undefined : uid;
  saveEns(e);
}
export function deleteEnsemble(id: string) {
  db.query("DELETE FROM ensembles WHERE id=?").run(id);
  hub.emit({ t: "ensembles", list: ensembles() });
}

// ---------------------------------------------------------------- triggers
/** Everything that still waits, however much there is, and the latest of what is over. */
export const triggers = (): Trigger[] =>
  (
    db
      .query(
        "SELECT data FROM triggers WHERE state IN ('armed','missed') UNION ALL SELECT * FROM (SELECT data FROM triggers WHERE state NOT IN ('armed','missed') ORDER BY at DESC LIMIT 60)",
      )
      .all() as any[]
  )
    .map((r) => JSON.parse(r.data))
    .sort((a, b) => b.at - a.at);
const saveTrig = (t: Trigger) => {
  db.query("INSERT INTO triggers VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data").run(
    t.id,
    t.at,
    t.state,
    JSON.stringify(t),
  );
  hub.emit({ t: "triggers", list: triggers() });
};
export const armed = () => triggers().filter((t) => t.state === "armed");
function due(w: TriggerWhen): number | null {
  if (w.type === "time") return w.at;
  if (w.type === "quota") {
    const q = quotaOf(w.account)?.windows.find((x) => x.id === w.window);
    return q?.resetsAt ? q.resetsAt + 60_000 : null;
  }
  return null;
}
export function addTrigger(when: TriggerWhen, act: TriggerDo, label: string, by?: string, goOn?: true): Trigger {
  const d = due(when);
  if (when.type === "quota" && !d) throw new Error("The reset time of this window is not known right now. Refresh capacity and try again.");
  if (when.type === "time" && !Number.isFinite(when.at)) throw new Error("Choose a date and time");
  if (when.type === "time" && when.at < now() - 60_000) throw new Error("That time has passed");
  if (armed().length >= 200) throw new Error("Too many messages are waiting already");
  const t: Trigger = { id: rid(), when, do: act, state: "armed", at: now(), label, dueAt: d, by, goOn };
  saveTrig(t);
  return t;
}
export function cancelTrigger(id: string) {
  const t = triggers().find((x) => x.id === id);
  if (t) {
    if (t.state === "armed" || t.state === "missed") {
      t.state = "cancelled";
      saveTrig(t);
    } else {
      db.query("DELETE FROM triggers WHERE id=?").run(id);
      hub.emit({ t: "triggers", list: triggers() });
    }
  }
}
// ---------------------------------------------------------------- going on after a reset
/** As in Claude Code's own window, which its machine interface leaves to the program around it: not when the reset is further away than a
 * day, not more than three times in a row, and never against the owner, who can send something, cancel it, or switch it off. */
const FAR = 24 * 3600_000,
  TIMES = 3,
  GRACE = Number(process.env.BATON_GRACE) || 60_000, // shorter in tests
  went = new Map<string, number>();
let firing = "";
/** Also what was missed while the Mac slept: once the owner has gone on, that offer is over as well. */
const going = (uid: string) =>
  triggers().filter((t) => t.goOn && (t.state === "armed" || t.state === "missed") && t.do.type === "send" && t.do.uid === uid);
/** When this account can be used again, as far as its last reading knows; null when nothing in it is used up now. */
const later = (acc: string | undefined, uid: string) => {
  const q = acc ? quotaOf(acc) : null,
    u = q ? usableAt(q, hub.modelOf(uid)) : null;
  return u && u > now() ? u : null;
};
function goOn(uid: string, until?: number | null): number | null {
  const s = hub.view(uid),
    a = s && account(s.account);
  if (!prefs.goOn || !a || isMetered(a, hub.modelOf(uid))) return null;
  // The later of the two: the turn names the limit that ended it, and the reading may know another one that ends after it. Going on
  // between the two would be refused again, or would be paid for.
  const at = Math.max(until && until > now() ? until : 0, later(a.id, uid) ?? 0);
  if (!at || at - now() > FAR) return null; // the session offers "After reset" instead
  if ((went.get(uid) || 0) >= TIMES) {
    hub.note(uid, "info", "It has gone on by itself three times. Now it waits for you.");
    return null;
  }
  for (const t of going(uid)) cancelTrigger(t.id);
  const t = addTrigger(
    { type: "time", at: at + GRACE },
    { type: "send", uid, text: "The usage limit has reset. Continue where you stopped." },
    "Goes on after the reset",
    undefined,
    true,
  );
  return t.dueAt!;
}
/** "Not when the reset is further away than a day" holds as well for what was planned and has to wait longer after all. */
function far(t: Trigger) {
  cancelTrigger(t.id);
  if (t.do.type === "send") hub.note(t.do.uid, "info", "The limit ends more than a day from now, so this does not go on by itself.");
}
/** The owner has gone on already, here or with another agent, or has stopped it. Scheduled messages do not count as that. */
function stay(uid: string) {
  if (firing === uid) return;
  went.delete(uid);
  for (const t of going(uid)) cancelTrigger(t.id);
}
export async function fire(id: string, auto = false, confirm?: string[]) {
  const t = triggers().find((x) => x.id === id);
  if (!t || t.state === "fired") return;
  const acc = t.do.type === "send" ? hub.view(t.do.uid)?.account : t.do.spec.account;
  if (auto && t.goOn && t.do.type === "send") {
    // Switched off since it was planned, or taken over by a terminal, where it goes on: then not here.
    if (!prefs.goOn || hub.view(t.do.uid)?.owner === "external") return cancelTrigger(id);
    // What is known now counts, not what was known when the turn ended: a limit that is still reached means a refusal or paid usage.
    const u = later(acc, t.do.uid);
    if (u) {
      if (u - now() > FAR) return far(t);
      t.dueAt = u + GRACE;
      t.when = { type: "time", at: t.dueAt };
      return saveTrig(t);
    }
  }
  try {
    const hold = auto && acc ? reserved(acc) : [];
    if (hold.length) {
      // Down to the owner's reserve: it waits for the reset instead of asking in the middle of the night.
      t.dueAt = Math.max(...hold.map((h) => h.until ?? now() + 3600_000)) + 60_000;
      if (t.goOn && t.dueAt - now() > FAR) return far(t);
      if (t.when.type === "session") t.when = { type: "time", at: t.dueAt };
      return saveTrig(t);
    }
    t.state = "fired";
    t.firedAt = now();
    saveTrig(t);
    if (t.do.type === "send") {
      if (t.goOn) went.set(t.do.uid, (went.get(t.do.uid) || 0) + (auto ? 1 : 0));
      firing = t.do.uid;
      const sent = hub.send(t.do.uid, t.do.text, undefined, "queue", confirm); // asks `stay` before it waits for anything
      firing = "";
      await sent;
    } else if (t.do.type === "start") await hub.start({ ...t.do.spec, confirm: [...(t.do.spec.confirm || []), ...(confirm || [])] });
    else await crosscheck(t.do.uid, { ...t.do.spec, confirm: [...(t.do.spec.confirm || []), ...(confirm || [])] });
  } catch (e: any) {
    if (!auto && e instanceof hub.Refused && e.verdict.confirm) {
      // Someone is there to answer: ask, and leave it scheduled until they have.
      t.state = "armed";
      t.firedAt = undefined;
      saveTrig(t);
      throw e;
    }
    t.state = "failed";
    t.error = clip(
      e instanceof hub.Refused && e.verdict.confirm ? e.verdict.confirm.map((c) => c.title).join(" ") : String(e.message || e),
      300,
    );
    saveTrig(t);
    hub.emit({ t: "toast", level: "error", text: `Scheduled step failed: ${t.error}` });
  }
}
/** What a removed phone had planned does not happen. */
export function forget(device: string) {
  const l = armed().filter((t) => t.by === device);
  for (const t of l) cancelTrigger(t.id);
  if (l.length)
    hub.emit({
      t: "toast",
      level: "warn",
      text: `${l.length} scheduled ${l.length === 1 ? "message" : "messages"} of the removed phone cancelled`,
    });
}
export function beginRelay() {
  hub.setPlan({ goOn, drop: stay });
  hub.setParking((uid, text, until) => {
    const at = (until && until > now() ? until : now() + 3600_000) + 60_000;
    addTrigger({ type: "time", at }, { type: "send", uid, text }, oneLine(text, 90));
  });
  // Baton was closed or the Mac slept through it: ask, do not surprise.
  const late = (t: Trigger) => {
    if (!t.dueAt || t.dueAt > now() - (t.goOn ? 30 : 15) * 60_000) return false;
    t.state = "missed";
    saveTrig(t);
    hub.emit({ t: "toast", level: "warn", text: `Missed while the Mac was asleep or Baton was closed: ${clip(t.label, 80)}` });
    return true;
  };
  armed().forEach(late);
  setInterval(
    () => {
      // In the order in which they were planned: what goes on after a reset comes before what was meant to follow it.
      for (const t of armed().reverse())
        if (t.when.type !== "session") {
          if (!t.dueAt) {
            t.dueAt = due(t.when);
            if (t.dueAt) saveTrig(t);
          }
          if (t.dueAt && t.dueAt <= now() && !late(t)) fire(t.id, true);
        }
    },
    Math.min(10_000, GRACE / 4),
  );
  hub.turnEnded.add((uid, r) => {
    if (!r.error && !r.cancelled) went.delete(uid);
    if (!r.cancelled && !r.error) for (const t of armed()) if (t.when.type === "session" && t.when.uid === uid) fire(t.id, true);
  });
}
