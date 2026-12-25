// Read-only view of the automations the owner already runs. Every monitor reads a state file or a status command; none starts, stops or changes anything.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { accounts, quotaBarApp } from "./config.ts";
import { emit } from "./hub.ts";
import { quotas } from "./quota.ts";
import type { Monitor } from "./types.ts";
import { IS_LINUX } from "./platform.ts";
import { HOME, agentEnv, clip, log, now, run, shared, trustedHelper } from "./util.ts";

const WB = join(HOME, "workspace"),
  INF = join(WB, "automation");
const text = (p: string, max = 60_000) => {
  try {
    const s = readFileSync(p, "utf8");
    return s.length > max ? s.slice(-max) : s;
  } catch {
    return null;
  }
};
const mt = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return null;
  }
};
const mins = (t: number | null) => (t ? (now() - t) / 60_000 : Infinity);
type M = () => Promise<Monitor | Monitor[] | null>;

const mac: M = async () => {
  const [df, vm, bt] = await Promise.all([
    run(["/bin/df", "-g", "/System/Volumes/Data"]),
    run(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]),
    run(["/usr/bin/pmset", "-g", "batt"]),
  ]);
  const free = +(df.out.split("\n")[1]?.trim().split(/\s+/)[3] || 0),
    lv = vm.out.trim(),
    ac = /AC Power/.test(bt.out),
    pct = bt.out.match(/(\d+)%/)?.[1];
  return [
    {
      id: "mem",
      group: "This Mac",
      label: "Memory pressure",
      state: lv === "1" ? "ok" : lv === "2" ? "warn" : "bad",
      value: lv === "1" ? "Normal" : lv === "2" ? "Elevated" : "Critical",
      detail: "Hibernated agents use no memory.",
    },
    {
      id: "disk",
      group: "This Mac",
      label: "Free disk",
      state: free < 30 ? "bad" : free < 50 ? "warn" : "ok",
      value: `${free} GB`,
      detail: "Your floors: 50 GB soft, 30 GB hard.",
    },
    {
      id: "power",
      group: "This Mac",
      label: "Power",
      state: ac ? "ok" : "info",
      value: ac ? "Adapter" : `Battery ${pct ?? "?"}%`,
      detail: ac ? undefined : "The Drive backup queue waits for power.",
    },
  ];
};
const linux: M = async () => {
  const helper = trustedHelper("baton-sys");
  if (helper) {
    const r = await run([helper, "system-status", HOME], { timeout: 4000 });
    if (r.code === 0 && !r.cut && !r.timedOut) {
      try {
        const parsed = JSON.parse(r.out);
        if (
          Array.isArray(parsed) &&
          parsed.length &&
          parsed.every((m) =>
            m && ["disk", "mem", "power"].includes(m.id) &&
            ["ok", "warn", "bad", "info"].includes(m.state) &&
            typeof m.group === "string" && typeof m.label === "string" && typeof m.value === "string"
          )
        ) return parsed as Monitor[];
      } catch {}
    }
  }
  const [df, memText, psiText] = await Promise.all([
    run(["/usr/bin/df", "-Pk", "--", HOME], { env: agentEnv({ LC_ALL: "C" }), timeout: 4000 }),
    Promise.resolve(text("/proc/meminfo", 8000)),
    Promise.resolve(text("/proc/pressure/memory", 1000)),
  ]);
  const kb = df.code === 0 ? Number(df.out.split("\n")[1]?.trim().split(/\s+/)[3]) : NaN;
  const free = Number.isFinite(kb) && kb >= 0 ? Math.floor(kb / 1_048_576) : null;
  const totalKb = Number(memText?.match(/^MemTotal:\s+(\d+)/m)?.[1]);
  const availKb = Number(memText?.match(/^MemAvailable:\s+(\d+)/m)?.[1]);
  const availPct = Number.isFinite(totalKb) && totalKb > 0 && Number.isFinite(availKb) && availKb <= totalKb ? Math.round((availKb / totalKb) * 100) : null;
  const some10 = Number(psiText?.match(/^some .*avg10=([\d.]+)/m)?.[1]);
  const full10 = Number(psiText?.match(/^full .*avg10=([\d.]+)/m)?.[1]);
  const memState: Monitor["state"] =
    availPct === null
      ? "info"
      : availPct < 5 || (Number.isFinite(full10) && full10 >= 5)
        ? "bad"
        : availPct < 10 || (Number.isFinite(some10) && some10 >= 10)
          ? "warn"
          : "ok";
  const memDetail = Number.isFinite(some10)
    ? `PSI some ${some10}% · full ${Number.isFinite(full10) ? full10 : 0}% (10s)`
    : "Hibernated agents use no memory.";
  let power: Monitor | null = null;
  try {
    const supplies = require("node:fs").readdirSync("/sys/class/power_supply") as string[];
    const ac = supplies.find((n) => /^(AC|ACAD|ADP)/i.test(n));
    const bat = supplies.find((n) => /^BAT/i.test(n));
    const online = ac ? text(`/sys/class/power_supply/${ac}/online`, 16)?.trim() : null;
    const onAc = online === "1" ? true : online === "0" ? false : null;
    const raw = bat ? text(`/sys/class/power_supply/${bat}/capacity`, 16)?.trim() : null;
    const pct = raw && /^\d{1,3}$/.test(raw) && Number(raw) <= 100 ? raw : null;
    if (onAc !== null || pct !== null)
      power = {
        id: "power",
        group: "This Machine",
        label: "Power",
        state: onAc ? "ok" : "info",
        value: onAc ? "AC Power" : pct ? `Battery ${pct}%` : "Battery",
      };
  } catch {}
  return [
    {
      id: "mem",
      group: "This Machine",
      label: "Memory available",
      state: memState,
      value: availPct === null ? "Unknown" : `${availPct}%`,
      detail: memDetail,
    },
    {
      id: "disk",
      group: "This Machine",
      label: "Free disk",
      state: free === null ? "info" : free < 30 ? "bad" : free < 50 ? "warn" : "ok",
      value: free === null ? "Unknown" : `${free} GB`,
      detail: "Your floors: 50 GB soft, 30 GB hard.",
    },
    ...(power ? [power] : []),
  ];
};
const localHost: M = () => (IS_LINUX ? linux() : mac());
const link: M = async () => {
  const p = join(INF, "cluster/state/cluster_keepalive.log"),
    s = text(p, 8000);
  if (!s) return null;
  const l = s.trim().split("\n").at(-1)!,
    at = Date.parse(l.split(" ")[0]) || mt(p),
    up = /master=up/.test(l),
    jobs = [...(l.match(/jobs=\[(.*)\]/)?.[1] || "").matchAll(/(\S+?):(\S+?):([A-Z_]+):(\S+)/g)].map((m) => ({
      name: m[2],
      state: m[3],
      time: m[4],
    }));
  const r = jobs.filter((j) => j.state === "RUNNING"),
    w = jobs.filter((j) => j.state === "PENDING"),
    old = mins(at) > 50;
  return [
    {
      id: "cluster",
      group: "Compute",
      label: "Cluster connection",
      state: old ? "warn" : up ? "ok" : "warn",
      value: old ? "No recent check" : up ? "Open" : "Closed",
      detail: up ? "Checked every 30 minutes by your keepalive job." : "Only you can reopen it (one-time password).",
      at,
      path: p,
      action: up
        ? undefined
        : {
            id: "copy:ssh -fNM -S /tmp/cluster-%r.sock -o ControlPersist=10h -o ServerAliveInterval=30 -o ServerAliveCountMax=6 -o ForwardX11=no cluster",
            label: "Copy login command",
          },
    },
    {
      id: "jobs",
      group: "Compute",
      label: "Cluster jobs",
      state: up && !old ? "info" : "off",
      value: up && !old ? `${r.length} running · ${w.length} waiting` : "Unknown",
      detail: [...r, ...w].map((j) => `${j.name}  ${j.state === "RUNNING" ? j.time : "waiting"}`).join("\n") || undefined,
      at,
      path: p,
    },
  ];
};
const runs: M = async () => {
  const d = join(INF, "cluster/state"),
    p = join(d, "run_watch.log"),
    s = text(p, 8000);
  if (!s) return null;
  const l =
    s
      .trim()
      .split("\n")
      .filter((x) => !/ channel /.test(x))
      .at(-1) || "";
  const done = existsSync(join(d, "run_watch.DONE"));
  return {
    id: "runs",
    group: "Compute",
    label: "Run watcher",
    state: done ? "off" : /PROBLEM|FAIL/i.test(l) ? "warn" : "ok",
    value: done ? "Finished" : "Watching",
    detail: clip(l.replace(/^\S+\s+(EVENT )?/, ""), 220),
    at: Date.parse(l.split(" ")[0]) || mt(p),
    path: p,
  };
};
const drive: M = async () => {
  const p = join(INF, "backup/queue/STATUS.md"),
    s = text(p);
  if (!s) return null;
  const runs = /Background process: running/.test(s),
    c = s.match(/\*\*(\d+) of (\d+) archives/),
    st = s.match(/Current state: (.+?)\.?\n/)?.[1];
  const done = c && c[1] === c[2];
  return {
    id: "drive",
    group: "Backups",
    label: "Drive backup queue",
    state: done ? "ok" : runs ? "ok" : "warn",
    value: c ? `${c[1]} of ${c[2]} archives` : "Unknown",
    detail: done ? "All archives verified." : runs ? `Now: ${st}` : "Not running. After a restart it must be started again.",
    at: mt(p),
    path: p,
  };
};
const lease: M = async () => {
  const p = join(WB, "simulations/coordination/ACTIVE.md"),
    s = text(p);
  if (!s) return null;
  const g = (k: string) => s.match(new RegExp(`^${k}: *(.+)$`, "m"))?.[1]?.trim();
  const a = accounts.find((x) => x.id === g("account"));
  return {
    id: "lease",
    group: "Coordination",
    label: "Write lease",
    state: g("status") === "active" ? "info" : "warn",
    value: a?.label || g("holder") || "Unknown",
    detail:
      [g("holder"), g("since") && `since ${g("since")}`].filter(Boolean).join(" · ") +
      "\nOnly the holder changes the shared repository.",
    at: mt(p),
    path: p,
    link: g("session") && a ? `${a.id}:${g("session")}` : undefined,
  };
};
const camp: M = async () => {
  const d = join(WB, "batch/control");
  if (!existsSync(d)) return null;
  const stop = existsSync(join(d, "STOP"));
  return {
    id: "batch",
    group: "Coordination",
    label: "Agent batch",
    state: stop ? "off" : "warn",
    value: stop ? "Closed" : "Not stopped",
    detail: stop ? "The last batch is archived." : undefined,
    path: join(INF, "batch/README.md"),
  };
};
const JOBS: [string, string, string][] = [
  ["io.owner.cluster-keepalive", "Cluster keepalive", "Every 30 min"],
  ["io.owner.keep-awake", "Keep-awake", "Holds the Mac awake for the cluster connection"],
  ["io.owner.agent-quota", "Antigravity quota poll", "Every 10 min"],
  ["io.github.muzzybear54.aiquotabar", "AI Quota Bar at login", "Menu-bar app"],
];
const LINUX_UNITS: [string, string, string][] = [
  ["baton.service", "Baton coordinator", "systemd --user service"],
  ["boot-update.timer", "Boot update check", "systemd --user timer"],
];
const jobs: M = async () => {
  if (IS_LINUX) {
    if (!existsSync("/usr/bin/systemctl")) return [];
    const out: Monitor[] = [];
    for (const [unit, label, detail] of LINUX_UNITS) {
      const r = await run(["/usr/bin/systemctl", "--user", "is-active", unit], { timeout: 3000 });
      const st = r.out.trim();
      if (!st || st === "inactive" || r.code === 4) continue;
      out.push({
        id: "sd:" + unit,
        group: "Background jobs",
        label,
        state: st === "active" ? "ok" : st === "failed" ? "bad" : "warn",
        value: st,
        detail,
      });
    }
    return out;
  }
  return (
    await Promise.all(
      JOBS.map(async ([id, label, detail]): Promise<Monitor | null> => {
        const pl = join(HOME, "Library/LaunchAgents", id + ".plist");
        if (!existsSync(pl)) return null;
        const r = await run(["/bin/launchctl", "list", id]),
          pid = r.out.match(/"PID" = (\d+)/)?.[1],
          ex = r.out.match(/"LastExitStatus" = (\d+)/)?.[1];
        return {
          id: "ld:" + id,
          group: "Background jobs",
          label,
          state: r.code ? "off" : ex && ex !== "0" ? "bad" : "ok",
          value: r.code ? "Not loaded" : pid ? "Running" : ex === "0" ? "Scheduled" : `Last run failed (${ex})`,
          detail,
          path: pl,
        };
      }),
    )
  ).filter(Boolean) as Monitor[];
};
const bar: M = async () => {
  if (!existsSync(quotaBarApp)) return null;
  const r = await run(["/usr/bin/pgrep", "-x", "AIQuotaBar"]);
  return {
    id: "quotabar",
    group: "Agents",
    label: "AI Quota Bar",
    state: r.code ? "warn" : "ok",
    value: r.code ? "Not running" : "Running",
    detail: "Source of the capacity readings.",
    action: { id: "quotabar", label: "Open" },
  };
};
const logins: M = async () =>
  quotas()
    .filter((q) => q.loginExpires)
    .map((q) => {
      const d = (q.loginExpires! - now()) / 86400_000,
        a = accounts.find((x) => x.id === q.account)!;
      return {
        id: "login:" + a.id,
        group: "Agents",
        label: `${a.label} sign-in`,
        state: d < 0 ? "bad" : d < 3 ? "warn" : "ok",
        value: d < 0 ? "Expired" : `${Math.floor(d)} days left`,
        detail: d < 3 ? "Open a terminal for this account and run /login." : undefined,
        action: d < 3 ? { id: "login:" + a.id, label: "Sign in" } : undefined,
      } as Monitor;
    });
