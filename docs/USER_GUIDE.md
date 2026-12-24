# Using Baton

## The window

The icons on top: **Now** (what needs you, what works, what finished), **Relay** (comparisons, scheduled messages, links between
sessions), **Capacity**, **Insights** (tokens and API-equivalent cost), **Machines**, **Connections**. Hold the pointer over anything for its meaning.

The coloured tiles are the accounts: C1, C2, CW, CX, AG, OC. At the end of a row:

| mark | meaning |
|---|---|
| moving bars, time | working, since when |
| red dot | needs you |
| green dot | new answer |
| ring | open in a terminal, idle |
| `>_ 2` | two shell commands run in this session, also in the background |
| clock | a scheduled message, or a timer the agent has set; hold the pointer over it for the time |

## Starting work

**⌘N**, describe the task, press Return. The folder defaults to your latest project.

The recommended agent is the one whose quota expires first: the week decides, then the 5-hour window. That way the least goes unused.
Agents at their limit, or not allowed in that folder, are never recommended. The green time on the Now and Capacity pages marks the same
account.

- `@` completes file names, `/` completes the agent's own commands. Paste or drop images.
- **Separate copy** gives the agent its own Git worktree and branch, so your files stay as they are.
- **Compare** sends the request to more than one agent. Without separate copies they only read, as in a cross-check.
- In a folder where no agent has worked before, Baton asks whether you trust its files. Agents load the instructions and
  settings of a folder, and those can run commands.

From elsewhere: `open -a Baton <folder>` or `open 'baton://new?dir=~/workspace/research&prompt=…'`.

## Permission levels

| level | the agent may |
|---|---|
| Plan | read and plan, change nothing |
| Ask | read; it asks before edits and commands |
| Edits | edit files; it asks before commands |
| Auto | work on its own; it asks, or is checked automatically, when something is risky |
| Full | do everything without asking. Use it only for work you could undo |

Each tool has its own modes; Baton maps these levels to the nearest one. OpenCode follows the permissions in its own configuration.

## While it works

- Type to **steer** Claude or Codex in the middle of a turn. **⌥Return** waits until the turn is over (Antigravity and
  OpenCode always do).
- **Esc** or **⌘.** stops the turn.
- When a card asks for permission: **⌘Return** allows it once. The shortcut ignores the first half second and never acts
  while you have text in the message field. *Deny* lets you say what to do instead.
- Every message and update shows when it was sent; a line marks a new day. Hold the pointer over a step for its time.
- **⌘I** shows context use, tasks, edited files, cost and the repository's uncommitted changes. **⌃`** opens a shell in the
  session's folder, set to the session's account.

## Working with several agents

- **Cross-check** (the shield) starts an independent review by another model family. The reviewer can run commands to check things but
  cannot change your files (Antigravity asks before every change instead). *Send back* returns its findings to the original agent, which
  is told to judge each point on its merits.
- **Hand off** (the arrow) continues the work elsewhere.
  - *Whole conversation*: Claude 1 ↔ Claude 2. The other account continues the same conversation.
  - *Written brief*: any agent. The brief is taken from the transcript, uses no quota, and can be edited before sending.
- **Combine** (in a comparison) lets one agent settle the disagreements and write the best single answer.
- **Branch** continues in a copy and leaves the original alone.

## Limits and your reserve

When a limit ends a turn, the session **goes on by itself after the reset**, like Claude Code in a terminal, and for every agent whose reset
is known. It says when, and offers *Hand off* and *Don't*. The same holds after a stop at your reserve or before paid usage. Claude Work is the exception after a stop before paid
usage: it says so and waits for you. It does so up
to three times in a row, and only if the reset is less than a day away; otherwise the session offers *After reset*. Your own message, Stop,
or a hand-off takes its place. The Mac has to be awake: if it slept through the reset by more than half an hour, the session offers *Go on*.
When the time comes, Baton looks again at what it knows about the account: if a limit is still reached, it waits for that one as well, and
gives up with a note if that is more than a day away. Settings › Agents switches this off, also for what is planned already.

The clock next to the message field schedules any message: at a time, when capacity resets, or after another session finishes. If Baton was
closed at that moment, it asks instead of sending late.

**Settings › Safety › Keep Codex for me** keeps a part of the OpenAI subscription for ChatGPT, separately for the week and for the
5-hour window. Agents stop when that level is reached. Going on asks once and then holds until the window resets. Scheduled messages wait
for the reset.

## On your iPhone

**Settings › iPhone** shows what is missing. Once:

1. Install Tailscale on the iPhone and sign in with the same account as on the Mac.
2. Turn on HTTPS certificates in the Tailscale console (DNS page). This puts the Mac's Tailscale name into a public register.
3. Switch on *Reach Baton from my phone*, press *Pair a phone*, scan the code with the camera.
4. On the phone: Share › Add to Home Screen, open Baton there, enter the eight digits, allow notifications.

The phone rings when nobody is at the Mac: at once when it is locked or was not used for three minutes, otherwise when a question stays
open for a minute. Message text appears in notifications only if you allow it (gear on the Now page).

The Mac has to be awake. Baton keeps it awake while agents work, on the power adapter. *Open Baton at login* makes sure that Baton runs
after a restart. What a phone may and may not do is in [SECURITY.md](SECURITY.md).

## Connections

An account is connected once and can then be used by all agents, without changing anything in the agents themselves. Just ask for it:
*"Find the referee's mail and list what he wants"*, *"Put the runs of this week into the table"*, *"Correct the caption in Overleaf"*.

