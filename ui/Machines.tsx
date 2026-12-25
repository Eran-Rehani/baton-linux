// The owner's machines: an overview, and one page per machine with its jobs, files and terminal.
import { useEffect, useRef, useState } from "preact/hooks";
import type { Entry, Job, Machine } from "./shared/machines/types.ts";
import type { Monitor } from "./shared/types.ts";
import { Btn, Empty, Menu, Seg, useOnce } from "./bits.tsx";
import { Sheet } from "./Dialogs.tsx";
import { ago, num, plural, span } from "./format.ts";
import { Icon } from "./icons.tsx";
import { Mon, Page } from "./Pages.tsx";
import { Term, running } from "./Terminal.tsx";
import { act, go, goBack, isPhone, machines, modal, rpc, systems, toast, watches } from "./store.ts";

const gb = (n: number) =>
  n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e10 ? `${Math.round(n / 1e9)} GB` : `${(n / 1e9).toFixed(1)} GB`;
const size = (n: number) =>
  n >= 1e9 ? gb(n) : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
const ICON: Record<Machine["kind"], string> = { mac: "laptop", windows: "desktop", linux: "handheld", slurm: "cluster" };
const DOT: Record<Machine["state"], string> = { on: "up", off: "down", locked: "lock", new: "down" };
const word = (m: Machine) =>
  m.state === "on" ? "" : m.state === "locked" ? "Locked" : m.state === "off" ? "Offline" : m.busy ? "" : "Not asked yet";
