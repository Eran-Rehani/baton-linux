import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Account, Prefs } from "./types.ts";
import { DATA, HOME, expand, readJson, which, writeJson } from "./util.ts";

const WB = "~/workspace";
/** An example of a rule for a company seat: where it may work, where it never may, and what to ask elsewhere. */
const WORK_FOLDERS = [
  "research",
  "simulations",
  "report",
  "studies",
  "analysis",
  "data",
  "cluster-ops",
  "automation",
].map((d) => `${WB}/${d}`);
const PERSONAL = ["home-server", "photos", "personal-site", "side-projects"].map((d) => `${WB}/${d}`);

function defaults(): Account[] {
  const claude = (
    id: string,
    label: string,
    badge: string,
    color: string,
    dir: string | null,
    quotaKey: string,
    terminal: string,
    extra: Partial<Account> = {},
  ): Account => ({
    id,
    provider: "claude",
    label,
    badge,
    color,
    family: "anthropic",
    group: "personal",
    enabled: true,
    bin: "claude",
    terminal,
    quotaKey,
    configDir: dir ?? undefined,
    accountFile: dir ? `${dir}/.claude.json` : "~/.claude.json",
    ...extra,
  });
  return [
    claude("claude-1", "Claude 1", "C1", "blue", null, "claude-pro", "claude"),
    claude("claude-2", "Claude 2", "C2", "orange", "~/.claude-secondary", "claude-pro-secondary", "claude"),
    claude("claude-work", "Claude Work", "CW", "purple", "~/.claude-work", "claude-work", "claude", {
      group: "institutional",
      policy: {
        allow: WORK_FOLDERS,
        deny: PERSONAL,
        ask: "Claude Work is the company seat: work projects only.",
        note: "Company seat: work projects only",
      },
    }),
    {
      id: "openai-plus",
      provider: "codex",
      label: "Codex",
      badge: "CX",
      color: "green",
      family: "openai",
      group: "personal",
      enabled: true,
      bin: "codex",
      configDir: "~/.codex",
      quotaKey: "openai",
      terminal: "codex",
    },
    {
      id: "gemini-antigravity",
      provider: "acp",
      label: "Antigravity",
      badge: "AG",
      color: "amber",
      family: "google",
      group: "personal",
      enabled: true,
      bin: "agy",
      args: ["acp"],
      history: "acp",
      quotaKey: "antigravity",
      terminal: "agy",
    },
    {
      id: "opencode",
      provider: "acp",
      label: "OpenCode",
      badge: "OC",
      color: "rose",
      family: "mixed",
      group: "personal",
      enabled: true,
      bin: "opencode",
      args: ["acp"],
      history: "opencode-db",
      terminal: "opencode",
      metered: ["google/", "deepseek/", "inception/", "anthropic/", "openrouter/"],
    },
    {
      id: "pi",
      provider: "pi",
      label: "Pi",
      badge: "PI",
      color: "purple",
      family: "mixed",
      group: "personal",
      enabled: true,
      bin: "pi",
      configDir: "~/.pi/agent",
      terminal: "pi",
      metered: ["google/", "deepseek/", "inception/", "anthropic/", "openrouter/"],
    },
  ];
}
const ACCOUNTS = join(DATA, "accounts.json"),
  PREFS = join(DATA, "prefs.json");
export let accounts: Account[] = [];
export const account = (id: string) => accounts.find((a) => a.id === id);

export function loadAccounts() {
  const saved = readJson<Account[]>(ACCOUNTS) || [];
  const base = defaults();
  // Saved edits win field by field; new defaults are adopted; extra ACP agents added by hand are kept.
  accounts = base.map((d) => {
    const own = { ...(saved.find((s) => s.id === d.id) || ({} as Partial<Account>)) };
    if (own.badge === "Work") delete own.badge; // version 1.0 stored a copy of everything; the tiles have two letters now
    // Built-in refusals always stay. A stored copy may add rules but never drop one.
    const policy = d.policy && {
      ...d.policy,
      allow: own.policy?.allow ?? d.policy.allow,
      deny: [...new Set([...(d.policy.deny || []), ...(own.policy?.deny || [])])],
    };
    return { ...d, ...own, policy: policy ?? own.policy };
  });
  for (const s of saved)
    if (!base.some((d) => d.id === s.id) && s.id && s.provider && s.bin) accounts.push({ ...s, terminal: s.terminal || s.bin });
  const order = new Map(saved.map((s, i) => [s.id, i]));
  accounts.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
  for (const a of accounts) a.installed = !!which(a.bin) && (a.provider !== "claude" || existsSync(expand(a.accountFile!)));
}
/** Stores differences from the built-in accounts only, so later improvements to those reach everyone. */
export function saveAccounts() {
  const base = new Map(defaults().map((d) => [d.id, d as unknown as Record<string, unknown>]));
  writeJson(
    ACCOUNTS,
    accounts.map(({ installed, ...a }) => {
      const d = base.get(a.id);
      return d ? Object.fromEntries(Object.entries(a).filter(([k, v]) => k === "id" || JSON.stringify(v) !== JSON.stringify(d[k]))) : a;
    }),
  );
}
export const profileDir = (a: Account) => expand(a.configDir || "~/.claude");
/** Claude Code hides the primary login when CLAUDE_CONFIG_DIR points at the default folder, so it must stay unset for Claude 1. */
export const accountEnv = (a: Account): Record<string, string | undefined> =>
  a.provider === "claude" ? { CLAUDE_CONFIG_DIR: a.configDir ? expand(a.configDir) : undefined } : {};

const PREF_DEFAULTS: Prefs = {
  hibernateMin: 10,
  keepAwake: true,
  notify: { needs: true, done: true, external: true },
  overageBreaker: true,
  goOn: true,
  allowMetered: false,
  // An example: a part of this subscription stays for the chat app.
  reserve: { "openai-plus": { week: 20, five: 20 } },
  defaults: {},
  policyOk: {},
  showAutomated: false,
  theme: "system",
  privacy: false,
  fontScale: 1,
};
export let prefs: Prefs = structuredClone(PREF_DEFAULTS);
export function loadPrefs() {
  const { floorPct, ...s } = readJson<Partial<Prefs> & { floorPct?: number }>(PREFS) || {}; // floorPct: one floor for all, until 1.0
  prefs = { ...structuredClone(PREF_DEFAULTS), ...s, notify: { ...PREF_DEFAULTS.notify, ...(s.notify || {}) } };
}
export function setPrefs(p: Partial<Prefs>) {
  prefs = { ...prefs, ...p };
  writeJson(PREFS, prefs);
  return prefs;
}
export const quotaBarApp = join(HOME, "Applications/AIQuotaBar.app");
export const quotaBarData = join(HOME, "Library/Application Support/AIQuotaBar");