let syncState: Monitor | null = null,
  syncAt = 0;
const sync: M = async () => {
  const p = join(INF, "instructions/sync.sh");
  if (!existsSync(p)) return null;
  if (now() - syncAt > 3600_000) {
    syncAt = now();
    const r = await run(["/bin/bash", p, "--check"], { timeout: 15000 });
    syncState = {
      id: "sync",
      group: "Agents",
      label: "Shared instructions",
      state: r.code ? "warn" : "ok",
      value: r.code ? "Out of date" : "In sync",
      detail: r.code
        ? "Run instructions/sync.sh to update every agent."
        : "The compute block is current in every agent's global instructions.",
      path: join(INF, "instructions/shared.md"),
    };
  }
  return syncState;
};

let last: Monitor[] = [],
  lastAt = 0;
const busy = shared<Monitor[]>();
export const monitors = () => last;
export function refreshSystems(max = 20_000): Promise<Monitor[]> {
  if (now() - lastAt < max && last.length) return Promise.resolve(last);
  return busy(async () => {
    const r = await Promise.all(
      [localHost, link, runs, lease, camp, drive, jobs, bar, logins, sync].map((f) =>
        f().catch((e) => {
          log("monitor", e);
          return null;
        }),
      ),
    );
    last = r.flat().filter(Boolean) as Monitor[];
    lastAt = now();
    emit({ t: "systems", list: last });
    return last;
  });
}
/** Owner scripts that only read. Run on request, output shown as is. */
export async function check(id: string) {
  const c: Record<string, string[]> = {
    compute: [join(INF, "cluster/check.sh")],
    accounts: [join(INF, "accounts/check.sh")],
    capacity: ["/usr/bin/python3", "-I", join(INF, "accounts/capacity.py"), "report"],
  };
  if (!c[id]) throw new Error("Unknown check");
  const r = await run(c[id][0].endsWith(".sh") ? ["/bin/bash", ...c[id]] : c[id], { timeout: 60000 });
  return { code: r.code, out: (r.out + (r.err ? "\n" + r.err : "")).trim() };
}
