// Capacity per account. AI Quota Bar is the authority: its caches, history and on-demand probe. Sessions run by Baton add live readings.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { POOL, atReserve, byExpiry, outlook, type Ranked } from "./advice.ts";
import { account, accounts, prefs, quotaBarApp, quotaBarData } from "./config.ts";
import { db, kv } from "./db.ts";
import { capsOf, emit, guardReserve, setReserve } from "./hub.ts";
import { folderVerdict } from "./policy.ts";
import type { Quota, QuotaWindow } from "./types.ts";
import { HOME, log, now, readJson, run, shared } from "./util.ts";

interface R {
  used: number;
  resetsAt: number | null;
  at: number;
  source: string;
  span: number;
}
const W: Record<string, { label: string; span: number; scope?: string }> = {
  "claude.session": { label: "5-hour", span: 300 },
  "claude.weekly": { label: "Weekly", span: 10080 },
  "claude.weekly.fable": { label: "Weekly · Fable", span: 10080, scope: "Fable" },
  "codex.session": { label: "5-hour", span: 300 },
  "codex.weekly": { label: "Weekly", span: 10080 },
  "ag-gemini.5h": { label: "5-hour", span: 300 },
  "ag-gemini.weekly": { label: "Weekly", span: 10080 },
  "ag-claude.5h": { label: "5-hour · Claude/GPT", span: 300, scope: POOL },
  "ag-claude.weekly": { label: "Weekly · Claude/GPT", span: 10080, scope: POOL },
};
/** The model an agent takes when none is chosen. */
const usual = (id: string) => capsOf(id)?.defaultModel || "";
const PROFILE: Record<string, { cache: string; line: string }> = {
  "claude-pro": { cache: "claude-usage.json", line: "primary" },
  "claude-pro-secondary": { cache: "claude-usage-secondary.json", line: "secondary" },
  "claude-work": { cache: "claude-usage-work.json", line: "work" },
};
const data = new Map<string, Map<string, R>>(),
  extra = new Map<string, { plan?: string; loginExpires?: number | null; overage?: number; note?: string }>(),
  seen = new Map<string, number>();
const x = (id: string) => {
  let e = extra.get(id);
  if (!e) extra.set(id, (e = {}));
  return e;
};

function put(acc: string, win: string, r: R): boolean {
  let m = data.get(acc);
  if (!m) data.set(acc, (m = new Map()));
  const o = m.get(win);
  if (o && o.at >= r.at) return false;
  // Rounded readings that are only a little older never overwrite a fresher precise one with the same meaning.
  m.set(win, r);
  if (!o || Math.abs(o.used - r.used) >= 0.5 || o.resetsAt !== r.resetsAt || r.at - o.at > 3600_000)
    db.query("INSERT OR IGNORE INTO quota_samples VALUES(?,?,?,?,?)").run(acc, win, r.at, r.used, r.resetsAt);
  return true;
}
const byKey = (k: string) => accounts.find((a) => a.quotaKey === k);
const changed = (p: string) => {
  try {
    const m = statSync(p).mtimeMs;
    if (seen.get(p) === m) return false;
    seen.set(p, m);
    return true;
  } catch {
    return false;
  }
};
const t = (s: any): number | null => (s == null ? null : typeof s === "number" ? (s < 1e11 ? s * 1000 : s) : Date.parse(s) || null);

