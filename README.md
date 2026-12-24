# Baton

A macOS app that watches, drives and coordinates AI coding agents: Claude Code (several accounts), Codex, Antigravity and OpenCode, with
the computers they work on, the accounts they may use, and a phone for the time away from the desk.

![Now](docs/images/now.png)

| A session | An agent wants to send a mail | Machines | On the phone |
|---|---|---|---|
| ![Session](docs/images/session.png) | ![Mail](docs/images/mail.png) | ![Machines](docs/images/machines.png) | ![Phone](docs/images/phone.png) |

*The screenshots show a synthetic world: scripted agents, accounts and machines. Only the load of "This Mac" is real.*

## What it does

| | |
|---|---|
| **Watch** | All sessions of all accounts in one list with their live state, also those that run in Terminal, with the commands and timers inside them |
| **Drive** | Start, continue, steer, stop and branch sessions; approve commands and edits with the diff in view; change model, effort and permission level while an agent runs |
| **Coordinate** | Hand work to another agent. Have a result checked by another model family. Send one request to several agents, compare the answers and combine them |
| **Schedule** | Send a message at a time, when an account's capacity resets, or after another session ends |
| **Use the subscriptions** | What is left, when it resets, and which account to use first |
| **Connections** | Gmail, Calendar, Drive, Docs, Sheets, GitHub, Overleaf, Notion and any other MCP server: connected once, usable by every agent. You see every change before it happens |
| **Machines** | Load, disks, graphics, Slurm jobs with their output, files, terminals and screens of other computers over SSH |
| **Phone** | Follow, answer, start and stop from an iPhone, with notifications when nobody is at the Mac |
| **Look back** | Full-text search over conversations; tokens and API-equivalent cost by day, project and model |

## How it is built

- **Core** in TypeScript on Bun: one process that knows the state of everything. Agents are reached only through their official
  interfaces (stream-json, app-server, Agent Client Protocol), so there is no scraping of terminals.
- **Interface** in Preact. The Mac window and the phone load the same bundle.
- **Shell** in Swift: window, menus, global shortcut, notifications.
- **Tests** run against scripted agents, a scripted cluster, scripted web services and a synthetic home folder. No model, network or real
  account is needed.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the design, [docs/SECURITY.md](docs/SECURITY.md) who may do what, and the
[user guide](docs/USER_GUIDE.md) how to use it.

I built Baton with AI coding agents, for my own work with them. [AGENTS.md](AGENTS.md) holds the rules they had to follow and the lessons
that cost time.

## Guardrails

- **Nothing is approved without the person.** Nothing is sent, shared or deleted in a connected account without a yes, also not by an
  agent with full access.
- **Logins stay where they belong.** Each agent keeps its own, and Baton never reads one. Logins of connected accounts are in the macOS
  keychain; agents never see them.
- **No paid surprises.** API keys are removed from every agent's environment. A turn that starts to use paid overage is stopped.
- **Reviewers cannot write.** Claude's commands run in a sandbox, Codex uses its read-only sandbox. Antigravity has no such mode and asks
  before every change.
- **Company accounts stay separate.** An account can be limited to certain folders, and raw personal conversations are never copied into it.
- **Closed folders stay closed.** Marked names (in the example setup `sealed-runs` and `embargo`) are refused on the remote machine
  itself, also behind links.
- **The phone gets nothing by default.** Every call it may make is on a list, and it needs the same Tailscale account and a pairing code.

## Build

Needs macOS 14 on Apple silicon, [Bun](https://bun.sh) and the Command Line Tools.

```sh
scripts/build.sh      # dist/Baton.app, signed with a key that is made on your Mac
scripts/test.sh       # all tests, about a minute
scripts/demo.sh       # the synthetic world of the screenshots, in a browser
scripts/install.sh    # ~/Applications/Baton.app
```

The accounts, folders and machines in `core/config.ts`, `core/machines/index.ts` and `core/systems.ts` are an example setup. Change them to
your own. Capacity readings come from [AI Quota Bar](https://github.com/MuzzyBear54/ai-quota-bar).

## Limits

- This is a personal tool, published as source code. There is no download, on purpose: it drives your own logins through the official
  command-line tools, and Anthropic does not allow offering claude.ai login in a product for others.
- The Mac has to be awake for the phone to reach it.
- A session in Terminal can be followed, branched or taken over, but not typed into.
- Agents run on the Mac. Other machines offer jobs, files, terminals and screens, but no agents.

## License

MIT, see [LICENSE](LICENSE).
