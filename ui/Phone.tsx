// Baton on the owner's phone: the same views with a tab bar, after pairing with the Mac. The core decides what a phone may do
// (core/remote.ts); this file only leaves out what makes no sense here.
import { effect, signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { Btn, Notices, Toggle } from "./bits.tsx";
import { Icon, Mark } from "./icons.tsx";
import { Page } from "./Pages.tsx";
import { Filter, Row, nearEnd, sections } from "./Sidebar.tsx";
import {
  act,
  armedCount,
  checkNotices,
  commands,
  connect,
  go,
  mayAct,
  modal,
  needs,
  notices,
  online,
  palette,
  presence,
  ready,
  sessions,
  setNotifier,
  toast,
  unread,
  view,
  wake,
  whenRemoved,
  type View,
} from "./store.ts";

interface Me {
  name?: string;
  scope?: "view" | "act";
  details?: boolean;
  push?: boolean;
  /** Public key for notifications. */ key?: string;
  version?: string;
}
export const me = signal<Me | null>(null);
const found = signal(true),
  standalone = matchMedia("(display-mode: standalone)").matches || (navigator as any).standalone === true;
const post = async (path: string, body: unknown = {}) => {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "The Mac did not accept this");
  return j;
};
async function know() {
  try {
    const r = await fetch("/me", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw 0;
    me.value = await r.json();
    mayAct.value = me.value?.scope === "act";
    found.value = true;
    return true;
  } catch {
    found.value = false;
    return false;
  }
}

// ---------------------------------------------------------------- notifications
const quiet = {
  get: () => localStorage.getItem("baton.quiet") === "1",
  set: (v: boolean) => (v ? localStorage.setItem("baton.quiet", "1") : localStorage.removeItem("baton.quiet")),
};
const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function subscribe(ask: boolean): Promise<string | null> {
  const m = me.value;
  if (!m?.key || !("Notification" in window) || !("PushManager" in window)) return null;
  if (ask) {
    quiet.set(false);
    await Notification.requestPermission();
  }
  if (quiet.get()) return null;
  if (Notification.permission !== "granted") return Notification.permission === "denied" ? "off" : "ask";
  const push = (await navigator.serviceWorker.ready).pushManager,
    sub = (await push.getSubscription()) || (await push.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(m.key) }));
  if (!m.push || ask) {
    await post("/push", { sub: sub.toJSON() });
    me.value = { ...me.value, push: true };
  }
  return "on";
}
async function silence() {
  quiet.set(true);
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  await sub?.unsubscribe();
  await post("/push", { sub: null });
  me.value = { ...me.value, push: false };
  notices.value = null;
}
/** Notices of things that are settled by now disappear, and the icon shows what is left. */
function tidy() {
  const n = needs.value.length;
  (navigator as any).setAppBadge?.(n).catch(() => {});
  navigator.serviceWorker?.ready
    .then((r) => r.getNotifications())
    .then((l) =>
      l.forEach((x) => {
        const s = sessions.value.get(x.data?.uid);
        if (s && s.status !== "waiting" && !s.unread) x.close();
      }),
    )
    .catch(() => {});
}

// ---------------------------------------------------------------- start
let wanted = new URLSearchParams(location.search).get("s");
const openWanted = () => {
  if (!wanted || !ready.value) return;
  const u = wanted;
  wanted = null;
  commands.open(u);
};
export async function startPhone() {
  history.replaceState(null, "", "/");
  setNotifier((ask) =>
    subscribe(ask).catch((e) => {
      if (ask) toast(e.message || "Notifications could not be turned on", "error");
      return "ask";
    }),
  );
  const out = () => {
    ready.value = false;
    me.value = {};
  };
  whenRemoved(out, async () => {
    if ((await know()) && !me.value?.scope) out();
  });
  navigator.serviceWorker?.register("/sw.js").catch(() => {});
  navigator.serviceWorker?.addEventListener("message", (e) => {
    wanted = e.data?.open || null;
    openWanted();
  });
  const fit = () => {
    const v = visualViewport!,
      r = document.documentElement;
    r.style.setProperty("--vh", `${Math.round(v.height)}px`);
    r.classList.toggle("keys", innerHeight - v.height > 120);
    if (scrollY) scrollTo(0, 0); // the keyboard pushes the page up; the layout already made room for it
  };
  visualViewport?.addEventListener("resize", fit);
  visualViewport?.addEventListener("scroll", fit);
  fit();
  document.addEventListener("visibilitychange", () => {
    presence();
    if (document.visibilityState !== "visible") return;
    if (!found.value || !me.value?.scope) return void enter();
    wake();
    checkNotices();
    know(); // rights may have changed on the Mac
  });
  effect(() => {
    if (ready.value) openWanted();
  });
  effect(() => {
    needs.value;
    unread.value;
    if (ready.value) tidy();
  });
  await enter();
}
let again: any = 0,
  entering: Promise<void> | null = null;
/** Asks who we are and connects. Several reasons to do so at the same moment share one attempt. */
const enter = () => (entering ??= enter1().finally(() => (entering = null)));
async function enter1() {
  clearTimeout(again);
  if (!(await know())) return void (again = setTimeout(enter, 6000));
  if (me.value?.scope) {
    connect();
    checkNotices();
  }
}

