// A scripted `codex app-server`. No model, no network; the text of a message decides what happens.
// "limits85": reports that 85 % of the 5-hour window are used · "long": works until it is interrupted.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useDoor } from "./use-door.ts";

const HOME = process.env.HOME!;
/** Turns the Codex account of a synthetic home on, with this script as its program. Call before the core starts. */
export function codexOn(home: string, data: string) {
  const bin = join(home, "fake-codex"),
    file = join(data, "accounts.json");
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(import.meta.path)}\n`, { mode: 0o755 });
  const l = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify(l.map((a: any) => (a.id === "openai-plus" ? { id: a.id, enabled: true, bin } : a))));
}
/** What the program was asked to do. */
export const codexLog = (home: string) => (existsSync(join(home, "codex.log")) ? readFileSync(join(home, "codex.log"), "utf8") : "");

if (import.meta.main) {
  const log = (s: string) => appendFileSync(join(HOME, "codex.log"), s + "\n"),
    out = (o: any) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n"),
    note = (method: string, params: any) => out({ method, params }),
    stop = new Set<string>(),
    threads = new Map<string, any>(),
    doors = new Map<string, any>(),
    secs = () => Math.floor(Date.now() / 1000);
  let n = 0;
  const limits = (five: number, id = "codex") => ({
    limitId: id,
    primary: { usedPercent: five, windowDurationMins: 300, resetsAt: secs() + 7200 },
    secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: secs() + 200_000 },
    planType: "plus",
    rateLimitReachedType: null,
  });
  const turn = async (threadId: string, turnId: string, text: string) => {
    const done = (status: string) => note("turn/completed", { threadId, turn: { id: turnId, items: [], status, error: null } });
    note("turn/started", { threadId, turn: { id: turnId, items: [], status: "inProgress", error: null } });
    const m = text.match(/limits(\d+)/),
      id = "item_" + ++n;
    if (m) {
      note("account/rateLimits/updated", { rateLimits: limits(1, "some-other-model") });
      note("account/rateLimits/updated", { rateLimits: limits(+m[1]) });
    }
    for (let i = 0; i < (/long/.test(text) ? 400 : 2); i++) {
      if (stop.delete(turnId)) {
        log(`interrupted ${turnId}`);
        return done("interrupted");
      }
      await Bun.sleep(15);
    }
    const d = doors.get(threadId),
      said = text.startsWith("mcp ")
        ? d
          ? await useDoor(d.url, d.http_headers.Authorization, text.replace("mcp ", "mcp old "))
          : "no connections"
        : "You said " + text;
    note("item/completed", { threadId, turnId, item: { type: "agentMessage", id, text: said } });
    log(`completed ${turnId} ${text}`);
    done("completed");
  };
  let buf = "";
  for await (const c of Bun.stdin.stream() as any) {
    buf += new TextDecoder().decode(c);
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const m = JSON.parse(buf.slice(0, i)),
        p = m.params || {};
      buf = buf.slice(i + 1);
      if (!m.method || m.id === undefined) continue;
      let r: any = {};
      if (m.method === "thread/list") r = { data: [...threads.values()], nextCursor: null };
      else if (/^thread\/(start|resume|fork)$/.test(m.method)) {
        const id = m.method === "thread/resume" ? p.threadId : crypto.randomUUID();
        doors.set(id, p.config?.["mcp_servers.baton"]);
        threads.set(id, { id, cwd: p.cwd, name: null, preview: "", createdAt: secs(), updatedAt: secs(), source: "appServer", path: null });
        r = { thread: threads.get(id), model: p.model || "gpt-6-codex", cwd: p.cwd, reasoningEffort: "medium" };
      } else if (m.method === "turn/start") {
        const text = p.input.map((x: any) => x.text || "").join(""),
          id = "turn_" + ++n,
          slow = join(HOME, "slow-turn-start");
        // the answer that names the turn may take a while
        setTimeout(
          () => {
            out({ id: m.id, result: { turn: { id, items: [], status: "inProgress", error: null } } });
            turn(p.threadId, id, text);
          },
          existsSync(slow) ? Number(readFileSync(slow, "utf8")) : 0,
        );
        continue;
      } else if (m.method === "turn/interrupt") stop.add(p.turnId);
      else if (m.method === "thread/turns/list") r = { data: [], nextCursor: null };
      else if (m.method === "model/list")
        r = { data: [{ id: "gpt-6-codex", displayName: "GPT-6 Codex", isDefault: true, supportedReasoningEfforts: [] }] };
      else if (m.method === "account/rateLimits/read") r = { rateLimits: limits(1) };
      out({ id: m.id, result: r });
    }
  }
}
