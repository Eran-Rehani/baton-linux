// The services Baton can connect, and the words both sides use for them. Shared by the core and the interface; no imports.
/** free: no question · once: one question per session · ask: a question every time */
export type Reading = "free" | "once" | "ask";
/** ask: every change is shown first · light: only what others would notice (the service itself decides) · never: looking only */
export type Changing = "never" | "ask" | "light";

/** One address of a service, with the permissions it needs there. */
export interface Part {
  id: string;
  name: string;
  url: string;
  /** For looking. */ read: string[];
  /** In addition, for changing. */ write: string[];
  /** Tools that need a permission Baton does not ask for. */ hide?: RegExp;
}
export interface Service {
  id: string;
  name: string;
  /** google: the owner's own client · oauth: a sign-in page · token: a key made at the service · git: the same, for Git · any: an address */
  sign: "google" | "oauth" | "token" | "git" | "any";
  parts: Part[];
  /** Where a key is made. */ page?: (change: boolean) => string;
  /** The service asks the owner itself before these; once it has been seen to do so, one question is enough. */ asks?: RegExp;
  /** It knows what others would notice, so "light" can be offered. */ light?: boolean;
  headers?: (change: boolean) => Record<string, string>;
}
/** What is connected, without any login. */
export interface Connection {
  id: string;
  service: string;
  name: string;
  /** The account at the service. */ who: string;
  parts: string[];
  read: Reading;
  change: Changing;
  /** What the sign-in covers. More needs a new one. */ may: "read" | "change";
  /** Exceptions: personal agents may use it, the company's may not. */ agents: Record<string, boolean>;
  on: boolean;
  /** What agents call it, for every part. It stays the same, whatever else comes and goes. */ slugs?: Record<string, string>;
  /** busy: a sign-in page is open. */ state: "ok" | "signin" | "busy" | "error";
  /** It has worked before. While a new sign-in is open, `was` says how it stood; until then the old login holds. */ made?: boolean;
  was?: "ok" | "signin";
  /** Tools for which the service has been seen to ask the owner itself. "always": it was told not to ask about something again. */
  asked?: Record<string, "yes" | "always">;
  text?: string;
  at: number;
  used?: number;
  /** Other servers: where they are. The whole address can contain a key, so it is kept with the login. */ url?: string;
  /** Overleaf: the projects agents may see. */ projects?: { id: string; name: string; folder?: string; branch?: string }[];
}

const g = (l: string) => l.split(" ").map((s) => `https://www.googleapis.com/auth/${s}`),
  google = (id: string, name: string, host: string, read: string, write = "", hide?: RegExp): Part => ({
    id,
    name,
    url: `https://${host}.googleapis.com/mcp/v1`,
    read: g(read),
    write: write ? g(write) : [],
    hide,
  }),
  one = (id: string, name: string, url: string): Part[] => [{ id, name, url, read: [], write: [] }];

export const SERVICES: Service[] = [
  {
    id: "google",
    name: "Google",
    sign: "google",
    light: true,
    // Under Google's own rules these always end in Google's question (they are missing at its address for programs that cannot ask).
    asks: /^(send_message|reply|forward|trash_\w+|apply_sensitive_\w+|share_file|request_access|add_comment_reply|resolve_comment_thread|upload_file_revision|delete_event)$/,
    parts: [
      google("gmail", "Gmail", "gmailmcp", "gmail.readonly", "gmail.compose gmail.modify", /^create_filter$/),
      google(
        "calendar",
        "Calendar",
        "calendarmcp",
        "calendar.calendarlist.readonly calendar.events.freebusy calendar.events.readonly",
        "calendar.events",
      ),
      google("drive", "Drive", "drivemcp", "drive.readonly", "drive.file"),
      google("docs", "Docs", "docsmcp", "drive.readonly documents.readonly", "drive.file documents"),
      google("sheets", "Sheets", "sheetsmcp", "drive.readonly spreadsheets.readonly", "drive.file spreadsheets"),
      google("slides", "Slides", "slidesmcp", "drive.readonly presentations.readonly", "drive.file presentations"),
      google("tasks", "Tasks", "tasksmcp", "tasks.readonly", "tasks"),
    ],
  },
  {
    id: "github",
    name: "GitHub",
    sign: "token",
    parts: one("github", "GitHub", "https://api.githubcopilot.com/mcp/"),
    page: (change) =>
      "https://github.com/settings/personal-access-tokens/new?" +
      new URLSearchParams({
        name: "Baton",
        description: "Access for my agents through Baton",
        expires_in: "366",
        metadata: "read",
        actions: "read",
        ...Object.fromEntries(["contents", "issues", "pull_requests", "discussions"].map((k) => [k, change ? "write" : "read"])),
      }),
    headers: (change) => ({
      "X-MCP-Toolsets": "context,repos,issues,pull_requests,actions,discussions,gists,notifications,users,orgs,labels",
      ...(change ? {} : { "X-MCP-Readonly": "true" }),
    }),
  },
  {
    id: "overleaf",
    name: "Overleaf",
    sign: "git",
    parts: one("overleaf", "Overleaf", ""),
    page: () => "https://www.overleaf.com/user/settings",
  },
  { id: "notion", name: "Notion", sign: "oauth", parts: one("notion", "Notion", "https://mcp.notion.com/mcp") },
  { id: "todoist", name: "Todoist", sign: "oauth", parts: one("todoist", "Todoist", "https://ai.todoist.net/mcp") },
  { id: "linear", name: "Linear", sign: "oauth", parts: one("linear", "Linear", "https://mcp.linear.app/mcp") },
  { id: "other", name: "Other", sign: "any", parts: [] },
];
export const service = (id: string) => SERVICES.find((s) => s.id === id);
/** Google's page that makes a personal client in one step, with everything Baton needs switched on. */
export const GOOGLE_PAGE = "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";
/** May this account use this connection? The company's account only by an explicit yes. */
export const mayUse = (c: Pick<Connection, "agents">, a: { id: string; group: string }) => c.agents[a.id] ?? a.group !== "institutional";