// ---------------------------------------------------------------- screens
const Hello = ({ title, children }: { title: string; children?: ComponentChildren }) => (
  <main class="hello">
    <Mark s={56} />
    <h1>{title}</h1>
    {children}
  </main>
);
function Pair() {
  const [code, set] = useState(""),
    [err, setErr] = useState(""),
    [busy, setBusy] = useState(false),
    [here, setHere] = useState(standalone || !/iPhone|iPad/.test(navigator.userAgent));
  const send = async (c: string) => {
    setBusy(true);
    setErr("");
    try {
      await post("/pair", {
        code: c,
        name: /iPad/.test(navigator.userAgent)
          ? "iPad"
          : /iPhone/.test(navigator.userAgent)
            ? "iPhone"
            : /Android/.test(navigator.userAgent)
              ? "Android"
              : "Phone",
      });
      await enter();
    } catch (e: any) {
      setErr(e.message);
      set("");
    }
    setBusy(false);
  };
  if (!here)
    return (
      <Hello title="Put Baton on your Home Screen">
        <ol>
          <li>
            Tap <Icon n="share" s={18} /> Share
          </li>
          <li>Add to Home Screen</li>
          <li>Open Baton there</li>
        </ol>
        <button type="button" class="tl" onClick={() => setHere(true)}>
          Stay in the browser, without notifications
        </button>
      </Hello>
    );
  return (
    <Hello title="Enter the code from your Mac">
      <p>Baton › Settings › iPhone</p>
      <input
        class="field code"
        inputMode="numeric"
        autocomplete="one-time-code"
        aria-label="Code"
        placeholder="0000 0000"
        maxLength={9}
        value={code}
        disabled={busy}
        onInput={(e) => {
          const d = (e.target as HTMLInputElement).value.replace(/\D/g, "").slice(0, 8);
          set(d.length > 4 ? `${d.slice(0, 4)} ${d.slice(4)}` : d);
          if (d.length === 8) send(d);
        }}
      />
      {busy ? <span class="spin" /> : <p class="need-t">{err || " "}</p>}
    </Hello>
  );
}
const TABS: [View["v"], string, string][] = [
  ["now", "now", "Now"],
  ["sessions", "sessions", "Sessions"],
  ["relay", "relay", "Relay"],
  ["capacity", "capacity", "Capacity"],
  ["systems", "systems", "Machines"],
];
const Tabs = () => {
  const v = view.value.v;
  return (
    <nav class="tabs">
      {TABS.map(([to, icon, label]) => {
        const n = to === "now" ? needs.value.length || unread.value.length : to === "relay" ? armedCount.value : 0;
        return (
          <button type="button" class={v === to ? "on" : ""} aria-current={v === to} onClick={() => go({ v: to } as View)}>
            <Icon n={icon} s={21} />
            {label}
            {n > 0 && <span class={`cnt ${to === "now" ? (needs.value.length ? "need" : "live") : ""}`}>{n}</span>}
          </button>
        );
      })}
    </nav>
  );
};
export const Sessions = () => (
  <main class="view page" onScroll={nearEnd}>
    <div class="pg">
      <header class="ph">
        <h1>Sessions</h1>
        <div class="row">
          <Filter />
          <Btn kind="quiet" icon="search" title="Search" onClick={() => (palette.value = true)} />
          {me.value?.scope === "act" && <Btn kind="quiet" icon="plus" title="New session" onClick={() => (modal.value = { m: "new" })} />}
        </div>
      </header>
      {sections().map(([t, l]) => (
        <section key={t}>
          <h2>{t}</h2>
          {l.map((s) => (
            <Row key={s.uid} s={s} />
          ))}
        </section>
      ))}
    </div>
  </main>
);
export const ThisPhone = () => {
  const m = me.value || {};
  return (
    <Page title="This phone">
      <section>
        <Notices />
        <Toggle label="Notifications" on={!!m.push} set={(v) => act(v ? checkNotices(true) : silence())} />
        <Toggle
          label="Show message text"
          sub="Also on the lock screen"
          disabled={!m.push}
          on={!!m.details}
          set={(v) => act(post("/push", { details: v }).then(() => (me.value = { ...me.value, details: v })))}
        />
      </section>
      <section>
        <dl>
          <dt>Name</dt>
          <dd>{m.name}</dd>
          <dt>May</dt>
          <dd>{m.scope === "act" ? "Look and act" : "Look only"}</dd>
          <dt>Version</dt>
          <dd>{m.version}</dd>
        </dl>
      </section>
      <Btn
        kind="stop"
        onClick={() =>
          (modal.value = {
            m: "confirm",
            title: "Remove this phone?",
            text: "It has to be paired again to reach Baton.",
            ok: "Remove",
            danger: true,
            run: () =>
              act(
                silence()
                  .catch(() => {})
                  .then(() => post("/leave"))
                  .then(() => location.reload()),
              ),
          })
        }
      >
        Remove this phone
      </Btn>
    </Page>
  );
};
/** Everything around the current view. */
export function PhoneFrame({ children }: { children: ComponentChildren }) {
  if (!found.value)
    return (
      <Hello title="Your Mac is not reachable">
        <p>It may be asleep, or Tailscale is off on this phone.</p>
        <Btn onClick={() => enter()}>Try again</Btn>
      </Hello>
    );
  if (me.value && !me.value.scope) return <Pair />;
  if (!ready.value) return <main class="hello">{online.value || !me.value ? <Mark s={56} /> : <span class="spin" />}</main>;
  const deep = ["session", "ensemble", "machine"].includes(view.value.v);
  return (
    <>
      {children}
      {!deep && <Tabs />}
    </>
  );
}
