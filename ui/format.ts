import type { Item, Session } from "./shared/types.ts";
import { home, slow } from "./store.ts";
export const base = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
export const tilde = (p: string) => (home.value && p.startsWith(home.value) ? "~" + p.slice(home.value.length) : p);
export const project = (p: string) => (!p ? "No folder" : p === "scratch" ? "Scratch" : p === home.value ? "Home" : base(p));
export function ago(t: number) {
  const s = (slow.value - t) / 1000;
  if (s < 50) return "now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}
export function span(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 && m < 10 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 && h < 10 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}
export const time = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
export function when(t: number) {
  const d = new Date(t),
    n = new Date(slow.value);
  if (d.toDateString() === n.toDateString()) return time(t);
  const y = new Date(n);
  y.setDate(n.getDate() + 1);
  if (d.toDateString() === y.toDateString()) return `tomorrow ${time(t)}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} ${time(t)}`;
}
export const num = (n: number) =>
  n >= 1e9
    ? (n / 1e9).toFixed(1) + "B"
    : n >= 1e6
      ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M"
      : n >= 1e4
        ? Math.round(n / 1e3) + "K"
        : n.toLocaleString("en-US");
export const usd = (v: number) =>
  v >= 100
    ? "$" + Math.round(v).toLocaleString("en-US")
    : v >= 0.995
      ? "$" + v.toFixed(2)
      : v > 0.004
        ? "$" + v.toFixed(2)
        : v > 0
          ? "<$0.01"
          : "$0";
export const model = (m: string) => {
  if (!m) return "";
  const x = m
      .replace(/^.*\//, "")
      .replace(/\[.*$/, "")
      .replace(/-\d{8}$/, ""),
    c = x.match(/^claude-(\w+)-(\d+)(?:-(\d+))?$/);
  if (c) return `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}${c[3] ? "." + c[3] : ""}`;
  if (/^(opus|sonnet|haiku|fable)$/.test(x)) return x[0].toUpperCase() + x.slice(1);
  if (/^gpt-/.test(x)) return x.replace(/^gpt-/, "GPT-").replace(/-([a-z])/g, (_, a) => " " + a.toUpperCase());
  return x
    .replace(/^gemini-/, "Gemini ")
    .replace(/-([a-z])/g, (_, a) => " " + a.toUpperCase())
    .replace(/-/g, " ");
};
export const ACCESS: Record<string, { label: string; short: string; desc: string }> = {
  plan: { label: "Plan only", short: "Plan", desc: "Changes nothing" },
  ask: { label: "Ask first", short: "Ask", desc: "Before edits and commands" },
  edits: { label: "Accept edits", short: "Edits", desc: "Asks before commands" },
  auto: { label: "Auto", short: "Auto", desc: "Asks only when it is risky" },
  full: { label: "Full access", short: "Full", desc: "Never asks, no sandbox" },
};
export const EFFORT: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  default: "Default",
  persistent: "Persistent",
};
export const pctLeft = (used: number | null) => (used == null ? null : Math.max(0, Math.round(100 - used)));
export const plural = (n: number, w: string, p = w + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? w : p}`;
/** What a block of steps amounts to, as icons with counts; the words are the tooltip. */
export function tally(items: Item[]) {
  const c: Record<string, number> = {},
    ed = new Set<string>(),
    o: { icon: string; n: number; text: string }[] = [],
    add = (icon: string, n: number | undefined, text: (n: number) => string) => n && o.push({ icon, n, text: text(n) });
  for (const i of items)
    if (i.k === "tool") {
      if (i.kind === "edit" || i.kind === "write") (i.files?.length ? i.files.map((f) => f.path) : [i.title]).forEach((p) => ed.add(p));
      else c[i.kind] = (c[i.kind] || 0) + 1;
    } else if (i.k === "think") c.think = (c.think || 0) + 1;
  add("edit", ed.size, (n) => `edited ${plural(n, "file")}`);
  add("shell", c.shell, (n) => `ran ${plural(n, "command")}`);
  add("read", c.read, (n) => `read ${plural(n, "file")}`);
  add("search", c.search, (n) => plural(n, "search", "searches"));
  add("web", c.web, (n) => `looked up ${plural(n, "source")}`);
  add("agent", c.agent, (n) => plural(n, "subagent"));
  add("mcp", c.mcp, (n) => plural(n, "tool call"));
  add("other", (c.other || 0) + (c.plan || 0) + (c.ask || 0), (n) => plural(n, "other step"));
  if (!o.length) add("todo", c.todo, () => "updated tasks");
  if (!o.length) add("think", c.think, () => "thought");
  return o;
}
/** "Ran 5 commands, edited 2 files" */
export function summary(items: Item[]) {
  const s = tally(items)
    .map((x) => x.text)
    .join(", ");
  return s ? s[0].toUpperCase() + s.slice(1) : "Worked";
}
export const statusWord = (s: Session) =>
  s.status === "waiting"
    ? s.statusText || "Needs you"
    : s.status === "working"
      ? s.statusText || "Working"
      : s.status === "starting"
        ? "Starting"
        : s.status === "error"
          ? s.statusText || "Stopped with an error"
          : s.statusText || "Idle";
