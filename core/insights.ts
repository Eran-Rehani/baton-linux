import { db } from "./db.ts";
import { projectOf, rowOf } from "./hub.ts";
import { localDay } from "./claude-index.ts";
/** Usage by day, account, model and project from the local index. Cost is what the same tokens would cost at API list prices. */
export function insights(days: number) {
  const from = days ? localDay(Date.now() - (days - 1) * 86400_000) : "0000",
    rows = db.query("SELECT uid,day,model,tin,tout,tcr,tcw,cost,msgs FROM usage WHERE day>=?").all(from) as any[];
  const add = (m: Map<string, any>, k: string, r: any, x: any = {}) => {
    let o = m.get(k);
    if (!o) m.set(k, (o = { key: k, tokens: 0, out: 0, cached: 0, cost: 0, unpriced: 0, msgs: 0, sessions: new Set(), ...x }));
    o.tokens += r.tin + r.tout + r.tcr + r.tcw;
    o.out += r.tout;
    o.cached += r.tcr;
    if (r.cost == null) o.unpriced += r.msgs;
    else o.cost += r.cost;
    o.msgs += r.msgs;
    o.sessions.add(r.uid);
  };
  const day = new Map(),
    acc = new Map(),
    mod = new Map(),
    prj = new Map(),
    ses = new Map(),
    tot = new Map();
  for (const r of rows) {
    const s = rowOf(r.uid);
    if (!s) continue;
    add(day, r.day + "|" + s.account, r, { day: r.day, account: s.account });
    add(acc, s.account, r);
    add(mod, r.model.replace(/-\d{8}$/, ""), r);
    add(prj, projectOf(s.cwd || "") || "unknown", r);
    add(ses, r.uid, r, { title: s.title, account: s.account });
    add(tot, "all", r);
  }
  const out = (m: Map<string, any>, n = 1000) =>
    [...m.values()]
      .map((o) => ({ ...o, sessions: o.sessions.size }))
      .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
      .slice(0, n);
  return {
    from,
    days: out(day),
    accounts: out(acc),
    models: out(mod, 14),
    projects: out(prj, 14),
    sessions: out(ses, 12),
    total: out(tot)[0] || null,
  };
}
const esc = (q: string) =>
  q
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `"${w.replace(/"/g, '""')}"`);
export function search(q: string, limit = 40) {
  const w = esc(q);
  if (!w.length) return [];
  w[w.length - 1] += "*";
  try {
    return (
      db
        .query(
          "SELECT m.uid,m.item,m.role,m.ts,snippet(fts,0,'\u0001','\u0002','…',18) snip FROM fts JOIN ftsmap m ON m.rowid=fts.rowid WHERE fts MATCH ? ORDER BY bm25(fts)-(m.ts/1000.0-1700000000)/2.0e7 LIMIT ?",
        )
        .all(w.join(" "), limit * 4) as any[]
    )
      .filter((r) => rowOf(r.uid))
      .slice(0, limit);
  } catch {
    return [];
  }
}
