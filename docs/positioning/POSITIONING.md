# Fleetmind positioning

How Fleetmind describes itself: in the README, on the website (fleetmind.dev) and anywhere else
the project is introduced. This is the reference; the ready-to-use copy is in
[website-copy.md](website-copy.md) and [README-intro.md](README-intro.md). Every statement about
another product is backed by a source in [RESEARCH-NOTES.md](RESEARCH-NOTES.md).

**Status this is written for (2026-12-01):** the MVP is built and every acceptance criterion in
`docs/PLAN.md` has an automated test, on the milestone branches. Nothing is released, and the
manual run on two real machines (`docs/E2E.md`) has not happened yet. Until that changes, copy
says "early" and never "released", "stable" or "production-ready". Section 9 lists what may be
claimed today and what is only planned.

## 1. One-liner

> Fleetmind is an open-source conductor for AI coding agents: one chat that runs work on every
> machine you own, each machine under its own rules and its own accounts.

Short form, for titles and link previews (51 characters):

> One chat to run AI agents on every machine you own.

## 2. Taglines (pick one)

| # | Tagline | What it leads with | Weak spot |
|---|---|---|---|
| 1 | **One chat. Every machine. Your rules.** | The three promises in order: a single chat, many machines, policy you set. | Longest of the three. |
| 2 | **One mind for your fleet.** | The name itself. Short enough for a logo lockup and a social bio. | Says little without the one-liner next to it. |
| 3 | **Your machines, one conversation.** | Ownership: your hardware, your accounts, nobody else's cloud. | Does not mention rules or safety. |

Recommendation: use 1 as the headline on the website and in the README, and keep 2 as the brand
signature (next to the logo, in the footer, in the repository description). They do not compete:
one explains, the other is remembered.

## 3. Elevator pitch

**Thirty seconds:**

> Run coding agents on more than one machine and you end up with a bot per server: each signed in
> to whatever account was set up there, each asking for approval on its own, none knowing what
> the others did. Fleetmind puts one master in one chat. You say what you want; it starts a
> short-lived agent session on the machine that fits, inside the rules you set for that machine:
> which accounts may run there and what they may touch. Machines connect outbound, no agent can
> widen its own access, and the chat keeps answering while the work runs. It is open source and
> you host it yourself.

**Ten seconds:**

> Fleetmind is one chat for all your machines. A master agent runs coding agents wherever you
> allow, under rules you set per machine, and never keeps you waiting.

## 4. How it works, in five steps

1. **Start the conductor.** One service on one machine you own, with Docker or Node 22. Pair
   your chat: Telegram, or the web app the conductor serves.
2. **Add your machines.** Ask for an enrolment code in the chat and paste one command on the
   machine. The node agent installs itself, dials out to the conductor and opens no port. A new
   machine starts with a policy that allows nothing.
3. **Set the rules for each machine.** A node policy says which accounts may run there and what
   agents may do: folders, tools, secrets, how many at once. Sign each account in on the machine
   it belongs to.
4. **Ask in plain language.** The master acknowledges within seconds, opens a thread and starts
   a worker (a Claude Code session) on the allowed machine with the most headroom. You keep
   chatting; a correction or an "add this too" reaches the thread it belongs to.
5. **Get results and stay in control.** Each thread reports its progress and its result.
   Anything outside the rules arrives as an approval request in your chat. The files a worker
   produced are registered, a handoff note is kept for the next job, and the worker is cleaned
   up.

A thread is one request and everything that belongs to it; the web app shows it as a task.

## 5. Key benefits

Each benefit is paired with the mechanism behind it, so the copy can always say how.