/** While a page shows machines they are asked again; the core decides how often it really asks. */
function useLook(id?: string) {
  useEffect(() => {
    const f = () => rpc("machines", { id }).catch(() => {});
    f();
    const t = setInterval(() => document.visibilityState === "visible" && f(), 6000);
    return () => clearInterval(t);
  }, [id]);
}
const Stat = ({ name, v, text, low }: { name: string; v: number; text: string; low?: boolean }) => (
  <div class={`stat ${low ? "low" : ""}`}>
    <span>{name}</span>
    <div class="mb-t">
      <i style={{ width: `${Math.min(100, Math.max(0, v * 100))}%` }} />
    </div>
    <b>{text}</b>
  </div>
);
/** Load, memory, graphics and disks. Bars show what is in use. */
function Stats({ m, all }: { m: Machine; all?: boolean }) {
  const g = m.gpus || [],
    d = (m.disks || []).filter((x) => x.total > 0),
    tight = [...d].sort((a, b) => a.free / a.total - b.free / b.total)[0];
  return (
    <div class={`stats ${all ? "big" : ""}`}>
      {m.cpu && <Stat name="CPU" v={m.cpu.load} text={`${Math.round(m.cpu.load * 100)}%`} />}
      {m.mem && (
        <Stat
          name="RAM"
          v={m.mem.used / m.mem.total}
          text={all ? `${gb(m.mem.used)} of ${gb(m.mem.total)}` : `${Math.round((m.mem.used / m.mem.total) * 100)}%`}
        />
      )}
      {g.map((x) => (
        <Stat
          name="GPU"
          v={(x.load || 0) / 100}
          text={[`${x.load ?? 0}%`, all && x.temp && `${x.temp} °C`, all && x.watts && `${Math.round(x.watts)} W`]
            .filter(Boolean)
            .join(" · ")}
        />
      ))}
      {all &&
        g.map((x) => (x.total ? <Stat name="VRAM" v={(x.used || 0) / x.total} text={`${gb(x.used || 0)} of ${gb(x.total)}`} /> : null))}
      {(all ? d : tight ? [tight] : []).map((x) => (
        <Stat
          name={x.name.length > 6 || x.name === "/" ? "Disk" : x.name}
          v={1 - x.free / x.total}
          low={x.free / x.total < 0.08}
          text={`${gb(x.free)} free`}
        />
      ))}
    </div>
  );
}
const count = (m: Machine, s: Job["state"]) => (m.jobs || []).filter((j) => j.state === s).length;
const Card = ({ m }: { m: Machine }) => (
  <button type="button" class={`mc ${m.state === "on" ? "" : "off"}`} onClick={() => go({ v: "machine", id: m.id })}>
    <span class="mc-h">
      <Icon n={ICON[m.kind]} s={18} />
      <b>{m.name}</b>
      <small>{m.busy && !m.at ? <span class="spin" /> : word(m)}</small>
      <span class={`dot ${DOT[m.state]}`} />
    </span>
    {m.state === "on" && <Stats m={m} />}
    {m.jobs && m.state === "on" && (
      <span class="jc">
        <span title="Running">
          <span class="dot up" />
          <b>{count(m, "running")}</b>
        </span>
        <span title="Waiting">
          <Icon n="clock" s={13} />
          <b>{count(m, "waiting")}</b>
        </span>
        {count(m, "failed") > 0 && (
          <span class="need-t" title="Failed">
            <Icon n="x" s={12} />
            {count(m, "failed")}
          </span>
        )}
      </span>
    )}
  </button>
);
export function Systems() {
  useLook();
  const g = new Map<string, Monitor[]>();
  // What a card above already says is not repeated; a problem always is.
  const said = (m: Monitor) =>
    (m.group === "This Mac" || m.group === "This Machine" || m.id === "jobs" || m.id === "cluster") &&
    m.state !== "warn" &&
    m.state !== "bad";
  for (const m of systems.value) if (!said(m)) g.get(m.group)?.push(m) ?? g.set(m.group, [m]);
  const [out, setOut] = useState<string | null>(null),
    [busy, set] = useState("");
  const check = async (id: string) => {
    set(id);
    const r = await act(rpc("check", { id }));
    set("");
    if (r) setOut(r.out);
  };
  return (
    <Page
      title="Machines"
      info="Your computers over your own SSH setup. Nothing is installed on them, and they are asked only while you look. The list below shows the automations your agents depend on; it only reads."
      acts={
        <>
          {!isPhone && (
            <Menu
              button={<Btn kind="quiet" icon="more" title="More" busy={!!busy && busy !== "all"} />}
              items={() => [
                { label: "Add a machine", icon: "plus", run: () => (modal.value = { m: "machine" }) },
                "-",
                { label: "Check compute resources", run: () => check("compute") },
                { label: "Check Claude accounts", run: () => check("accounts") },
                { label: "Compare capacity", run: () => check("capacity") },
              ]}
            />
          )}
          <Btn
            kind="quiet"
            icon="refresh"
            title="Refresh"
            busy={busy === "all"}
            onClick={async () => {
              set("all");
              await Promise.all([act(rpc("systems", { force: true })), rpc("machines", { force: true }).catch(() => {})]);
              set("");
            }}
          />
        </>
      }
    >
      <div class="mgrid">
        {machines.value.map((m) => (
          <Card key={m.id} m={m} />
        ))}
      </div>
      {out && (
        <div class="pane">
          <Btn sm kind="quiet" icon="x" title="Close" onClick={() => setOut(null)} />
          <pre>{out}</pre>
        </div>
      )}
      <div class="sysg">
        {[...g].map(([k, l]) => (
          <section>
            <h2>{k}</h2>
            {l.map((m) => (
              <Mon key={m.id} m={m} />
            ))}
          </section>
        ))}
      </div>
    </Page>
  );
}

