import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { atReserve } from "./shared/advice.ts";
import type { Access, Img, Session } from "./shared/types.ts";
import { Btn, Menu } from "./bits.tsx";
import { ACCESS, EFFORT, model as nice, when } from "./format.ts";
import { Icon } from "./icons.tsx";
import { showTerminal } from "./Now.tsx";
import { acc, act, caps, drafts, guarded, isNative, isPhone, modal, prefs, quota, rpc, toast, tr, triggers } from "./store.ts";

export async function upload(files: Iterable<File>): Promise<Img[]> {
  const out: Img[] = [];
  for (const f of files) {
    if (!f.type.startsWith("image/")) {
      toast("Only images can be attached; mention files with @", "warn");
      continue;
    }
    const r = await fetch("/upload", {
      method: "POST",
      headers: { "content-type": f.type, "x-name": encodeURIComponent(f.name || "image") },
      body: f,
    });
    const j = await r.json();
    if (j.error) toast(j.error, "error");
    else out.push(j);
  }
  return out;
}
export const imgSrc = (i: Img) => "/file?path=" + encodeURIComponent(i.path || "");
/** Text field shared by the session composer and the new-session sheet: grows, takes images, completes /commands and @files. */
export function Editor({
  value,
  set,
  images,
  setImages,
  account,
  cwd,
  onSend,
  placeholder,
  autoFocus,
  onKey,
  rows = 1,
  refer,
}: {
  value: string;
  set: (v: string) => void;
  images: Img[];
  setImages: (v: Img[]) => void;
  account?: string;
  cwd: string;
  onSend: (alt: boolean) => void;
  placeholder: string;
  autoFocus?: boolean;
  onKey?: (e: KeyboardEvent) => boolean | void;
  rows?: number;
  refer?: (e: HTMLTextAreaElement | null) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null),
    [hint, setHint] = useState<{ at: number; q: string; kind: "/" | "@"; list: { v: string; d?: string }[]; i: number } | null>(null),
    [over, setOver] = useState(false),
    seq = useRef(0);
  useLayoutEffect(() => {
    const e = ref.current;
    if (!e) return;
    e.style.height = "0";
    e.style.height = Math.min(320, e.scrollHeight) + "px";
  }, [value]);
  useEffect(() => {
    refer?.(ref.current);
    if (autoFocus && !isPhone) ref.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  const scan = async () => {
    const e = ref.current!;
    const pre = e.value.slice(0, e.selectionStart),
      c = /^\/([\w:-]*)$/.exec(pre),
      f = /(?:^|\s)@([^\s@]*)$/.exec(pre),
      n = ++seq.current;
    if (c) {
      const q = c[1].toLowerCase(),
        l = (caps.value[account || ""]?.commands || [])
          .filter((x) => x.name.toLowerCase().includes(q))
          .sort((a, b) => Number(b.name.startsWith(q)) - Number(a.name.startsWith(q)))
          .slice(0, 8);
      return setHint(l.length ? { at: 0, q, kind: "/", list: l.map((x) => ({ v: x.name, d: x.desc })), i: 0 } : null);
    }
    if (f && cwd) {
      const l: string[] = await rpc("files", { cwd, q: f[1] }).catch(() => []);
      if (n === seq.current)
        setHint(l.length ? { at: pre.length - f[1].length - 1, q: f[1], kind: "@", list: l.map((v) => ({ v })), i: 0 } : null);
      return;
    }
    setHint(null);
  };
  const pick = (v: string) => {
    const e = ref.current!,
      h = hint!,
      end = e.selectionStart,
      t = value.slice(0, h.at) + h.kind + v + " " + value.slice(end);
    set(t);
    setHint(null);
    requestAnimationFrame(() => {
      const p = h.at + v.length + 2;
      e.setSelectionRange(p, p);
      e.focus();
    });
  };
  const key = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (hint) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setHint({ ...hint, i: (hint.i + (e.key === "ArrowDown" ? 1 : -1) + hint.list.length) % hint.list.length });
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !(hint.kind === "/" && hint.list[hint.i].v === hint.q))) {
        e.preventDefault();
        return pick(hint.list[hint.i].v);
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return setHint(null);
      }
    }
    if (onKey?.(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !isPhone) {
      e.preventDefault();
      onSend(e.altKey);
    }
  };
  const add = async (f: File[]) => {
    const r = await upload(f);
    if (r.length) setImages([...images, ...r]);
  };
  return (
    <div
      class={`editor ${over ? "over" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        add([...(e.dataTransfer?.files || [])]);
      }}
    >
      {images.length > 0 && (
        <div class="imgs">
          {images.map((i) => (
            <span>
              <img src={imgSrc(i)} alt={i.name} />
              <button type="button" title="Remove" onClick={() => setImages(images.filter((x) => x !== i))}>
                <Icon n="x" s={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={ref}
        rows={rows}
        value={value}
        placeholder={placeholder}
        dir="auto"
        spellcheck={true}
        onInput={(e) => {
          set((e.target as any).value);
          scan();
        }}
        onKeyDown={key}
        onBlur={() => setTimeout(() => setHint(null), 150)}
        onPaste={(e) => {
          const f = [...(e.clipboardData?.files || [])];
          if (f.length) {
            e.preventDefault();
            add(f);
          }
        }}
      />
      {hint && (
        <div class="hints" role="listbox">
          {hint.list.map((x, n) => (
            <button
              type="button"
              role="option"
              aria-selected={n === hint.i}
              class={n === hint.i ? "on" : ""}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(x.v);
              }}
            >
              <b>
                {hint.kind}
                {x.v}
              </b>
              {x.d && <span>{x.d}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
/** What "read only" really means for each agent. */
export const readsNote = (id: string) => {
  const a = acc(id);
  return a?.provider === "claude"
    ? "Commands run in a sandbox that cannot write here"
    : a?.provider === "codex"
      ? "Codex's read-only sandbox"
      : a?.history === "opencode-db"
        ? "OpenCode's plan agent"
        : "Has no read-only mode, so it asks before every change";
};
export function ModelPick({
  account,
  model,
  effort,
  access,
  set,
  up = true,
  reads,
}: {
  account: string;
  model: string;
  effort: string;
  access: string;
  set: (p: { model?: string; effort?: string; access?: Access }) => void;
  up?: boolean;
  reads?: boolean;
}) {
  const c = caps.value[account],
    a = acc(account),
    cur = c?.models.find((m) => m.id === model) || c?.models.find((m) => nice(m.name) === nice(model) || nice(m.id) === nice(model)),
    ef = cur?.efforts || [],
    show = (c?.models || []).filter((m) => !m.metered || prefs.value?.allowMetered || m.id === model),
    groups = [...new Set(show.map((m) => m.group || ""))],
    hid = (c?.models.length || 0) - show.length;
  return (
    <>
      <Menu
        up={up}
        align="left"
        cls="models"
        button={
          <button type="button" class="chip" title="Model">
            {cur ? cur.name : model ? nice(model) : "Default model"}
          </button>
        }
        items={() => [
          ...groups.flatMap((g) => [
            g ? { label: g, head: true } : null,
            ...show
              .filter((m) => (m.group || "") === g)
              .map((m) => ({
                label: m.name,
                sub: m.metered ? "Bills per token" : groups.length > 1 ? undefined : m.desc,
                on: m === cur,
                run: () => set({ model: m.id }),
              })),
          ]),
          hid > 0 && "-",
          hid > 0 && { label: `${hid} hidden (pay per token)`, off: true },
          !show.length && { label: c?.error || "Loading models…", off: true },
        ]}
      />
      {ef.length > 0 && (
        <Menu
          up={up}
          align="left"
          button={
            <button type="button" class="chip" title="Reasoning effort">
              {EFFORT[effort] || (effort ? effort : cur?.defaultEffort ? EFFORT[cur.defaultEffort] || cur.defaultEffort : "Effort")}
            </button>
          }
          items={() => ef.map((e) => ({ label: EFFORT[e] || e, on: e === effort, run: () => set({ effort: e }) }))}
        />
      )}
      {reads ? (
        <span class="chip" title={readsNote(account)}>
          <Icon n="eye" s={13} />
          {acc(account)?.provider === "acp" && acc(account)?.history === "acp" ? "Asks first" : "Read only"}
        </span>
      ) : (
        <Menu
          up={up}
          align="left"
          button={
            <button type="button" class={`chip ac-${access || "ask"}`} title="What it may do without asking">
              <Icon n={access === "full" ? "bolt" : "shield"} s={13} />
              {ACCESS[access || "ask"]?.short || access}
            </button>
          }
          items={() =>
            (c?.access?.length ? c.access : (["ask"] as Access[])).map((k) => ({
              label: ACCESS[k].label,
              sub: ACCESS[k].desc,
              on: k === access,
              danger: k === "full",
              run: () =>
                k === "full"
                  ? (modal.value = {
                      m: "confirm",
                      title: "Give full access?",
                      text: `${a?.label} will run any command and change any file without asking.`,
                      ok: "Give access",
                      danger: true,
                      run: () => set({ access: k }),
                    })
                  : set({ access: k }),
            }))
          }
        />
      )}
    </>
  );
}
export function Composer({ s }: { s: Session }) {
  const d0 = drafts.get(s.uid),
    [text, setText] = useState(d0?.text || ""),
    [images, setImages] = useState<Img[]>(d0?.images || []),
    a = acc(s.account)!,
    busy = s.status === "working" || s.status === "waiting" || s.status === "starting",
    ext = s.owner === "external",
    q = quota(s.account),
    [sending, setSending] = useState(false);
  // The composer is made anew for every session (its key), so what was typed there before is already in the state above.
  useEffect(() => {
    if (text || images.length) drafts.set(s.uid, { text, images });
    else drafts.delete(s.uid);
  }, [text, images]);
  const send = async (alt: boolean) => {
    const t = text.trim();
    if ((!t && !images.length) || sending) return;
    setSending(true);
    const im = images;
    setText("");
    setImages([]);
    drafts.delete(s.uid);
    let sent: unknown;
    try {
      sent = await guarded((confirm) =>
        rpc("send", { uid: s.uid, text: t, images: im.length ? im : undefined, mode: alt ? "queue" : "steer", confirm }),
      );
    } catch (e: any) {
      toast(e.message, "error");
    }
    // Refused, cancelled or failed: the words come back, also when another session is open by now, and before anything typed since.
    if (sent === undefined) {
      const later = drafts.get(s.uid);
      const back = { text: later?.text ? `${t}\n${later.text}` : t, images: [...im, ...(later?.images || [])] };
      drafts.set(s.uid, back);
      setText(back.text);
      setImages(back.images);
    }
    setSending(false);
  };
  const set = (p: any) => act(guarded((confirm) => rpc("configure", { uid: s.uid, set: { ...p, confirm } })));
  if (ext)
    return (
      <div class="comp-w">
        <div class="ext">
          <div>
            {s.status === "working" ? "Working in a terminal" : s.status === "waiting" ? "Waiting in its terminal" : "Open in a terminal"}
          </div>
          <div class="row">
            {isNative && (
              <Btn icon="term" kind={s.status === "waiting" ? "solid" : ""} title="Show terminal" onClick={() => showTerminal(s.uid)}>
                Show
              </Btn>
            )}
            <Btn
              icon="branch"
              title="Continue in a copy; the terminal session is not touched"
              onClick={async () => {
                const n = await act(guarded((confirm) => rpc("branch", { uid: s.uid, confirm })));
                if (n) import("./store.ts").then((x) => x.go({ v: "session", uid: n }));
              }}
            >
              Branch
            </Btn>
            <Btn
              disabled={s.status === "working"}
              title={s.status === "working" ? "Possible when the turn is over" : "Closes the terminal session and continues here"}
              onClick={() =>
                (modal.value = {
                  m: "confirm",
                  title: "Continue this session here?",
                  text: "The agent in the terminal is closed and the same conversation continues here.",
                  ok: "Take over",
                  run: () => act(rpc("takeover", { uid: s.uid })),
                })
              }
            >
              Take over
            </Btn>
          </div>
        </div>
      </div>
    );
  const b = q?.windows.find((w) => w.id === q.binding),
    keeps = q ? atReserve(q, prefs.value?.reserve[s.account], s.model)[0] : undefined,
    out = q?.headroom != null && q.headroom < 2,
    limited = s.statusText === "Usage limit reached" || (out && !busy),
    /** It goes on by itself, or would have while the Mac was asleep. */
    again = triggers.value.find(
      (t) => t.goOn && (t.state === "armed" || t.state === "missed") && t.do.type === "send" && t.do.uid === s.uid,
    );
  const lastItem = tr.value?.uid === s.uid ? tr.value.items.at(-1) : undefined,
    signedOut =
      lastItem?.k === "note" &&
      lastItem.level === "error" &&
      /not logged in|\/login|log ?in again|authenticat|unauthorized|codex login/i.test(lastItem.text + (lastItem.body || ""));
  return (
    <div class="comp-w">
      {signedOut && (
        <div class="limit">
          <Icon n="warn" s={16} />
          <span>{a.label} is signed out</span>
          {!isPhone && (
            <Btn sm icon="term" title="Opens Terminal" onClick={() => act(rpc("terminal", { account: a.id, cwd: s.cwd }))}>
              Sign in
            </Btn>
          )}
        </div>
      )}
      {keeps && !limited && !busy && (
        <div class="limit">
          <Icon n="capacity" s={16} />
          <span>
            {keeps.keep}% of the {keeps.w.span > 1000 ? "week" : "5-hour window"} is kept for you
            {keeps.w.resetsAt ? `, resets ${when(keeps.w.resetsAt)}` : ""}
          </span>
          <Btn sm icon="handoff" title="Continue with another agent" onClick={() => (modal.value = { m: "handoff", uid: s.uid })}>
            Hand off
          </Btn>
        </div>
      )}
      {again && !busy && (
        <div class="limit">
          <Icon n={again.state === "missed" ? "capacity" : "clock"} s={16} />
          <span>{again.state === "missed" ? "The limit has reset" : `Limit reached, goes on by itself ${when(again.dueAt!)}`}</span>
          <Btn sm icon="handoff" title="Continue with another agent" onClick={() => (modal.value = { m: "handoff", uid: s.uid })}>
            Hand off
          </Btn>
          {again.state === "missed" ? (
            <Btn sm icon="send" onClick={() => act(guarded((confirm) => rpc("fireTrigger", { id: again.id, confirm })))}>
              Go on
            </Btn>
          ) : (
            <Btn sm onClick={() => act(rpc("cancelTrigger", { id: again.id }))}>
              Don't
            </Btn>
          )}
        </div>
      )}
      {limited && b && !again && (
        <div class="limit">
          <Icon n="capacity" s={16} />
          <span>
            {q!.headroom! < 1 ? "Limit reached" : `${Math.round(q!.headroom!)}% left`}
            {b.resetsAt ? `, resets ${when(b.resetsAt)}` : ""}
          </span>
          <Btn sm icon="handoff" title="Continue with another agent" onClick={() => (modal.value = { m: "handoff", uid: s.uid })}>
            Hand off
          </Btn>
          {b.resetsAt && (
            <Btn sm icon="clock" onClick={() => (modal.value = { m: "schedule", uid: s.uid, text: text || "Continue where you stopped." })}>
              After reset
            </Btn>
          )}
        </div>
      )}
      {s.queue.length > 0 && (
        <div class="queue">
          {s.queue.map((x) => (
            <div>
              <Icon n="clock" s={13} />
              <span dir="auto">{x.text}</span>
              <button
                type="button"
                title="Take back"
                onClick={async () => {
                  const r = await act(rpc("unqueue", { uid: s.uid, id: x.id }));
                  if (r) setText((t) => (t ? t + "\n" : "") + r.text);
                }}
              >
                <Icon n="x" s={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div class="comp">
        <Editor
          value={text}
          set={setText}
          images={images}
          setImages={setImages}
          account={s.account}
          cwd={s.cwd}
          onSend={send}
          autoFocus={!busy}
          placeholder={busy ? (a.provider === "acp" ? "Next message" : "Steer") : "Message"}
          onKey={(e) => {
            if (e.key === "Escape" && busy) {
              e.preventDefault();
              act(rpc("interrupt", { uid: s.uid }));
              return true;
            }
          }}
        />
        <div class="comp-f">
          <ModelPick account={s.account} model={s.model} effort={s.effort} access={s.access} reads={s.readOnly} set={set} />
          <span class="sp" />
          <Btn sm kind="quiet" icon="clock" title="Send later" onClick={() => (modal.value = { m: "schedule", uid: s.uid, text })} />
          <label class="btn quiet sm io" title="Attach images">
            <Icon n="clip" s={14} />
            <input
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={async (e) => {
                const i = e.target as HTMLInputElement;
                setImages([...images, ...(await upload([...(i.files || [])]))]);
                i.value = "";
              }}
            />
          </label>
          {busy && <Btn sm kind="stop" icon="stop" title="Stop (Esc)" onClick={() => act(rpc("interrupt", { uid: s.uid }))} />}
          <button
            type="button"
            class="go"
            title={busy ? "Send now (⏎) or after this turn (Alt+⏎ / ⌥⏎)" : "Send (⏎)"}
            disabled={!text.trim() && !images.length}
            onClick={(e) => send(e.altKey)}
          >
            <Icon n="send" s={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
