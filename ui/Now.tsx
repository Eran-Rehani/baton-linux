import { useState } from "preact/hooks";
import type { Session } from "./shared/types.ts";
import { Badge, Btn, Marks, Meter, Notices, Since } from "./bits.tsx";
import { project, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { PendingCard } from "./Pending.tsx";
import {
  accounts,
  act,
  expiring,
  go,
  indexing,
  isNative,
  isPhone,
  kept,
  list,
  mayAct,
  modal,
  native,
  needs,
  quotas,
  rpc,
  systems,
  toast,
  triggers,
  unread,
  working,
} from "./store.ts";

const strip = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*`_>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
export const Line = ({ s, children }: { s: Session; children?: any }) => (
  <div class="ln">
    <button type="button" class="ln-m" title={project(s.project)} onClick={() => go({ v: "session", uid: s.uid })}>
      <Badge a={s.account} />
      <span class="ln-t">
        <b dir="auto">{s.title}</b>
        <span dir="auto">{s.status === "working" ? s.statusText : strip(s.preview)}</span>
      </span>
      <Marks s={s} />
      <Since s={s} />
    </button>
    {children}
  </div>
);
/** Brings the terminal window of a session that runs outside Baton to the front. */
export async function showTerminal(uid: string) {
  const tty = await act(rpc("tty", { uid }));
  if (tty) native("focusTerminal", { tty });
  else if (tty !== undefined) toast("Its window could not be found", "warn");
}
export const due = (t: { state: string; when: { type: string }; dueAt?: number | null }) =>
  t.state === "missed" ? "Missed" : t.when.type === "session" ? "After another session" : t.dueAt ? when(t.dueAt) : "At the next reset";

export function Now() {
  const [q, set] = useState(""),
    n = needs.value,
    w = working.value,
    u = unread.value,
    bad = systems.value.filter((m) => m.state === "bad" || m.state === "warn"),
    arm = triggers.value.filter((t) => t.state === "armed" || t.state === "missed"),
    recent = list.value.filter((s) => !n.includes(s) && !w.includes(s) && !u.includes(s)).slice(0, 6);
  const say = [
    n.length && `${n.length} ${n.length === 1 ? "needs" : "need"} you`,
    w.length && `${w.length} working`,
    u.length && `${u.length} finished`,
  ];
  const [head = "All quiet", ...rest] = say.filter(Boolean) as string[];
  return (
    <main class="view page">
      <div class="bar" data-drag />
      <div class="now">
        <div class="now-m">
          <header class="ph">
            <h1>
              {head}
              {rest.length > 0 && <span>{rest.join(", ")}</span>}
            </h1>
            {isPhone && <Btn kind="quiet" icon="settings" title="This phone" onClick={() => go({ v: "settings" })} />}
          </header>
          {mayAct.value && (
            <form
              class="askbar"
              onSubmit={(e) => {
                e.preventDefault();
                modal.value = { m: "new", prompt: q };
                set("");
              }}
            >
              <Icon n="spark" s={17} />
              <input value={q} dir="auto" placeholder="Start something" onInput={(e) => set((e.target as any).value)} />
              <Btn kind={q.trim() ? "solid" : "quiet"} type="submit" sm icon="fwd" title="New session (⏎)" />
            </form>
          )}
          <Notices />
          {n.length > 0 && (
            <section>
              {n.map((s) => (
                <div class="need-c" key={s.uid}>
                  <Line s={s}>
                    {s.owner === "external" && isNative && <Btn sm icon="term" title="Show terminal" onClick={() => showTerminal(s.uid)} />}
                  </Line>
                  {s.pending.map((p) => (
                    <PendingCard key={p.id} s={s} p={p} />
                  ))}
                </div>
              ))}
            </section>
          )}
          {w.length > 0 && (
            <section>
              <h2>Working</h2>
              {w.map((s) => (
                <Line key={s.uid} s={s} />
              ))}
            </section>
          )}
          {u.length > 0 && (
            <section>
              <h2>
                Finished
                <Btn sm kind="quiet" icon="check" title="Mark all as read" onClick={() => u.forEach((s) => rpc("read", { uid: s.uid }))} />
              </h2>
              {u.map((s) => (
                <Line key={s.uid} s={s} />
              ))}
            </section>
          )}
          {arm.length > 0 && (
            <section>
              <h2>Scheduled</h2>
              {arm.slice(0, 5).map((t) => (
                <div class="ln">
                  <button type="button" class="ln-m" onClick={() => go({ v: "relay" })}>
                    <Icon n="clock" s={15} />
                    <span class="ln-t">
                      <b dir="auto">{t.label}</b>
                      <span />
                    </span>
                    <time>{due(t)}</time>
                  </button>
                </div>
              ))}
            </section>
          )}
          {recent.length > 0 && (
            <section>
              <h2>Recent</h2>
              {recent.map((s) => (
                <Line key={s.uid} s={s} />
              ))}
            </section>
          )}
          {!list.value.length && <p class="quiet">{indexing.value ? "Reading the history of your agents…" : "No sessions yet"}</p>}
        </div>
        <aside class="now-s">
          <section>
            <h2>
              Capacity
              <Btn sm kind="quiet" icon="fwd" title="Capacity" onClick={() => go({ v: "capacity" })} />
            </h2>
            {quotas.value
              .filter((x) => x.windows.length && accounts.value.some((y) => y.id === x.account))
              .map((x) => (
                <div class="cq">
                  <Badge a={x.account} />
                  <div>
                    {x.windows
                      .filter((y) => !y.scope)
                      .map((y) => (
                        <Meter w={y} first={x.account === expiring.value && y.span > 1000} keep={kept(x.account, y.span)} />
                      ))}
                  </div>
                </div>
              ))}
          </section>
          <section>
            <h2>
              Machines
              <Btn sm kind="quiet" icon="fwd" title="Machines" onClick={() => go({ v: "systems" })} />
            </h2>
            {systems.value
              .filter((m) => m.id === "jobs" && m.state === "info")
              .map((m) => (
                <button type="button" class="sy" title={m.detail} onClick={() => go({ v: "machine", id: "cluster" })}>
                  <Icon n="cluster" s={14} />
                  <span>Cluster</span>
                  <b>{m.value}</b>
                </button>
              ))}
            {bad.map((m) => (
              <button type="button" class="sy" title={m.detail} onClick={() => go({ v: "systems" })}>
                <Icon n="warn" s={14} c={m.state} />
                <span>{m.label}</span>
                <b>{m.value}</b>
              </button>
            ))}
            {!bad.length && systems.value.length > 0 && (
              <div class="sy ok">
                <Icon n="check" s={14} />
                <span>All good</span>
              </div>
            )}
          </section>
        </aside>
      </div>
    </main>
  );
}
