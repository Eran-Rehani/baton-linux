import { Fragment } from "preact";
import { memo } from "preact/compat";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { DiffFile, Item, Session, Todo } from "./shared/types.ts";
import { Beat, Btn, openLink } from "./bits.tsx";
import { model, plural, span, summary, tally, tilde, time } from "./format.ts";
import { Icon } from "./icons.tsx";
import { highlight, markdown } from "./markdown.ts";
import { act, clock, modal, more, rpc, slow, toast, tr } from "./store.ts";

type Tool = Extract<Item, { k: "tool" }>;
type Block =
  | { t: "user"; i: Extract<Item, { k: "user" }> }
  | { t: "text"; i: Extract<Item, { k: "text" }> }
  | { t: "work"; id: string; items: Item[] }
  | { t: "note"; i: Extract<Item, { k: "note" }> };
export const copy = (s: string) =>
  navigator.clipboard.writeText(s).then(
    () => toast("Copied"),
    () => toast("Copy failed", "error"),
  );
export function Md({ text, live, cwd }: { text: string; live?: boolean; cwd?: string }) {
  const html = useMemo(() => markdown(text, live), [text, live]);
  return (
    <div
      class="md"
      dir="auto"
      onClick={(e) => {
        const t = e.target as HTMLElement,
          b = t.closest("[data-copy]");
        if (b) {
          copy(b.closest(".code")!.querySelector("code")!.textContent || "");
          return;
        }
        const a = t.closest("a");
        if (a) {
          e.preventDefault();
          openLink(a.getAttribute("href") || "", cwd);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
export function Diff({ f, open: o0 = true, cwd }: { f: DiffFile & { status?: string }; open?: boolean; cwd?: string }) {
  const [open, set] = useState(o0),
    [all, setAll] = useState(false);
  const p = cwd && f.path.startsWith(cwd + "/") ? f.path.slice(cwd.length + 1) : tilde(f.path),
    lang = f.path.split(".").pop();
  const lines = useMemo(() => {
    if (!open) return [];
    let a = 0,
      b = 0;
    return f.diff.split("\n").map((l) => {
      const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
      if (h) {
        a = +h[1];
        b = +h[2];
        return { c: "h", n: "", s: l.replace(/^@@ .*? @@ ?/, "") || "⋯" };
      }
      if (l[0] === "+") return { c: "a", n: b++, s: l.slice(1) };
      if (l[0] === "-") return { c: "d", n: a++, s: l.slice(1) };
      if (l[0] === "⋯" || l[0] === "\\") return { c: "h", n: "", s: l };
      a++;
      return { c: "", n: b++, s: l.slice(1) };
    });
  }, [f, open]);
  const cut = all ? lines : lines.slice(0, 80);
  return (
    <div class="diff">
      <button type="button" class="diff-h" onClick={() => set(!open)}>
        <Icon n="chev" s={12} c={open ? "r90" : ""} />
        <span class="path" title={f.path}>
          <bdi>{p}</bdi>
        </span>
        {f.status && (
          <em class={`st st-${f.status}`}>{{ M: "changed", A: "added", D: "deleted", R: "renamed", "?": "new" }[f.status] || f.status}</em>
        )}
        <span class="pm">
          {f.add > 0 && <i class="a">+{f.add}</i>}
          {f.del > 0 && <i class="d">−{f.del}</i>}
        </span>
      </button>
      {open &&
        (f.diff ? (
          <div class="diff-b">
            {cut.map((l) => (
              <div class={"l " + l.c}>
                <s>{l.n}</s>
                <code dangerouslySetInnerHTML={{ __html: l.c === "h" ? l.s.replace(/</g, "&lt;") : highlight(l.s, lang) || " " }} />
              </div>
            ))}
            {lines.length > cut.length && (
              <button type="button" class="more" onClick={() => setAll(true)}>
                {lines.length - cut.length} more lines
              </button>
            )}
          </div>
        ) : (
          <div class="diff-b none">No text difference</div>
        ))}
    </div>
  );
}
export const Todos = ({ list }: { list: Todo[] }) => (
  <ul class="todos">
    {list.map((t) => (
      <li class={t.status}>
        <span class="bx">{t.status === "completed" ? <Icon n="check" s={11} /> : null}</span>
        <span dir="auto">{t.text}</span>
      </li>
    ))}
  </ul>
);
const VERB: Record<string, string> = {
  shell: "Ran",
  edit: "Edited",
  write: "Wrote",
  read: "Read",
  search: "Searched",
  web: "Looked up",
  agent: "Subagent",
  todo: "Tasks",
  plan: "Plan",
  ask: "Asked",
  mcp: "Used",
  other: "",
};
const NOW: Record<string, string> = {
  shell: "Running",
  edit: "Editing",
  write: "Writing",
  read: "Reading",
  search: "Searching",
  web: "Looking up",
  agent: "Subagent",
  mcp: "Using",
};
const Step = memo(function Step({ i, cwd, uid }: { i: Item; cwd: string; uid: string }) {
  const [open, set] = useState(false);
  if (i.k === "think")
    return (
      <div class="step think">
        <button type="button" class="step-h" onClick={() => set(!open)}>
          <Icon n="think" s={14} />
          <span class="tt" dir="auto">
            {open ? "" : i.text.replace(/\s+/g, " ").slice(0, 180)}
          </span>
          {i.ms && i.ms > 900 ? <span class="ms">{span(i.ms)}</span> : null}
        </button>
        {open && (
          <div class="step-b">
            <Md text={i.text} cwd={cwd} />
          </div>
        )}
      </div>
    );
  if (i.k === "note")
    return (
      <div class="step note">
        <button type="button" class="step-h" onClick={() => i.body && set(!open)}>
          <Icon n={i.level === "info" ? "info" : "warn"} s={14} />
          <span class="tt">{i.text}</span>
        </button>
        {open && i.body && (
          <div class="step-b">
            <pre>{i.body}</pre>
          </div>
        )}
      </div>
    );
  if (i.k !== "tool") return null;
  const run = i.status === "run",
    has = !!(i.input || i.out || i.files?.length || i.todos?.length || i.images?.length || i.agent),
    add = i.files?.reduce((n, f) => n + f.add, 0) || 0,
    del = i.files?.reduce((n, f) => n + f.del, 0) || 0,
    title = i.kind === "edit" || i.kind === "write" || i.kind === "read" ? short(i.title, cwd) : i.title;
  return (
    <div class={`step ${i.status}`}>
      <button type="button" class="step-h" title={time(i.ts)} aria-expanded={open} disabled={!has} onClick={() => set(!open)}>
        <Icon n={i.kind} s={14} />
        <span class="sr">{(run ? NOW[i.kind] : VERB[i.kind]) ?? ""} </span>
        <span class={`tt ${i.kind === "shell" && !i.detail ? "mono" : ""}`} dir="auto" title={i.detail || i.title}>
          {title || i.name}
        </span>
        {add || del ? (
          <span class="pm">
            {add > 0 && <i class="a">+{add}</i>}
            {del > 0 && <i class="d">−{del}</i>}
          </span>
        ) : null}
        {i.status === "err" && <span class="tag bad">failed</span>}
        {i.status === "denied" && <span class="tag">declined</span>}
        {run ? <span class="spin" /> : i.ms && i.ms > 1500 ? <span class="ms">{span(i.ms)}</span> : null}
      </button>
      {open && (
        <div class="step-b">
          {i.kind === "shell" && i.input ? (
            <pre class="cmd">
              <code dangerouslySetInnerHTML={{ __html: highlight(i.input, "bash") }} />
            </pre>
          ) : i.kind === "plan" && i.input ? (
            <Md text={i.input} cwd={cwd} />
          ) : i.input ? (
            <pre class="in">{i.input}</pre>
          ) : null}
          {i.files?.map((f) => (
            <Diff f={f} cwd={cwd} />
          ))}
          {i.todos && <Todos list={i.todos} />}
          {i.out ? (
            <pre class={`out ${i.status === "err" ? "bad" : ""}`}>{i.out}</pre>
          ) : (
            !i.files && !i.todos && !run && <span class="quiet">No output</span>
          )}
          {i.outCut && <span class="quiet">Shortened ({i.outCut.toLocaleString("en-US")} characters)</span>}
          {i.images?.map((m) => (
            <img class="shot" src={m.path} onClick={() => (modal.value = { m: "image", src: m.path! })} />
          ))}
          {i.agent && (
            <Btn sm icon="agent" onClick={() => (modal.value = { m: "agent", uid, agent: i.agent!, title: i.title })}>
              Transcript
            </Btn>
          )}
        </div>
      )}
    </div>
  );
});
const short = (p: string, cwd: string) => {
  const c = tilde(cwd);
  return p.startsWith(c + "/") ? p.slice(c.length + 1) : p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p;
};
const Work = memo(
  function Work({ items, live, cwd, uid }: { items: Item[]; live: boolean; cwd: string; uid: string }) {
    const [open, set] = useState<boolean | null>(null),
      one = items.length === 1,
      shown = open ?? (live || one);
    const last = shown && open === null && live && items.length > 6 ? items.slice(-5) : items,
      bad = items.filter((i) => i.k === "tool" && i.status === "err").length,
      end = Math.max(...items.map((i) => (i as any).end || i.ts)),
      ms = end - items[0].ts,
      todo = [...items].reverse().find((i) => i.k === "tool" && i.todos) as Tool | undefined;
    if (one)
      return (
        <div class="work one">
          <Step i={items[0]} cwd={cwd} uid={uid} />
        </div>
      );
    return (
      <div class={`work ${shown ? "open" : ""}`}>
        <button
          type="button"
          class="work-h"
          aria-expanded={shown}
          title={summary(items)}
          aria-label={summary(items)}
          onClick={() => set(!shown)}
        >
          {tally(items).map((x) => (
            <span class="wc">
              <Icon n={x.icon} s={14} />
              {x.n}
            </span>
          ))}
          {bad ? (
            <span class="wc need-t" title={`${bad} failed`}>
              <Icon n="x" s={12} />
              {bad}
            </span>
          ) : null}
          {ms > 2000 && !live && <span class="ms">{span(ms)}</span>}
        </button>
        {shown && (
          <div class="work-b">
            {last.length < items.length && (
              <button type="button" class="more" onClick={() => set(true)}>
                {plural(items.length - last.length, "earlier step")}
              </button>
            )}
            {last.map((i) => (
              <Step key={i.id} i={i} cwd={cwd} uid={uid} />
            ))}
          </div>
        )}
        {!shown && todo?.todos && todo.todos.some((t) => t.status !== "completed") && live ? <Todos list={todo.todos} /> : null}
      </div>
    );
  },
  (a, b) => a.live === b.live && a.items.length === b.items.length && a.items.every((x, n) => x === b.items[n]),
);
const User = memo(function User({ i }: { i: Extract<Item, { k: "user" }> }) {
  const long = i.text.length > 1400 || i.text.split("\n").length > 18,
    [open, set] = useState(false);
  return (
    <div class="user">
      <div class="bub" dir="auto">
        {i.images?.length ? (
          <div class="imgs">
            {i.images.map((m) =>
              m.path ? (
                <img src={m.path} alt={m.name || "attachment"} onClick={() => (modal.value = { m: "image", src: m.path! })} />
              ) : null,
            )}
          </div>
        ) : null}
        <div class={`ut ${long && !open ? "cut" : ""}`}>{i.text}</div>
        {long && (
          <button type="button" class="more" onClick={() => set(!open)}>
            {open ? "Less" : "More"}
          </button>
        )}
      </div>
      <div class="um">
        <button type="button" title="Copy" onClick={() => copy(i.text)}>
          <Icon n="copy" s={13} />
        </button>
        <time title={new Date(i.ts).toLocaleString("en-GB")}>{time(i.ts)}</time>
      </div>
    </div>
  );
});
const Text = memo(function Text({ i, cwd }: { i: Extract<Item, { k: "text" }>; cwd: string }) {
  return (
    <div class={`say ${i.partial ? "live" : ""}`} data-id={i.id}>
      <time class="say-t" title={new Date(i.ts).toLocaleString("en-GB")}>
        {time(i.ts)}
      </time>
      <Md text={i.text} live={i.partial} cwd={cwd} />
    </div>
  );
});
function Note({ i }: { i: Extract<Item, { k: "note" }> }) {
  const [open, set] = useState(false);
  return (
    <div class={`nt ${i.level}`}>
      <button type="button" disabled={!i.body} onClick={() => set(!open)}>
        <Icon n={i.level === "info" ? "info" : "warn"} s={14} />
        <span dir="auto">{i.text}</span>
        {i.body && <Icon n="chev" s={11} c={open ? "r90" : ""} />}
      </button>
      {open && i.body && <div class="nb">{/^[\s\S]*(\n#|\n- |\*\*)/.test(i.body) ? <Md text={i.body} /> : <pre>{i.body}</pre>}</div>}
    </div>
  );
}

function blocks(items: Item[]): Block[] {
  const out: Block[] = [];
  let w: Item[] | null = null;
  for (const i of items) {
    if (i.k === "user") {
      w = null;
      out.push({ t: "user", i });
    } else if (i.k === "text") {
      w = null;
      out.push({ t: "text", i });
    } else if (i.k === "note" && (i.level !== "info" || !w || i.body)) {
      w = null;
      out.push({ t: "note", i });
    } else if (i.k === "tool" || i.k === "think" || i.k === "note") {
      if (w) w.push(i);
      else out.push({ t: "work", id: i.id, items: (w = [i]) });
    }
  }
  return out;
}
/** A turn: one request and everything the agent did for it. */
function turns(b: Block[]) {
  const t: Block[][] = [];
  for (const x of b) {
    if (x.t === "user" && !(t.at(-1)?.length && t.at(-1)!.every((y) => y.t === "user"))) t.push([x]);
    else if (t.length) t.at(-1)!.push(x);
    else t.push([x]);
  }
  return t;
}
/** "Tue 22 Dec": a time alone does not say which day. With the year when it is not this one: "Mon 22 Dec 2025". */
const day = (t: number) => {
  const d = new Date(t);
  return d.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
};
const range = (t: Block[]) => {
  let a = Infinity,
    z = 0;
  for (const b of t)
    for (const i of b.t === "work" ? b.items : [b.i]) {
      a = Math.min(a, i.ts);
      z = Math.max(z, (i as any).end || i.ts);
    }
  return [a, z];
};
const Turn = memo(
  function Turn({ t, live, s, last }: { t: Block[]; live: boolean; s: Session; last: boolean }) {
    const say = t.filter((b) => b.t === "text") as Extract<Block, { t: "text" }>[],
      final = say.at(-1),
      [a, z] = range(t),
      mdl = [...say].reverse().find((b) => b.i.model)?.i.model;
    return (
      <section class="turn">
        {t.map((b, n) =>
          b.t === "user" ? (
            <User key={b.i.id} i={b.i} />
          ) : b.t === "text" ? (
            <Text key={b.i.id} i={b.i} cwd={s.cwd} />
          ) : b.t === "note" ? (
            <Note key={b.i.id} i={b.i} />
          ) : (
            <Work key={b.id} items={b.items} live={live && n === t.length - 1} cwd={s.cwd} uid={s.uid} />
          ),
        )}
        {!live && final && (
          <footer class={last ? "last" : ""}>
            <span class="fa">
              <button type="button" title="Copy" onClick={() => copy(final.i.text)}>
                <Icon n="copy" s={14} />
              </button>
              {last && s.status !== "working" && (
                <>
                  <button type="button" title="Cross-check with another agent" onClick={() => (modal.value = { m: "check", uid: s.uid })}>
                    <Icon n="shield" s={14} />
                  </button>
                  <button type="button" title="Hand off to another agent" onClick={() => (modal.value = { m: "handoff", uid: s.uid })}>
                    <Icon n="handoff" s={14} />
                  </button>
                </>
              )}
            </span>
            {z - a > 1500 && <span title={[`Finished ${time(z)}`, mdl && model(mdl)].filter(Boolean).join(", ")}>{span(z - a)}</span>}
          </footer>
        )}
      </section>
    );
  },
  (a, b) =>
    a.live === b.live &&
    a.last === b.last &&
    a.s.status === b.s.status &&
    a.t.length === b.t.length &&
    a.t.every((x, n) => {
      const y = b.t[n];
      return (
        x.t === y.t &&
        (x.t === "work"
          ? x.items.length === (y as any).items.length && x.items.every((i, k) => i === (y as any).items[k])
          : x.i === (y as any).i)
      );
    }),
);

export function Transcript({ s }: { s: Session }) {
  const t = tr.value,
    ref = useRef<HTMLDivElement>(null),
    stick = useRef(true),
    [far, setFar] = useState(false),
    busy = useRef(false),
    height = useRef(0),
    live = s.status === "working" || s.status === "waiting";
  const ts = useMemo(() => turns(blocks(t?.items || [])), [t?.items]);
  useLayoutEffect(() => {
    const e = ref.current;
    if (!e || !t || t.loading) return;
    if (t.focus) {
      const x = e.querySelector(`[data-id="${CSS.escape(t.focus)}"]`);
      if (x) {
        stick.current = false;
        x.scrollIntoView({ block: "center" });
        x.classList.add("hit");
        setTimeout(() => x.classList.remove("hit"), 2200);
        tr.value = { ...t, focus: undefined };
        return;
      }
    }
    if (busy.current) {
      e.scrollTop += e.scrollHeight - height.current;
      busy.current = false;
    } else if (stick.current) e.scrollTop = e.scrollHeight;
    height.current = e.scrollHeight;
  }, [t?.items, t?.loading, s.pending.length, s.status]);
  useEffect(() => {
    stick.current = true;
    setFar(false);
  }, [s.uid]);
  useEffect(() => {
    const e = ref.current;
    if (!e) return;
    const o = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (stick.current) e.scrollTop = e.scrollHeight;
      });
    });
    o.observe(e);
    if (e.firstElementChild) o.observe(e.firstElementChild);
    return () => o.disconnect();
  }, [s.uid, t?.loading]);
  const load = async () => {
    const e = ref.current;
    if (busy.current || !e || !tr.value?.more) return;
    busy.current = true;
    height.current = e.scrollHeight;
    await act(more());
  };
  const onScroll = () => {
    const e = ref.current!,
      d = e.scrollHeight - e.scrollTop - e.clientHeight;
    stick.current = d < 60;
    setFar(d > 700);
    if (e.scrollTop < 500 && t?.more) load();
  };
  if (!t || t.uid !== s.uid || t.loading)
    return (
      <div class="scroll">
        <div class="col">
          <div class="skel">
            <i />
            <i />
            <i />
          </div>
        </div>
      </div>
    );
  return (
    <div class="scroll-w">
      <div class="scroll" ref={ref} onScroll={onScroll} tabIndex={-1}>
        <div class="col">
          {t.error ? (
            <div class="nt error">
              <button type="button">
                <Icon n="warn" s={14} />
                <span>{t.error}</span>
              </button>
            </div>
          ) : null}
          {t.more && (
            <button type="button" class="more top" onClick={load}>
              Earlier
            </button>
          )}
          {!t.items.length && !t.error && !live && <p class="quiet pad">Nothing is stored for this session</p>}
          {ts.map((x, n) => {
            const key = x[0].t === "work" ? x[0].id : x[0].i.id,
              at = range(x)[0];
            return (
              <Fragment key={key}>
                {(n ? day(at) !== day(range(ts[n - 1])[0]) : day(at) !== day(slow.value)) && <div class="say-d">{day(at)}</div>}
                <Turn t={x} live={live && n === ts.length - 1} last={n === ts.length - 1} s={s} />
              </Fragment>
            );
          })}
          {live && s.status === "working" && <Live s={s} />}
        </div>
      </div>
      {far && (
        <button
          type="button"
          class="jump"
          title="Latest"
          onClick={() => {
            stick.current = true;
            ref.current!.scrollTo({ top: ref.current!.scrollHeight, behavior: "smooth" });
          }}
        >
          <Icon n="down" s={15} />
        </button>
      )}
    </div>
  );
}
const Live = ({ s }: { s: Session }) => (
  <div class="livebar" role="status">
    <Beat />
    <span class="lt" dir="auto">
      {s.statusText || "Working"}
    </span>
    {s.since ? <span class="ms">{span(clock.value - s.since)}</span> : null}
  </div>
);
export function AgentTranscript({ uid, agent }: { uid: string; agent: string }) {
  const [items, set] = useState<Item[] | null>(null),
    [e, err] = useState("");
  useEffect(() => {
    rpc("subagent", { uid, agent }).then(set, (x) => err(x.message));
  }, []);
  if (e) return <p class="quiet">{e}</p>;
  if (!items)
    return (
      <div class="skel">
        <i />
        <i />
      </div>
    );
  return (
    <div class="col sub">
      {turns(blocks(items)).map((t) => (
        <section class="turn">
          {t.map((b) =>
            b.t === "user" ? (
              <User i={b.i} />
            ) : b.t === "text" ? (
              <Text i={b.i} cwd="" />
            ) : b.t === "note" ? (
              <Note i={b.i} />
            ) : (
              <Work items={b.items} live={false} cwd="" uid={uid} />
            ),
          )}
        </section>
      ))}
    </div>
  );
}
