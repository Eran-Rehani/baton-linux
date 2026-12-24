// Settings › iPhone, on the Mac: what is still missing, the switch, pairing, and the phones that may connect.
import { useEffect, useState } from "preact/hooks";
import { Btn, Info, Menu, Toggle } from "./bits.tsx";
import { ago, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { qr } from "./qr.ts";
import { act, clock, isNative, modal, native, nativeCall, phonesTick, rpc, toast } from "./store.ts";

interface Status {
  on: boolean;
  ready: boolean;
  why: string;
  link: string;
  url: string;
  tailscale: { installed: boolean; running: boolean; https: boolean; phones: { name: string; online: boolean }[] };
  pairing: { until: number } | null;
  devices: { id: string; name: string; scope: "view" | "act"; lastSeen: number; details: boolean; push: boolean; online: boolean }[];
  activity: { at: number; device: string; action: string; target: string }[];
}
const DID: Record<string, string> = {
  paired: "Paired",
  send: "Message",
  start: "New session",
  answer: "Answer",
  interrupt: "Stop",
  configure: "Setting",
  handoff: "Hand-off",
  crosscheck: "Cross-check",
  ensemble: "Comparison",
  trigger: "Scheduled",
  takeover: "Took over",
  branch: "Branch",
};
const web = (url: string) => (isNative ? native("openUrl", { url }) : window.open(url, "_blank", "noopener"));
const Step = ({ n, done, title, sub, children }: { n: number; done: boolean; title: string; sub?: string; children?: any }) => (
  <div class={`stp ${done ? "done" : ""}`}>
    <i>{done ? <Icon n="check" s={12} /> : n}</i>
    <div>
      {title}
      {!done && sub && <small>{sub}</small>}
    </div>
    {!done && children}
  </div>
);
function Code({ url, stop }: { url: string; stop: () => void }) {
  const [c, set] = useState<{ code: string; until: number } | null>(null),
    left = c ? Math.max(0, Math.round((c.until - clock.value) / 1000)) : 0,
    pic = qr(url);
  const show = () => act(rpc("pairStart", { scope: "act" })).then((x) => x && set(x));
  useEffect(() => {
    show();
    return () => void rpc("pairCancel").catch(() => {});
  }, []);
  return (
    <div class="pairing">
      <svg viewBox={`0 0 ${pic.size} ${pic.size}`} role="img" aria-label={url}>
        <path d={pic.path} fill="#000" />
      </svg>
      <div>
        <p>1. Scan with your phone's camera</p>
        <p>2. Share › Add to Home Screen, then open Baton there</p>
        <p>3. Enter this code</p>
        <div class="pcode">{c && left ? `${c.code.slice(0, 4)} ${c.code.slice(4)}` : "–"}</div>
        <div class="row">
          <Btn sm onClick={() => (left ? stop() : show())}>
            {left ? "Cancel" : "New code"}
          </Btn>
          <span class="quiet">{left ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : ""}</span>
        </div>
      </div>
    </div>
  );
}
export function PhoneAccess() {
  const [s, set] = useState<Status | null>(null),
    [busy, setBusy] = useState(false),
    [pair, setPair] = useState(false),
    [log, setLog] = useState(false),
    [login, setLogin] = useState<boolean | null>(null);
  const load = () =>
    rpc<Status>("phones").then(
      (x) => {
        set((old) => {
          if (old && x.devices.length > old.devices.length) setPair(false);
          return x;
        });
      },
      () => {},
    );
  useEffect(() => {
    load();
    const t = setInterval(load, 6000);
    addEventListener("focus", load);
    return () => {
      clearInterval(t);
      removeEventListener("focus", load);
    };
  }, [phonesTick.value]);
  useEffect(() => void nativeCall<string>("loginItem").then((v) => setLogin(v == null ? null : v === "on")), []);
  if (!s) return null;
  const t = s.tailscale,
    turn = async (on: boolean) => {
      setBusy(true);
      const x = await act(rpc("phonesOn", { on }));
      if (x) set(x);
      setBusy(false);
      if (!on) setPair(false);
    };
  return (
    <section>
      <h2>
        Phone
        <Info>
          Baton opens on your phone over your own Tailscale network, never over the internet. A paired phone can follow, answer, write,
          start and stop. It cannot open terminals, change settings, trust new folders or give full access.
        </Info>
      </h2>
      {!s.ready && (
        <div class="steps">
          <Step n={1} done={t.running} title="Tailscale on this Mac" sub={t.installed ? "Not connected" : "Not installed"}>
            <Btn sm onClick={() => web("https://tailscale.com/download/mac")}>
              Get it
            </Btn>
          </Step>
          <Step n={2} done={t.phones.length > 0} title="Tailscale on your phone" sub="Install it (Android or iPhone) and sign in with the same account">
            <Btn sm onClick={() => web("https://apps.apple.com/app/tailscale/id1470499037")}>
              App Store
            </Btn>
          </Step>
          <Step n={3} done={t.https} title="HTTPS certificates" sub="This puts the Mac's Tailscale name into a public register">
            <Btn sm onClick={() => web("https://login.tailscale.com/admin/dns")}>
              Open Tailscale
            </Btn>
          </Step>
        </div>
      )}
      <Toggle
        label="Reach Baton from my phone"
        sub={s.on && !s.ready ? s.why || "Starting" : undefined}
        on={s.on}
        disabled={busy}
        set={turn}
      />
      {s.on && s.link && (
        <Btn sm onClick={() => web(s.link)}>
          Allow in Tailscale
        </Btn>
      )}
      {s.devices.map((d) => (
        <div class="dev">
          <Icon n="phone" s={18} />
          <div>
            <b>{d.name}</b>
            <small>
              {[
                d.online ? "Connected" : ago(d.lastSeen) === "now" ? "Just now" : `${ago(d.lastSeen)} ago`,
                d.scope === "view" && "looks only",
                !d.push && "no notifications",
              ]
                .filter(Boolean)
                .join(", ")}
            </small>
          </div>
          <Menu
            button={<Btn kind="quiet" icon="more" title="More" />}
            items={() => [
              { label: "Look and act", on: d.scope === "act", run: () => act(rpc("phoneSet", { id: d.id, scope: "act" })).then(load) },
              { label: "Look only", on: d.scope === "view", run: () => act(rpc("phoneSet", { id: d.id, scope: "view" })).then(load) },
              "-",
              {
                label: "Test notification",
                icon: "bell",
                off: !d.push,
                run: () => act(rpc("phoneTest", { id: d.id }).then(() => toast("Sent"))),
              },
              {
                label: "Remove",
                icon: "x",
                danger: true,
                run: () =>
                  (modal.value = {
                    m: "confirm",
                    title: `Remove ${d.name}?`,
                    text: "It loses access at once and has to be paired again.",
                    ok: "Remove",
                    danger: true,
                    run: () => act(rpc("phoneRemove", { id: d.id })).then(load),
                  }),
              },
            ]}
          />
        </div>
      ))}
      {s.ready &&
        (pair ? (
          <Code url={s.url} stop={() => setPair(false)} />
        ) : (
          <Btn icon="plus" onClick={() => setPair(true)}>
            Pair a phone
          </Btn>
        ))}
      {s.on && login != null && (
        <Toggle
          label="Open Baton at login"
          sub="Otherwise the phone reaches it only after you have opened it"
          on={login}
          set={(v) =>
            nativeCall<string>("loginItem", { set: v }).then((x) => {
              setLogin(x === "on");
              if (v && x !== "on") toast("macOS wants to be asked itself: System Settings › General › Login Items", "warn");
            })
          }
        />
      )}
      {s.activity.length > 0 && (
        <>
          <button type="button" class="tl" aria-expanded={log} onClick={() => setLog(!log)}>
            Phone activity
          </button>
          {log && (
            <div class="acty">
              {s.activity.map((a) => (
                <div>
                  <time>{when(a.at)}</time>
                  <span>{DID[a.action] || a.action}</span>
                  <b dir="auto">{a.target}</b>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
