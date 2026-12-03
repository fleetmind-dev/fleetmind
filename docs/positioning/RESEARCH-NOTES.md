# Research notes: the alternatives

Working notes behind section 7 of [POSITIONING.md](POSITIONING.md). They hold the sources; they
are not marketing copy, and nothing here is quoted on the website or in the README.

**Checked on 2026-12-01.** Every project below changes weekly. Before a release, re-read the
sources marked with a check mark and move the date in POSITIONING.md.

## How this was checked

- Primary sources only: each project's documentation, the README and docs folder of its
  repository, its official site and store listings, and the GitHub API for licence, latest
  release and stars. No blog posts, reviews or forum threads.
- Two passes. First a full read per product against the twelve dimensions of the comparison.
  Then a spot-check of the statements the comparison leans on, by fetching the named file again
  and finding the sentence; those rows carry a check mark (✓).
- Quotes are verbatim and short. "Not documented" means nothing was found in the files listed
  for that product; it does not mean the feature cannot exist.
- No tool was installed or run. Nothing here is a test result.
- Repository docs were read from the default branch on the date above. Where a project also
  publishes a docs site, the rendered pages were not compared with the repository files.

## Snapshot

| Product | Repository | Licence | Latest release | Stars |
|---|---|---|---|---|
| OpenClaw | `openclaw/openclaw` | MIT ✓ | v2026.11.12, 2026-11-29 ✓ | about 395,000 ✓ |
| OpenBot | `nightly-labs/openbot` | PolyForm Noncommercial 1.0.0 ✓ | v0.81.3, 2026-11-30 ✓ | about 13,000 ✓ |
| Claude Code | proprietary; docs at `code.claude.com/docs` | proprietary | CLI v2.1.333, 2026-11-30 | n/a |
| Hermes Agent | `NousResearch/hermes-agent` | MIT ✓ | v0.23.5, 2026-11-28 ✓ | about 267,000 ✓ |
| HAPI | `tiann/hapi` | AGPL-3.0 ✓ | v0.36.7, 2026-11-24 ✓ | about 5,500 ✓ |
| Happy | `slopus/happy` | MIT ✓ | CLI 1.2.5, 2026-09-22 | about 25,000 ✓ |
| Omnara | `omnara-ai/omnara` | Apache-2.0 ✓ | v0.2.29, 2026-11-26 | about 3,500 ✓ |
| Paperclip | `paperclipai/paperclip` | MIT ✓ | v2026.1117.0, 2026-11-18 | about 118,000 ✓ |
| NanoClaw | `nanocoai/nanoclaw` | MIT ✓ | v2026.11.0, 2026-11-20 | about 31,000 ✓ |
| Gas Town | `gastownhall/gastown` | not checked | v1.2.1, 2026-06-06 | about 19,000 |

File paths below are relative to `https://github.com/<repository>/blob/<default branch>/`.

## OpenClaw

Self-hosted personal assistant. One Gateway receives chat messages, runs the model and routes
tool calls; phones and other computers pair with it as nodes.