| Benefit | What you get | How it holds |
|---|---|---|
| **One chat for every machine** | No more switching between bots, terminals and SSH sessions. Say it once; the master places the work. You can also talk to one machine or one task directly. | Placement checks policy first, then free memory and load. When no machine fits, it refuses and names the rule that failed. It never overcommits and never swaps in another account. |
| **Each machine has its own rules** | The work account runs only on the work machine, and a personal account never does. | A signed policy per machine and an allowed-machine list per account; both must agree. Checked by the conductor, by the node and by the vault. An account can be pinned so its credential never leaves one machine. |
| **A chat that never blocks** | An answer in seconds, whatever is running. A crash loses no message and no task. | Every message is stored before anything else and acknowledged within 5 seconds without the model. Work runs in threads. Slash commands work while the master is down or at its usage limit. Workers outlive a conductor crash and are re-attached. |
| **Nothing widens its own access** | An agent that wants a new secret, a wider folder or another account has to ask you. | Agents have no write path to policy. Requests reach your chat with one-time approvals bound to your identity, and every grant, denial and change lands in a hash-chained audit log. |
| **No approval prompts on each machine** | Trust is set up once, when a machine is enrolled. | Signed instructions over a mutually authenticated channel. Workers run non-interactively, with the permission mode computed from policy. |
| **Work that continues without you** | Point a loop at a task list, a checklist file or a repository's issues; it works through them one worker after another. | Backs off on usage limits and low memory, pauses after three failed attempts, and sends a daily report. Pause, resume and stop from the chat. |
| **Files and context follow the work** | You know what each job produced and where it is. An agent on another machine starts from the last handoff. | A registry of produced files with placement rules and encrypted, resumable machine-to-machine transfer. A shared note store filtered by machine and account, so work notes never reach a personal agent. |
| **Tools connected once** | An MCP server, an HTTP API or a secrets-manager CLI is set up once, not per machine. | Injected at spawn only where the machine's policy and the account allow it. Agents cannot add or widen a connection. |
| **Published as you** | Commits, pull requests and comments go out under your name, with no tool signature. | "Omit AI attribution" is on by default: a gate on every outbound write blocks attribution markers and routes that brand the output. |
| **Open and yours** | AGPL-3.0, with a commercial license for organisations that need one; self-hosted, your own subscriptions or API keys through the official CLI. | No hosted service and no account with the project. The master itself can be moved to another machine without losing a message. |

## 6. Who it is for

**A good fit:**

- A developer with two or more machines (a rented server, a desktop, a laptop, a home server)
  who already uses a coding agent and wants one place to direct it.
- Anyone with more than one account that must stay apart: a work subscription and a personal
  one, or a client's machine that may only ever use that client's account.
- People who want a backlog worked through without sitting at the keyboard for each task.
- Self-hosters who will not hand their machines or their credentials to someone else's cloud.

**Not a fit today, and the copy should not pretend otherwise:**

- Teams that need several users and roles. Multi-user is designed for, not built.
- Anyone who wants a hosted service or a native mobile app. Fleetmind is self-hosted; the phone
  experience is an installable web app plus Telegram.
- Anyone who wants an everyday assistant across many chat apps. Fleetmind runs coding-agent work
  on machines; it is not a general personal assistant.
- Fleets that are Windows only. Node agents run on Linux and macOS.
- Anyone who needs an agent other than Claude Code right now. The adapter interface is there;
  the other adapters are not.

## 7. Differentiation

**As of 2026-12-01.** Read from each project's own documentation and repository on that date;
sources and quotes are in [RESEARCH-NOTES.md](RESEARCH-NOTES.md). "Not documented" means we found
nothing in those sources, not that the feature cannot exist. These projects change weekly:
re-check before each release and move the date.

The Fleetmind column describes what is built and tested on the milestone branches, not a
released version.

### 7.1 The closest alternatives