export function readCaches(): boolean {
  let ch = false;
  for (const [key, f] of Object.entries(PROFILE)) {
    const a = byKey(key);
    if (!a) continue;
    const c = join(quotaBarData, f.cache),
      s = join(quotaBarData, "statusline", f.line + ".json");
    if (changed(c)) {
      const j = readJson(c);
      if (j) {
        x(a.id).loginExpires = t(j.credentialExpiresAt);
        for (const w of j.windows || [])
          if (W[w.id] && w.remainingFraction != null)
            ch =
              put(a.id, w.id, {
                used: (1 - w.remainingFraction) * 100,
                resetsAt: t(w.resetsAt),
                at: t(j.capturedAt)!,
                source: "AI Quota Bar",
                span: W[w.id].span,
              }) || ch;
      }
    }
    if (changed(s)) {
      const j = readJson(s);
      for (const [k, id] of [
        ["five_hour", "claude.session"],
        ["seven_day", "claude.weekly"],
      ] as const)
        if (j?.[k]?.used_percentage != null && j.profile === f.line)
          ch =
            put(a.id, id, {
              used: j[k].used_percentage,
              resetsAt: t(j[k].resets_at),
              at: t(j.written_at)!,
              source: "Claude Code status line",
              span: W[id].span,
            }) || ch;
    }
    const h = join(quotaBarData, "history", `claude-${f.line}.jsonl`);
    if (changed(h)) importHistory(a.id, h);
  }
  const o = byKey("openai"),
    op = join(quotaBarData, "openai-rate-limits.json");
  if (o && changed(op)) {
    const j = readJson(op);
    if (j) {
      x(o.id).plan = j.planType ? "ChatGPT " + j.planType[0].toUpperCase() + j.planType.slice(1) : undefined;
      for (const [k, id] of [
        ["primary", "codex.session"],
        ["secondary", "codex.weekly"],
      ] as const)
        if (j[k]?.usedPercent != null)
          ch =
            put(o.id, id, {
              used: j[k].usedPercent,
              resetsAt: t(j[k].resetsAt),
              at: t(j.capturedAt)!,
              source: "AI Quota Bar",
              span: j[k].windowDurationMins || W[id].span,
            }) || ch;
    }
  }
  const g = byKey("antigravity"),
    gp = join(HOME, ".local/share/opencode/antigravity/state.json");
  if (g && changed(gp)) {
    const j = readJson(gp);
    for (const [pool, p] of Object.entries(j?.pools || {}) as any[])
      for (const b of p.buckets || []) {
        const id = `${pool}.${b.window}`;
        if (W[id] && b.remaining != null)
          ch =
            put(g.id, id, {
              used: (1 - b.remaining) * 100,
              resetsAt: t(b.resetAt),
              at: p.observedAt,
              source: "Antigravity usage poll",
              span: W[id].span,
            }) || ch;
      }
  }
  if (ch) publish();
  return ch;
}
function importHistory(acc: string, path: string) {
  try {
    const last = (db.query("SELECT max(at) m FROM quota_samples WHERE account=?").get(acc) as any)?.m || 0,
      first = !db.query("SELECT 1 FROM quota_samples WHERE account=? AND at<? LIMIT 1").get(acc, now() - 86400_000);
    Bun.file(path)
      .text()
      .then((s) =>
        db.transaction(() => {
          for (const l of s.split("\n"))
            if (l)
              try {
                const j = JSON.parse(l),
                  at = t(j.t)!;
                if (first || at > last - 3600_000)
                  for (const w of j.windows || [])
                    if (W[w.id])
                      db.query("INSERT OR IGNORE INTO quota_samples VALUES(?,?,?,?,?)").run(acc, w.id, at, w.used_pct, t(w.resets_at));
              } catch {}
        })(),
      );
  } catch (e) {
    log("quota history", e as Error);
  }
}
export function live(
  acc: string,
  l: { windows: { id: string; used: number; resetsAt: number | null; span: number }[]; overage?: boolean },
) {
  let ch = false;
  if (l.overage !== undefined) {
    // Paid use is over when the window that ran out begins again. Nobody says so, so the end is noted here.
    const ends = l.windows.filter((w) => w.used >= 99 && w.resetsAt).map((w) => w.resetsAt!),
      until = l.overage ? (ends.length ? Math.max(...ends) : now() + 5 * 3600_000) : 0;
    ch = !!x(acc).overage !== !!until;
    x(acc).overage = until;
  }
  for (const w of l.windows) ch = put(acc, w.id, { ...w, at: now(), source: "Live session" }) || ch;
  if (ch) publish();
}

