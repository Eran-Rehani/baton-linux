import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { limits, telling, type Ranked } from "./shared/advice.ts";
import type { Access, Img } from "./shared/types.ts";
import { Badge, Btn, Menu, Seg, tip } from "./bits.tsx";
import { Editor, ModelPick } from "./Composer.tsx";
import { pctLeft, project, span, tilde, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { Connect } from "./Connections.tsx";
import { AddMachine } from "./Machines.tsx";
import { Inspector } from "./Session.tsx";
import { AgentTranscript } from "./Transcript.tsx";
import {
  acc,
  accounts,
  act,
  asks,
  caps,
  drafts,
  go,
  guarded,
  home,
  isNative,
  list,
  modal,
  nativeCall,
  prefs,
  quota,
  quotas,
  rpc,
  sessions,
  slow,
  toast,
} from "./store.ts";

/** Open sheets, the top one last. Only that one reacts to keys. */
const stack: object[] = [];
export function Sheet({
  title,
  sub,
  children,
  foot,
  wide,
  close,
}: {
  title: string;
  sub?: ComponentChildren;
  children: ComponentChildren;
  foot?: ComponentChildren;
  wide?: boolean;
  close?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null),
    off = close || (() => (modal.value = null));
  useLayoutEffect(() => {
    const me = {};
    stack.push(me);
    const before = document.activeElement as HTMLElement;
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true });
    const k = (e: KeyboardEvent) => {
      if (stack.at(-1) !== me) return;
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        off();
      }
      if (e.key === "Tab") {
        const f = [...ref.current!.querySelectorAll<HTMLElement>("button:not(:disabled),input,textarea,select,[tabindex='0']")].filter(
          (x) => x.offsetParent,
        );
        if (!f.length) return;
        const i = f.indexOf(document.activeElement as any);
        if (e.shiftKey && i <= 0) {
          e.preventDefault();
          f.at(-1)!.focus();
        } else if (!e.shiftKey && i === f.length - 1) {
          e.preventDefault();
          f[0].focus();
        }
      }
    };
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("keydown", k);
      stack.splice(stack.indexOf(me), 1);
      before?.focus?.();
    };
  }, []);
  return (
    <div class="veil" onMouseDown={(e) => e.target === e.currentTarget && off()}>
      <div class={`sheet ${wide ? "wide" : ""}`} ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <div>
            <h2>{title}</h2>
            {sub && <p>{sub}</p>}
          </div>
          <Btn kind="quiet" sm icon="x" title="Close" onClick={off} />
        </header>
        <div class="sheet-b">{children}</div>
        {foot && <footer>{foot}</footer>}
      </div>
    </div>
  );
}
const useRank = (cwd: string) => {
  const [r, set] = useState<Ranked[]>([]);
  useEffect(() => {
    let on = true;
    rpc("rank", { cwd: cwd || "~" }).then((x) => on && set(x));
    return () => {
      on = false;
    };
  }, [cwd, quotas.value]);
  return r;
};
const defs = (id: string) => prefs.value?.defaults[id] || {};
const defModel = (id: string) => defs(id).model || caps.value[id]?.defaultModel || "";
/** Agent choice with what matters for it: capacity left and whether the folder is allowed. */
function Agents({
  rank,
  value,
  on,
  multi,
  filter,
  model = defModel,
}: {
  rank: Ranked[];
  value: string[];
  model?: (id: string) => string;
  on: (id: string) => void;
  multi?: boolean;
  filter?: (id: string) => boolean;
}) {
  const top = rank.find((r) => r.verdict === "ok" && r.state === "ok" && (!filter || filter(r.account)))?.account;
  return (
    <div class="agents">
      {accounts.value
        .filter((a) => a.enabled && a.installed && (!filter || filter(a.id)))
        .map((a) => {
          const r = rank.find((x) => x.account === a.id),
            sel = value.includes(a.id),
            no = r?.verdict === "deny",
            q = quota(a.id),
            w = q && telling(limits(q, model(a.id))),
            left = w ? pctLeft(w.used) : null,
            why = [
              top === a.id && "Recommended: its quota expires first",
              a.policy?.note,
              r?.verdict === "ask" && "Asks first: this folder is not on the work list",
              ...(q ? limits(q, model(a.id)).map((x) => tip(x)) : []),
            ];
          return (
            <button
              type="button"
              class={`ag ${sel ? "on" : ""} ${no ? "no" : ""} ${top === a.id ? "best" : ""}`}
              aria-pressed={sel}
              disabled={no}
              onClick={() => on(a.id)}
              title={why.filter(Boolean).join("\n") || undefined}
            >
              <span class="ag-h">
                <Badge a={a.id} />
                <b>{a.label}</b>
                <span class={multi ? "bx" : "rd"}>{sel && <Icon n="check" s={11} />}</span>
              </span>
              <span class={`ag-q ${w?.stale ? "stale" : ""}`}>
                {left != null && !no && (
                  <i style={{ "--v": `${Math.max(2, left)}%` } as any} class={left <= 5 ? "bad" : left <= 20 ? "low" : ""} />
                )}
                <small>
                  {no
                    ? "Not for this folder"
                    : r?.state === "kept"
                      ? "Kept for you"
                      : !w
                        ? "No reading"
                        : [left != null && `${left}%`, w.resetsAt && span(w.resetsAt - slow.value)].filter(Boolean).join(" · ") ||
                          "Just reset"}
                </small>
              </span>
            </button>
          );
        })}
    </div>
  );
}
function Folder({ cwd, set }: { cwd: string; set: (p: string) => void }) {
  const known = useMemo(() => {
      const m = new Map<string, number>();
      for (const s of list.value) {
        const p = s.project === "scratch" ? "" : s.project;
        if (p) m.set(p, Math.max(m.get(p) || 0, s.updated));
      }
      return [...m]
        .sort((a, b) => b[1] - a[1])
        .map((x) => x[0])
        .slice(0, 14);
    }, []),
    [typed, setTyped] = useState<string | null>(null);
  const browse = async () => {
    if (!isNative) return setTyped(cwd || "~/");
    const p = await nativeCall<string>("pickFolder", { path: cwd });
    if (p) set(p);
  };
  if (typed !== null)
    return (
      <input
        class="field path"
        autoFocus
        value={typed}
        spellcheck={false}
        onInput={(e) => setTyped((e.target as any).value)}
        onKeyDown={async (e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setTyped(null);
          }
          if (e.key === "Enter") {
            e.preventDefault();
            const r = await rpc("folder", { path: typed });
            if (r.ok) {
              set(r.path);
              setTyped(null);
            } else toast("That folder does not exist", "warn");
          }
        }}
      />
    );
  return (
    <Menu
      align="left"
      cls="folders"
      button={
        <button type="button" class="chip big" title={cwd ? tilde(cwd) : "Folder"}>
          <Icon n="folder" s={14} />
          {cwd ? project(cwd) : "Folder"}
        </button>
      }
      items={() => [
        ...known.map((p) => ({ label: project(p), sub: tilde(p), on: p === cwd, run: () => set(p) })),
        "-",
        { label: isNative ? "Other…" : "Type a path…", icon: "folder", run: browse },
      ]}
    />
  );
}
export function NewSession({
  prompt = "",
  cwd: c0,
  account: a0,
  multi: m0,
}: {
  prompt?: string;
  cwd?: string;
  account?: string;
  multi?: boolean;
}) {
  const last = list.value.find((s) => s.project !== "scratch" && s.origin !== "automated"),
    [text, setText] = useState(prompt || drafts.get("new")?.text || ""),
    [images, setImages] = useState<Img[]>(drafts.get("new")?.images || []),
    [cwd, setCwd] = useState(c0 || last?.project || home.value + "/workspace"),
    rank = useRank(cwd),
    [pick, setPick] = useState<string[]>(a0 ? [a0] : []),
    chosen = useRef(!!a0), // a ref, because an effect can run after the click it must not overrule
    [multi, setMulti] = useState(!!m0),
    [cfg, setCfg] = useState<Record<string, { model?: string; effort?: string; access?: Access }>>({}),
    [wt, setWt] = useState(false),
    [git, setGit] = useState(false),
    [busy, setBusy] = useState(false);
  // Closing the sheet, also by accident, keeps the text for the next time.
  useEffect(() => {
    if (text || images.length) drafts.set("new", { text, images });
    else drafts.delete("new");
  }, [text, images]);
  useEffect(() => {
    if (!chosen.current && rank.length) {
      const ok = rank.filter((r) => r.verdict === "ok"),
        l = ok.length ? ok : rank.filter((r) => r.verdict !== "deny");
      if (multi) {
        const fam = new Set<string>(),
          out: string[] = [];
        for (const r of l) {
          const f = acc(r.account)?.family || "";
          if (!fam.has(f) && r.state === "ok") {
            fam.add(f);
            out.push(r.account);
          }
        }
        setPick(out.slice(0, 3));
      } else if (l[0]) setPick([l[0].account]);
    }
  }, [rank, multi]);
  useEffect(() => {
    rpc("folder", { path: cwd }).then((r) => {
      setGit(r.git);
      if (!r.git) setWt(false);
    });
  }, [cwd]);
  useEffect(() => {
    for (const p of pick) if (!caps.value[p]) rpc("caps", { account: p }).catch(() => {});
  }, [pick]);
  const of = (id: string) => ({
    model: cfg[id]?.model ?? defModel(id),
    effort: cfg[id]?.effort ?? defs(id).effort ?? "",
    access: cfg[id]?.access ?? defs(id).access ?? ("ask" as Access),
  });
  const start = async () => {
    if (!pick.length || busy || (!text.trim() && !images.length)) return;
    setBusy(true);
    try {
      const spec = (id: string) => {
        const o = of(id);
        return { account: id, model: o.model || undefined, effort: o.effort || undefined, access: o.access };
      };
      if (multi) {
        const r = await guarded((confirm) =>
          rpc("ensemble", {
            prompt: text.trim(),
            images: images.length ? images : undefined,
            cwd,
            isolate: wt,
            members: pick.map((id) => (wt ? spec(id) : { ...spec(id), access: undefined })),
            confirm,
          }),
        );
        if (r) {
          r.errors.forEach((e: string) => toast(e, "error"));
          drafts.delete("new");
          modal.value = null;
          go({ v: "ensemble", id: r.id });
        }
      } else {
        const uid = await guarded((confirm) =>
          rpc("start", { ...spec(pick[0]), cwd, prompt: text.trim(), images: images.length ? images : undefined, worktree: wt, confirm }),
        );
        if (uid) {
          drafts.delete("new");
          modal.value = null;
          go({ v: "session", uid });
        }
      }
    } catch (e: any) {
      toast(e.message, "error");
    }
    setBusy(false);
  };
  return (
    <Sheet
      wide
      title={multi ? "Compare" : "New session"}
      foot={
        <>
          <Seg
            value={multi ? "m" : "s"}
            options={[
              ["s", "One"],
              ["m", "Compare"],
            ]}
            on={(v) => {
              chosen.current = false;
              setMulti(v === "m");
            }}
          />
          <span class="sp" />
          <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
          <Btn
            kind="solid"
            busy={busy}
            disabled={!pick.length || (multi && pick.length < 2) || (!text.trim() && !images.length)}
            onClick={start}
            kbd="⏎"
          >
            {multi ? `Start ${pick.length}` : "Start"}
          </Btn>
        </>
      }
    >
      <Editor
        value={text}
        set={setText}
        images={images}
        setImages={setImages}
        account={pick[0]}
        cwd={cwd}
        onSend={start}
        placeholder="What should be done?"
        autoFocus
        rows={4}
      />
      <div class="row wrap">
        <Folder cwd={cwd} set={setCwd} />
        {git && (
          <label class="ck" title={multi ? "Each agent gets its own Git worktree" : "A new Git worktree and branch"}>
            <input type="checkbox" checked={wt} onChange={(e) => setWt((e.target as any).checked)} />
            {multi ? "Separate copies" : "Separate copy"}
          </label>
        )}
      </div>
      <Agents
        rank={rank}
        value={pick}
        multi={multi}
        model={(id) => of(id).model}
        on={(id) => {
          chosen.current = true;
          setPick(multi ? (pick.includes(id) ? pick.filter((x) => x !== id) : [...pick, id]) : [id]);
        }}
      />
      <div class="cfgs">
        {pick.map((id) => {
          const o = of(id);
          return (
            <div class="row wrap cfg">
              {multi && <Badge a={id} />}
              <ModelPick
                up={false}
                account={id}
                model={o.model}
                effort={o.effort}
                access={o.access}
                reads={multi && !wt}
                set={(p) => setCfg({ ...cfg, [id]: { ...cfg[id], ...p } })}
              />
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}
export function Handoff({ uid }: { uid: string }) {
  const s = sessions.value.get(uid)!,
    from = acc(s.account)!,
    rank = useRank(s.cwd),
    movable = (id: string) => {
      const a = acc(id)!;
      return (
        a.id !== from.id && a.provider === "claude" && from.provider === "claude" && a.group === "personal" && from.group === "personal"
      );
    },
    [to, setTo] = useState(""),
    [mode, setMode] = useState<"move" | "brief">("brief"),
    [brief, setBrief] = useState<{ text: string; file?: string } | null>(null),
    edited = useRef(false),
    chosen = useRef(false),
    secret = !!to && acc(to)?.group === "institutional" && from.group !== "institutional",
    [task, setTask] = useState(""),
    [cfg, setCfg] = useState<any>({}),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!chosen.current && !to && rank.length) {
      const l = rank.filter((x) => x.account !== s.account && x.verdict === "ok"),
        r = l.find((x) => x.state === "ok" || x.state === "unknown") || l[0];
      if (r) {
        setTo(r.account);
        setMode(movable(r.account) ? "move" : "brief");
      }
    }
  }, [rank]);
  useEffect(() => {
    if (mode === "brief" && to && !edited.current) act(rpc("brief", { uid, account: to })).then((b) => b && setBrief(b));
  }, [mode, secret, !!to]);
  const go_ = async () => {
    setBusy(true);
    try {
      const n = await guarded((confirm) =>
        rpc("handoff", {
          uid,
          account: to,
          mode,
          text: mode === "brief" ? brief?.text : undefined,
          file: brief?.file,
          instruction: task,
          model: cfg.model || defModel(to) || undefined,
          effort: cfg.effort || defs(to).effort,
          access: cfg.access || defs(to).access || s.access || "ask",
          confirm,
        }),
      );
      if (n) {
        modal.value = null;
        go({ v: "session", uid: n as string });
      }
    } catch (e: any) {
      toast(e.message, "error");
    }
    setBusy(false);
  };
  return (
    <Sheet
      wide
      title="Hand off"
      sub={<b dir="auto">{s.title}</b>}
      foot={
        <>
          <span class="sp" />
          <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
          <Btn kind="solid" busy={busy} disabled={!to || (mode === "brief" && !brief)} onClick={go_}>
            Hand off
          </Btn>
        </>
      }
    >
      <Agents
        rank={rank}
        value={[to]}
        filter={(id) => id !== s.account}
        on={(id) => {
          chosen.current = true;
          setTo(id);
          setCfg({});
          setMode(movable(id) ? mode : "brief");
        }}
      />
      {to && (
        <div class="row wrap cfg">
          <ModelPick
            up={false}
            account={to}
            model={cfg.model || defModel(to)}
            effort={cfg.effort || defs(to).effort || ""}
            access={cfg.access || defs(to).access || s.access || "ask"}
            set={(p) => setCfg({ ...cfg, ...p })}
          />
        </div>
      )}
      {to && movable(to) && (
        <Seg
          value={mode}
          options={[
            ["move", "Whole conversation"],
            ["brief", "Written brief"],
          ]}
          on={setMode}
        />
      )}
      {mode === "move" ? (
        <p class="quiet">
          Moves a copy of the conversation. The first message reads about {Math.round(s.ctxUsed / 1000).toLocaleString()}K tokens again.
        </p>
      ) : (
        <>
          {secret && <p class="quiet">Only this brief is shared with the company account.</p>}
          {brief ? (
            <textarea
              class="field brief"
              dir="auto"
              value={brief.text}
              onInput={(e) => {
                edited.current = true;
                setBrief({ ...brief, text: (e.target as any).value });
              }}
            />
          ) : (
            <div class="skel">
              <i />
              <i />
            </div>
          )}
        </>
      )}
      <input class="field" dir="auto" placeholder="Instruction (optional)" value={task} onInput={(e) => setTask((e.target as any).value)} />
    </Sheet>
  );
}
export function CrossCheck({ uid }: { uid: string }) {
  const s = sessions.value.get(uid)!,
    from = acc(s.account)!,
    rank = useRank(s.cwd),
    [to, setTo] = useState(""),
    [focus, setFocus] = useState(""),
    [cfg, setCfg] = useState<any>({}),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!to && rank.length) {
      const ok = rank.filter((x) => x.verdict === "ok" && (x.state === "ok" || x.state === "unknown")),
        r =
          ok.find((x) => acc(x.account)?.family !== from.family && acc(x.account)?.family !== "mixed") ||
          ok.find((x) => x.account !== s.account) ||
          ok[0];
      if (r) setTo((t) => t || r.account);
    }
  }, [rank]);
  const run = async () => {
    setBusy(true);
    try {
      const n = await guarded((confirm) =>
        rpc("crosscheck", {
          uid,
          account: to,
          focus,
          model: cfg.model || defModel(to) || undefined,
          effort: cfg.effort || defs(to).effort,
          confirm,
        }),
      );
      if (n) {
        modal.value = null;
        go({ v: "session", uid: n as string });
      }
    } catch (e: any) {
      toast(e.message, "error");
    }
    setBusy(false);
  };
  const same = to && acc(to)?.family === from.family;
  return (
    <Sheet
      wide
      title="Cross-check"
      sub={<b dir="auto">{s.title}</b>}
      foot={
        <>
          <span class="sp" />
          <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
          <Btn kind="solid" busy={busy} disabled={!to} onClick={run}>
            Check
          </Btn>
        </>
      }
    >
      <Agents
        rank={rank}
        value={[to]}
        on={(id) => {
          setTo(id);
          setCfg({});
        }}
      />
      {to && (
        <div class="row wrap cfg">
          <ModelPick
            up={false}
            account={to}
            model={cfg.model || defModel(to)}
            effort={cfg.effort || defs(to).effort || ""}
            access="ask"
            reads
            set={(p) => setCfg({ ...cfg, ...p, access: undefined })}
          />
        </div>
      )}
      {same && (
        <p class="hint">
          <Icon n="info" s={14} />
          Same model family. Another one finds different mistakes.
        </p>
      )}
      <input class="field" dir="auto" placeholder="Focus on (optional)" value={focus} onInput={(e) => setFocus((e.target as any).value)} />
    </Sheet>
  );
}
const local = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
};
export function Schedule({ uid, text: t0 = "" }: { uid?: string; text?: string }) {
  const s = uid ? sessions.value.get(uid) : undefined,
    q = s && quota(s.account),
    wins = (q?.windows || []).filter((w) => w.resetsAt && !w.scope),
    others = list.value.filter((x) => x.uid !== uid && (x.status === "working" || x.status === "waiting")),
    [text, setText] = useState(t0),
    [kind, setKind] = useState<"quota" | "time" | "session">(wins.length && (q?.headroom ?? 100) < 20 ? "quota" : "time"),
    [at, setAt] = useState(local(Date.now() + 3600e3)),
    [win, setWin] = useState(q?.binding && wins.some((w) => w.id === q.binding) ? q.binding : wins[0]?.id || ""),
    [other, setOther] = useState(others[0]?.uid || "");
  if (!s) return null;
  const save = async () => {
    const w =
      kind === "time"
        ? { type: "time", at: new Date(at).getTime() }
        : kind === "quota"
          ? { type: "quota", account: s.account, window: win }
          : { type: "session", uid: other };
    const r = await act(rpc("trigger", { when: w, do: { type: "send", uid: s.uid, text: text.trim() }, label: text.trim().slice(0, 90) }));
    if (r) {
      modal.value = null;
      toast(r.dueAt ? `Scheduled for ${when(r.dueAt)}` : "Scheduled");
    }
  };
  return (
    <Sheet
      title="Send later"
      sub={<b dir="auto">{s.title}</b>}
      foot={
        <>
          <span class="sp" />
          <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
          <Btn kind="solid" disabled={!text.trim() || (kind === "session" && !other)} onClick={save}>
            Schedule
          </Btn>
        </>
      }
    >
      <textarea
        class="field"
        rows={4}
        autoFocus
        dir="auto"
        value={text}
        placeholder="Message"
        onInput={(e) => setText((e.target as any).value)}
      />
      <Seg
        value={kind}
        options={[
          ...(wins.length ? [["quota", "At reset"] as ["quota", string]] : []),
          ["time", "At a time"],
          ...(others.length ? [["session", "After a session"] as ["session", string]] : []),
        ]}
        on={setKind}
      />
      {kind === "time" && <input class="field" type="datetime-local" value={at} onInput={(e) => setAt((e.target as any).value)} />}
      {kind === "quota" && (
        <div class="opts">
          {wins.map((w) => (
            <button type="button" class={`opt ${win === w.id ? "on" : ""}`} onClick={() => setWin(w.id)}>
              <span class="rd">{win === w.id && <Icon n="check" s={11} />}</span>
              <span>
                <b>{w.label}</b>
                <small>{when(w.resetsAt!)}</small>
              </span>
            </button>
          ))}
        </div>
      )}
      {kind === "session" && (
        <div class="opts">
          {others.map((x) => (
            <button type="button" class={`opt ${other === x.uid ? "on" : ""}`} onClick={() => setOther(x.uid)}>
              <span class="rd">{other === x.uid && <Icon n="check" s={11} />}</span>
              <span>
                <b dir="auto">{x.title}</b>
                <small>{acc(x.account)?.label}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </Sheet>
  );
}
export function Synth({ id }: { id: string }) {
  const rank = useRank(home.value),
    [to, setTo] = useState(""),
    [cfg, setCfg] = useState<any>({}),
    [x, setX] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (rank[0]) setTo((t) => t || rank.find((r) => r.verdict === "ok")?.account || rank[0].account);
  }, [rank]);
  const run = async () => {
    setBusy(true);
    try {
      const n = await guarded((confirm) =>
        rpc("synthesize", {
          id,
          account: to,
          model: cfg.model || defModel(to) || undefined,
          effort: cfg.effort || defs(to).effort,
          instruction: x,
          confirm,
        }),
      );
      if (n) {
        modal.value = null;
        go({ v: "session", uid: n as string });
      }
    } catch (e: any) {
      toast(e.message, "error");
    }
    setBusy(false);
  };
  return (
    <Sheet
      wide
      title="Combine"
      sub="One agent settles the disagreements and writes a single answer"
      foot={
        <>
          <span class="sp" />
          <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
          <Btn kind="solid" busy={busy} disabled={!to} onClick={run}>
            Combine
          </Btn>
        </>
      }
    >
      <Agents
        rank={rank}
        value={[to]}
        on={(i) => {
          setTo(i);
          setCfg({});
        }}
      />
      {to && (
        <div class="row wrap cfg">
          <ModelPick
            up={false}
            account={to}
            model={cfg.model || defModel(to)}
            effort={cfg.effort || defs(to).effort || ""}
            access="ask"
            reads
            set={(p) => setCfg({ ...cfg, ...p })}
          />
        </div>
      )}
      <input class="field" dir="auto" placeholder="Instruction (optional)" value={x} onInput={(e) => setX((e.target as any).value)} />
    </Sheet>
  );
}
export function Modals() {
  const m = modal.value,
    q = asks.value;
  return (
    <>
      {m?.m === "new" && <NewSession {...m} />}
      {m?.m === "handoff" && <Handoff uid={m.uid} />}
      {m?.m === "check" && <CrossCheck uid={m.uid} />}
      {m?.m === "details" && sessions.value.get(m.uid) && (
        <Sheet title={sessions.value.get(m.uid)!.title}>
          <Inspector s={sessions.value.get(m.uid)!} />
        </Sheet>
      )}
      {m?.m === "schedule" && <Schedule {...m} />}
      {m?.m === "synth" && <Synth id={m.id} />}
      {m?.m === "machine" && <AddMachine />}
      {m?.m === "connect" && <Connect {...m} />}
      {m?.m === "agent" && (
        <Sheet wide title={m.title || "Subagent"}>
          <AgentTranscript uid={m.uid} agent={m.agent} />
        </Sheet>
      )}
      {m?.m === "image" && (
        <div class="veil img" onClick={() => (modal.value = null)}>
          <img src={m.src} />
        </div>
      )}
      {m?.m === "confirm" && (
        <Sheet
          title={m.title}
          foot={
            <>
              <span class="sp" />
              <Btn onClick={() => (modal.value = null)}>Cancel</Btn>
              <Btn
                kind={m.danger ? "danger" : "solid"}
                onClick={() => {
                  modal.value = null;
                  m.run();
                }}
              >
                {m.ok}
              </Btn>
            </>
          }
        >
          <p>{m.text}</p>
        </Sheet>
      )}
      {q && (
        <Sheet
          title={q.items.length === 1 ? q.items[0].title : "Please confirm"}
          close={() => {
            asks.value = null;
            q.done(false);
          }}
          foot={
            <>
              <span class="sp" />
              <Btn
                onClick={() => {
                  asks.value = null;
                  q.done(false);
                }}
              >
                Cancel
              </Btn>
              <Btn
                kind="solid"
                onClick={() => {
                  asks.value = null;
                  q.done(true);
                }}
              >
                Continue
              </Btn>
            </>
          }
        >
          {q.items.map((i) => (
            <div>
              {q.items.length > 1 && <b>{i.title}</b>}
              <p>{i.text}</p>
            </div>
          ))}
        </Sheet>
      )}
    </>
  );
}
