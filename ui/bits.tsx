import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { QuotaWindow, Session } from "./shared/types.ts";
import { ago, pctLeft, plural, span, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { acc, checkNotices, clock, isPhone, native, notices, openNoticeSettings, rpc, slow, toast, triggers } from "./store.ts";
/** Which account: a small tile, with its name beside it where that is not clear from the place. */
export const Badge = ({ a, name }: { a: string; name?: boolean }) => {
  const x = acc(a);
  if (!x) return null;
  const tile = (
    <span class={`badge k-${x.color}`} title={x.label}>
      {x.badge}
    </span>
  );
  return name ? (
    <span class="who">
      {tile}
      {x.label}
    </span>
  ) : (
    tile
  );
};
export const Beat = () => (
  <span class="beat" title="Working">
    <i />
    <i />
    <i />
  </span>
);
export function State({ s }: { s: Session }) {
  if (s.status === "working" || s.status === "starting") return <Beat />;
  if (s.status === "waiting") return <span class="dot need" title="Needs you" />;
  if (s.status === "error") return <span class="dot err" title={s.statusText || "Stopped with an error"} />;
  if (s.unread) return <span class="dot new" title="New answer" />;
  return s.owner === "external" ? <span class="dot open" title="Open in a terminal" /> : null;
}
/** Commands that run in a session, and what will happen in it by itself: messages scheduled here and timers the agent has set. */
export const Marks = ({ s }: { s: Session }) => {
  const l = [
    ...triggers.value
      .filter((t) => t.state === "armed" && t.do.type === "send" && t.do.uid === s.uid)
      .map((t) =>
        t.goOn
          ? `Goes on by itself ${when(t.dueAt!)}`
          : `Message ${t.dueAt ? when(t.dueAt) : t.when.type === "session" ? "after another session" : "at the next reset"}: ${t.label}`,
      ),
    ...(s.timers || []).map((t) => `Timer ${when(t.at)}${t.text ? `: ${t.text}` : ""}`),
  ];
  return (
    <>
      {s.shells ? (
        <span class="mk" title={`${plural(s.shells, "command")} running`}>
          <Icon n="shell" s={12} />
          {s.shells}
        </span>
      ) : null}
      {l.length > 0 && (
        <span class="mk" title={l.join("\n")}>
          <Icon n="clock" s={12} />
          {l.length > 1 ? l.length : null}
        </span>
      )}
    </>
  );
};
/** What a list row shows at its end: the state while something happens, otherwise how long ago it was. */
export const Since = ({ s }: { s: Session }) => (
  <>
    <State s={s} />
    {s.status === "working" && s.since ? (
      <time>{span(clock.value - s.since)}</time>
    ) : s.status === "waiting" || s.unread ? null : (
      <time>{ago(s.updated)}</time>
    )}
  </>
);
export const Btn = ({
  children,
  kind = "",
  icon,
  onClick,
  title,
  disabled,
  sm,
  kbd,
  type = "button",
  busy,
}: {
  children?: ComponentChildren;
  kind?: string;
  icon?: string;
  onClick?: (e: MouseEvent) => void;
  title?: string;
  disabled?: boolean;
  sm?: boolean;
  kbd?: string;
  type?: any;
  busy?: boolean;
}) => (
  <button
    type={type}
    class={`btn ${kind} ${sm ? "sm" : ""} ${children ? "" : "io"}`}
    title={title}
    aria-label={children ? undefined : title}
    disabled={disabled || busy}
    onClick={onClick as any}
  >
    {busy ? <span class="spin" /> : icon && <Icon n={icon} s={sm ? 14 : 16} />}
    {children}
    {kbd && <kbd>{kbd}</kbd>}
  </button>
);
export function Menu({
  button,
  items,
  align = "right",
  up,
  cls = "",
}: {
  button: ComponentChildren;
  items: () => (
    | {
        label: string;
        icon?: string;
        run?: () => void;
        sub?: string;
        on?: boolean;
        danger?: boolean;
        off?: boolean;
        head?: boolean;
        note?: boolean;
      }
    | "-"
    | null
    | false
  )[];
  align?: "left" | "right";
  up?: boolean;
  cls?: string;
}) {
  const [open, set] = useState(false),
    ref = useRef<HTMLDivElement>(null),
    pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && set(false),
      k = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          set(false);
          (ref.current?.querySelector("button") as any)?.focus();
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const b = [...(pop.current?.querySelectorAll("button:not(:disabled)") || [])] as HTMLElement[],
            i = b.indexOf(document.activeElement as any);
          b[(i + (e.key === "ArrowDown" ? 1 : -1) + b.length) % b.length]?.focus();
        }
      };
    document.addEventListener("mousedown", f);
    document.addEventListener("keydown", k, true);
    return () => {
      document.removeEventListener("mousedown", f);
      document.removeEventListener("keydown", k, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    const p = pop.current;
    if (!open || !p) return;
    if (isPhone) return; // a sheet at the bottom, placed by the style sheet
    const r = p.getBoundingClientRect();
    if (r.right > innerWidth - 8) p.style.transform = `translateX(${innerWidth - 8 - r.right}px)`;
    if (r.left < 8) p.style.transform = `translateX(${8 - r.left}px)`;
    (p.querySelector("button.on") || p).scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return (
    <div class={`menu ${cls}`} ref={ref}>
      <div class="menu-b" onClick={() => set(!open)}>
        {button}
      </div>
      {open && isPhone && <div class="shade" onClick={() => set(false)} />}
      {open && (
        <div class={`pop ${align} ${up ? "up" : ""}`} ref={pop} role="menu">
          {items()
            .filter(Boolean)
            .filter((x, n, l) => x !== "-" || (n > 0 && n < l.length - 1 && l[n - 1] !== "-"))
            .map((i: any, n) =>
              i === "-" ? (
                <hr key={n} />
              ) : i.note ? (
                <p key={n}>{i.label}</p>
              ) : i.head ? (
                <div class="mh" key={n}>
                  {i.label}
                </div>
              ) : (
                <button
                  key={n}
                  role="menuitem"
                  type="button"
                  disabled={i.off}
                  class={`${i.on ? "on" : ""} ${i.danger ? "danger" : ""}`}
                  onClick={() => {
                    set(false);
                    i.run?.();
                  }}
                >
                  <span class="mi">{i.on ? <Icon n="check" s={14} /> : i.icon ? <Icon n={i.icon} s={15} /> : null}</span>
                  <span class="ml">
                    <span>{i.label}</span>
                    {i.sub && <small>{i.sub}</small>}
                  </span>
                </button>
              ),
            )}
        </div>
      )}
    </div>
  );
}
const soon = (w: QuotaWindow) => (w.fullAt && w.fullAt > slow.value ? w.fullAt : null);
/** Everything known about a capacity window, for tooltips. */
export const tip = (w: QuotaWindow) => {
  const l = pctLeft(w.used),
    full = soon(w);
  return [
    `${w.label}: ${l == null ? "no reading since the last reset" : l + "% left"}`,
    w.resetsAt && `resets ${when(w.resetsAt)}`,
    full && `used up ${when(full)} at this pace`,
    w.stale && `read ${ago(w.at)} ago`,
  ]
    .filter(Boolean)
    .join(", ");
};
/** One capacity window on one line. The bar shows what is left, like AI Quota Bar. "first": its quota expires first of all. */
export function Meter({ w, wide, first, keep }: { w: QuotaWindow; wide?: boolean; first?: boolean; keep?: number }) {
  const l = pctLeft(w.used),
    tone = l == null ? "na" : l <= 5 ? "bad" : l <= 20 || l <= (keep || 0) ? "low" : "",
    full = soon(w),
    left = w.resetsAt ? span(w.resetsAt - slow.value) : "";
  return (
    <div
      class={`meter ${tone} ${w.stale ? "stale" : ""} ${wide ? "wide" : ""}`}
      title={[first && "Use this first, it expires soonest", tip(w), keep && `${keep}% is kept for you`].filter(Boolean).join("\n")}
    >
      <span>{wide ? w.label : w.span > 1000 ? "7d" : `${Math.round(w.span / 60)}h`}</span>
      <div class="mb-t" role="meter" aria-valuenow={l ?? undefined} aria-valuemin={0} aria-valuemax={100} aria-label={w.label + " left"}>
        <i style={{ width: `${l ?? 0}%` }} />
        {keep ? <s style={{ left: `${keep}%` }} /> : null}
      </div>
      <b>{l == null ? "–" : `${l}%`}</b>
      <em class={full ? "warn-t" : first ? "next" : ""}>{wide && full ? `full in ${span(full - slow.value)}` : left}</em>
    </div>
  );
}
export function openLink(href: string, cwd?: string) {
  if (/^(https?|mailto):/i.test(href)) {
    if ((window as any).webkit?.messageHandlers?.baton) native("openUrl", { url: href });
    else window.open(href, "_blank", "noopener");
    return;
  }
  if (isPhone) return void toast("Files open on the Mac only");
  let p = decodeURIComponent(
    href
      .replace(/^file:\/\//, "")
      .replace(/#.*$/, "")
      .replace(/:\d+(:\d+)?$/, ""),
  );
  if (!p) return;
  if (!/^[/~]/.test(p) && cwd) p = cwd + "/" + p;
  rpc("openPath", { path: p }).catch(() => toast("Could not open " + p, "error"));
}
export const Empty = ({ icon, title, children }: { icon: string; title: string; children?: ComponentChildren }) => (
  <div class="empty">
    <Icon n={icon} s={22} />
    <b>{title}</b>
    {children && <p>{children}</p>}
  </div>
);
/** Shown while macOS keeps Baton from notifying; it goes away by itself. */
export const Notices = () =>
  notices.value === "ask" || notices.value === "off" ? (
    <div class="limit">
      <Icon n="bell" s={16} />
      <span>{notices.value === "ask" ? "Know when an agent needs you" : `${isPhone ? "iOS" : "macOS"} blocks Baton's notifications`}</span>
      {(notices.value === "ask" || !isPhone) && (
        <Btn sm onClick={() => (notices.value === "ask" ? checkNotices(true) : openNoticeSettings())}>
          {notices.value === "ask" ? "Turn on" : "Open Settings"}
        </Btn>
      )}
    </div>
  ) : null;
/** An explanation that stays out of the way until someone asks for it. */
export const Info = ({ children }: { children: ComponentChildren }) => (
  <Menu
    align="left"
    cls="info"
    button={
      <button type="button" class="dots" title={typeof children === "string" ? children : "About this"}>
        <Icon n="info" s={14} />
      </button>
    }
    items={() => [{ label: children as string, note: true }]}
  />
);
export const Seg = <T extends string>({ value, options, on }: { value: T; options: [T, string][]; on: (v: T) => void }) => (
  <div class="seg" role="tablist">
    {options.map(([v, l]) => (
      <button type="button" role="tab" aria-selected={v === value} class={v === value ? "on" : ""} onClick={() => on(v)}>
        {l}
      </button>
    ))}
  </div>
);
export const Toggle = ({
  on,
  set,
  label,
  sub,
  disabled,
}: {
  on: boolean;
  set: (v: boolean) => void;
  label: string;
  sub?: ComponentChildren;
  disabled?: boolean;
}) => (
  <label class={`toggle ${disabled ? "dis" : ""}`}>
    <span>
      <b>{label}</b>
      {sub && <small>{sub}</small>}
    </span>
    <input type="checkbox" role="switch" checked={on} disabled={disabled} onChange={(e) => set((e.target as HTMLInputElement).checked)} />
    <i />
  </label>
);
export function useOnce<T>(f: () => Promise<T>, deps: any[]): [T | null, string | null, () => void] {
  const [v, set] = useState<T | null>(null),
    [e, err] = useState<string | null>(null),
    [n, again] = useState(0);
  useEffect(() => {
    let on = true;
    err(null);
    f().then(
      (x) => on && set(x),
      (x) => on && err(x.message),
    );
    return () => {
      on = false;
    };
  }, [...deps, n]);
  return [v, e, () => again((x) => x + 1)];
}
