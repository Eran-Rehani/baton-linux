# AGENTS.md: Baton

Personal Mac app that watches, drives and coordinates the owner's AI coding agents. Read `docs/ARCHITECTURE.md` first.

## Hard rules
- **Provider data is read-only.** Never write to `~/.claude*`, `~/.codex`, `~/.gemini`, OpenCode's database or AI Quota Bar's
  folder. The only exception is `relay.ts` → `handoff` mode `move`, which copies one transcript between personal Claude profiles.
- **No credentials of the agents.** Never read, log or send their logins, keys or Keychain items. From Claude's account files only the
  price list (`additionalModelCostsCache`) is read.
- **Logins of connected accounts** live in the Keychain through `core/connections/secrets.ts` and nowhere else: never in a file, the
  database, the log, a command line, an answer to an agent, a window or a phone. They are sent only to the service they belong to.
- **Subscriptions only.** `agentEnv()` removes API-key and gateway variables for every child process. Do not add a way around it.
  Pay-per-token models need a confirmation; paid overage stops the turn.
- **Claude Work** (`group: "institutional"`): policy checks belong in the core (`policy.ts`), on every path that starts or continues
  work or sends content. The interface only explains them. Raw personal transcripts never enter that profile.
- **Official interfaces only**: stream-json, app-server, ACP. No terminal scraping, no private sockets or key files.
- **Nothing is approved without the person.** Never add automatic answers to permission requests. This includes the questions that a
  connected service asks itself: they are shown as they come.
- **A connected account is changed only through `use()`** in `core/connections/index.ts`, which asks first. What is on the card is what is
  sent: cards are never cut (`CARD` refuses what is too large), and a lasting yes names account, tool, way of using it and target. The company's account gets a connection only by an explicit yes, reviewers never.
- **Phones get nothing by default.** A call reaches a phone only through a rule in `core/remote.ts`, with every parameter checked and the
  answer trimmed. Trust questions, money, lasting permission rules, full access, terminals, files and settings stay on the Mac.
- **Never switch on Tailscale Serve, Funnel or certificates yourself**, also not for a test. Tests use `tests/phone-proxy.ts`.
- **Other machines**: only through `core/machines/ssh.ts` (no passwords, known hosts only, the cluster only through the owner's open
  connection). Values travel as Base64. Paths with `sealed-runs` or `embargo` are closed; keep the check on the machine and in the tests.
- **System monitors and machine probes only read.**
- Commit locally when asked to work on Baton; never push or publish without a new, explicit request.
- **Git for Overleaf** runs only through `raw()` in `overleaf.ts`: never in the folder's own Git, never with the Mac's Git settings.
- **macOS permissions are the owner's.** Never edit the TCC database or click such a question away. `scripts/sign.sh` keeps the signature.
- Tests never touch the real Keychain (`BATON_SECRETS`), browser (`BATON_OPEN`) or services (`BATON_SERVICES`, `BATON_OVERLEAF`).
- When testing, never print or screenshot the owner's real sessions. Use `tests/home.ts` (synthetic home) and the scripted agents.

## Layout
`core/`: `api` (all calls), `server` (Mac door), `gateway` + `remote` + `devices` + `push` + `away` + `tailnet` (phone door), `hub` (live
state), `*-driver`/`codex`/`acp` (agents), `claude-index`/`opencode-db` (history), `activity` (running commands, timers), `relay`, `quota`,
`advice` (which subscription first), `policy`, `systems`, `machines/`, `connections/` (other accounts: `catalog` services, `connect` sign-in,
`index` rules and requests, `door` the tools agents get, `client` + `mcp` the protocol, `overleaf` over Git) · `ui/` Preact, the same bundle for Mac and phone (`isPhone`) ·
`shell/` Swift window and icon · `tests/` · `scripts/`

## Work on it
`scripts/dev.sh` runs the core from source with its own data and prints a browser link. `scripts/test.sh` runs everything
in under a minute; the interface tests need a fresh `scripts/build.sh`. `scripts/demo.sh` starts a synthetic world (agents, machines, a
paired phone) and prints two addresses for a browser; `scripts/screenshots.sh` takes the pictures of the documentation from it.
`tests/native.sh` opens the real window for some seconds: run it when nobody uses the Mac.

## Lessons that cost time
- `x ??= (async () => { try … finally { x = null } })()` hangs forever if the function ends before its first await. Use `shared()`.
- One process per session: start agents only through `ensure()`, stop them only through `retire()`. Late events of a replaced process
  must not reach its successor (`sink()` checks this).
- Animation frames and `useEffect` stall in hidden windows. Transcript updates have a timer fallback; keep it.
- Swift starts the core with a clean signal mask. Without it, agents and their commands ignore SIGTERM.
- `USER` must be set for agents: Claude Code looks up its login by user name.
- A reply of the Codex app-server can be over 100 MB on one line. Parse bytes, page histories, and copy slices of large strings (`own()`).
- `claude -p` skips the folder-trust dialog, so Baton asks itself (`trusted()` in `hub.ts`).
- Screen captures are blank while the Mac is locked. Use `BATON_SELFTEST=<file.png>` instead.
- An effect can run after the click it must not overrule. Remember a person's choice in a ref, not in state read by the effect.
- "The window shows it" does not mean that somebody is there. Notices are always reported and marked as seen; `away.ts` decides.
- A suspended phone cannot say goodbye: presence of phones expires, and calls carry keys because the answer may be lost.
- macOS answers a notification request that nobody sees with a lasting "no". Ask only after a click.
- The Keychain tool reads lines of 4096 characters and cuts the rest without an error. `secrets.ts` stores pieces and reads them back.
- Claude Code gives up a tool call after five minutes without a sign of life. The door sends one every 15 s while the owner decides.
- Google's servers refuse to send, share or delete for programs that cannot show Google's own question (`onInput`).
- An ad hoc signature is a new app to macOS with every build, and all permissions are gone. Sign with the same key.
- `codesign` finds a key only in keychains on the search list. An own `HOME` for the command gives it an own list.
- `body.cancel()` does nothing while a reader holds the stream. Use `pieces()` in `http.ts`, which has the time limits too.
- A Mac takes `é` in two spellings, and `a.tex` and `A.tex`, for one file; Git and Overleaf do not. Compare names folded (`snapshot()`).
- `git clone` or `push` with the Mac's settings reaches the real Keychain, also in a test. Set `GIT_CONFIG_NOSYSTEM`.
- The tools of Google alone are 800 kB of descriptions. Agents get two tools and look up the rest.
- WebKit slows the timers of hidden pages to one second; long interface tests take longer for that reason only.
- Class names in `styles.css` are global. `.off` and `.go` once hit two different things.
- A test that expects "at 01:30" passes by day and fails from 22:00, when that is tomorrow and the text names the day. Before saying
  "all tests pass", run them once more under another clock: `TZ=Europe/Moscow scripts/test.sh`.
- "Is Baton busy?" for a script is `active()` in `hub.ts`, not only who works now: a timer of an agent dies with its process.