| Dimension | Finding | Source and quote |
|---|---|---|
| One chat to many machines | Yes. A paired node can run shell commands for the Gateway, and can host whole session turns. Nodes are peripherals: messages never land on them. A command sent to a node is synchronous and gets no background process session. | `docs/nodes/index.md` ✓: "Nodes are **peripherals**, not gateways: they don't run the gateway service, and channel messages (Telegram, WhatsApp, etc.) land on the gateway, not on nodes." `docs/nodes/node-host.md`: "The model still talks to the **gateway**; the gateway forwards `exec` calls to the **node host** when `host=node` is selected." `docs/gateway/background-process.md` ✓: "Remote `host=node` execution ignores `background`/`yieldMs`. [...] The call returns output without a process `sessionId`." |
| Network direction | Nodes dial out to the Gateway WebSocket. The Gateway binds to loopback by default; it is reached over an SSH tunnel, a tailnet or a public HTTPS origin. Pairing has two layers: device pairing, then approval of the commands a node declares. | `docs/gateway/remote.md` ✓: "**Nodes** (iOS/Android and other devices): connect to the Gateway **WebSocket** (LAN/tailnet or SSH tunnel)." `docs/nodes/node-host.md`: "If the Gateway binds to loopback … remote node hosts cannot connect directly. Create an SSH tunnel" |
| Per-machine policy and accounts | Policy per node: yes. Account bound to a machine: not documented. Credentials belong to the Gateway; the only machine-tied login is implicit, when a node hosts a turn with its own CLI. | `docs/nodes/node-exec.md`: "Exec approvals are **per node host**." `docs/gateway/remote.md` ✓: "The Gateway owns sessions, auth profiles, channels, and state; everything else is a client." `docs/providers/anthropic.md`: "Each turn runs the node's real `claude -p` process using that node's Claude files and login." |
| Subscription or API key | Both. Subscription use through a local CLI login is described as allowed again; an API key is still the recommended path for production. | `docs/concepts/oauth.md` ✓: "this usage is allowed again, so OpenClaw treats Claude CLI reuse and `claude -p` usage as sanctioned [...] API key auth is still the safer recommended path." `docs/gateway/cli-backends.md`: "OpenClaw can run agent turns through a local AI CLI, such as Claude Code or Gemini CLI" |
| Chat stays responsive | Yes. Queue modes (steer, followup, collect, interrupt), background sub-agents, durable rows for accepted inputs. After a restart an interrupted run is not replayed. | `docs/concepts/queue.md` ✓: "Their durable rows also retain custody after a crash, without needing a shutdown marker." `docs/gateway/restart-recovery.md` ✓: "the Gateway does not reconstruct or replay the old execution." `docs/tools/subagents.md`: "Parallelize research, long tasks, and slow tool work without blocking the main run." |
| Files | Partial. A File Transfer plugin lists, fetches and writes files on a node inside per-node path allowlists. No registry of produced files and no node-to-node transfer was found. | `docs/nodes/file-transfers.md` ✓: "By default, unary reads and writes have a 16 MiB transfer limit." and "`policyVersion: 2` is required for these positive path rules." |
| Shared context | Partial. Markdown memory per agent, searched with embeddings and keywords, held on the Gateway. | `docs/concepts/multi-agent.md`: "each agent searches only its own configured memory … Put intentionally shared Markdown in an explicit shared `memory.search.extraPaths` directory" |
| Connectors | Yes. Skills registry, plugins, MCP servers; allow and deny lists per agent; MCP servers and skills can be hosted on a node. | `docs/nodes/mcp-and-skills.md`: "Configure MCP servers in `openclaw.json` on the node machine, not on the Gateway" |
| AI attribution | No setting found that adds or strips AI attribution. Commit trailers credit the humans who steered the session. A reply prefix per channel is optional. | `docs/concepts/user-model.md` ✓: "commits created from that run receive your exact `Co-authored-by` trailer. Commits and pull requests then visibly credit who worked on the session." |
| Licence and hosting | MIT, self-hosted, no hosted version. | `README.md` ✓: "developed in the open by the OpenClaw Foundation, an independent 501(c)(3)." The first pass also read "has no paid tier, hosted service, or token" there. |
| Mobile and web | iOS and Android companion apps (they are nodes with chat), a browser Control UI that installs as a web app with push, many chat channels. | `docs/platforms/android.md`: "Role: companion node app (Android does not host the Gateway)." `docs/web/notifications.md`: "install the Control UI with **Share → Add to Home Screen**." |
| Voice | Yes. Wake words, talk mode, voice-note transcription, spoken replies as voice messages. | `docs/nodes/voicewake.md`: "Wake words are **one global list owned by the Gateway**" |

