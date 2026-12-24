import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Btn } from "./bits.tsx";
import { onLost, rpc, termSink, toast } from "./store.ts";

/** Where a terminal runs: a session's folder with its account, or a shell on a machine. */
export type TermSpec = { cwd: string; account: string } | { machine: string; shell?: string };
interface Open {
  t: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  id: string;
}
/** Terminals outlive the view that shows them: changing the session must not end a build that runs in one. */
const open = new Map<string, Open>();
export const running = signal<ReadonlySet<string>>(new Set());
const changed = () => (running.value = new Set(open.keys()));

function start(key: string, spec: TermSpec, gone: () => void): Open {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim();
  const t = new Terminal({
    fontFamily: "ui-monospace, Menlo, monospace",
    fontSize: 12,
    lineHeight: 1.25,
    cursorBlink: true,
    scrollback: 8000,
    theme: { background: v("--term"), foreground: v("--ink"), cursor: v("--accent"), selectionBackground: v("--sel") },
  });
  const o: Open = { t, fit: new FitAddon(), el: document.createElement("div"), id: "" };
  o.el.className = "term-x";
  t.loadAddon(o.fit);
  t.open(o.el);
  open.set(key, o);
  changed();
  t.onData((d) => o.id && rpc("termIn", { id: o.id, d }).catch(() => {}));
  requestAnimationFrame(() => {
    o.fit.fit();
    rpc("term", { ...spec, cols: t.cols, rows: t.rows }).then(
      (id: string) => {
        if (!open.has(key)) return void rpc("termEnd", { id });
        o.id = id;
        termSink.set(id, (d) => {
          if (d !== null) return t.write(d);
          end(key);
          gone();
        });
      },
      (e) => {
        toast(e.message, "error");
        end(key);
        gone();
      },
    );
  });
  return o;
}
export function end(key: string) {
  const o = open.get(key);
  if (!o) return;
  open.delete(key);
  if (o.id) {
    termSink.delete(o.id);
    rpc("termEnd", { id: o.id }).catch(() => {});
  }
  o.t.dispose();
  o.el.remove();
  changed();
}
// The core ends its shells when the window disconnects, so a terminal that still looks alive would be a lie.
onLost(() => {
  if (open.size) toast("The connection was interrupted. Open terminals have ended.", "warn");
  [...open.keys()].forEach(end);
});

/** full: fills its page instead of sitting below a conversation. */
export function Term({ id, spec, title, hide, full }: { id: string; spec: TermSpec; title: string; hide: () => void; full?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const o = open.get(id) || start(id, spec, hide);
    box.current!.append(o.el);
    let frame = 0;
    const size = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!o.el.isConnected) return;
        o.fit.fit();
        if (o.id) rpc("termSize", { id: o.id, c: o.t.cols, r: o.t.rows }).catch(() => {});
      });
    };
    const watch = new ResizeObserver(size);
    watch.observe(box.current!);
    size();
    o.t.focus();
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
      o.el.remove();
    };
  }, [id]);
  return (
    <div class={`term ${full ? "full" : ""}`}>
      <header>
        <span>{title}</span>
        <span class="sp" />
        {!full && <Btn sm kind="quiet" icon="down" title="Hide (⌃`)" onClick={hide} />}
        <Btn
          sm
          kind="quiet"
          icon="x"
          title="End"
          onClick={() => {
            end(id);
            hide();
          }}
        />
      </header>
      <div class="term-b" ref={box} />
    </div>
  );
}
