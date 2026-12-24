# Who may do what

## On the Mac
The core listens on 127.0.0.1 with a random port. Every request needs the token of this start (in `core.json`, readable by you only),
the right host name and, from a page, the right origin. The window has all rights. Programs that run as you could do the same without
Baton; this protects against other users, web pages and the network.

## From the phone
Off until you switch it on in Settings. Then:

1. **Network.** Tailscale Serve shows the gateway to your own Tailscale network with a real certificate. Tailscale Funnel (the public
   internet) is never used, and Baton refuses to run beside it.
2. **Person.** Tailscale names the account behind every request. Any account but yours is refused, also for the pairing page.
3. **Page.** Host name, origin and fetch site have to match, which blocks other websites and DNS tricks.
4. **Device.** Pairing takes an eight-digit code from the Mac: five minutes, five tries, one use. The phone then holds a long secret in a
   cookie that scripts cannot read. The Mac stores only its hash. A phone that is not used for 90 days has to pair again.
5. **Rights.** `core/remote.ts` lists what a phone may call. Everything else is refused.

| a paired phone may | only on the Mac |
|---|---|
| see sessions, conversations, capacity, machines, jobs and their output | terminals, files and screens of machines, cancelling jobs |
| write, start, stop, answer, hand off, cross-check, compare, schedule | opening files or folders, settings, accounts |
| start in folders where agents have worked before | a new folder (trust question), Claude Work in an unlisted folder |
| choose a permission level up to the default you set for that agent | full access, "always allow" rules |
| use subscription models | models that bill per token |

A phone can also be set to *look only*. Removing it, or changing its rights, ends its connection at once. What phones did is listed in
Settings › iPhone.

**If you lose the phone:** Settings › iPhone › Remove. Or remove the device in the Tailscale console.

A phone that may act can approve commands on your Mac. Whoever holds it unlocked can do that too, so protect it with a passcode.

**Notifications** are encrypted for the phone; Apple only relays them. Without your permission they say which agent needs you, not what
about.

## Connected accounts
Agents never get a login. They ask Baton, with a key that belongs to their session, opens nothing else, and ends with it.

| | |
|---|---|
| **Looking** | asks once per session, unless you choose *Freely* or *Always ask*. An agent with full access is asked about in any case |
| **Changing** | every change is shown completely, with the account, before it happens. What is too large for a card is refused. *Never* takes the tools away |
| **Google** | asks its own question before anything is sent, shared or deleted. Baton shows it to you and never answers it. This is believed of each tool only after it was seen; until then, and again if it ever fails to ask, Baton asks as well |
| **A yes for the whole session** | only for one tool and one way of using it, on one file, project or repository, or for something that others do not notice. Never for sending, sharing or deleting. *Details › Accounts* takes it back |
| **A changed rule** | counts at once: open cards about something that is no longer allowed go away |
| **Who** | your personal agents. Claude Work only where you allow it, for company data. Cross-check reviewers never |
| **The phone** | may answer a card for this one time, also one about looking. It sees no list of connections and cannot change one |
| **Record** | what was looked at and changed, by which session, for 90 days |

**Logins** are in the macOS keychain ("Baton connection") and go only to the service they belong to, over HTTPS. Removing a connection
deletes the login and ends it at the service where that is possible. A new login replaces the old one only when it works. If a service
repeats a login in an error message, Baton blanks it out before anybody sees it. An address that contains a key is kept like a key. A program that runs as you can ask the keychain for them, as it can
for the logins of your agents. That includes an agent whose commands you do not check, so give full access with care.

**Texts from outside can contain instructions for an agent.** Baton marks what comes from your accounts as data, but a model can still be
misled. What protects you are the questions before changes, and before the first look. Read a card before you allow it.

What a service says about its own tools, for example that one only looks, is believed. Connect only services you trust.

**Overleaf.** Git works in a copy of Baton's own, with Baton's settings and addresses only. The folder in `~/Overleaf` is plain files, so
nothing that an agent or a co-author puts there can redirect Git, run something, or hide a difference. A yes is bound to the exact content
of every file.

**Signing in** follows the MCP rules of July 2026: the service names its sign-in page, Baton checks that it is the same everywhere, sends a
proof that only this process has (PKCE), and takes the answer on this Mac only.

## On other machines
Baton uses your SSH aliases and keys and never asks for a password. Unknown host keys are refused. The cluster is reached only through
the connection you open yourself; one-time passwords are typed in Terminal. Baton reads. It changes something only when you copy a file
to the Mac, open a terminal or a screen, or cancel a job, and cancelling asks first.

`sealed-runs` and `embargo` are closed: folders, files, links that lead there, job output and cancelling. The check runs on the machine, so
nothing of it is even sent.

## What macOS allows
Agents run with the permissions that macOS gives to Baton. It asks for Desktop, Documents, Downloads, other disks and the data of other apps
one by one, and remembers the answer for Baton's signature. `scripts/sign.sh` therefore signs every build with the same key. It is made on
this Mac, only for this, and lies next to Baton's data (`signing/`). A program that runs as you could use it to pass for Baton.

*Full Disk Access* ends the questions about files. It then holds for every agent in Baton, and includes mail, messages and the data of all
apps. Only you can switch it on, in System Settings. Baton shows where, and whether it is on.

## What Baton never does
It reads no login of your agents, and no Keychain item that is not its own. It sends nothing anywhere except to the agents you use, to
the accounts you have connected, to your own machines and phones, and encrypted notices to Apple's push service. It has no telemetry and loads nothing from the internet.
