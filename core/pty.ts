// Embedded terminals: a login shell in the session's folder, with the same clean environment and account as the agent.
import { existsSync } from "node:fs";
import { accountEnv, account } from "./config.ts";
import { interactiveShell } from "./platform.ts";
import { HOME, agentEnv, rid } from "./util.ts";
interface T {
  p: any;
  term: any;
  buf: string;
  on: (d: string) => void;
}
const terms = new Map<string, T>();
/** `cmd`: something else than the login shell, for example a connection to another machine. */
export function openTerm(
  cwd: string,
  acc: string | undefined,
  cols: number,
  rows: number,
  on: (id: string, d: string | null) => void,
  cmd: string[] = interactiveShell(),
): string {
  const id = rid(),
    a = acc ? account(acc) : undefined,
    dec = new TextDecoder();
  const env = agentEnv({ ...(a ? accountEnv(a) : {}), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Baton" });
  const p = (Bun as any).spawn(cmd, {
    cwd: existsSync(cwd) ? cwd : HOME,
    env,
    terminal: {
      cols,
      rows,
      data(_t: any, d: Uint8Array) {
        on(id, dec.decode(d, { stream: true }));
      },
    },
  });
  terms.set(id, { p, term: p.terminal, buf: "", on: () => {} });
  p.exited.then(() => {
    terms.delete(id);
    on(id, null);
  });
  return id;
}
export const writeTerm = (id: string, d: string) => terms.get(id)?.term.write(d);
export const resizeTerm = (id: string, c: number, r: number) => terms.get(id)?.term.resize(c, r);
export function closeTerm(id: string) {
  const t = terms.get(id);
  if (t) {
    terms.delete(id);
    try {
      t.p.kill("SIGHUP");
      t.term.close();
    } catch {}
  }
}
export const termCount = () => terms.size;