| | what you do once |
|---|---|
| **Google** | *Open Google* leads to a page that makes a personal key: any name, *Continue*, copy the client ID and the secret into Baton, *Sign in*. One sign-in covers Gmail, Calendar, Drive, Docs, Sheets, Slides and Tasks. For a second Google account do the same with that account |
| **GitHub** | *Open GitHub* leads to a new token with the permissions filled in. Choose the repositories, *Generate token*, paste it |
| **Overleaf** | Account settings › Git integration › new token. Paste it together with the address of a project. This needs an Overleaf plan with Git access; many universities have one |
| **Notion, Todoist, Linear** | sign in on their page |
| **Other** | the address of any MCP server. If it wants a login, its page opens |

- **Look** and **Change** on the page of a connection say when you are asked. *Look only* at connecting asks the service for less from the
  start.
- **A card** shows the account and the whole request: every recipient, the full text, all differences in a file. What does not fit on a
  card is not done. *Always for this file* holds in this session, for this file and this kind of change. *Details › Accounts* takes such
  permissions back. If you change a rule while a card is open, the card goes.
- **Google** asks its own question before sending, sharing and deleting. The first time for each of these, Baton asks as well, until it has
  seen that Google really does.
- **Agents** decides who may use it. Claude Work is off until you allow it, for company data.
- **Overleaf projects** also get a folder in `~/Overleaf`. Start a session there (＋) to work on a chapter with everything at hand, compile
  it, and let the agent send the result. The folder follows Overleaf file by file; a file that you have changed is left alone until it is
  sent. Files that LaTeX makes stay on the Mac. If a co-author has changed the same lines, nothing is overwritten. The folder holds plain
  files: Baton keeps what Git needs elsewhere, so a Git of your own in it changes nothing.
- Files from mails and from Drive are kept in Baton's folder for two weeks.

Sessions that run in a terminal have no connections. *Take over* brings them into Baton.

## Machines

Each card shows load, memory, graphics and the fullest disk; green, clock and red count jobs that run, wait and failed.

- **Jobs**: click one for its details and the end of its output. The bell tells you when it is over, on the Mac or the phone. *Cancel job*
  asks first.
- **Files**: click to look into texts and pictures; the arrow copies a file to Downloads.
- **Terminal**: PowerShell or Linux on the PC, a shell or tmux elsewhere. Terminals keep running while you look at something else.
- **Screen**: the PC opens in Moonlight, the handheld in Windows App, a Mac in Screen Sharing.
- **Cluster** uses the connection you open yourself. If it is closed, *Log in* opens Terminal for the one-time password.
- **Another Mac or Linux machine**: ⋯ › *Add a machine*. It has to accept your SSH key; on a Mac turn on Remote Login under Sharing.

Machines are asked only while you look, or while a job is watched. Folders marked as closed cannot be opened here.

## Sessions in Terminal

They appear by themselves, with live text. *Show* brings the window forward (macOS asks for permission the first time). *Take over*
closes the agent in the terminal and continues the same conversation in Baton. The other direction is ⋯ → *Open in Terminal*.

## Closing and quitting

Closing the window leaves Baton in the Dock. If agents work, messages are scheduled or phones may connect when you quit, Baton asks
whether to stay in the background. Idle agents go to sleep after ten minutes to free memory; their next message wakes them with the full
conversation.

## Shortcuts

| | | | |
|---|---|---|---|
| ⌘N | new session | ⌘1 … ⌘6 | Now, Relay, Capacity, Insights, Machines, Connections |
| ⌘K | search and commands | ⌘[ ⌘] | back, forward |
| ⇧⌘A | the agent that needs me | ⌥⌘↑ ⌥⌘↓ | previous, next session |
| ⌘Return | allow once | ⌘I | details |
| ⌘. | stop the agent | ⌃` | terminal |
| ⌃⌥⌘B | show or hide Baton, from anywhere | ⌘, | settings |

## If something is wrong

- **macOS asks again and again whether Baton may use a folder**: Settings › Agents › *Use all folders* opens the page of System Settings
  where you switch on Full Disk Access for Baton. Then open Baton again. The questions come from what agents do, and an agent runs with
  Baton's permissions. Without the switch macOS asks once for each place and remembers the answer.
- **No notifications on the Mac**: the Now page says so and opens the right page of System Settings.
- **An agent is not signed in**: the session shows a button that opens that account in Terminal. Sign in there with `/login`.
- **A connection wants a new sign-in**: it says so with a yellow dot. Agents go on without it until then.
- **Google says that the caller has no permission**: at the sign-in a box was not ticked, or a service is not switched on for your key.
  Sign in again, or make the key again with the link in Baton.
- **Capacity is stale**: press Refresh on the Capacity page, or check that AI Quota Bar is running (Machines).
- **The phone does not reach the Mac**: is the Mac awake, is Tailscale on (both sides), does Settings › iPhone show a problem?
- **A session looks out of date**: View → Reload.
- **Start over**: quit Baton and delete `~/Library/Application Support/Baton/baton.db`. The index is rebuilt in about ten
  seconds. Pins, names, notes, schedules and paired phones are lost; conversations are not.
- Log: `~/Library/Application Support/Baton/logs/core.log`. It contains errors and timings, no conversation text.

## Adding another agent

Any tool that speaks the Agent Client Protocol can be added to `~/Library/Application Support/Baton/accounts.json` (the file
appears after the first change to an agent in Settings), then restart Baton:

```json
{ "id": "my-agent", "provider": "acp", "label": "My agent", "badge": "MY", "color": "gray", "family": "other",
  "group": "personal", "enabled": true, "bin": "my-agent", "args": ["acp"], "history": "acp", "terminal": "my-agent" }
```

A `policy` with `allow`, `deny` and `ask` limits an account to certain folders, as for Claude Work. `metered` lists model
prefixes that bill per token.