// ---------------------------------------------------------------- one machine
const JOB: Record<Job["state"], any> = {
  running: <span class="dot up" />,
  waiting: <Icon n="clock" s={13} />,
  done: <Icon n="check" s={13} />,
  failed: <Icon n="x" s={13} c="need-t" />,
  cancelled: <Icon n="x" s={13} />,
};
function Detail({ m, j }: { m: Machine; j: Job }) {
  const [d, e] = useOnce<{ closed: boolean; log: boolean; facts: [string, string][] }>(
      () => rpc("machineJob", { id: m.id, job: j.id }),
      [j.id, j.state],
    ),
    [log, le, again] = useOnce<{ text: string; size: number } | null>(
      () => (d && d.log && !d.closed && !j.closed ? rpc("machineLog", { id: m.id, job: j.id }) : Promise.resolve(null)),
      [j.id, d],
    ),
    box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);
  const shut = j.closed || d?.closed;
  if (e) return <div class="pane quiet">{e}</div>;
  if (!d) return <div class="pane skel" children={<i />} />;
  return (
    <div class="pane">
      <dl>
        {d.facts.map(([k, v]) => (
          <>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </>
        ))}
      </dl>
      {shut ? (
        <p class="hint">
          <Icon n="eye" s={14} />
          Output stays closed until these results are scored
        </p>
      ) : log ? (
        <pre ref={box}>{log.text}</pre>
      ) : le ? (
        <p class="quiet">{le}</p>
      ) : null}
      {(log || (m.can.cancel && !shut && (j.state === "running" || j.state === "waiting"))) && (
        <div class="row">
          {log && <Btn sm kind="quiet" icon="refresh" title="Refresh the output" onClick={again} />}
          <span class="sp" />
          {m.can.cancel && !shut && (j.state === "running" || j.state === "waiting") && (
            <Btn
              sm
              kind="stop"
              onClick={() =>
                (modal.value = {
                  m: "confirm",
                  title: "Cancel this job?",
                  text: `${j.name} (${j.id}) on ${m.name}. It cannot be resumed from here.`,
                  ok: "Cancel the job",
                  danger: true,
                  run: () => act(rpc("machineCancel", { id: m.id, job: j.id }), "Cancelled"),
                })
              }
            >
              Cancel job
            </Btn>
          )}
        </div>
      )}
    </div>
  );
}
function Jobs({ m }: { m: Machine }) {
  const [open, set] = useState(""),
    [all, setAll] = useState(false),
    l = m.jobs || [],
    live = l.filter((j) => j.state === "running" || j.state === "waiting"),
    past = l.filter((j) => !live.includes(j)),
    show = (x: Job[]) =>
      x.map((j) => {
        const on = watches.value.some((w) => w.machine === m.id && w.id === j.id),
          active = j.state === "running" || j.state === "waiting";
        return (
          <>
            <div class={`job ${j.state} ${open === j.id ? "on" : ""}`} key={j.id}>
              <button type="button" class="job-m" disabled={m.kind !== "slurm"} onClick={() => set(open === j.id ? "" : j.id)}>
                <span title={j.state}>{JOB[j.state]}</span>
                <b dir="auto">{j.name}</b>
                <span class="job-w">{[j.where, j.gpus].filter(Boolean).join(" · ")}</span>
                {j.state === "running" && j.limit && j.elapsed != null ? (
                  <span class="mb-t pbar" title={`${span(j.elapsed * 1000)} of ${span(j.limit * 1000)}`}>
                    <i style={{ width: `${Math.min(100, (j.elapsed / j.limit) * 100)}%` }} />
                  </span>
                ) : (
                  <span />
                )}
                <time>{j.elapsed ? span(j.elapsed * 1000) : ""}</time>
              </button>
              {active && (
                <Btn
                  sm
                  kind={`quiet ${on ? "on" : ""}`}
                  icon="bell"
                  title={on ? "You will be told when it ends" : "Tell me when it ends"}
                  onClick={() => act(rpc("machineWatch", { id: m.id, job: j.id, on: !on }))}
                />
              )}
            </div>
            {open === j.id && <Detail m={m} j={j} />}
          </>
        );
      });
  return (
    <>
      <section>
        <h2>
          Jobs
          {m.parts && (
            <span class="parts">
              {m.parts
                .filter((p) => p.gpu)
                .map((p) => (
                  <span title={`${p.name}: ${plural(p.nodes, "node")}, ${p.free} free, ${p.mixed} partly free`}>
                    <span class={`dot ${p.free ? "up" : p.mixed ? "lock" : "down"}`} />
                    {p.gpu}
                  </span>
                ))}
            </span>
          )}
        </h2>
        {live.length ? show(live) : <p class="quiet">Nothing is running</p>}
      </section>
      {past.length > 0 && (
        <section>
          <h2>Ended</h2>
          {show(all ? past : past.slice(0, 8))}
          {past.length > 8 && !all && (
            <button type="button" class="more" onClick={() => setAll(true)}>
              {past.length - 8} more
            </button>
          )}
        </section>
      )}
    </>
  );
}
function Files({ m }: { m: Machine }) {
  const win = m.kind === "windows",
    [path, set] = useState(places.get(m.id) ?? (win ? "" : "~")),
    [r, e, again] = useOnce<{ path: string; entries: Entry[] }>(() => rpc("machineFiles", { id: m.id, path }), [path]),
    [seen, setSeen] = useState<string | null>(null),
    [q, setQ] = useState(""),
    sep = win ? "\\" : "/",
    at = r?.path ?? path,
    join = (n: string) => (win ? (at ? at.replace(/\\?$/, "\\") + n : n) : at.replace(/\/?$/, "/") + n),
    bits = win ? at.split("\\").filter(Boolean) : at.split("/").filter(Boolean),
    to = (n: number) => (win ? (n < 0 ? "" : bits.slice(0, n + 1).join("\\") + "\\") : "/" + bits.slice(0, n + 1).join("/"));
  useEffect(() => {
    places.set(m.id, path);
    setSeen(null);
    setQ("");
  }, [path]);
  const l = (r?.entries || []).filter((x) => (q ? x.name.toLowerCase().includes(q.toLowerCase()) : !x.name.startsWith(".")));
  return (
    <div class="mbody">
      <div class="crumbs">
        <button type="button" title={win ? "Drives" : "Top folder"} onClick={() => set(to(-1))}>
          <Icon n={ICON[m.kind]} s={14} />
        </button>
        {bits.map((b, i) => (
          <>
            <span>{sep === "/" ? "/" : "›"}</span>
            <button type="button" onClick={() => set(to(i))}>
              {b}
            </button>
          </>
        ))}
        <span class="sp" />
        <input class="field find" placeholder="Filter" value={q} onInput={(x) => setQ((x.target as HTMLInputElement).value)} />
        {!win && <Btn sm kind="quiet" icon="home" title="Home folder" onClick={() => set("~")} />}
        <Btn sm kind="quiet" icon="refresh" title="Refresh" onClick={again} />
      </div>
      {e ? (
        <Empty icon="warn" title={e}>
          <button type="button" class="tl" onClick={() => set(win ? "" : "~")}>
            Back to the start
          </button>
        </Empty>
      ) : !r ? (
        <div class="skel">
          <i />
          <i />
        </div>
      ) : (
        <>
          {l.map((x) => (
            <>
              <div class="file" key={x.name}>
                <Icon n={x.dir ? "folder" : "read"} s={15} />
                <button
                  type="button"
                  dir="auto"
                  disabled={x.closed}
                  title={x.closed ? "Closed until these results are scored" : undefined}
                  onClick={() => (x.dir ? set(join(x.name)) : setSeen(seen === x.name ? null : x.name))}
                >
                  {x.name}
                </button>
                <span>{x.dir ? "" : size(x.size)}</span>
                <time>{x.at ? ago(x.at) : ""}</time>
                {!x.dir && !x.closed ? <Fetch m={m} path={join(x.name)} n={x.size} /> : <i />}
              </div>
              {seen === x.name && <Preview m={m} path={join(x.name)} />}
            </>
          ))}
          {!l.length && <p class="quiet pad">{r.entries.length ? "Only hidden files" : "Empty"}</p>}
        </>
      )}
    </div>
  );
}
/** Where the owner was on each machine. */
const places = new Map<string, string>();
function Fetch({ m, path, n }: { m: Machine; path: string; n: number }) {
  const [busy, set] = useState(false);
  const run = async () => {
    set(true);
    const to = await act(rpc("machineFetch", { id: m.id, path }));
    if (to) toast(`Saved ${to}`);
    set(false);
  };
  return (
    <Btn
      sm
      kind="quiet"
      icon="download"
      title="Copy to Downloads"
      busy={busy}
      onClick={() =>
        n > 3e8
          ? (modal.value = { m: "confirm", title: "Copy a large file?", text: `${size(n)} go to your Downloads folder.`, ok: "Copy", run })
          : run()
      }
    />
  );
}
function Preview({ m, path }: { m: Machine; path: string }) {
  const [r, e] = useOnce<{ size: number; text?: string; image?: string; cut?: boolean }>(
    () => rpc("machinePreview", { id: m.id, path }),
    [path],
  );
  return (
    <div class="pane">
      {e ? (
        <p class="quiet">{e}</p>
      ) : !r ? (
        <span class="spin" />
      ) : r.image ? (
        <img class="shot" src={r.image} onClick={() => (modal.value = { m: "image", src: r.image! })} />
      ) : r.text != null ? (
        <>
          <pre>{r.text}</pre>
          {r.cut && <p class="quiet">The first {num(200_000)} characters</p>}
        </>
      ) : (
        <p class="quiet">No preview for this kind of file</p>
      )}
    </div>
  );
}
function Shells({ m }: { m: Machine }) {
  const key = (id: string) => `machine:${m.id}:${id}`,
    [on, set] = useState(
      () => m.can.shells.find((s) => running.value.has(key(s.id)))?.id ?? (m.can.shells.length === 1 ? m.can.shells[0].id : null),
    );
  if (on == null || (!running.value.has(key(on)) && m.state !== "on" && m.state !== "new"))
    return (
      <div class="hello-s">
        {m.can.shells.map((s) => (
          <Btn icon="term" disabled={m.state !== "on"} onClick={() => set(s.id)}>
            {s.label}
          </Btn>
        ))}
        {m.state !== "on" && <p class="quiet">{m.why || "Not reachable"}</p>}
      </div>
    );
  return (
    <Term
      key={key(on)}
      id={key(on)}
      spec={{ machine: m.id, shell: on }}
      title={`${m.name}${m.can.shells.length > 1 ? `, ${m.can.shells.find((s) => s.id === on)?.label}` : ""}`}
      hide={() => {
        if (!running.value.has(key(on))) set(null);
        else if (m.can.shells.length > 1) set(null);
      }}
      full
    />
  );
}
export function MachineView({ id }: { id: string }) {
  useLook(id);
  const m = machines.value.find((x) => x.id === id),
    [tab, set] = useState<"info" | "files" | "term">("info");
  if (!m)
    return (
      <main class="view">
        <div class="bar" data-drag />
        <Empty icon="systems" title="This machine is no longer in the list" />
      </main>
    );
  const tabs: ["info" | "files" | "term", string][] = [["info", "Overview"]];
  if (m.can.files) tabs.push(["files", "Files"]);
  if (m.can.shells.length) tabs.push(["term", "Terminal"]);
  return (
    <main class="view mach">
      <header class="bar" data-drag>
        <Btn kind="quiet" icon="back" title="Machines" onClick={() => (isPhone ? goBack() : go({ v: "systems" }))} />
        <div class="ttl">
          <Icon n={ICON[m.kind]} s={18} />
          <h1>{m.name}</h1>
          <span class={`dot ${DOT[m.state]}`} title={m.why || "Reached"} />
          {m.busy && <span class="spin" />}
        </div>
        {tabs.length > 1 && <Seg value={tab} options={tabs} on={set} />}
        <div class="acts">
          {m.can.screen && (
            <Btn
              kind="quiet"
              icon="screen"
              title="Show its screen"
              disabled={m.state !== "on"}
              onClick={() => act(rpc("machineScreen", { id }), "Opening its screen")}
            />
          )}
          {!m.can.builtin && !isPhone && (
            <Menu
              button={<Btn kind="quiet" icon="more" title="More" />}
              items={() => [
                {
                  label: "Remove from Baton",
                  icon: "x",
                  run: () => {
                    act(rpc("machineRemove", { id }));
                    go({ v: "systems" });
                  },
                },
              ]}
            />
          )}
          <Btn kind="quiet" icon="refresh" title="Refresh" onClick={() => act(rpc("machines", { force: true, id }))} />
        </div>
      </header>
      {tab === "files" ? (
        <Files m={m} />
      ) : tab === "term" ? (
        <Shells m={m} />
      ) : (
        <div class="mbody">
          {m.state === "locked" ? (
            <Empty icon="lock" title="Waits for your login">
              {isPhone ? (
                "Log in on your computer."
              ) : (
                <Btn onClick={() => act(rpc("machineLogin", { id }), "Type the password in Terminal")}>Log in</Btn>
              )}
            </Empty>
          ) : m.state === "off" ? (
            <Empty icon="moon" title={m.why || "Offline"}>
              {m.at ? `Asked ${ago(m.at) === "now" ? "just now" : ago(m.at) + " ago"}` : ""}
            </Empty>
          ) : m.state === "new" ? (
            <div class="skel">
              <i />
              <i />
            </div>
          ) : (
            <>
              <p class="quiet facts">
                {[
                  m.os,
                  m.cpu && `${m.cpu.cores} cores`,
                  m.gpus?.map((g) => g.name).join(", "),
                  m.uptime && `up ${span(m.uptime * 1000)}`,
                  m.battery && `battery ${m.battery.pct}%${m.battery.plugged ? ", charging" : ""}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <Stats m={m} all />
              {m.jobs && <Jobs m={m} />}
              {!!m.tmux?.length && (
                <section>
                  <h2>tmux</h2>
                  {m.tmux.map((t) => (
                    <div class="mon">
                      <Icon n="term" s={14} />
                      <b>{t.name}</b>
                      <span>{t.attached ? "attached" : ""}</span>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </div>
      )}
    </main>
  );
}
export function AddMachine() {
  const [name, setName] = useState(""),
    [ssh, setSsh] = useState(""),
    [kind, setKind] = useState<"mac" | "linux" | "windows">("mac"),
    [busy, set] = useState(false),
    [e, err] = useState("");
  const add = async () => {
    set(true);
    err("");
    try {
      const id = await rpc("machineAdd", { name, ssh, kind });
      modal.value = null;
      go({ v: "machine", id });
    } catch (x: any) {
      err(x.message);
    }
    set(false);
  };
  return (
    <Sheet
      title="Add a machine"
      foot={
        <>
          <span class="sp" />
          <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
          <Btn kind="solid" busy={busy} disabled={!name.trim() || !ssh.trim()} onClick={add}>
            Connect
          </Btn>
        </>
      }
    >
      <input class="field" autoFocus placeholder="Name" value={name} onInput={(x) => setName((x.target as HTMLInputElement).value)} />
      <input
        class="field mono"
        placeholder="SSH alias or user@host"
        spellcheck={false}
        value={ssh}
        onInput={(x) => setSsh((x.target as HTMLInputElement).value)}
        onKeyDown={(x) => x.key === "Enter" && add()}
      />
      <Seg
        value={kind}
        options={[
          ["mac", "Mac"],
          ["linux", "Linux"],
          ["windows", "Windows"],
        ]}
        on={setKind}
      />
      <p class="quiet">
        It has to accept your SSH key. Connect once in Terminal first, so that its key is known.
        {kind === "mac" && " On the other Mac, turn on Remote Login under Sharing."}
      </p>
      {e && <p class="need-t">{e}</p>}
    </Sheet>
  );
}
