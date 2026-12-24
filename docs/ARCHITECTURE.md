# Baton: architecture

A core that knows and controls everything, and clients that show it. The Mac window is one client, the phone another. Agents and
machines are reached through adapters, so a new provider or computer changes one file, not the design.

```
Baton.app (Swift)                 iPhone (home-screen web app)
window, menus, shortcut,          same interface, phone layout
notifications, login item                 │ https, Tailscale only
   │ http/ws 127.0.0.1:random             │
   │ token of this start          tailscale serve ── gateway.ts  who may in: network, person, page, paired device
   │                                      │          remote.ts   what a phone may ask and see (a list; the rest is refused)
   └──────────── server.ts ── api.ts ─────┘          devices.ts · push.ts · away.ts
                                │
   hub        live state of every session, approvals, queues, reserve, read/unread
   drivers    claude (stream-json control protocol) · codex (app-server) · acp (Antigravity, OpenCode, any ACP agent)
   index      provider files → SQLite (sessions, usage, full-text search); read-only on provider data
   relay      hand-offs, cross-checks, comparisons, schedules
   quota      AI Quota Bar caches + live readings + forecast · advice.ts: which subscription first
   machines   this Mac, Windows, Linux, Slurm over the owner's SSH; nothing installed there
   connections  the owner's accounts at other services → one small MCP server for all agents (door.ts, http 127.0.0.1/mcp)
   systems    read-only monitors of the owner's automations
   policy     account rules, pay-per-token gate, paid-overage breaker
```

## Decisions
1. **Official machine interfaces only.** `claude --input-format stream-json` with host-answered permissions, `codex
   app-server`, ACP. No terminal scraping, no private sockets, no credentials: each CLI keeps its own login.
2. **Provider files stay the source of truth.** A session started in Terminal appears in Baton and one started in Baton
   can be resumed in Terminal. Baton's own database holds only an index and its own metadata (pins, links, triggers);
   deleting it loses no conversation.
3. **One transcript model** (`core/types.ts` `Item`). Live events and stored history go through the same parser, so a
   session looks the same live and reopened.
4. **One function table, two doors.** `api.ts` holds every call. `server.ts` gives all of them to the Mac window. `gateway.ts` gives a
   phone those that `remote.ts` lists, with cleaned parameters and trimmed answers. A new call is closed to phones by default.
5. **Exactly once.** Calls that do something carry a key. The client sends them again after a broken connection, the core does them once
   (`serveRequest`). After a restart of the core they are given up and reported, never sent late.
6. **Tell the person where they are.** `hub.notify` always reports, marked as seen when a window shows the session. The Mac shows a
   notice unless it was seen; the phone rings when nobody is at the Mac, or when a question stays open for a minute (`away.ts`).
7. **Machines without agents on them.** A machine is an SSH alias and a kind. One script per kind only reads and is asked only while
   somebody looks or a watched job runs; the cluster's shared gateway at most every 45 s. Values travel as Base64, never inside a
   command. The cluster is reached only through the connection the owner has opened; if that is gone, the address leads nowhere, so
   no login can start by itself.
8. **Memory first** (16 GB Mac): idle agents hibernate (process ends, session resumes on the next message), list
   processes are started on demand, WebKit instead of Electron.
9. **AI Quota Bar remains the quota authority.** Baton keeps its honesty rules: stale is stale; a passed reset is unknown, not 100 %.
   What an old reading does still tell is when a window ends, and that is what the recommendation uses.
10. **Guardrails are code**, from the owner's written rules: API keys are removed from agent environments; a turn that starts using paid
    overage is stopped; agents stop at the owner's reserve; Claude Work is refused in personal projects (also through a worktree or a
    link), and personal transcripts are never copied into it.
11. **One process per session.** `ensure()` starts at most one agent per session, `retire()` waits until the old one is gone, and
    events of a replaced process are ignored. Stop is honoured in every phase, also while an agent is starting.
12. **Read-only means blocked, not asked.** Claude reviewers run in Claude Code's own macOS sandbox with writing to the project and
    the home folder denied, without edit tools and without connectors; Codex uses its read-only sandbox.
    A turn that a limit has cut off goes on after the reset (`goOn()` in `relay.ts`), as a scheduled message that everybody can see and
    cancel. Claude Code does this only in its own window, not in the mode that Baton uses, so it cannot happen twice.
13. **The core lives as long as there is a reason**: a window, a working agent, something scheduled, or phone access. Otherwise it ends
    by itself.

14. **Accounts are connected once, behind one door.** Every session gets a key of its own to an MCP server in the core with two tools:
    `connections` (what is there) and `use_connection` (use it). Behind them stand hundreds of tools of the services, which would fill
    every conversation if they were described in full. No agent's configuration is changed: the key is handed over when a session
    starts (`--mcp-config`, `thread/start`, `session/new`) and ends with its process.
15. **The rules sit in one place** (`connections/index.ts`): who may use what, whether looking is asked about, that a change is shown
    first. The question is a card like the agents' own ones (`hub.askOwner`), so it reaches the Mac and the phone the same way. A change
    is bound to what was on the card; if the target has changed meanwhile, it is not made.
16. **The services speak for themselves.** Google asks its own question before anything that others notice; Baton shows that question
    instead of a second one, once it has seen the tool ask (`Connection.asked`). Services without a tool server get a small one here
    (Overleaf, over its Git access).
17. **Git for Overleaf is Baton's own** (`overleaf.ts`): a bare copy per project in `overleaf/`, with two versions: Overleaf's, and file by
    file the one that the folder comes from. The folder is plain files. `follow()` replaces a file only if it lies there exactly as Overleaf
    last had it, so whatever is in the way counts as a change of this Mac and is merged when the folder is sent. A yes is bound to paths
    and content ids.
18. **Errors carry no logins.** Every text of a service becomes an `Http` error, and its constructor blanks out all logins that this process
    knows (`veil()` in `secrets.ts`).

## Data
`~/Library/Application Support/Baton/` (0700): `baton.db`, `core.json` (port and token of this start), `accounts.json`, `prefs.json`,
`machines.json` (added machines), `push-key.json` (signs notifications), `handoffs/`, `attachments/`, `downloads/` (files from connected
accounts, for two weeks), `overleaf/` (Git copies of the projects), `signing/` (the key that signs the app), `logs/`. SSH connections are shared through sockets in `/tmp/baton-<uid>/` (0700). Logins of connected accounts
are Keychain items named "Baton connection". Overleaf projects are folders in `~/Overleaf`.

The index is derived: a new `SCHEMA` in `db.ts` rebuilds it from the provider files, and Baton's own tables stay.

## Where it can grow
- **More services**: an entry in `connections/catalog.ts`, or nothing at all if the service has an MCP server and a sign-in page.
- **Agents on other machines.** The Claude driver talks over standard input and output, so `ssh <machine> claude …` fits its place. What
  is missing is the remote transcript (index and files) and a login on that machine.
- **A second Mac.** It already works as a machine. Two cores that share sessions would need an identity per core in the session id.
- **Other phones and tablets** work through the same gateway. A native iOS app would use the same calls.
- **Another provider**: a driver (`driver.ts`), or only an entry in `accounts.json` if it speaks ACP.