| | Fleetmind | OpenClaw | OpenBot | Claude Code: Remote Control and Projects |
|---|---|---|---|---|
| **What it is** | Self-hosted conductor: one master agent that places coding-agent work on your machines. | Self-hosted personal assistant: one Gateway, many chat apps, paired device nodes. | Desktop and mobile app for teams of agents; each machine runs its own server. | First-party remote access and project coordination for Claude Code sessions, through the vendor's cloud. |
| **One chat to many machines** | Yes. The master picks an allowed machine by free memory and load, or you name one. You can also chat with one machine or one task directly. | Yes. The Gateway forwards shell commands, or whole session turns, to paired nodes. A command sent to a node runs synchronously, with no background process session. | Partial. One client lists every server of your account and you pick the server. Delegation is documented between agents on the same server. | Partial. Remote Control lists the sessions of every machine and you pick one. Projects (public beta) add a coordinator; for work on your own computer you pick the folder. |
| **Outbound-only nodes** | Yes. Nodes dial out and open no port. The conductor needs one HTTPS address the nodes can reach. | Yes for nodes. The Gateway listens on loopback by default and is reached over an SSH tunnel, a private network or a public HTTPS address. | Yes. Nothing listens. Devices meet through an account and signalling service, run by the vendor by default and self-hostable, then connect peer to peer or through a relay. | Yes. Outbound HTTPS to the vendor only. The relay cannot be self-hosted, and transcripts are stored on the vendor's servers. |
| **Per-machine policy and accounts** | Yes. A signed policy per machine lists the accounts that may run there and what agents may touch. A new machine allows nothing. An account can be pinned to one machine. | Policy: yes, with command allowlists and approvals per node and tool policy per agent. Binding an account to a machine: not documented; model credentials belong to the Gateway. | Per agent, not per machine: ask first, full access or workspace only, with full access as the documented default. Sign-ins are per server. A rule that forbids an account on a machine: not documented. | Partial. Each machine keeps its own settings and permission files. Nothing binds a given subscription to a given machine. |
| **Subscription or API key** | Both, through the official Claude Code CLI: sign in on the machine, or keep an API key in the vault. Claude Code is the only agent supported today. | Both. API keys, ChatGPT sign-in, reuse of a Claude Code login, and local agent CLIs as back ends. | Both. Reuses the sign-in of many agent CLIs, or API keys and local models. Also sells prepaid credits. | Subscription only; API keys are not supported for Remote Control. Claude Code only. |
| **A chat that never blocks** | Yes. Messages are stored, then acknowledged within 5 seconds without the model. Work runs in threads, follow-ups reach the running thread, and commands work while the master is down. Workers outlive a conductor crash. | Yes. Queue modes for messages that arrive mid-run, background sub-agents, and accepted messages that survive a crash. An interrupted run is not replayed after a restart. | Yes. A message queue per agent with crash-safe persistence, side threads, and a limit on parallel threads per server. | Yes, with limits. Project threads run in parallel; a crashed served session starts again on the next message. |
| **Artifact placement** | Yes. A registry of every file workers produce, placement rules per file, account and machine, and encrypted, resumable transfer between machines that the relay cannot read. | Partial. A plugin reads and writes files on a node inside per-node path allowlists, through the Gateway. No registry. | Partial. A workspace per agent, a shared folder and checksummed transfers. A placement policy per file: not documented. | Partial. Files a thread produces are listed in the project. No transfer between machines. |
| **Shared context** | Yes. One note store with search. A worker starts with the project's notes and the last handoff, and must leave its own. Notes are filtered by machine and account. | Partial. Markdown memory with search, per agent, on the Gateway. Sharing between agents needs an explicit shared folder. | Partial. Memories per agent and per channel, inside one server. | Partial. Cloud threads share project memory; a thread on your machine gets the instructions, not the memory. |
| **Connectors** | Yes, first slice. An MCP server, an HTTP API or a secrets-manager CLI is connected once and injected only where the machine's policy and the account allow. Sign-in (OAuth) connectors are planned. | Yes. A skills registry, plugins and MCP servers with sign-in, allowed or denied per agent; a node can host its own. | Yes. MCP servers, a skills marketplace, a built-in browser, computer use, chat bridges and webhooks. | Yes. Account-wide connectors; a thread on your machine uses that machine's MCP servers. |
| **AI attribution control** | Yes, on by default. A gate on every outbound write (git push, issue trackers, API and MCP calls) blocks attribution markers and branded routes. | Not documented as a setting. Commit trailers credit the people who steered the session; a reply prefix per channel is optional. | A switch. Agents add the product as a commit co-author by default; one setting turns it off. | Yes. Settings change or hide commit and pull-request attribution; a co-author trailer is the default. |
| **Licence and hosting** | AGPL-3.0, or a commercial license. Self-hosted. No hosted service. | MIT. Self-hosted. No paid tier and no hosted service. | Source-available, not open source: free for personal use, paid licence for commercial use. Self-hosted, or the vendor's hosted servers. | Proprietary. Vendor cloud. Needs a paid plan. |
| **Mobile and web** | Installable web app with push notifications, and Telegram. No native app. | iOS and Android apps, an installable web UI with push, and many chat apps. | iOS (with a watch app), Android, a web client, a browser extension and desktop apps. | Web, iOS, Android and desktop apps. |
| **Voice** | Not yet. Planned: voice messages transcribed, optional spoken replies. | Yes. Wake word, talk mode, voice notes and spoken replies. | Yes. Dictation, spoken replies and a voice conversation mode. | Partial. Dictation in the terminal. |

### 7.2 Other self-hosted options

Y = yes, P = partial, N = no, n.d. = not documented in the sources read.

