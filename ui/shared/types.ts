// Shared between the core and the UI. No runtime imports here.
export type Provider = "claude" | "codex" | "acp" | "pi";
export type Status = "working" | "waiting" | "idle" | "starting" | "error" | "ended";
/** Permission levels, provider-neutral. Each driver maps them to its own modes. */
export type Access = "plan" | "ask" | "edits" | "auto" | "full";

export interface PolicyRule {
  /** Path prefixes (~ allowed) that are fine for this account. */ allow?: string[];
  /** Path prefixes that are refused. */ deny?: string[];
  /** Shown when a folder is neither allowed nor denied. */ ask?: string;
  note?: string;
}
export interface Account {
  id: string;
  provider: Provider;
  label: string;
  badge: string;
  color: string;
  /** Vendor family, for cross-family checks. */ family: string;
  /** personal | institutional: raw transcripts never cross into an institutional account. */ group: "personal" | "institutional";
  enabled: boolean;
  configDir?: string;
  accountFile?: string;
  bin: string;
  args?: string[];
  /** Key of this account's reading in AI Quota Bar. */ quotaKey?: string;
  /** Where history comes from for ACP agents. */ history?: "acp" | "opencode-db";
  policy?: PolicyRule;
  /** Model id prefixes billed per token instead of by subscription. */ metered?: string[];
  terminal: string; // command that opens the same account in a terminal
  installed?: boolean;
}
export interface ModelInfo {
  id: string;
  name: string;
  desc?: string;
  efforts?: string[];
  defaultEffort?: string;
  metered?: boolean;
  isDefault?: boolean;
  group?: string;
}
export interface AccountCaps {
  models: ModelInfo[];
  commands: { name: string; desc?: string; hint?: string }[];
  access: Access[];
  at: number;
  defaultModel?: string;
  error?: string;
}

export interface Session {
  uid: string;
  account: string;
  id: string;
  cwd: string;
  project: string;
  title: string;
  preview: string;
  firstPrompt: string;
  model: string;
  effort: string;
  access: string;
  created: number;
  updated: number;
  turns: number;
  tools: number;
  tokIn: number;
  tokOut: number;
  tokCacheR: number;
  tokCacheW: number;
  cost: number | null;
  ctxUsed: number;
  ctxMax: number;
  origin: string;
  parent?: string;
  path?: string;
  // Baton metadata
  pinned: boolean;
  archived: boolean;
  unread: boolean;
  note?: string;
  // live
  status: Status;
  statusText?: string;
  owner: "baton" | "external" | null;
  pid?: number;
  since?: number;
  pending: Pending[];
  queue: Queued[];
  branch?: string;
  /** Cross-checks and comparisons. */ readOnly?: boolean;
  /** Shell commands that run now, also in the background. */ shells?: number;
  /** Timers the agent has set for itself. */ timers?: { at: number; text: string }[];
  /** How many lasting permissions in connected accounts this session has. */ grants?: number;
}
export interface Queued {
  id: string;
  text: string;
  images?: Img[];
}
export interface Img {
  mime: string;
  data?: string;
  path?: string;
  name?: string;
}

export type ToolKind = "shell" | "edit" | "write" | "read" | "search" | "web" | "agent" | "todo" | "plan" | "ask" | "mcp" | "other";
export interface DiffFile {
  path: string;
  diff: string;
  add: number;
  del: number;
}
export type Item =
  | { k: "user"; id: string; ts: number; text: string; images?: Img[]; from?: string }
  | { k: "text"; id: string; ts: number; text: string; model?: string; partial?: boolean }
  | { k: "think"; id: string; ts: number; text: string; partial?: boolean; ms?: number }
  | {
      k: "tool";
      id: string;
      ts: number;
      name: string;
      kind: ToolKind;
      title: string;
      detail?: string;
      input?: string;
      out?: string;
      outCut?: number;
      status: "run" | "ok" | "err" | "denied";
      files?: DiffFile[];
      todos?: Todo[];
      ms?: number;
      end?: number;
      agent?: string;
      partial?: boolean;
      images?: Img[];
    }
  | { k: "note"; id: string; ts: number; level: "info" | "warn" | "error"; text: string; body?: string }
  | { k: "turn"; id: string; ts: number; ms?: number; cost?: number | null; tokens?: number; model?: string; error?: string };