/** Pace from the samples of the current window instance; used only when it is a real trend. */
function pace(acc: string, id: string, r: R): { pace: number | null; fullAt: number | null } {
  if (!r.resetsAt) return { pace: null, fullAt: null };
  const back = r.span <= 300 ? 75 * 60_000 : 30 * 3600_000;
  const s = db
    .query("SELECT at,used FROM quota_samples WHERE account=? AND window=? AND at>? AND abs(coalesce(resetsAt,0)-?)<900000 ORDER BY at")
    .all(acc, id, now() - back, r.resetsAt) as any[];
  if (s.length < 2) return { pace: null, fullAt: null };
  let i = 0;
  for (let k = 1; k < s.length; k++) if (s[k].used < s[k - 1].used - 1) i = k; // a manual reset starts a new trend
  const dt = (r.at - s[i].at) / 3600_000,
    d = r.used - s[i].used;
  if (dt < (r.span <= 300 ? 0.15 : 2) || d < 1) return { pace: d < 1 ? 0 : null, fullAt: null };
  const p = d / dt,
    f = r.at + ((100 - r.used) / p) * 3600_000;
  return { pace: p, fullAt: f < r.resetsAt ? f : null };
}
export function quotas(): Quota[] {
  return accounts
    .filter((a) => a.enabled && a.installed)
    .map((a) => {
      const e = extra.get(a.id) || {},
        ws: QuotaWindow[] = [...(data.get(a.id) || [])]
          .map(([id, r]) => {
            const past = r.resetsAt != null && r.resetsAt <= now(),
              stale = now() - r.at > 30 * 60_000;
            return {
              id,
              label: W[id]?.label || id,
              scope: W[id]?.scope,
              span: r.span,
              used: past ? null : r.used,
              resetsAt: past ? null : r.resetsAt,
              at: r.at,
              source: r.source,
              stale: stale || past,
              ...(past || stale ? { pace: null, fullAt: null } : pace(a.id, id, r)),
            };
          })
          .sort((p, q) => Number(!!p.scope) - Number(!!q.scope) || p.span - q.span);
      // Stale readings stay visible but decide nothing: not "best now", not "limit reached", not a scheduled start.
      const main = ws.filter((w) => !w.scope && w.used != null && !w.stale),
        b = main.slice().sort((p, q) => q.used! - p.used!)[0];
      return {
        account: a.id,
        plan: e.plan,
        windows: ws,
        loginExpires: e.loginExpires,
        overage: (e.overage || 0) > now(),
        at: Math.max(0, ...ws.map((w) => w.at)),
        headroom: b ? Math.max(0, 100 - b.used!) : null,
        binding: b?.id,
        note: ws.length
          ? undefined
          : a.history === "opencode-db"
            ? "Uses the subscriptions and API keys configured in OpenCode"
            : "No reading yet",
      };
    });
}
export const quotaOf = (id: string) => quotas().find((q) => q.account === id);
let pubT: Timer | null = null;
export function publish() {
  pubT ??= setTimeout(() => {
    pubT = null;
    emit({ t: "quotas", list: quotas() });
    Object.keys(prefs.reserve).forEach(guardReserve);
  }, 150);
}

// ---------------------------------------------------------------- the owner's reserve
/** Windows for which the owner has said yes: account, window, end. Kept, because the core may start again before the window ends. */
type Yes = [acc: string, window: string, end: number];
const yeses = () => (kv.get<Yes[]>("lifted") || []).filter((y) => !y[2] || y[2] > now() - 3600_000);
/** Readings of the same window differ by some minutes; two windows are hours apart. */
const said = (acc: string, w: QuotaWindow) =>
  yeses().some((y) => y[0] === acc && y[1] === w.id && Math.abs(y[2] - (w.resetsAt ?? 0)) < 3600_000);
