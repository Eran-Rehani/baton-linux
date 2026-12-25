import { useMemo, useState } from "preact/hooks";
import type { Ensemble, Monitor, Quota, Reserve, Session } from "./shared/types.ts";
import { Badge, Beat, Btn, Empty, Info, Menu, Meter, Notices, Seg, State, Toggle, useOnce } from "./bits.tsx";
import { Bars, Lines } from "./Charts.tsx";
import { ago, model, num, plural, project, span, tilde, usd, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { due } from "./Now.tsx";
import { PendingCard } from "./Pending.tsx";
import { PhoneAccess } from "./PhoneAccess.tsx";
import { copy, Md } from "./Transcript.tsx";
import { ModelPick } from "./Composer.tsx";
import {
  acc,
  accounts,
  act,
  clock,
  disk,
  ensembles,
  expiring,
  go,
  guarded,
  isPhone,
  kept,
  links,
  modal,
  openDiskSettings,
  prefs,
  quotas,
  rpc,
  sessions,
  triggers,
  version,
} from "./store.ts";
export const Page = ({ title, info, acts, children }: { title: string; info?: string; acts?: any; children: any }) => (
  <main class="view page">
    <div class="bar" data-drag />
    <div class="pg">
      <header class="ph">
        <h1>
          {title}
          {info && <Info>{info}</Info>}
        </h1>
        <div class="row">{acts}</div>
      </header>
      {children}
    </div>
  </main>
);

// ---------------------------------------------------------------- capacity
export function Capacity() {
  const [busy, set] = useState(false),
    refresh = async () => {
      set(true);
      await act(rpc("refreshQuota"));
      set(false);
    };
  return (
    <Page
      title="Capacity"
      info="What is left on each subscription, from AI Quota Bar and from running sessions. The one that resets soonest is highlighted: use it first, before it expires. Refreshing uses no quota. Faded values are older than 30 minutes."
      acts={
        <>
          {isPhone ? (
            <Btn kind="quiet" icon="insights" title="Insights" onClick={() => go({ v: "insights" })} />
          ) : (
            <Btn kind="quiet" icon="ext" title="Open AI Quota Bar" onClick={() => act(rpc("quotabar"))} />
          )}
          <Btn kind="quiet" icon="refresh" title="Refresh" busy={busy} onClick={refresh} />
        </>
      }
    >
      {quotas.value.map((q) => (
        <CapRow key={q.account} q={q} />
      ))}
    </Page>
  );
}
function CapRow({ q }: { q: Quota }) {
  const a = acc(q.account)!,
    [h] = useOnce<any[]>(() => rpc("quotaHistory", { account: q.account, hours: 24 * 7 }), [q.account, Math.floor(q.at / 300e3)]),
    use = [...sessions.value.values()].filter((s) => s.account === a.id && (s.status === "working" || s.status === "waiting")),
    ser = useMemo(
      () =>
        q.windows
          .filter((w) => !w.scope)
          .map((w) => ({
            name: w.label,
            main: w.span > 1000,
            pts: (h || []).filter((x) => x.id === w.id).map((x) => [x.at, 100 - x.used] as [number, number]),
          }))
          .filter((s) => s.pts.length > 1),
      [h],
    );
  return (
    <article class="cap">
      <header>
        <Badge a={a.id} />
        <b>{a.label}</b>
        <span>{q.plan || (a.group === "institutional" ? "Company" : "")}</span>
        <span class="sp" />
        {q.overage && <span class="tag bad">Paid usage</span>}
        {use.length > 0 && (
          <span class="mst" title={`${plural(use.length, "agent")} using it now`}>
            <Beat />
            {use.length}
          </span>
        )}
        {q.loginExpires && q.loginExpires - clock.value < 4 * 86400e3 && (
          <Btn sm icon="term" onClick={() => act(rpc("terminal", { account: a.id }))}>
            Sign in before {when(q.loginExpires)}
          </Btn>
        )}
      </header>
      {q.windows.length ? (
        <div class="cap-b">
          <div class="cap-m">
            {q.windows.map((w) => (
              <Meter w={w} wide first={q.account === expiring.value && w.span > 1000 && !w.scope} keep={kept(q.account, w.span)} />
            ))}
          </div>
          {ser.length > 0 && (
            <div class="cap-c">
              <Lines series={ser} color={a.color} label={`${a.label}: share left, last 7 days`} />
            </div>
          )}
        </div>
      ) : (
        <p class="quiet">{q.note}</p>
      )}
    </article>
  );
}

// ---------------------------------------------------------------- relay
const Mini = ({ uid }: { uid: string }) => {
  const s = sessions.value.get(uid);
  return s ? (
    <button type="button" class="mini" onClick={() => go({ v: "session", uid })}>
      <Badge a={s.account} />
      <span dir="auto">{s.title}</span>
      <State s={s} />
    </button>
  ) : (
    <span class="quiet">Removed</span>
  );
};
const WORD: Record<string, [string, string]> = {
  handoff: ["handoff", "Handed off to"],
  check: ["shield", "Checked by"],
  branch: ["branch", "Branched into"],
  move: ["fwd", "Moved to"],
};
export function Relay() {
  const l = links.value
      .filter((x) => WORD[x.kind])
      .slice()
      .reverse()
      .slice(0, 30),
    t = triggers.value,
    live = t.filter((x) => x.state === "armed" || x.state === "missed"),
    done = t.filter((x) => !live.includes(x)).slice(0, 8),
    e = ensembles.value;
  return (
    <Page
      title="Relay"
      info="Work that involves more than one agent: comparisons, hand-offs, cross-checks, and messages that wait for the right moment."
      acts={
        <Btn icon="compare" onClick={() => (modal.value = { m: "new", multi: true })}>
          Compare
        </Btn>
      }
    >
      {live.length + done.length > 0 && (
        <section>
          <h2>Scheduled</h2>
          {live.map((x) => (
            <div class="ln">
              <span class="ln-m">
                <Icon n="clock" s={15} />
                <span class="ln-t">
                  <b dir="auto">{x.label}</b>
                  <span dir="auto">{x.do.type === "send" ? sessions.value.get(x.do.uid)?.title : ""}</span>
                </span>
                <time>{due(x)}</time>
              </span>
              <Btn sm icon="send" title="Send now" onClick={() => act(guarded((confirm) => rpc("fireTrigger", { id: x.id, confirm })))} />
              <Btn sm kind="quiet" icon="x" title="Cancel" onClick={() => act(rpc("cancelTrigger", { id: x.id }))} />
            </div>
          ))}
          {done.map((x) => (
            <div class="ln dim">
              <span class="ln-m" title={x.state === "failed" ? x.error : undefined}>
                <Icon n={x.state === "fired" ? "check" : x.state === "failed" ? "warn" : "x"} s={15} />
                <span class="ln-t">
                  <b dir="auto">{x.label}</b>
                  <span>{x.state === "failed" ? x.error : ""}</span>
                </span>
                <time>{x.state === "fired" ? when(x.firedAt!) : x.state === "failed" ? "Failed" : "Cancelled"}</time>
              </span>
              <Btn sm kind="quiet" icon="x" title="Remove" onClick={() => act(rpc("cancelTrigger", { id: x.id }))} />
            </div>
          ))}
        </section>
      )}
      {e.length > 0 && (
        <section>
          <h2>Comparisons</h2>
          {e.map((x) => (
            <div class="ln">
              <button type="button" class="ln-m" onClick={() => go({ v: "ensemble", id: x.id })}>
                <Icon n="compare" s={15} />
                <span class="ln-t">
                  <b dir="auto">{x.title}</b>
                  <span>{project(x.project)}</span>
                </span>
                <span class="row">
                  {x.members.map((m) => {
                    const s = sessions.value.get(m);
                    return s ? (
                      <span class="mst">
                        <Badge a={s.account} />
                        <State s={s} />
                      </span>
                    ) : null;
                  })}
                </span>
                <time>{ago(x.at)}</time>
              </button>
            </div>
          ))}
        </section>
      )}
      {l.length > 0 && (
        <section>
          <h2>Between agents</h2>
          {l.map((x) => (
            <div class="lk">
              <Mini uid={x.from} />
              <span title={WORD[x.kind][1]}>
                <Icon n={WORD[x.kind][0]} s={15} />
              </span>
              <Mini uid={x.to} />
              <time>{ago(x.at)}</time>
            </div>
          ))}
        </section>
      )}
      {!live.length && !done.length && !e.length && !l.length && (
        <Empty icon="relay" title="Nothing yet">
          Compare agents, hand work over, or send a message later.
        </Empty>
      )}
    </Page>
  );
}
function Member({ uid, e }: { uid: string; e: Ensemble }) {
  const s = sessions.value.get(uid),
    [text] = useOnce<string>(() => rpc("result", { uid }), [uid, s?.status, s?.updated]);
  if (!s) return null;
  return (
    <article class={`mem ${e.winner === uid ? "win" : ""}`}>
      <header>
        <Badge a={s.account} name />
        <span class="quiet">{model(s.model)}</span>
        <span class="sp" />
        <State s={s} />
        {s.status === "working" && s.since ? <span class="ms">{span(clock.value - s.since)}</span> : null}
      </header>
      <div class="mem-b">
        {s.pending.map((p) => (
          <PendingCard s={s} p={p} />
        ))}
        {text ? (
          <Md text={text} cwd={s.cwd} />
        ) : (
          <p class="quiet" dir="auto">
            {s.status === "idle" ? "No answer" : s.statusText || "Working"}
          </p>
        )}
      </div>
      <footer>
        <Btn
          sm
          kind={e.winner === uid ? "on" : "quiet"}
          icon="check"
          title="Mark as the best answer"
          onClick={() => act(rpc("winner", { id: e.id, uid }))}
        >
          Best
        </Btn>
        <span class="sp" />
        <Btn sm kind="quiet" icon="copy" title="Copy" onClick={() => copy(text || "")} />
        <Btn sm kind="quiet" icon="fwd" title="Open" onClick={() => go({ v: "session", uid })} />
      </footer>
    </article>
  );
}
export function EnsembleView({ id }: { id: string }) {
  const e = ensembles.value.find((x) => x.id === id);
  if (!e)
    return (
      <Page title="Comparison">
        <Empty icon="compare" title="Removed" />
      </Page>
    );
  const busy = e.members.some((m) => ["working", "waiting", "starting"].includes(sessions.value.get(m)?.status || ""));
  return (
    <main class="view ens">
      <header class="bar" data-drag>
        <div class="ttl">
          <h1 dir="auto">{e.title}</h1>
          <div class="sub" title={e.isolated ? "Each agent works in its own copy" : "The agents only read"}>
            {project(e.project)}
          </div>
        </div>
        <div class="acts">
          {e.synthesis && sessions.value.has(e.synthesis) && (
            <Btn onClick={() => go({ v: "session", uid: e.synthesis! })}>Combined answer</Btn>
          )}
          <Btn
            kind="solid"
            icon="spark"
            disabled={busy}
            title={busy ? "When every agent has finished" : "One answer from all of them"}
            onClick={() => (modal.value = { m: "synth", id })}
          >
            Combine
          </Btn>
          <Menu
            button={<Btn kind="quiet" icon="more" title="More" />}
            items={() => [
              { label: "Copy the request", icon: "copy", run: () => copy(e.prompt) },
              {
                label: "Remove, keep the sessions",
                icon: "x",
                run: () => {
                  act(rpc("dropEnsemble", { id }));
                  go({ v: "relay" });
                },
              },
            ]}
          />
        </div>
      </header>
      <div class="mems">
        {e.members.map((m) => (
          <Member key={m} uid={m} e={e} />
        ))}
      </div>
    </main>
  );
}

// ---------------------------------------------------------------- insights
export function Insights() {
  const [days, set] = useState("30"),
    [by, setBy] = useState<"cost" | "tokens">("cost"),
    [d, e] = useOnce<any>(() => rpc("insights", { days: +days }), [days]),
    order = accounts.value.map((a) => a.id),
    val = (x: any) => (by === "cost" ? x.cost : x.tokens),
    fmt = by === "cost" ? usd : num;
  const bars = useMemo(() => {
    if (!d) return null;
    const m = new Map<string, Record<string, number>>(),
      n = +days,
      today = new Date();
    const first = d.days.reduce((a: string, x: any) => (x.day < a ? x.day : a), "9999");
    const start = n ? new Date(today.getFullYear(), today.getMonth(), today.getDate() - n + 1) : new Date(first + "T00:00");
    for (const t = start; t <= today && m.size < 400; t.setDate(t.getDate() + 1))
      m.set(`${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`, {});
    for (const x of d.days) {
      const r = m.get(x.day);
      if (r) r[x.account] = val(x);
    }
    return [...m].map(([day, v]) => ({ day, v }));
  }, [d, by]);
  const T = ({ title, rows, name }: { title: string; rows: any[]; name: (r: any) => any }) => {
    const mx = Math.max(...rows.map(val), 1e-9);
    return (
      <section class="tb">
        <h2>{title}</h2>
        <table>
          <tbody>
            {rows
              .slice()
              .sort((a, b) => val(b) - val(a))
              .slice(0, 10)
              .map((r) => (
                <tr title={`${num(r.tokens)} tokens, ${plural(r.msgs, "response")}`}>
                  <td>{name(r)}</td>
                  <td class="bar-c">{val(r) > 0 && <i style={{ width: `${(val(r) / mx) * 100}%` }} />}</td>
                  <td class="n">{by === "cost" && !r.cost && r.unpriced ? "no price" : fmt(val(r))}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </section>
    );
  };
  return (
    <Page
      title="Insights"
      info="Every token your agents used on this Mac, subagents included. The price is what it would cost at API list prices; your plans are flat fees. OpenCode reports its own costs. Codex stores no token counts per day, so it is missing."
      acts={
        <>
          <Seg
            value={by}
            options={[
              ["cost", "Price"],
              ["tokens", "Tokens"],
            ]}
            on={setBy}
          />
          <Seg
            value={days}
            options={[
              ["7", "7d"],
              ["30", "30d"],
              ["90", "90d"],
              ["0", "All"],
            ]}
            on={set}
          />
        </>
      }
    >
      {e ? (
        <p class="quiet">{e}</p>
      ) : !d ? (
        <div class="skel">
          <i />
          <i />
        </div>
      ) : !d.total ? (
        <Empty icon="insights" title="No usage" />
      ) : (
        <>
          <div class="kpis">
            <div>
              <b>{usd(d.total.cost)}</b>
              <span title={d.total.unpriced ? `${plural(d.total.unpriced, "response")} without a known price not included` : undefined}>
                at API prices{d.total.unpriced ? "*" : ""}
              </span>
            </div>
            <div>
              <b>{num(d.total.tokens)}</b>
              <span>tokens</span>
            </div>
            <div>
              <b>{Math.round((d.total.cached / Math.max(1, d.total.tokens)) * 100)}%</b>
              <span>cached</span>
            </div>
            <div>
              <b>{d.total.sessions}</b>
              <span>sessions</span>
            </div>
          </div>
          <Bars data={bars!} keys={order.filter((k) => d.accounts.some((a: any) => a.key === k))} fmt={fmt} />
          <div class="cols2">
            <T title="Projects" rows={d.projects} name={(r) => <span title={r.key}>{project(r.key)}</span>} />
            <T title="Models" rows={d.models} name={(r) => model(r.key)} />
          </div>
          <T
            title="Sessions"
            rows={d.sessions}
            name={(r) => (
              <button type="button" class="tl" onClick={() => go({ v: "session", uid: r.key })}>
                <Badge a={r.account} />
                <span dir="auto">{r.title}</span>
              </button>
            )}
          />
          {d.total.unpriced > 0 && <p class="quiet">* {plural(d.total.unpriced, "response")} without a known price not included</p>}
        </>
      )}
    </Page>
  );
}

/** One monitored thing on one line; what it means and what can be done opens below it. */
export function Mon({ m }: { m: Monitor }) {
  const [open, set] = useState(false);
  const run = (id: string) => {
    if (id.startsWith("copy:")) copy(id.slice(5));
    else if (id === "quotabar") act(rpc("quotabar"));
    else if (id.startsWith("login:")) act(rpc("terminal", { account: id.slice(6) }));
  };
  return (
    <>
      <button type="button" class={`mon ${m.state}`} aria-expanded={open} onClick={() => set(!open)}>
        <Icon n={m.state === "ok" ? "check" : m.state === "off" ? "x" : m.state === "info" ? "info" : "warn"} s={14} />
        <b>{m.label}</b>
        <span>{m.value}</span>
      </button>
      {open && (
        <div class="mon-d">
          {m.detail && <div class="pre">{m.detail}</div>}
          <div class="row">
            {m.at ? <span>{ago(m.at) === "now" ? "Just now" : `${ago(m.at)} ago`}</span> : null}
            {m.path && (
              <button type="button" class="tl" onClick={() => act(rpc("reveal", { path: m.path }))}>
                Show file
              </button>
            )}
            {m.link && sessions.value.has(m.link) && (
              <button type="button" class="tl" onClick={() => go({ v: "session", uid: m.link! })}>
                Open session
              </button>
            )}
            {m.action && (
              <button type="button" class="tl" onClick={() => run(m.action!.id)}>
                {m.action.label}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- settings
export function Settings() {
  const p = prefs.value!,
    set = (x: any) => act(rpc("prefs", x));
  const ord = accounts.value.map((a) => a.id),
    move = (i: number, d: number) => {
      const o = ord.slice();
      [o[i], o[i + d]] = [o[i + d], o[i]];
      act(rpc("account", { id: ord[i], set: {}, order: o }));
    };
  return (
    <Page title="Settings">
      <section>
        <h2>
          New sessions
          <Info>
            The model, effort and permission level a new session starts with. Each agent keeps its own login; Baton never sees it.
          </Info>
        </h2>
        {accounts.value.map((a, i) => {
          const d = p.defaults[a.id] || {};
          return (
            <div class="acc">
              <Badge a={a.id} />
              <div class="acc-t" title={a.policy?.note || tilde(a.configDir || (a.provider === "claude" ? "~/.claude" : a.bin))}>
                <b>{a.label}</b>
                {!a.installed && <small class="quiet"> not installed</small>}
              </div>
              {a.installed && a.enabled && (
                <div class="row">
                  <ModelPick
                    up={false}
                    account={a.id}
                    model={d.model || ""}
                    effort={d.effort || ""}
                    access={d.access || "ask"}
                    set={(x) => set({ defaults: { ...p.defaults, [a.id]: { ...d, ...x } } })}
                  />
                </div>
              )}
              <Btn sm kind="quiet" icon="up" title="Move up" disabled={!i} onClick={() => move(i, -1)} />
              <Btn sm kind="quiet" icon="down" title="Move down" disabled={i === accounts.value.length - 1} onClick={() => move(i, 1)} />
              <Toggle label="" on={a.enabled} set={(v) => act(rpc("account", { id: a.id, set: { enabled: v } }))} />
            </div>
          );
        })}
      </section>
      <section>
        <h2>Safety</h2>
        <Toggle label="Stop before paid overage" on={p.overageBreaker} set={(v) => set({ overageBreaker: v })} />
        <Toggle
          label="Show pay-per-token models"
          sub="Baton still asks before using one"
          on={p.allowMetered}
          set={(v) => set({ allowMetered: v })}
        />
        {accounts.value
          .filter((a) => p.reserve[a.id])
          .map((a) => {
            const r = p.reserve[a.id],
              pick = (k: keyof Reserve) => (
                <Seg value={String(r[k])} options={FLOORS} on={(v) => set({ reserve: { ...p.reserve, [a.id]: { ...r, [k]: +v } } })} />
              );
            return (
              <div class="toggle">
                <span>
                  <b>Keep {a.label} for me</b>
                  <small>Agents stop here and ask first</small>
                </span>
                <div class="floors">
                  Week {pick("week")}
                  5-hour {pick("five")}
                </div>
              </div>
            );
          })}
      </section>
      <section>
        <h2>Agents</h2>
        <div class="toggle">
          <span>
            <b>Put idle agents to sleep</b>
            <small>The next message wakes them</small>
          </span>
          <Seg
            value={String(p.hibernateMin)}
            options={[
              ["5", "5 min"],
              ["10", "10 min"],
              ["30", "30 min"],
              ["0", "Never"],
            ]}
            on={(v) => set({ hibernateMin: +v })}
          />
        </div>
        <Toggle
          label="Go on after a limit resets"
          sub="By itself, up to three times in a row, when the reset is less than a day away"
          on={p.goOn}
          set={(v) => set({ goOn: v })}
        />
        {disk.value && /Mac/i.test(navigator.platform) && (
          <div class="toggle">
            <span>
              <b>
                Use all folders{" "}
                <Info>
                  macOS asks for Desktop, Documents, other disks and the data of other apps one by one. With “Full Disk Access” it asks no
                  more. That holds for every agent in Baton, also for mail and messages on this Mac. Baton has to be opened again
                  afterwards.
                </Info>
              </b>
              <small>{disk.value === "on" ? "macOS asks no more" : "macOS asks for each of them once"}</small>
            </span>
            <Btn sm onClick={openDiskSettings}>
              {disk.value === "on" ? "Change" : "Allow in macOS"}
            </Btn>
          </div>
        )}
        <Toggle label="Stay awake while agents work" sub="On the power adapter" on={p.keepAwake} set={(v) => set({ keepAwake: v })} />
      </section>
      <section>
        <h2>Notifications</h2>
        <Notices />
        <Toggle label="Needs me" on={p.notify.needs} set={(v) => set({ notify: { ...p.notify, needs: v } })} />
        <Toggle label="Finished" on={p.notify.done} set={(v) => set({ notify: { ...p.notify, done: v } })} />
        <Toggle label="Also for sessions in terminals" on={p.notify.external} set={(v) => set({ notify: { ...p.notify, external: v } })} />
        <Toggle label="Hide message text" on={p.privacy} set={(v) => set({ privacy: v })} />
      </section>
      <PhoneAccess />
      <section>
        <h2>Appearance</h2>
        <div class="toggle">
          <span>
            <b>Theme</b>
          </span>
          <Seg
            value={p.theme}
            options={[
              ["system", "System"],
              ["light", "Light"],
              ["dark", "Dark"],
            ]}
            on={(v) => set({ theme: v })}
          />
        </div>
        <div class="toggle">
          <span>
            <b>Text size</b>
          </span>
          <Seg
            value={String(p.fontScale)}
            options={[
              ["0.92", "Small"],
              ["1", "Normal"],
              ["1.1", "Large"],
            ]}
            on={(v) => set({ fontScale: +v })}
          />
        </div>
      </section>
      <Archived />
      <p class="quiet">
        Baton {version.value} ·{" "}
        <button
          type="button"
          class="tl"
          onClick={() =>
            act(
              rpc("reveal", {
                path: /Mac/i.test(navigator.platform) ? "~/Library/Application Support/Baton" : "~/.local/share/baton",
              }),
            )
          }
        >
          Show data
        </button>
      </p>
    </Page>
  );
}
const FLOORS: [string, string][] = [
  ["0", "Off"],
  ["10", "10%"],
  ["20", "20%"],
  ["30", "30%"],
  ["50", "50%"],
];
const Archived = () => {
  const l = [...sessions.value.values()].filter((s: Session) => s.archived),
    [open, set] = useState(false);
  return l.length ? (
    <section>
      <h2>
        <button type="button" class="tl" aria-expanded={open} onClick={() => set(!open)}>
          Archived ({l.length})
        </button>
      </h2>
      {open &&
        l.slice(0, 60).map((s) => (
          <div class="ln">
            <button type="button" class="ln-m" onClick={() => go({ v: "session", uid: s.uid })}>
              <Badge a={s.account} />
              <span class="ln-t">
                <b dir="auto">{s.title}</b>
              </span>
              <time>{ago(s.updated)}</time>
            </button>
            <Btn sm kind="quiet" icon="back" title="Restore" onClick={() => act(rpc("archive", { uid: s.uid, v: false }))} />
          </div>
        ))}
    </section>
  ) : null;
};
