import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { account, accounts, prefs } from "./config.ts";
import type { Account, StartSpec, Verdict } from "./types.ts";
import { expand, tilde, within } from "./util.ts";

/** The folder itself, where its links lead, and for a Git worktree the repository it belongs to. */
export function variants(cwd: string): string[] {
  const out = new Set([cwd]);
  let real = cwd;
  try {
    real = realpathSync(cwd);
    out.add(real);
  } catch {}
  for (let d = real; d.length > 1; d = dirname(d)) {
    try {
      if (!statSync(join(d, ".git")).isFile()) break;
      const m = readFileSync(join(d, ".git"), "utf8").match(/^gitdir: (.+?)\/\.git\/worktrees\//);
      if (m) out.add(resolve(d, m[1]) + real.slice(d.length));
      break;
    } catch {}
  }
  return [...out];
}
const roots = (p: string) => {
  const e = expand(p);
  try {
    return [e, realpathSync(e)];
  } catch {
    return [e];
  }
};
const longest = (path: string, l: string[] = []) =>
  l
    .flatMap(roots)
    .filter((p) => within(path, p))
    .reduce((m, p) => Math.max(m, p.length), -1);
/** Is this folder fine for this account? The most specific rule wins; a refusal of any variant refuses. */
export function folderVerdict(a: Account, cwd: string): "ok" | "ask" | "deny" {
  const p = a.policy;
  if (!p) return "ok";
  let ok = false;
  for (const v of variants(cwd)) {
    const d = longest(v, p.deny),
      y = longest(v, p.allow);
    if (d >= 0 && d >= y) return "deny";
    if (y >= 0 || prefs.policyOk[`${a.id}|${v}`]) ok = true;
  }
  return ok || !p.ask ? "ok" : "ask";
}
export const isMetered = (a: Account, model?: string) => !!model && (a.metered || []).some((m) => model.startsWith(m));
export function check(spec: Pick<StartSpec, "account" | "cwd" | "model" | "confirm">): Verdict {
  const a = account(spec.account);
  if (!a) return { ok: false, refuse: "Unknown account" };
  if (!a.enabled) return { ok: false, refuse: `${a.label} is turned off in Settings.` };
  if (!a.installed) return { ok: false, refuse: `${a.label} is not installed or not set up on this Mac.` };
  const need: NonNullable<Verdict["confirm"]> = [],
    f = folderVerdict(a, spec.cwd);
  if (f === "deny")
    return {
      ok: false,
      refuse: `${a.label} may not be used in ${tilde(spec.cwd)}: it is listed as a personal project. ${a.policy?.note || ""}`.trim(),
    };
  if (f === "ask")
    need.push({
      key: `folder:${a.id}|${spec.cwd}`,
      title: `Is ${tilde(spec.cwd)} part of your work?`,
      text: `${a.policy!.ask} Confirm once and Baton remembers it for this folder.`,
    });
  if (isMetered(a, spec.model) && !prefs.allowMetered)
    need.push({
      key: `metered:${spec.model}`,
      title: "This model bills per token",
      text: `${spec.model} uses a paid API key in ${a.label}, not a subscription. Each request costs money.`,
    });
  const left = need.filter((n) => !spec.confirm?.includes(n.key));
  return left.length ? { ok: false, confirm: left } : { ok: true };
}
/** Raw transcripts move only inside the same group of the same provider, never into an institutional account. */
export function canMove(from: Account, to: Account): string | null {
  if (from.id === to.id) return "Same account";
  if (from.provider !== "claude" || to.provider !== "claude") return "Only between Claude accounts";
  if (from.group !== to.group || to.group === "institutional")
    return "Personal and institutional history stay separate; use a brief instead";
  return null;
}
/** A brief quotes the source conversation, so its project has to be allowed for the target too. */
export function canBrief(to: Account, sourceCwd: string): string | null {
  return folderVerdict(to, sourceCwd) === "deny" ? `${to.label} may not receive content from ${tilde(sourceCwd)}` : null;
}
/** Would content of a personal account enter an institutional one? Then only the written brief goes, never the record. */
export const crosses = (from: Account, to: Account) => to.group === "institutional" && from.group !== "institutional";
export const families = () => [...new Set(accounts.map((a) => a.family))];
