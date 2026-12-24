import type { Subprocess } from "bun";
import { agentEnv, jsonLines, log, sleep } from "./util.ts";
/** JSON-RPC over the stdio of a child process (Codex app-server, ACP agents). */
export class RpcProcess {
  private p!: Subprocess<"pipe", "pipe", "pipe">;
  private n = 0;
  private waits = new Map<number | string, { ok: (v: any) => void; no: (e: any) => void; t?: Timer }>();
  err = "";
  closed = false;
  lastUse = Date.now();
  constructor(
    cmd: string[],
    cwd: string,
    env: Record<string, string | undefined>,
    private h: {
      note(method: string, params: any): void;
      request(id: any, method: string, params: any): void;
      exit(reason: string | null): void;
    },
  ) {
    this.p = Bun.spawn(cmd, { cwd, env: agentEnv(env), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    jsonLines(this.p.stdout, (m) => {
      if (m.method && m.id !== undefined) this.h.request(m.id, m.method, m.params || {});
      else if (m.method) this.h.note(m.method, m.params || {});
      else if (m.id !== undefined) {
        const w = this.waits.get(m.id);
        if (!w) return;
        this.waits.delete(m.id);
        clearTimeout(w.t);
        m.error
          ? w.no(Object.assign(new Error(m.error.message || "Agent error"), { code: m.error.code, data: m.error.data }))
          : w.ok(m.result);
      }
    }).catch((e) => log("rpc stdout", e));
    (async () => {
      const d = new TextDecoder();
      for await (const c of this.p.stderr as any) this.err = (this.err + d.decode(c)).slice(-4000);
    })().catch(() => {});
    this.p.exited.then((code) => {
      const why = this.closed ? null : this.err.trim().split("\n").slice(-6).join("\n") || `Agent process exited (${code})`;
      this.closed = true;
      for (const w of this.waits.values()) {
        clearTimeout(w.t);
        w.no(new Error(why || "Agent process closed"));
      }
      this.waits.clear();
      this.h.exit(why);
    });
  }
  get pid() {
    return this.p.pid;
  }
  get alive() {
    return !this.closed && this.p.exitCode === null;
  }
  private write(o: any) {
    if (!this.alive) throw new Error("Agent process is not running");
    this.lastUse = Date.now();
    this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
    this.p.stdin.flush();
  }
  /** timeout 0 = wait as long as the agent works. */
  call<T = any>(method: string, params: any, timeout = 30000): Promise<T> {
    const id = ++this.n;
    return new Promise((ok, no) => {
      const w: any = { ok, no };
      if (timeout)
        w.t = setTimeout(() => {
          this.waits.delete(id);
          no(new Error(`No answer from the agent (${method})`));
        }, timeout);
      this.waits.set(id, w);
      try {
        this.write({ id, method, params });
      } catch (e) {
        clearTimeout(w.t);
        this.waits.delete(id);
        no(e);
      }
    });
  }
  notify(method: string, params?: any) {
    this.write({ method, ...(params ? { params } : {}) });
  }
  reply(id: any, result: any) {
    this.write({ id, result });
  }
  refuse(id: any, message: string) {
    this.write({ id, error: { code: -32601, message } });
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.p.stdin.end();
    } catch {}
    if (await Promise.race([this.p.exited.then(() => true), sleep(2500).then(() => false)])) return;
    this.p.kill("SIGTERM");
    if (!(await Promise.race([this.p.exited.then(() => true), sleep(2500).then(() => false)]))) this.p.kill("SIGKILL");
  }
}
