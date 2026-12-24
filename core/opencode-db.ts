// OpenCode history straight from its database, opened read-only. Sessions of the desktop app appear live.
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { cutOut, describeTool } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import type { Item } from "./types.ts";
import { HOME, clip, log } from "./util.ts";

export const OC_DB = join(HOME, ".local/share/opencode/opencode.db");
let h: Database | null = null;
export function ocdb(): Database | null {
  if (h) return h;
  if (!existsSync(OC_DB)) return null;
  try {
    h = new Database(OC_DB, { readonly: true });
    h.run("PRAGMA query_only=1");
    h.run("PRAGMA busy_timeout=1500");
    if (!h.query("SELECT 1 FROM sqlite_master WHERE name='session_v2'").get()) {
      h.close();
      h = null;
    }
  } catch (e) {
    log("opencode db", e as Error);
    h = null;
  }
  return h;
}
export const ocStamp = () => {
  try {
    return Math.max(statSync(OC_DB).mtimeMs, existsSync(OC_DB + "-wal") ? statSync(OC_DB + "-wal").mtimeMs : 0);
  } catch {
    return 0;
  }
};
export function ocSessions(since = 0): any[] {
  return (
    (ocdb()
      ?.query(
        `SELECT s.id,s.directory cwd,s.title,s.agent,s.model,s.cost,s.tokens_input tin,s.tokens_output tout,s.tokens_cache_read tcr,s.tokens_cache_write tcw,s.time_created created,s.time_updated updated,s.time_busy busy,s.time_idle idle,s.time_archived archived,s.idle_outcome outcome,
    (SELECT count(*) FROM session_message m WHERE m.session_id=s.id AND m.type='user') turns, (SELECT count(*) FROM session_part p WHERE p.session_id=s.id AND p.type='tool') tools
    FROM session_v2 s WHERE s.parent_id IS NULL AND s.time_updated>? ORDER BY s.time_updated DESC`,
      )
      .all(since) as any[]) || []
  );
}
/** Usage per day/model of whole session trees, attributed to the root session. */
export const ocIds = (): string[] => ((ocdb()?.query("SELECT id FROM session_v2").all() as any[]) || []).map((r) => r.id);
export const ocFirst = () => ((ocdb()?.query("SELECT min(time_created) t FROM session_message").get() as any)?.t as number) || 0;
export function ocUsage(since: number, until: number): any[] {
  return (
    (ocdb()
      ?.query(
        `WITH RECURSIVE t(id,root) AS (SELECT id,id FROM session_v2 WHERE parent_id IS NULL UNION ALL SELECT s.id,t.root FROM session_v2 s JOIN t ON s.parent_id=t.id)
    SELECT t.root uid, date(m.time_created/1000,'unixepoch','localtime') day, json_extract(m.data,'$.model.providerID')||'/'||json_extract(m.data,'$.model.id') model,
    sum(json_extract(m.data,'$.tokens.input')) tin, sum(json_extract(m.data,'$.tokens.output')) tout, sum(json_extract(m.data,'$.tokens.cache.read')) tcr, sum(json_extract(m.data,'$.tokens.cache.write')) tcw, sum(json_extract(m.data,'$.cost')) cost, count(*) msgs
    FROM session_message m JOIN t ON t.id=m.session_id WHERE m.type='assistant' AND m.time_created>=? AND m.time_created<? GROUP BY 1,2,3`,
      )
      .all(since, until) as any[]) || []
  );
}
export function ocTexts(id: string): { id: string; role: string; ts: number; text: string }[] {
  const d = ocdb();
  if (!d) return [];
  const u = d
    .query("SELECT id,time_created ts,json_extract(data,'$.text') text FROM session_message WHERE session_id=? AND type='user'")
    .all(id) as any[];
  const a = d
    .query(
      "SELECT message_id||':'||ordinal id,time_created ts,json_extract(data,'$.text') text FROM session_part WHERE session_id=? AND type='text'",
    )
    .all(id) as any[];
  return [...u.map((x) => ({ ...x, role: "user" })), ...a.map((x) => ({ ...x, role: "assistant" }))].filter((x) => x.text);
}
export class OpenCodeTranscript extends Transcript {
  private stamp = 0;
  hold = false;
  constructor(private id: string) {
    super();
  }
  override async sync() {
    const d = ocdb();
    if (!d || this.hold) return [];
    const v = (d.query("SELECT time_updated u FROM session_v2 WHERE id=?").get(this.id) as any)?.u || 0,
      n = (d.query("SELECT max(time_updated) u FROM session_part WHERE session_id=?").get(this.id) as any)?.u || 0,
      s = Math.max(v, n);
    if (s === this.stamp) return [];
    this.stamp = s;
    const out: Item[] = [],
      parts = new Map<string, any[]>();
    for (const p of d
      .query(
        "SELECT message_id m,ordinal o,type,time_created ts,time_updated tu,data FROM session_part WHERE session_id=? ORDER BY message_id,ordinal",
      )
      .all(this.id) as any[]) {
      const l = parts.get(p.m);
      if (l) l.push(p);
      else parts.set(p.m, [p]);
    }
    for (const m of d
      .query("SELECT id,type,time_created ts,data FROM session_message WHERE session_id=? ORDER BY seq")
      .all(this.id) as any[]) {
      const x = JSON.parse(m.data);
      if (m.type === "user") {
        if (x.text?.trim()) out.push({ k: "user", id: m.id, ts: m.ts, text: x.text });
      } else if (m.type === "synthetic")
        out.push({
          k: "note",
          id: m.id,
          ts: m.ts,
          level: "info",
          text: x.description || "Background update",
          body: clip(x.text || "", 6000),
        });
      else if (m.type === "compaction")
        out.push({ k: "note", id: m.id, ts: m.ts, level: "info", text: "Context compacted", body: x.summary });
      else if (m.type === "model-switched")
        out.push({
          k: "note",
          id: m.id,
          ts: m.ts,
          level: "info",
          text: `Model: ${x.previous?.id ? x.previous.id + " → " : ""}${x.model?.id}`,
        });
      else if (m.type === "assistant") {
        for (const p of parts.get(m.id) || []) {
          const y = JSON.parse(p.data),
            id = `${m.id}:${p.o}`;
          if (p.type === "text" && y.text?.trim()) out.push({ k: "text", id, ts: p.ts, text: y.text, model: x.model?.id });
          else if (p.type === "reasoning" && y.text?.trim())
            out.push({ k: "think", id, ts: p.ts, text: y.text, ms: y.time?.completed ? y.time.completed - y.time.created : undefined });
          else if (p.type === "tool") {
            const s = y.state || {},
              v = describeTool(y.name, s.input),
              res = (s.content || []).map((c: any) => c.text || "").join("\n") || s.error?.message || "";
            const t: any = {
              k: "tool",
              id,
              ts: y.time?.created || p.ts,
              end: y.time?.completed,
              ms: y.time?.completed ? y.time.completed - (y.time.ran || y.time.created) : undefined,
              name: y.name,
              status: s.status === "completed" ? "ok" : s.status === "error" ? "err" : "run",
              ...v,
            };
            if (!t.files || t.status === "err") Object.assign(t, cutOut(res));
            out.push(t);
          }
        }
        if (x.error)
          out.push({
            k: "note",
            id: m.id + ":err",
            ts: m.ts,
            level: "error",
            text: clip(x.error.message || x.error.data?.message || JSON.stringify(x.error), 500),
          });
      }
    }
    // Live ACP ids differ from database ids, so the stored version replaces what was streamed.
    const same = out.length >= this.items.length && this.items.every((i, n) => out[n]?.id === i.id);
    if (same) return this.upsert(out);
    this.replace(out);
    return this.items;
  }
}
