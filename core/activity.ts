// What goes on in a session besides the conversation: shell commands that run, also in the background, and timers the agent has set.
import { IS_LINUX } from "./platform.ts";
import { run, trustedHelper } from "./util.ts";

const batonSys = () => (IS_LINUX ? trustedHelper("baton-sys") : null);

/** Claude Code starts every command with a snapshot of the owner's shell. Nothing else among its child processes looks like that. */
const MARK = "shell-snapshots/snapshot-";
/** Running shell commands per agent process. The list of processes is only counted, never kept. */
export async function countShells(pids: number[]): Promise<Map<number, number>> {
  const want = new Map(pids.map((p) => [p, 0]));
  if (!pids.length) return want;
  const helper = batonSys();
  if (helper) {
    const r = await run([helper, "count-shells", ...pids.map(String)], { timeout: 4000 });
    if (r.code === 0) {
      try {
        const obj = JSON.parse(r.out) as Record<string, number>;
        for (const p of pids) if (typeof obj[String(p)] === "number") want.set(p, obj[String(p)]!);
        return want;
      } catch {}
    }
  }
  const r = await run(["/bin/ps", "-axo", "ppid=,command="], { timeout: 4000 });
  for (const l of r.out.split("\n")) {
    const m = /^\s*(\d+) /.exec(l),
      n = m && want.get(+m[1]);
    if (n !== undefined && n !== null && l.includes(MARK)) want.set(+m![1], n + 1);
  }
  return want;
}

export interface Timer {
  id: string;
  /** One moment, or a repeated schedule in cron form. */ at?: number;
  cron?: string;
  /** Name under which the agent can cancel it. */ job?: string;
  /** When it was set. Repeated timers of Claude Code end after a week. */ set?: number;
  text: string;
}
const field = (f: string, v: number, min: number, max: number) =>
  f.split(",").some((p) => {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(p);
    if (!m) return false;
    const a = m[1] === "*" ? min : +m[1],
      b = m[1] === "*" ? max : m[2] ? +m[2] : m[3] ? max : a;
    return v >= a && v <= b && (v - a) % (+m[3] || 1) === 0;
  });
/** The next time a five-field schedule is due, within eight days. */
export function nextTime(cron: string, after: number): number | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const d = new Date(after);
  d.setSeconds(0, 0);
  for (let i = 0; i < 8 * 1440; i++) {
    d.setMinutes(d.getMinutes() + 1);
    const day = d.getDay(),
      dom = field(f[2], d.getDate(), 1, 31),
      dow = field(f[4], day, 0, 7) || (day === 0 && field(f[4], 7, 0, 7));
    // As in cron: when both days are restricted, either one is enough.
    const on = f[2] !== "*" && f[4] !== "*" ? dom || dow : dom && dow;
    if (on && field(f[3], d.getMonth() + 1, 1, 12) && field(f[1], d.getHours(), 0, 23) && field(f[0], d.getMinutes(), 0, 59))
      return d.getTime();
  }
  return null;
}
/** Follows the calls with which an agent sets and clears its own timers. */
export function track(l: Timer[], call: { name: string; id: string; input: any }, at: number): Timer[] {
  const i = call.input || {},
    say = (s: unknown) =>
      String(s || "")
        .replace(/\s+/g, " ")
        .slice(0, 120);
  switch (call.name) {
    case "ScheduleWakeup": {
      const rest = l.filter((t) => t.id !== "wake"),
        s = Number(i.delaySeconds);
      return i.stop || !Number.isFinite(s)
        ? rest
        : [...rest, { id: "wake", at: at + Math.min(3600, Math.max(60, s)) * 1000, text: say(i.reason) }];
    }
    case "CronCreate": {
      if (typeof i.cron !== "string") return l;
      const once = i.recurring === false ? nextTime(i.cron, at) : null;
      return [...l, { id: call.id, text: say(i.prompt), ...(once ? { at: once } : { cron: i.cron }), set: at }].slice(-20);
    }
    case "CronDelete":
      return l.filter((t) => t.id === "wake" || (t.job ? t.job !== i.id : l.filter((x) => x.id !== "wake").length > 1));
  }
  return l;
}
/** The answer to a timer call names the job. */
export const named = (l: Timer[], id: string, answer: string) =>
  l.map((t) => (t.id === id ? { ...t, job: answer.match(/\b(?:job|task|id)[:\s]+["'`]?([\w-]*\d[\w-]*)/i)?.[1] } : t));
export const due = (l: Timer[], now: number) =>
  l
    .filter((t) => !t.cron || !t.set || now - t.set < 7 * 86400_000)
    .map((t) => ({ at: t.cron ? nextTime(t.cron, now) : t.at!, text: t.text }))
    .filter((t) => t.at != null && t.at > now) as {
    at: number;
    text: string;
  }[];
