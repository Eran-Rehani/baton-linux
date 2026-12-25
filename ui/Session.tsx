import { useEffect, useRef, useState } from "preact/hooks";
import type { Session } from "./shared/types.ts";
import type { Changes } from "./shared/types.ts";
import { Badge, Btn, Empty, Marks, Menu, Seg, State, useOnce } from "./bits.tsx";
import { Composer } from "./Composer.tsx";
import { base, model, num, project, statusWord, tilde, usd, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { PendingCard } from "./Pending.tsx";
import { Diff, Todos, Transcript, copy } from "./Transcript.tsx";
import { Term } from "./Terminal.tsx";
import { act, go, goBack, guarded, inspector, isPhone, links, mayAct, modal, rpc, sessions, terminal, tr } from "./store.ts";

const KIND: Record<string, [string, string]> = {
  handoff: ["Handed off to", "Continues from"],
  check: ["Checked by", "Checks"],
  branch: ["Branched into", "Branched from"],
  move: ["Moved to", "Moved from"],
  synthesis: ["Combined in", "Combines"],
  ensemble: ["Compared with", "Compared with"],
};
export function SessionView({ uid }: { uid: string }) {
  const s = sessions.value.get(uid),
    [edit, setEdit] = useState(false);
  // An answer that came while nobody was at the Mac stays unread; the first sign of life in front of it counts as reading.
  useEffect(() => {
    if (!s?.unread) return;
    const f = () => document.hasFocus() && rpc("read", { uid });
    addEventListener("pointermove", f, { once: true });
    addEventListener("keydown", f, { once: true });
    return () => {
      removeEventListener("pointermove", f);
      removeEventListener("keydown", f);
    };
  }, [s?.unread]);
  if (!s)
    return (
      <main class="view">
        <div class="bar" data-drag>
          {isPhone && <Btn kind="quiet" icon="back" title="Back" onClick={goBack} />}
        </div>
        <Empty icon="other" title="This session is not in the list anymore" />
      </main>
    );
  const ls = links.value.filter((l) => l.from === uid || l.to === uid),
    check = ls.find((l) => l.kind === "check" && l.to === uid),
    busy = s.status === "working" || s.status === "waiting";
  const openTerm = () => act(rpc("terminal", { uid }));
  const details = () => (innerWidth <= 1040 ? (modal.value = { m: "details", uid }) : (inspector.value = !inspector.value));
  return (
    <main class={`view ses ${inspector.value ? "with-i" : ""}`}>
      <div class="ses-m">
        <header class="bar" data-drag>
          {isPhone && <Btn kind="quiet" icon="back" title="Back" onClick={goBack} />}
          <div class="ttl">
            <Badge a={s.account} />
            {edit ? (
              <input
                class="field"
                autoFocus
                defaultValue={s.title}
                dir="auto"
                onBlur={(e) => {
                  setEdit(false);
                  const v = (e.target as any).value;
                  if (v !== s.title) act(rpc("rename", { uid, title: v }));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.target as any).blur();
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    (e.target as any).value = s.title;
                    setEdit(false);
                  }
                }}
              />
            ) : (
              <h1 dir="auto" title={s.title} onDblClick={() => setEdit(true)}>
                {s.title}
              </h1>
            )}
            <div class="sub">
              {!isPhone && (
                <button type="button" title={`Show ${tilde(s.cwd)}`} onClick={() => act(rpc("reveal", { path: s.cwd }))}>
                  {project(s.project)}
                </button>
              )}
              <Marks s={s} />
              {busy || s.status === "error" ? (
                <span class={`sw ${s.status}`}>
                  <State s={s} />
                  {isPhone ? "" : s.status === "error" ? statusWord(s) : s.status === "waiting" ? "Needs you" : ""}
                </span>
              ) : null}
            </div>
          </div>
          <div class="acts">
            {check && s.status === "idle" && (
              <Btn
                icon="back"
                onClick={async () => {
                  const u = await act(guarded((confirm) => rpc("sendBack", { uid, confirm })));
                  if (u) go({ v: "session", uid: u });
                }}
                title="Send this review to the agent that did the work"
              >
                Send back
              </Btn>
            )}
            {!isPhone && (
              <>
                <Btn
                  kind="quiet"
                  icon="shield"
                  title="Cross-check with another agent"
                  onClick={() => (modal.value = { m: "check", uid })}
                />
                <Btn kind="quiet" icon="handoff" title="Hand off to another agent" onClick={() => (modal.value = { m: "handoff", uid })} />
              </>
            )}
            <Menu
              button={<Btn kind="quiet" icon="more" title="More" />}
              items={() => [
                isPhone && { label: "Details", icon: "info", run: details },
                isPhone && { label: "Cross-check", icon: "shield", run: () => (modal.value = { m: "check", uid }) },
                isPhone && { label: "Hand off", icon: "handoff", run: () => (modal.value = { m: "handoff", uid }) },
                isPhone && "-",
                { label: "Rename", icon: "edit", run: () => setEdit(true) },
                { label: s.pinned ? "Unpin" : "Pin", icon: "pin", run: () => act(rpc("pin", { uid, v: !s.pinned })) },
                {
                  label: "Branch into a copy",
                  icon: "branch",
                  run: async () => {
                    const n = await act(guarded((confirm) => rpc("branch", { uid, confirm })));
                    if (n) go({ v: "session", uid: n });
                  },
                },
                "-",
                s.owner !== "external" &&
                  !isPhone && {
                    label: "Open in Terminal",
                    icon: "term",
                    off: busy,
                    run: openTerm,
                  },
                !isPhone && { label: "Show folder", icon: "folder", run: () => act(rpc("reveal", { path: s.cwd })) },
                !isPhone && {
                  label: "Save as Markdown",
                  icon: "read",
                  run: async () => {
                    const f = await act(rpc("exportMd", { uid }));
                    if (f) import("./store.ts").then((x) => x.toast(`Saved ${f}`));
                  },
                },
                !isPhone && { label: "Copy session ID", icon: "copy", run: () => copy(s.id) },
                "-",
                s.owner === "baton" &&
                  !busy && {
                    label: "Put to sleep",
                    icon: "moon",
                    run: () => act(rpc("release", { uid })),
                  },
                {
                  label: "Mark as unread",
                  icon: "eye",
                  run: () => {
                    act(rpc("unread", { uid }));
                    go({ v: "now" });
                  },
                },
                {
                  label: s.archived ? "Restore" : "Archive",
                  icon: "archive",
                  run: () => {
                    act(rpc("archive", { uid, v: !s.archived }));
                    if (!s.archived) go({ v: "now" });
                  },
                },
              ]}
            />
            {!isPhone && <Btn icon="side" kind={`quiet ${inspector.value ? "on" : ""}`} title="Details (⌘I)" onClick={details} />}
          </div>
        </header>
        {ls.length > 0 && (
          <div class="links">
            {ls.map((l) => {
              const o = l.from === uid ? l.to : l.from,
                x = sessions.value.get(o);
              return x ? (
                <button type="button" onClick={() => go({ v: "session", uid: o })}>
                  <span>{KIND[l.kind][l.from === uid ? 0 : 1]}</span>
                  <Badge a={x.account} />
                  <b dir="auto">{x.title}</b>
                  <State s={x} />
                </button>
              ) : null;
            })}
          </div>
        )}
        <Transcript s={s} />
        {s.pending.length > 0 && (
          <div class="pend-w">
            {s.pending.map((p, n) => (
              <PendingCard key={p.id} s={s} p={p} keys={n === 0} />
            ))}
          </div>
        )}
        {mayAct.value && <Composer key={uid} s={s} />}
        {terminal.value && !isPhone && (
          <Term key={uid} id={uid} spec={{ cwd: s.cwd, account: s.account }} title={tilde(s.cwd)} hide={() => (terminal.value = false)} />
        )}
      </div>
      {inspector.value && !isPhone && <Inspector s={s} />}
    </main>
  );
}
function Ring({ v }: { v: number }) {
  const r = 15,
    c = 2 * Math.PI * r;
  return (
    <svg width="38" height="38" viewBox="0 0 38 38" class={`ring ${v > 0.85 ? "low" : ""}`} aria-hidden="true">
      <circle cx="19" cy="19" r={r} />
      <circle cx="19" cy="19" r={r} stroke-dasharray={`${Math.max(0.5, c * Math.min(1, v))} ${c}`} transform="rotate(-90 19 19)" />
    </svg>
  );
}
/** The side panel of a session; a sheet where the window is too narrow for it. */
export function Inspector({ s }: { s: Session }) {
  const [tab, set] = useState<"info" | "changes">("info"),
    items = tr.value?.uid === s.uid ? tr.value.items : [],
    todo = [...items].reverse().find((i) => i.k === "tool" && i.todos?.length) as any,
    files = new Map<string, [number, number]>();
  for (const i of items)
    if (i.k === "tool" && i.status === "ok")
      for (const f of i.files || []) {
        const c = files.get(f.path) || [0, 0];
        files.set(f.path, [c[0] + f.add, c[1] + f.del]);
      }
  const used = s.ctxMax ? s.ctxUsed / s.ctxMax : 0,
    tok = s.tokIn + s.tokOut + s.tokCacheR + s.tokCacheW;
  return (
    <aside class="insp">
      <div class="insp-h" data-drag>
        <Seg
          value={tab}
          options={[
            ["info", "Details"],
            ["changes", "Changes"],
          ]}
          on={set}
        />
      </div>
      {tab === "changes" ? (
        <ChangesTab s={s} />
      ) : (
        <div class="insp-b">
          {s.ctxMax > 0 && s.ctxUsed > 0 && (
            <section class="ctx">
              <Ring v={used} />
              <div title={`${num(s.ctxUsed)} of ${num(s.ctxMax)} tokens`}>
                <b>{used < 0.01 ? "<1" : Math.round(used * 100)}%</b>
                <span>context</span>
              </div>
            </section>
          )}
          {todo && (
            <section>
              <h3>Tasks</h3>
              <Todos list={todo.todos} />
            </section>
          )}
          {files.size > 0 && (
            <section>
              <h3>Edited</h3>
              <ul class="fl">
                {[...files]
                  .slice(-14)
                  .reverse()
                  .map(([p, c]) => (
                    <li>
                      <button
                        type="button"
                        title={p}
                        disabled={isPhone}
                        onClick={() => act(rpc("reveal", { path: p.startsWith("/") ? p : `${s.cwd}/${p}` }))}
                      >
                        {base(p)}
                      </button>
                      <span class="pm">
                        {c[0] > 0 && <i class="a">+{c[0]}</i>}
                        {c[1] > 0 && <i class="d">−{c[1]}</i>}
                      </span>
                    </li>
                  ))}
              </ul>
            </section>
          )}
          <section>
            <dl>
              <dt>Model</dt>
              <dd>
                {model(s.model) || "–"}
                {s.effort ? `, ${s.effort}` : ""}
              </dd>
              <dt>Folder</dt>
              <dd title={tilde(s.cwd)}>{base(s.cwd)}</dd>
              {s.branch && s.branch !== "HEAD" && (
                <>
                  <dt>Branch</dt>
                  <dd>{s.branch}</dd>
                </>
              )}
              <dt>Started</dt>
              <dd>{when(s.created)}</dd>
              {s.turns > 0 && (
                <>
                  <dt>Requests</dt>
                  <dd title={s.tools ? `${s.tools} tool calls` : undefined}>{s.turns}</dd>
                </>
              )}
              {tok > 0 && (
                <>
                  <dt>Tokens</dt>
                  <dd title={s.tokCacheR ? `${Math.round((s.tokCacheR / tok) * 100)}% read from cache` : undefined}>{num(tok)}</dd>
                </>
              )}
              {s.cost != null && s.cost > 0 && (
                <>
                  <dt>API price</dt>
                  <dd title="At list prices. Your plan is a flat fee.">{usd(s.cost)}</dd>
                </>
              )}
              <dt>Runs in</dt>
              <dd title={s.owner === "external" ? `Process ${s.pid}` : undefined}>
                {s.owner === "baton" ? "Baton" : s.owner === "external" ? "Terminal" : "Asleep"}
              </dd>
              {s.grants && !isPhone && (
                <>
                  <dt>Accounts</dt>
                  <dd>
                    <button
                      type="button"
                      class="tl"
                      title="Ask again before this session uses your connected accounts"
                      onClick={() => act(rpc("ungrant", { uid: s.uid }), "Baton asks again")}
                    >
                      Take back {s.grants === 1 ? "the permission" : `${s.grants} permissions`}
                    </button>
                  </dd>
                </>
              )}
            </dl>
          </section>
          <NoteBox s={s} />
        </div>
      )}
    </aside>
  );
}
function NoteBox({ s }: { s: Session }) {
  const [v, set] = useState(s.note || ""),
    t = useRef<any>();
  useEffect(() => set(s.note || ""), [s.uid]);
  return (
    <section>
      <textarea
        class="field"
        rows={2}
        dir="auto"
        placeholder="Private note"
        value={v}
        onInput={(e) => {
          const x = (e.target as any).value;
          set(x);
          clearTimeout(t.current);
          t.current = setTimeout(() => rpc("annotate", { uid: s.uid, note: x }), 600);
        }}
      />
    </section>
  );
}
function ChangesTab({ s }: { s: Session }) {
  const [c, e, again] = useOnce<Changes>(() => rpc("changes", { uid: s.uid }), [s.uid, s.status === "working"]);
  if (e) return <Empty icon="warn" title={e} />;
  if (!c)
    return (
      <div class="skel">
        <i />
        <i />
      </div>
    );
  if (!c.repo) return <Empty icon="branch" title="Not a Git repository" />;
  const add = c.files.reduce((n, f) => n + f.add, 0),
    del = c.files.reduce((n, f) => n + f.del, 0);
  return (
    <div class="insp-b chg">
      <div class="chg-h">
        <span title={`Uncommitted changes in ${tilde(c.repo)}, whoever made them`}>
          <Icon n="branch" s={13} />
          {c.branch}
          {c.ahead ? ` ↑${c.ahead}` : ""}
          {c.behind ? ` ↓${c.behind}` : ""}
        </span>
        <span class="pm">
          {add > 0 && <i class="a">+{num(add)}</i>}
          {del > 0 && <i class="d">−{num(del)}</i>}
        </span>
        <Btn sm kind="quiet" icon="refresh" title="Refresh" onClick={again} />
      </div>
      {!c.files.length ? (
        <Empty icon="check" title="Nothing uncommitted" />
      ) : (
        <>
          {c.cut && <p class="hint">Large change: only a part is shown</p>}
          {c.files.map((f) => (
            <Diff key={f.path} f={f} open={false} />
          ))}
          {c.more ? <p class="quiet">{c.more} more</p> : null}
        </>
      )}
    </div>
  );
}