| | Hermes Agent | HAPI | Happy | Omnara | Paperclip |
|---|---|---|---|---|---|
| **What it is** | Personal agent with a messaging gateway and remote terminal back ends | Self-hosted hub with a runner per machine, for many agent CLIs | Mobile and web client for coding-agent sessions | Agent platform with its own agent loop | Dashboard that runs a "company" of agents |
| One chat to many machines | P: one remote host per profile over SSH; gateways can message each other | Y: you pick the machine per session; sessions can message and start peers | P: a daemon per machine; you pick; no coordinator documented | Y: one agent can use several machines (not coding CLIs) | Y: agents run on the host, on SSH targets or in cloud sandboxes; dashboard first, chat experimental |
| Outbound-only nodes | N: each remote host accepts SSH, or each peer exposes its API | Y for runners; the hub is reached through a relay, a tunnel or an open port | Y: everything dials out to a relay, self-hostable, end-to-end encrypted | Y: a daemon dials out to a self-hostable control plane | N: every target accepts SSH from the server |
| Per-machine policy and accounts | P: config, keys and approvals per machine and profile; no central rule | P: a runner limits the folders it exposes; no account rule | n.d. | Y for machines: grants per project, tools set to run, ask or block | P: credentials per agent or per environment |
| Subscription or API key | Both | Both, as each agent CLI is signed in | Subscription, through the agent CLIs | API keys only | Both, through the agent CLIs |
| A chat that never blocks | Y: delegation returns at once; replies are kept in a durable ledger | P: sessions and messages are stored; crash recovery n.d. | P: the phone catches up after being offline; crash recovery n.d. | Y: every step is saved; agents resume after a crash | P: work runs as asynchronous runs; chat is experimental |
| Artifact placement | P: changed files sync back at session end; no registry | P: file browsing and attachments; no registry | n.d. | P: attachment storage; no placement policy documented | P: the working tree travels to SSH targets and back; artifacts on the roadmap |
| Shared context | P: memory per profile | P: a session can read a peer's recent messages | n.d. | Y: memory stores shared between agents, read or read-write | P: issues and documents; memory in progress |
| Connectors | Y: MCP, skills, plugins per profile | n.d. beyond its own peer tools | n.d. | Y: credentials stored once, shared per project | Y: services and MCP servers, set to allowed, ask or off |
| AI attribution control | n.d. | Adds its own commit co-author line by default | Adds its own commit co-author line by default | n.d. | n.d. |
| Licence and hosting | MIT; self-hosted, or the vendor's paid plans | AGPL-3.0; self-hosted; native apps are paid | MIT; relay run by the project or self-hosted | Apache-2.0; self-hosted or the vendor's cloud | MIT; self-hosted; a cloud version has a waitlist |
| Mobile and web | Desktop apps, a browser app, many chat apps | Web app (installable), a Telegram mini app, native apps | iOS, Android, web and desktop apps | Web console and chat apps | Web app (installable) |
| Voice | Y | Y | Y | n.d. | n.d. |

Looked at and left out because they work on one machine: NanoClaw (one host process, agents in
containers), Gas Town (a terminal workspace for many agents), Conductor (parallel agents on a
Mac), Vibe Kanban (local agents in parallel) and opencode's mobile pairing (one computer per
pairing).

### 7.3 Where the alternatives are stronger

Say this plainly when asked; it is what makes the rest believable.

- **OpenClaw** is far more mature and far more widely used. It talks through dozens of chat apps,
  has native phone apps and voice, and works with many model providers.
- **OpenBot** has polished native apps on every platform, drives many agent CLIs, has voice, a
  browser extension and computer use, and needs no network setup at all.
- **Claude Code's own features** need nothing hosted, come from the vendor of the agent, and
  include cloud sessions and phone apps.
- **Hermes Agent and HAPI** support many more providers or agent CLIs and have voice today.
- Fleetmind runs one agent CLI, speaks through Telegram and its web app, has no native app and no
  voice yet, and has not had a release.

### 7.4 Where Fleetmind is different

Points 1, 3 and 5 were not found in any of the sources read, as of the date above. Points 2 and
4 exist elsewhere in some form; the difference is how far they go. None of this is a licence to
write "the only".

1. **A rule for which accounts may run on which machine**, enforced in three independent places,
   with credentials that can be pinned to one machine and never held by the control plane.
2. **A never-blocking chat that is tested, not hoped for**: a receipt within 5 seconds that does
   not depend on the model, a build that fails if triage can wait on a worker, and tests that
   kill the master and the conductor mid-conversation and count the messages afterwards.
3. **A registry and a placement policy for produced files**, with transfer between machines that
   the relay in the middle cannot read.
4. **Context that respects the same boundaries as the machines**: notes carry a classification,
   and search filters by machine and account before it ranks.
5. **An attribution gate on every outbound write, on by default.** Several of the tools above
   add their own co-author line to commits unless you turn it off.

### 7.5 Rules for using the comparison

- Always carry the date. Re-check the sources before each release.
- Prefer "Fleetmind does X" to "Y cannot do X". Never "the only", "the first" or "unlike all
  others".
