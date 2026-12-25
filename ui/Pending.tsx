import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Pending, Session } from "./shared/types.ts";
import { Btn } from "./bits.tsx";
import { Icon } from "./icons.tsx";
import { highlight } from "./markdown.ts";
import { act, asks, guarded, mayAct, modal, palette, rpc } from "./store.ts";
import { Diff, Md } from "./Transcript.tsx";
import { ago } from "./format.ts";
const ASK: Record<string, string> = {
  Bash: "Run this command?",
  Shell: "Run this command?",
  Edit: "Make this edit?",
  MultiEdit: "Make these edits?",
  Write: "Write this file?",
  Read: "Read this file?",
  "Edit files": "Make these edits?",
  WebFetch: "Open this page?",
  Web: "Open this page?",
  WebSearch: "Search the web?",
};
/** An agent's request for a decision. The same card appears in the session and on the Now page. */
export function PendingCard({ s, p, keys }: { s: Session; p: Pending; keys?: boolean }) {
  const [say, setSay] = useState(""),
    [deny, setDeny] = useState(false),
    [busy, set] = useState(false),
    [ans, setAns] = useState<Record<string, string[]>>({}),
    [other, setOther] = useState<Record<string, string>>({});
  const reply = async (choice: string, extra: any = {}) => {
    set(true);
    await act(guarded((confirm) => rpc("answer", { uid: s.uid, id: p.id, answer: { choice, ...extra }, confirm })));
    set(false);
  };
  const first = p.choices.find((c) => c.kind === "allow"),
    no = p.choices.find((c) => c.kind === "deny"),
    rest = p.choices.filter((c) => c !== first && c !== no),
    full = (p.questions || []).every((q) => ans[q.id]?.length || other[q.id]?.trim());
  const submit = () =>
    reply("ok", {
      answers: Object.fromEntries(
        (p.questions || []).map((q) => [q.id, [...(ans[q.id] || []), other[q.id]?.trim()].filter(Boolean).join(", ")]),
      ),
    });
  // Never approve by accident: a card that has just appeared ignores the shortcut, and so does one behind a half-written message.
  // The same holds for a held key, for a card that has only now moved to the front, and for one behind a dialog or a terminal.
  const born = useRef(performance.now()),
    elsewhere = () => {
      const e = document.activeElement as HTMLTextAreaElement | null;
      return !!modal.value || !!asks.value || palette.value || !!e?.closest(".term") || (!!e?.value && !e.closest(".pend"));
    };
  useLayoutEffect(() => {
    born.current = performance.now();
  }, [keys, p.id]);
  useLayoutEffect(() => {
    if (!keys) return;
    const k = (e: KeyboardEvent) => {
      if (!e.metaKey || e.repeat || busy || elsewhere() || performance.now() - born.current < 500) return;
      if (e.key === "Enter") {
        if (p.type === "question" ? full : first) {
          e.preventDefault();
          e.stopPropagation();
          p.type === "question" ? submit() : reply(first!.id);
        }
      } else if (e.key === "Backspace") {
        e.preventDefault();
        reply("deny");
      }
    };
    document.addEventListener("keydown", k, true);
    return () => document.removeEventListener("keydown", k, true);
  });
  return (
    <div class={`pend ${p.type}`} role="alertdialog" aria-label={p.title}>
      <header>
        <Icon n={p.type === "question" ? "ask" : p.type === "plan" ? "plan" : "shield"} s={16} />
        <b>
          {p.from
            ? `${p.from} asks`
            : p.type === "question"
              ? "Question"
              : p.type === "plan"
                ? "Review the plan"
                : ASK[p.tool || ""] || `Allow ${p.tool}?`}
        </b>
        <span class="ms">{ago(p.at)}</span>
      </header>
      {p.type === "permission" && (
        <>
          {!(p.files?.length === 1 && p.files[0].path.endsWith(p.title)) && (
            <div class="pt" dir="auto">
              {p.title}
            </div>
          )}
          {p.reason && (
            <div class="pr" dir="auto">
              {p.reason}
            </div>
          )}
          {p.fields && (
            <dl class="flds">
              {p.fields.map(([k, v]) => (
                <>
                  <dt>{k}</dt>
                  <dd dir="auto">{v}</dd>
                </>
              ))}
            </dl>
          )}
          {p.detail && p.detail !== p.title && (
            <pre class="cmd">
              <code dangerouslySetInnerHTML={{ __html: highlight(p.detail, p.tool === "Bash" || p.tool === "Shell" ? "bash" : "json") }} />
            </pre>
          )}
          {p.files?.map((f) => (
            <Diff f={f} cwd={s.cwd} />
          ))}
        </>
      )}
      {p.type === "plan" && (
        <div class="plan">
          <Md text={p.plan || ""} cwd={s.cwd} />
        </div>
      )}
      {p.questions?.map((q) => (
        <fieldset>
          <legend dir="auto">{q.question}</legend>
          {q.options.map((o) => {
            const on = ans[q.id]?.includes(o.label);
            return (
              <button
                type="button"
                class={`opt ${on ? "on" : ""}`}
                aria-pressed={on}
                onClick={() => {
                  setAns({
                    ...ans,
                    [q.id]: q.multi ? (on ? ans[q.id].filter((x) => x !== o.label) : [...(ans[q.id] || []), o.label]) : [o.label],
                  });
                  if (!q.multi) setOther({ ...other, [q.id]: "" });
                }}
              >
                <span class={q.multi ? "bx" : "rd"}>{on && <Icon n="check" s={11} />}</span>
                <span>
                  <b dir="auto">{o.label}</b>
                  {o.desc && <small dir="auto">{o.desc}</small>}
                </span>
              </button>
            );
          })}
          {q.allowOther && (
            <input
              class="field"
              placeholder={q.options.length ? "Other" : "Answer"}
              value={other[q.id] || ""}
              onInput={(e) => {
                setOther({ ...other, [q.id]: (e.target as any).value });
                if (!q.multi && (e.target as any).value) setAns({ ...ans, [q.id]: [] });
              }}
              dir="auto"
            />
          )}
        </fieldset>
      ))}
      {deny && (
        <div class="deny">
          <input
            class="field"
            autoFocus
            placeholder={p.type === "plan" ? "What should change?" : "What to do instead (optional)"}
            value={say}
            dir="auto"
            onInput={(e) => setSay((e.target as any).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") reply("deny", { text: say });
              if (e.key === "Escape") {
                e.stopPropagation();
                setDeny(false);
              }
            }}
          />
          <Btn kind="solid" busy={busy} onClick={() => reply("deny", { text: say })}>
            {p.type === "plan" ? "Send" : "Deny"}
          </Btn>
        </div>
      )}
      <footer hidden={!mayAct.value}>
        {p.type === "question" ? (
          <>
            <Btn kind="solid" disabled={!full} busy={busy} onClick={submit} kbd={keys ? "⌘⏎" : undefined}>
              Answer
            </Btn>
            <Btn onClick={() => reply("deny")}>Skip</Btn>
          </>
        ) : (
          <>
            {first && (
              <Btn kind="solid" title={first.hint} busy={busy} onClick={() => reply(first.id)} kbd={keys ? "⌘⏎" : undefined}>
                {first.label}
              </Btn>
            )}
            {rest.map((c) => (
              <Btn onClick={() => reply(c.id)} title={c.hint} disabled={busy}>
                {c.label}
              </Btn>
            ))}
            {no && !deny && (
              <Btn kind="quiet" disabled={busy} onClick={() => setDeny(true)}>
                {no.label}
              </Btn>
            )}
          </>
        )}
      </footer>
    </div>
  );
}