/** What the owner keeps for their own use and has not released for this window. Each entry is a question with its key. */
export function reserved(acc: string, model?: string) {
  const q = prefs.reserve[acc] && quotaOf(acc);
  return (q ? atReserve(q, prefs.reserve[acc], model) : [])
    .filter(({ w }) => !said(acc, w))
    .map(({ w, keep }) => ({
      key: `reserve:${acc}|${w.id}|${w.resetsAt ?? 0}`,
      title: "Use your reserve?",
      text: `${account(acc)!.label} has ${Math.max(0, Math.round(100 - w.used!))}% of its ${w.span > 1000 ? "week" : "5-hour window"} left, and you keep ${keep}% for yourself. A yes holds until the window resets.`,
      until: w.resetsAt,
    }));
}
export const lift = (keys: string[] = []) => {
  const add = keys
    .map((k) => /^reserve:([^|]+)\|([^|]+)\|(\d+)$/.exec(k))
    .filter((m) => !!m)
    .map((m): Yes => [m[1], m[2], +m[3]]);
  if (add.length) kv.set("lifted", [...yeses(), ...add].slice(-40));
};
export function history(acc: string, hours = 24 * 7) {
  return db
    .query("SELECT window id,at,used,resetsAt FROM quota_samples WHERE account=? AND at>? ORDER BY at")
    .all(acc, now() - hours * 3600_000);
}
const probing = shared<boolean>();
/** Zero-inference refresh of every provider through AI Quota Bar's own acceptance probe. */
export function probe(): Promise<boolean> {
  return probing(async () => {
    try {
      const bin = join(quotaBarApp, "Contents/MacOS/AIQuotaBar");
      if (!existsSync(bin)) return readCaches();
      const r = await run([bin, "--probe"], { timeout: 40000 }),
        j = JSON.parse(r.out.slice(r.out.indexOf("{")));
      for (const s of j.snapshots || []) {
        const a = byKey(s.id) || (/^antigravity/.test(s.id) ? byKey("antigravity") : undefined);
        if (!a || s.health !== "ok") continue;
        if (s.subtitle && !/^antigravity/.test(s.id)) x(a.id).plan = s.subtitle;
        for (const w of s.windows || []) {
          const id = w.id.replace("openai.codex.primary", "codex.session").replace("openai.codex.secondary", "codex.weekly");
          if (W[id] && w.remainingFraction != null)
            put(a.id, id, {
              used: (1 - w.remainingFraction) * 100,
              resetsAt: t(w.resetsAt),
              at: t(w.observedAt || s.observedAt)!,
              source: "AI Quota Bar",
              span: w.windowDuration ? w.windowDuration / 60 : W[id].span,
            });
        }
      }
      publish();
      return true;
    } catch (e) {
      log("quota probe", e as Error);
      return readCaches();
    }
  });
}
/** Accounts in the order in which to use them for this folder: see advice.ts. */
export const rank = (cwd: string): Ranked[] =>
  quotas()
    .map((q) => {
      const a = account(q.account)!;
      return {
        account: a.id,
        verdict: folderVerdict(a, cwd),
        ...outlook(q, prefs.defaults[a.id]?.model || usual(a.id), prefs.reserve[a.id]),
      };
    })
    .sort(byExpiry);
export function beginQuota() {
  setReserve(reserved, lift);
  db.run(
    "CREATE TABLE IF NOT EXISTS quota_samples(account TEXT,window TEXT,at INTEGER,used REAL,resetsAt INTEGER,PRIMARY KEY(account,window,at)) WITHOUT ROWID",
  );
  db.query("DELETE FROM quota_samples WHERE at<?").run(now() - 60 * 86400_000);
  readCaches();
  setInterval(() => readCaches() || publish(), 20_000);
  setTimeout(() => probe(), 1500);
}