- Name a product only for a fact its own documentation states. An absence is "not documented".
- No links to other products and no quotes from them in marketing copy. Sources stay in the
  research notes.
- Lead with the strengths of the alternative when a reader asks "why not just use Y?".

## 8. FAQ

**Is Fleetmind a hosted service?**
No. You run the conductor on a machine you own, and node agents on the others. There is no
account with the project and nothing is sent to it.

**Which agents does it run?**
Claude Code today, through the official CLI. Agents plug in through an adapter interface with a
contract test kit; adapters for other agent CLIs are planned, not built.

**Do I need an API key?**
No. A worker can use your subscription, signed in on the machine through the provider's own
flow, or an API key kept in the vault. You choose per account. Use each subscription within its
provider's terms: your own accounts, on your own machines, through the official CLI. An API key
is the option with no terms question.

**Do I have to open ports on my machines?**
Not on the nodes: they only dial out. The conductor needs one HTTPS address the nodes can reach,
behind a reverse proxy or a tunnel.

**What happens if the master, or the whole conductor, crashes?**
Messages are stored before they are acknowledged, so none is lost. Workers keep running on their
machines and are re-attached to their threads on restart. While the master is down, receipts,
slash commands and thread reports still work.

**Can the master give itself more access?**
No. The master and the workers can only ask. A new secret, a wider folder, a higher permission
tier or another account arrives as a request in your chat, and only your approval changes
anything.

**How is a machine protected from a misbehaving agent?**
Each worker gets its own directories, a scrubbed environment and only the secrets it was
granted. Where the machine has one, it also runs inside an OS sandbox (bubblewrap on Linux,
sandbox-exec on macOS). The security model lists what this does not cover, such as a worker that
holds a secret and has open network access.

**How is it different from OpenClaw, OpenBot or Claude Code's Remote Control?**
They overlap, and each is stronger somewhere (section 7.3). Fleetmind is narrower: it is built
around rules per machine, accounts that stay where you put them, and a chat that keeps working
whatever the agents are doing.

**Is there a mobile app?**
The web app installs on a phone like an app and sends push notifications for approvals and
finished tasks. Telegram works too. A native app is not planned.

**Does it understand voice messages?**
Not yet. Transcribing voice messages and optional spoken replies are planned.

**Does it work on Windows?**
Node agents run on Linux and macOS today. Windows is planned.

**Can a team use it?**
It is built for one operator. The data model leaves room for more users; nothing for teams is
built.

**What does "Omit AI attribution" do?**
It keeps tool signatures out of what is published under your name: commit trailers, "generated
with" lines, bot authorship, "via app" labels. It is on by default and can be turned off per
machine or per project. Where a destination requires such a label, Fleetmind asks you instead of
deciding.

**Is it ready for production?**
It is early. The MVP is built and tested, with no release yet.

**What is the licence?**
AGPL-3.0-only. A commercial license is available for organisations that do not want the AGPL obligations (see `COMMERCIAL.md`).

## 9. What may be claimed

**Say it today** (built, with automated acceptance tests, not yet released): one master and one
chat over Telegram and the web app; node agents on Linux and macOS, outbound only; enrolment by
one-time code; node policies, account lists and pinned accounts; the three enforcement points;
access requests and approvals in the chat; the never-blocking chat and crash recovery; placement
by memory and load; continuous mode; the artifact registry, placement and encrypted transfer;
shared context with handoffs; MCP, API and secrets-manager connections; settings per machine and
project; Omit AI attribution; projects, task history, model per chat and task; pausing a machine
and moving its work; moving the master; the installable web app with push and passkey sign-in.

**Say it as planned** (approved, not built): voice messages; a theme switch; languages other
than English; one-tap Telegram setup; encrypted off-machine backups with a recovery key; action
cards in the chat; a usage meter per account; custom MCP connections from the web app; sign-in
(OAuth) connectors; adapters for other agent CLIs; Windows nodes; a public roadmap.

**Do not say:** "released", "stable", "production-ready"; "the only" or "the first"; "works with
any agent"; "sandboxed everywhere" (a sandbox is used where the machine has one); "blocks
network exfiltration" (network rules are not enforced by the operating system); "zero
configuration" (the conductor needs an HTTPS address); anything about teams.

**Words.** Use: master, node (or "machine" in marketing copy), worker, thread (or "task" where
the web app says so), policy, account, conductor. Avoid: swarm, AI employees, autonomous
workforce, military-grade, revolutionary, effortless.
