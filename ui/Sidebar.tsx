import { signal } from "@preact/signals";
import { useState } from "preact/hooks";
import type { Session } from "./shared/types.ts";
import { Badge, Btn, Marks, Menu, Since } from "./bits.tsx";
import { pctLeft, project, span } from "./format.ts";
import { Icon, Mark } from "./icons.tsx";
import {
  accounts,
  act,
  armedCount,
  connections,
  expiring,
  go,
  indexing,
  list,
  modal,
  needs,
  palette,
  prefs,
  quotas,
  rpc,
  slow,
  systems,
  unread,
  view,
  type View,
} from "./store.ts";

const filter = signal<string>(""),
  group = signal<"time" | "project">("time"),
  shown = signal(60);
const Nav = ({ to, icon, label, n, tone }: { to: View["v"]; icon: string; label: string; n?: number; tone?: string }) => (
  <button
    type="button"
    class={`nav ${view.value.v === to || (to === "relay" && view.value.v === "ensemble") || (to === "systems" && view.value.v === "machine") || (to === "connections" && view.value.v === "connection") ? "on" : ""}`}
    title={label}
    aria-label={label}
    onClick={() => go({ v: to } as View)}
  >
    <Icon n={icon} s={17} />
    {n ? <span class={`cnt ${tone || ""}`}>{n}</span> : null}
  </button>
);
export function Row({ s }: { s: Session }) {
  const v = view.value;
  return (
    <div class={`row-s ${v.v === "session" && v.uid === s.uid ? "on" : ""} ${s.unread ? "unread" : ""}`}>
      <button
        type="button"
        class="hit-a"
        onClick={() => go({ v: "session", uid: s.uid })}
        title={[s.title, project(s.project), s.status === "working" || s.status === "waiting" ? s.statusText : ""]
          .filter(Boolean)
          .join("\n")}
      >
        <Badge a={s.account} />
        <span class="rt" dir="auto">
          {s.title}
        </span>
        <span class="rm">
          <Marks s={s} />
          <Since s={s} />
        </span>
      </button>
      <Menu
        button={
          <button type="button" class="dots" title="More">
            <Icon n="more" s={14} />
          </button>
        }
        items={() => [
          { label: s.pinned ? "Unpin" : "Pin", icon: "pin", run: () => act(rpc("pin", { uid: s.uid, v: !s.pinned })) },
          { label: "New session here", icon: "plus", run: () => (modal.value = { m: "new", cwd: s.cwd, account: s.account }) },
          { label: "Show folder", icon: "folder", run: () => act(rpc("reveal", { path: s.cwd })) },
          { label: "Archive", icon: "archive", run: () => act(rpc("archive", { uid: s.uid, v: true })) },
        ]}
      />
    </div>
  );
}
const DAY = 86400e3;
/** The session list in its groups; the phone uses the same one. */
export function sections(): [string, Session[]][] {
  const f = filter.value,
    l = list.value.filter((s) => !f || s.account === f),
    live = l
      .filter((s) => s.status === "waiting" || s.status === "working" || s.status === "starting")
      .sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting") || b.created - a.created),
    pins = l.filter((s) => s.pinned && !live.includes(s)),
    rest = l.filter((s) => !s.pinned && !live.includes(s)).slice(0, shown.value),
    today = new Date(slow.value).setHours(0, 0, 0, 0),
    m = new Map<string, Session[]>();
  for (const s of rest) {
    const t = s.updated,
      k =
        group.value === "project"
          ? project(s.project)
          : t >= today
            ? "Today"
            : t >= today - DAY
              ? "Yesterday"
              : t >= today - 6 * DAY
                ? "This week"
                : t >= today - 29 * DAY
                  ? "This month"
                  : "Earlier";
    m.get(k)?.push(s) ?? m.set(k, [s]);
  }
  return [["Active", live] as [string, Session[]], ["Pinned", pins] as [string, Session[]], ...m].filter((x) => x[1].length);
}
export const Filter = () => {
  const f = filter.value;
  return (
    <Menu
      button={<Btn sm kind={`quiet ${f ? "on" : ""}`} icon="filter" title="Filter and group" />}
      items={() => [
        { label: "All agents", on: !f, run: () => (filter.value = "") },
        ...accounts.value
          .filter((a) => a.enabled && a.installed)
          .map((a) => ({ label: a.label, on: f === a.id, run: () => (filter.value = f === a.id ? "" : a.id) })),
        "-",
        { label: "By date", on: group.value === "time", run: () => (group.value = "time") },
        { label: "By project", on: group.value === "project", run: () => (group.value = "project") },
        "-",
        {
          label: "Automated runs",
          on: prefs.value?.showAutomated,
          run: () => rpc("prefs", { showAutomated: !prefs.value?.showAutomated }),
        },
      ]}
    />
  );
};
export const nearEnd = (e: Event) => {
  const x = e.target as HTMLElement;
  if (x.scrollHeight - x.scrollTop - x.clientHeight < 300 && shown.value < list.value.length) shown.value += 60;
};
export function Sidebar() {
  const warn = systems.value.filter((m) => m.state === "bad" || m.state === "warn").length,
    s = sections();
  return (
    <nav class="side" aria-label="Sessions">
      <div class="side-t" data-drag>
        <span class="brand">
          <Mark s={16} />
          Baton
          {indexing.value && <span class="spin" title="Reading the history of your agents" />}
        </span>
        <Filter />
        <Btn sm kind="quiet" icon="search" title="Search (⌘K)" onClick={() => (palette.value = true)} />
        <Btn sm kind="quiet" icon="plus" title="New session (⌘N)" onClick={() => (modal.value = { m: "new" })} />
      </div>
      <div class="navs">
        <Nav to="now" icon="now" label="Now" n={needs.value.length || unread.value.length} tone={needs.value.length ? "need" : "live"} />
        <Nav to="relay" icon="relay" label="Relay" n={armedCount.value} />
        <Nav to="capacity" icon="capacity" label="Capacity" />
        <Nav to="insights" icon="insights" label="Insights" />
        <Nav to="systems" icon="systems" label="Machines" n={warn} tone="warn" />
        <Nav
          to="connections"
          icon="connections"
          label="Connections"
          n={connections.value.filter((c) => c.on && c.state === "signin").length}
          tone="warn"
        />
      </div>
      <div class="side-l" onScroll={nearEnd}>
        {s.map(([t, l]) => (
          <Sec key={t} t={t} l={l} />
        ))}
        {!s.length && !indexing.value && <p class="quiet pad">No sessions</p>}
      </div>
      <div class="side-b">
        <button type="button" class="caps" title="Capacity" onClick={() => go({ v: "capacity" })}>
          {accounts.value
            .filter((a) => a.enabled && a.installed && quotas.value.find((q) => q.account === a.id)?.windows.length)
            .map((a) => {
              const q = quotas.value.find((x) => x.account === a.id)!,
                w = q.windows.find((x) => x.id === q.binding),
                v = w ? pctLeft(w.used) : null;
              return (
                <span
                  title={`${a.label}: ${v == null ? "unknown" : v + "% left"}${w?.resetsAt ? `, resets in ${span(w.resetsAt - slow.value)}` : ""}`}
                >
                  <i class={v != null && v <= 5 ? "bad" : v != null && v <= 20 ? "low" : ""} style={{ "--v": `${v ?? 0}%` } as any} />
                  <small class={a.id === expiring.value ? "next" : ""}>{a.badge}</small>
                </span>
              );
            })}
        </button>
        <Btn
          sm
          kind={`quiet ${view.value.v === "settings" ? "on" : ""}`}
          icon="settings"
          title="Settings (Ctrl+,)"
          onClick={() => go({ v: "settings" })}
        />
      </div>
    </nav>
  );
}
const Sec = ({ t, l }: { t: string; l: Session[] }) => {
  const [open, set] = useState(true);
  return (
    <section class="sec">
      <button type="button" class="sec-h" aria-expanded={open} onClick={() => set(!open)}>
        <span dir="auto">{t}</span>
        <Icon n="chev" s={10} c={open ? "r90" : ""} />
      </button>
      {open && l.map((s) => <Row key={s.uid} s={s} />)}
    </section>
  );
};