Worth knowing when writing copy: the remote-access page calls the Gateway "the master"
(`docs/gateway/remote.md` ✓: "OpenClaw runs one Gateway (the master) on a host and connects every
client to it."). The word is not ours alone.

## OpenBot

Desktop app, with phone, web and browser-extension clients, for running persistent agents. Each
machine runs its own server (the desktop app, a headless Linux install or Docker); a client
signed in to an account sees all servers of that account.

| Dimension | Finding | Source and quote |
|---|---|---|
| One chat to many machines | Partial. One client lists every server of the account; the user picks the server. Delegation is described between agents found with `list_agents` on the same server. No cross-server delegation, messaging or shared channel was found (searched for "another server", "cross-server", "federat", "across servers"). | `docs/self-hosted-server.md` ✓: "The phone then shows all servers of the account." `docs/architecture/agents.md` ✓: "calls `openbot.list_agents` first and delegates to a teammate whose name, title or description covers the work" |
| Network direction | No inbound port. The host keeps its API on loopback; a signalling service sets up WebRTC, with a TURN relay as fallback. The account service and signalling are run by the vendor by default and can be self-hosted. | `docs/self-hosted-server.md` ✓: "The server publishes no port." `README.md` ✓: "Signal carries only connection setup messages" and "It does not carry chats, files, commands, or remote desktop media." `docs/self-hosting.md` ✓: "Use it when you do not want `api.openbot.run` and `signal.openbot.run` to carry your account and connection set-up." |
| Per-machine policy and accounts | Per agent, not per machine: Ask first, Full access, or Workspace only. Only the user can widen. Provider sign-ins belong to each server. No setting that forbids an account on a machine was found. | `README.md` ✓: "Agents run with `danger-full-access` and `approvalPolicy: never`. They can read and modify files, run commands, use the network [...] without per-action confirmations after the explicit first-launch consent." `docs/architecture/agents.md` ✓: "only the user moves an agent between Ask first and Full access" |
| Subscription or API key | Both. Drives local agent CLIs with their own sign-in; also API-compatible endpoints and local models. Sells prepaid credits (what they pay for was not verified). | `README.md` ✓: "OpenBot uses the existing local CLI login. It does not copy provider credentials." |
| Chat stays responsive | Yes. | `README.md` ✓: "FIFO message queues with pause, resume, cancellation, and crash-safe persistence." |
| Files | Partial. A workspace per agent, a shared folder, managed transfers with checksum manifests, files returned into the chat. No placement policy per file was found. | `README.md`: "`~/OpenBot/Shared/Transfers` — managed message snapshots and generated files." |
| Shared context | Partial. Memories per agent and per channel, inside one server. Moving data to another server is a manual transfer. | `docs/architecture/providers.md`: "`agent/memory-review.ts` reviews an agent's memories in the background." |
| Connectors | Yes. MCP servers (adding one needs approval), skills and a marketplace, an embedded browser, optional computer use, chat bridges, webhooks. | `docs/messaging.md`: "Slack, Discord, Telegram and WhatsApp are supported today." |
| AI attribution | On by default, with a switch. | `CHANGELOG.md` ✓: "When you turn off \"Credit OpenBot in commits\", a ChatGPT agent no longer adds the OpenBot co-author line to commits" The first pass read the entry that introduced it (v0.67.0, 2026-11-10): "Agents now add OpenBot as a co-author to the git commits that they make". |
| Licence and hosting | Source-available, not open source. Free for personal use; commercial use needs a paid licence. Self-hosted, or hosted servers sold by the vendor. | `LICENSE` ✓: "PolyForm Noncommercial License 1.0.0". `README.md` ✓: "OpenBot is not free software". Prices read on the site's pricing page on the date above: licence from EUR 10 a month, hosted server from EUR 30 a month. |
| Mobile and web | iPhone and iPad app with a watch app, Android app, browser client, browser side-panel extension, desktop apps for three systems. Installable web app: not verified. The Android store page did not load. | App Store listing: "OpenBot brings your AI teammates to iPhone." |
| Voice | Yes. Dictation with local or cloud models, spoken replies, a voice conversation mode. | `PRIVACY.md`: "Dictation audio from these models stays on the computer" |

## Claude Code: Remote Control, Projects and cross-session messaging

First-party features of the agent Fleetmind drives. Pages under `https://code.claude.com/docs/en/`.

| Dimension | Finding | Source and quote |
|---|---|---|
| One place for many machines | Partial. Remote Control lists sessions from every machine and the user picks one. Projects add a coordinator that starts threads in the cloud or, when allowed, on the user's computer, where the user picks the folder. Sessions can message sessions on other machines. | `claude-projects` ✓: "Claude acts as the Project coordinator. In that role, Claude takes what you send, decides what becomes a thread" and "If the card lists several folders, pick one." `cross-session-messaging` ✓: "Message across machines: reach one of your sessions on another machine or in the cloud." |
| Network direction | Outbound only, to the vendor. No self-hostable relay. Transcripts are stored on the vendor's servers. | `remote-control` ✓: "makes outbound HTTPS requests only and never opens inbound ports on your machine." and "the session transcript, including your messages, Claude's responses, and tool activity, is stored on Anthropic servers." |
| Per-machine policy and accounts | Partial. Settings and permissions are per machine; inbound cross-session messages can be accepted, held or refused. Nothing binds a given subscription to a given machine. | `cross-session-messaging` ✓: setting `crossSessionInbound` with `accept`, `hold`, `refuse`. |
| Subscription or API key | Subscription only for Remote Control. | `remote-control` ✓: "available on Pro, Max, Ultra, Team, and Enterprise plans. API keys are not supported." |
| Stays usable | Yes, with limits. | `remote-control` (read through a page summary on the second pass): "if a session served by `claude remote-control` crashes, send it a message from a connected device. Claude Code serves it again." |
| Files | Partial. | `claude-projects`: "Files a thread produced are also in the project's Context tab." |
| Shared context | Partial. | `claude-projects` ✓: "Starts with the project's instructions, but not with its memory files loaded" (a thread on the user's machine). |
| Connectors | Yes. | `claude-projects`: "Works with the files, tools, MCP servers, and Claude Code settings on that machine." |
| AI attribution | Yes, configurable; a co-author trailer on commits is the default. | `settings-reference` ✓: "`attribution` | Customize the attribution Claude Code adds to commits and pull requests" |
| Licence and hosting | Proprietary, vendor cloud. Projects are in public beta. | `claude-projects` ✓: "Projects are in public beta on Pro, Max, Ultra, Team, and Enterprise plans." |
| Mobile and web | Web, iOS, Android, desktop. | `remote-control`: "Works with claude.ai/code and the Claude mobile app." |
| Voice | Partial: dictation in the terminal. | `voice-dictation`: "does not work in cloud sessions or SSH sessions." |

Note for our own docs: `docs/PLAN.md` 5.10 states that Fleetmind does not use the agent's
session-to-session messaging or remote-control features. Keep the comparison consistent with it.

## Hermes Agent

Self-hosted personal agent with a messaging gateway. Docs under `website/docs/` in the
repository.

| Dimension | Finding | Source and quote |
|---|---|---|
| Several machines | Partial. An SSH terminal back end runs commands on one remote host per profile; agents on two machines' gateways can message each other; the desktop app connects to several gateways. | `user-guide/bot-mode.md` ✓: "Bots on one machine can message Bots on **another machine's gateway** without any desktop in the loop." |
| Network direction | Inbound needed: SSH on the remote host, or a reachable API server on each peer. | `user-guide/bot-mode.md`: "reachability is your network's business (LAN, Tailscale, VPN)." |
| Per-machine policy and accounts | Partial: config, keys and approvals per machine and profile. No central rule. | `user-guide/profiles.md`: "each with its own config, API keys, memory, sessions, skills, and gateway state." |
| Subscription or API key | Both. The subscription path for one provider needs a top plan plus purchased extra usage. | `integrations/providers.md` ✓: "only works on a Claude Max plan with purchased extra usage credits" |
| Chat stays responsive | Yes. | `user-guide/features/delegation.md` ✓: "Hermes returns a handle immediately so the conversation can continue, then posts the result back as a new message." |
| Files | Partial. | `user-guide/configuration.md`: "on teardown **syncs changed state files back** to their original host locations." |
| Shared context | Partial: memory per profile. | `user-guide/features/memory.md`: "Both are stored in `~/.hermes/memories/`" |
| Connectors | Yes: MCP, skills, plugins, per profile. | `user-guide/features/mcp.md` |
| AI attribution | Not documented (searched the docs folder for co-authored, trailer, attribution). | n/a |
| Licence and hosting | MIT. Self-hosted; the vendor also sells plans that include cloud hosting. | repository licence ✓; plan prices read on the official site. |
| Mobile and web | Desktop apps, a browser app served by the gateway, many chat platforms. Installable web app: not documented. | `user-guide/desktop.md`: "The gateway can serve this workspace to a normal browser." |
| Voice | Yes. | `user-guide/features/voice-mode.md`: "Talk to the agent using your microphone, hear spoken replies." |

## HAPI

Self-hosted hub with a runner on each machine, for many agent CLIs. Closest to Fleetmind in
shape. Docs under `docs/guide/`.

| Dimension | Finding | Source and quote |
|---|---|---|
| Several machines | Yes; the user picks the machine. Agents can list, read, message and start peer sessions on the same hub. | `docs/guide/faq.md` ✓: "Select the online machine, directory and available agent, then create the session" `docs/guide/peer-sessions.md` ✓: "find, read, message, and start other HAPI sessions on the same hub and namespace." |
| Network direction | Runners dial out to the hub. The hub is reached through the project's relay, a tunnel or a listening port. | `README.md` ✓: "The relay uses WireGuard + TLS for end-to-end encryption." |
| Per-machine policy and accounts | Partial. A runner limits the folders it exposes; each agent CLI uses that machine's own login. No explicit policy. | `README.md`: "start sessions in allowed subdirectories." |
| Subscription or API key | As each agent CLI is signed in. | `docs/guide/agents.md` |
| Chat stays responsive | Partial: sessions and messages are stored in SQLite; crash recovery not documented. | `docs/guide/how-it-works.md`: "SQLite Database - Persistent storage for sessions and messages." |
| Files | Partial: file browsing and attachments. | n/a |
| Shared context | Partial: a session can read a peer's recent messages. | `docs/guide/peer-sessions.md` ✓: "Read a session's metadata and recent message text" |
| Connectors | Not documented beyond the peer tools. | n/a |
| AI attribution | Adds its own co-author line by default. | `cli/src/claude/utils/systemPrompt.ts` ✓: "Co-Authored-By: HAPI" |
| Licence and hosting | AGPL-3.0, self-hosted. Native apps are paid downloads. | repository licence ✓; `docs/guide/native-apps.md`: "The native apps are paid downloads." |
| Mobile and web | Installable web app, a Telegram mini app, native apps. | `README.md` |
| Voice | Yes: a voice assistant on the web; dictation in the native apps. | `docs/guide/` |

## Happy

Mobile, web and desktop client for coding-agent sessions. A daemon runs on each machine; phone
and machines dial out to a relay that can be self-hosted and sees only encrypted data. MIT.

- Sessions are started and steered per machine; no coordinator that picks a machine was found.
  `packages/happy-cli/README.md`: "lets you spawn and manage coding sessions remotely".
- Relay: the project's docs (how-it-works page): "Both your phone and computer connect out to
  the server" and "The server only sees encrypted blobs."
- Sign-in: `README.md` ✓: "subscriptions you already pay for".
- Attribution: `packages/happy-cli/src/claude/utils/systemPrompt.ts` ✓ injects
  "Co-Authored-By: Happy" unless the agent CLI's co-author setting is off.
- Per-machine policy, files, shared context, connectors: not documented in the README, the
  features page or the CLI README.
- Voice: yes, through a cloud speech service.

## Omnara

`README.md` and `docs.omnara.com`. The current README describes an agent platform with its own
agent loop; it no longer wraps coding-agent CLIs. Apache-2.0, self-hosted or the vendor's cloud.

- Several machines: `README.md` ✓: "An agent can use several machines".
- Outbound: machines docs: "connects outbound to the control plane."
- Machine grants: "A machine grant lets a project's agents use one specific machine."
- Keys: API keys only ("Bring your own keys").
- Durability: `README.md` ✓: "crash recovery doesn't rerun tools."
- Shared memory stores with read or read-write access per agent; connector credentials "stored
  once and shared with each project explicitly".
- Attribution and voice: not documented in the README or the docs index.

## Paperclip

A web dashboard that runs many agents as a "company". MIT, self-hosted.

- Several machines: `docs/adapters/overview.md` ✓: "Local CLI adapters can run on the Paperclip
  host, SSH targets, or managed sandbox targets."
- Chat is not the centre: `README.md` ✓: "Experimental **Agent Chat** and **chat/email
  connectors**".
- Credentials per agent or per environment; budgets count money, not subscription usage
  (`docs/guides/board-operator/costs-and-budgets.md`: "subscription usage never moves a budget
  toward its limit.").
- Connectors with allowed, ask-first or off per action; the roadmap lists artifacts and memory as
  not finished.
- Installable web app (`ui/public/site.webmanifest`). Voice and attribution: not documented.

## Single-machine tools (left out of the comparison)

- **NanoClaw**: `README.md` ✓: "one host process and no microservices of its own. Agents run in
  their own Linux containers". Chat apps only; no remote execution found.
- **Gas Town**: a terminal workspace that coordinates many coding agents on one machine.
- **Conductor**: runs parallel coding agents on a Mac, in local isolated workspaces.
- **Vibe Kanban**: runs local coding agents in parallel.
- **opencode**: its mobile app pairs with one computer; pairing several was not documented.

## Brand marks and colours

Read for the design review ([DESIGN-REVIEW.md](DESIGN-REVIEW.md)), so that Fleetmind's identity
does not resemble any of them. Colours are from each site's stylesheet or icon files.

| Product | Mark | Main colours | Type |
|---|---|---|---|
| OpenClaw | A lobster mascot | Coral `#d84a31` / `#f5654a`, sea green `#14806e` / `#4fc8ae`, paper `#f6f5f3`, ink `#101012` | Switzer, Sentient |
| OpenBot | A lilac rounded square with two hand-drawn black eyes | Lilac `#d6adf2`, accent blue `#007cf7`, backgrounds `#f5f5f6` / `#1a1a1a` | Inter |
| Claude Code | A cream starburst on a terracotta square | Terracotta and cream | n/a |
| Hermes Agent | A wing | Blue `#0000f2` | n/a |
| HAPI | A coral "handoff" glyph in a rounded square | Coral `#F25562` on `#FFF8F8` | n/a |
| Happy | A black "H" built from square blocks | `#f4f2ff` / `#06050f` | n/a |
| Omnara | A white mark in a black circle | `#0b0c10` | n/a |
| Paperclip | A line-drawn paperclip | Neutral: `#18181b`, `#fafafa` | n/a |
| NanoClaw | A teal lobster waving a claw | Teal `#2DD4BF` to `#34d399` | n/a |
| Fleet (device management; not an alternative, a neighbouring name) | Six coloured dots on a white disc | Six hues, one per dot | n/a |

The last row was read from `website/assets/images/icon-fleet-avatar-28x28.svg` in the
`fleetdm/fleet` repository ✓. It matters only because its name shares a word with ours and its
mark is a cluster of dots.

## Not done

- No search for other products or trademarks using the name "Fleetmind". Do one before the
  website goes live.
- No hands-on test of any alternative.
- The pricing pages of Paperclip and the store page of OpenBot for Android were not read.