export interface Todo {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export interface Question {
  id: string;
  header?: string;
  question: string;
  multi?: boolean;
  options: { label: string; desc?: string; preview?: string }[];
  allowOther?: boolean;
}
export interface Pending {
  id: string;
  at: number;
  type: "permission" | "question" | "plan";
  tool?: string;
  title: string;
  detail?: string;
  reason?: string;
  /** Every value of a request to a connected account, by name. */ fields?: [string, string][];
  /** Who asks, when it is not the agent. */ from?: string;
  files?: DiffFile[];
  plan?: string;
  questions?: Question[];
  /** Buttons in order; the first is the default. */ choices: Choice[];
  external?: boolean;
}
export interface Choice {
  id: string;
  label: string;
  kind: "allow" | "always" | "deny";
  hint?: string;
  /** Holds for longer than this once. Offered on the Mac only, like every lasting rule. */ lasting?: boolean;
}

export interface QuotaWindow {
  id: string;
  label: string;
  scope?: string;
  used: number | null;
  resetsAt: number | null;
  at: number;
  source: string;
  stale: boolean;
  /** Minutes in the window (300 or 10080). */ span: number;
  /** Forecast: when 100 % is reached at the current pace, if before the reset. */ fullAt?: number | null;
  pace?: number | null;
}
export interface Quota {
  account: string;
  plan?: string;
  windows: QuotaWindow[];
  note?: string;
  loginExpires?: number | null;
  overage?: boolean;
  at: number;
  headroom: number | null;
  binding?: string;
}

export interface Link {
  id: string;
  kind: "handoff" | "check" | "branch" | "ensemble" | "synthesis" | "move";
  from: string;
  to: string;
  at: number;
  data?: any;
}
export interface Ensemble {
  id: string;
  title: string;
  prompt: string;
  project: string;
  members: string[];
  at: number;
  synthesis?: string;
  winner?: string;
  isolated?: boolean;
}
export type TriggerWhen =
  { type: "time"; at: number } | { type: "quota"; account: string; window: string } | { type: "session"; uid: string };
export type TriggerDo =
  | { type: "send"; uid: string; text: string }
  | { type: "start"; spec: StartSpec }
  | { type: "check"; uid: string; spec: Partial<StartSpec> & { account: string } };
export interface Trigger {
  id: string;
  when: TriggerWhen;
  do: TriggerDo;
  state: "armed" | "fired" | "missed" | "failed" | "cancelled";
  at: number;
  firedAt?: number;
  error?: string;
  label: string;
  dueAt?: number | null;
  /** A turn that a limit has ended goes on by itself. */ goOn?: true;
  /** The phone that planned it. */ by?: string;
}
export interface StartSpec {
  account: string;
  cwd: string;
  prompt: string;
  images?: Img[];
  model?: string;
  effort?: string;
  access?: Access;
  title?: string;
  worktree?: boolean;
  confirm?: string[];
  addDirs?: string[];
  /** Edit tools are removed (cross-checks, comparisons). */ readOnly?: boolean;
}
export interface Verdict {
  ok: boolean;
  confirm?: { key: string; title: string; text: string }[];
  refuse?: string;
}

export interface Monitor {
  id: string;
  group: string;
  label: string;
  state: "ok" | "warn" | "bad" | "off" | "info";
  value: string;
  detail?: string;
  at?: number | null;
  path?: string;
  link?: string;
  action?: { id: string; label: string };
}
export interface Reserve {
  week: number;
  five: number;
}
export interface Prefs {
  hibernateMin: number;
  keepAwake: boolean;
  notify: { needs: boolean; done: boolean; external: boolean };
  overageBreaker: boolean;
  /** Turns that a limit has ended go on by themselves after the reset. */ goOn: boolean;
  allowMetered: boolean;
  /** Per account: the share of each window (in %) that agents leave to the owner. */ reserve: Record<string, Reserve>;
  defaults: Record<string, { model?: string; effort?: string; access?: Access }>;
  policyOk: Record<string, boolean>;
  showAutomated: boolean;
  theme: "system" | "light" | "dark";
  privacy: boolean;
  fontScale: number;
}
export interface UsageRow {
  day: string;
  account: string;
  model: string;
  project: string;
  tokens: number;
  out: number;
  cost: number | null;
  msgs: number;
}

export interface Changes {
  repo: string | null;
  branch?: string;
  ahead?: number;
  behind?: number;
  files: (DiffFile & { status: string })[];
  more?: number;
  /** The diff was too large to read completely; some files are listed without it. */
  cut?: boolean;
}
