# Progress

One short note per milestone of [PLAN.md](PLAN.md) section 11. Decisions are in
[DECISIONS.md](DECISIONS.md).

## Milestone 1: scaffold, CI, config loader, protocol (done)

- pnpm workspace with `packages/core`, `packages/protocol` and `apps/conductor` (config only so far).
- `core`: Ed25519/X25519 keys, sealed boxes, AES-256-GCM, redactor, JSON logger, YAML config loader
  with `FLEETMIND_*` overrides.
- `protocol`: enrolment code and proof, handshake messages, encrypted frame channel with strict
  counters, signed instructions (fixed operation set), node frames, node policy and scope schemas,
  and the policy checks shared by conductor and node.
- Checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, gitleaks on the history.

### Plan changes picked up during milestone 1

`main` gained plan sections 5.0 (the master chat never blocks), 5.14 (continuous mode), 5.15 (tools
and connectors), 5.16 (settings) and 5.17 (omit AI attribution) while this milestone was being
built. The branch was merged with `main`; the node policy schema already carries the new fields
(`master.loops`, `master.maxLoopWorkers`, `master.connections`, approval kinds `loop_start` and
`new_connection`). The rest lands in the milestones the changelog names: 4a, 5, 6 and 7.

## Milestone 2: store, enrolment, transport, node agent (done)

- Conductor: SQLite store with a migration folder and a hash-chained audit log, encrypted vault
  file, enrolment (`/v1/identity`, `/v1/enrol`), WebSocket hub with the signed handshake, sealed
  frames, signed instructions, revocation and key rotation. A new node gets the signed
  `deny-all` policy, pushed on connect.
- Node agent: enrolment against the fingerprint in the code, outbound connection with backoff
  and jitter, pinned conductor key, instruction verification (signature, node, counter, expiry)
  with the counter persisted before execution, a local hash-chained record, metrics.
- Integration harness: one conductor and any number of in-process nodes over real WebSockets, a
  test clock, and a proxy that drops, delays, duplicates and reorders frames.
- Acceptance covered so far: 1 (except the install script, milestone 7), 2 and 3.
- Plan changes picked up: generic example names and "operator" wording; the mockup-first rule
  for UI (5.18) will shape milestone 7.

## Milestone 3: adapter SDK, fake adapter, claude-code adapter (done)

- `adapter-sdk`: the `ProviderAdapter` interface, `StartSpec`, events, a process helper that
  starts each agent in its own process group with exactly the environment it is given, the
  injected worker instructions, the `FakeAdapter`, and the contract test kit (start, send,
  stream order, stop, crash, limit, no environment leakage, injected instructions, resume,
  usage, login check, mid-task input).
- `adapter-claude-code`: tier to permission settings, stream-json interpretation (text, tool
  use, permission denials, usage, limit, missing login, failed bridge), one process per task,
  resume by session id, credential through the environment only, attribution switches.
- Test fixtures: the scripted agent, the fake provider's program, a stub of the Claude Code CLI
  and a small MCP server.
- Both adapters pass the contract kit. The opt-in run against the real CLI passes locally.

## Milestone 4: scheduler, worker lifecycle, task streaming, lost nodes (done)

- Conductor: accounts with their allowed nodes, placement by memory, load and preference with
  per-rule refusals, the worker service (spawn, follow-up tasks, corrections, stop), the event
  stream with acknowledgements, usage-limit handling, the time-to-live watchdog, and
  reconciliation when a node reconnects.
- Node: the worker supervisor. Private directories and a scrubbed environment per worker,
  policy re-check of every spawn and task, node-login profile directories and the
  `fleetmind-node login` command, time to live, CPU and memory limits, full cleanup at the
  end, event buffering across disconnects, and recovery of what a dead node agent left behind.
- Acceptance covered: 4 (worker ends and is cleaned up; the master part is milestone 5), 6 and
  10 (connection drop, conductor restart, and `SIGKILL` of a real node agent process mid-job).
- Milestone 4a (continuous mode) follows milestones 5 and 6, as the plan orders it.

## Milestone 5: policies, vault, approvals, the master, threads, durable chat (done)

- Policy engine: proposals with computed risks, access requests and narrow grants, effective
  scope, one-time approvals bound to the operator identity, hard rules for pinned accounts.
- Vault: secret providers (encrypted file, environment, command), account credentials as
  ciphertext, sealed delivery to the node, rotation and revocation, the release check.
- Node: MCP bridge per worker, sandbox (bubblewrap, sandbox-exec) with the bypass rule,
  credential push and wipe, session restart when a grant changes the scope.
- Chat (PLAN 5.0): durable inbox and outbox, automatic receipt, pairing, the supervised master
  process with triage timeout, heartbeat, restart and limit handling, threads with reports,
  and the capability API as MCP tools.
- Acceptance covered: 4, 5, 7 (OS-level part where a sandbox exists), 8, 11 (logs, events,
  audit, store; the web pages follow in milestone 7), 12, 13, 18 (a, b, c, d, e for the master
  process and an in-process conductor restart, f, g, h). The Telegram surface, the command
  layer, `/stop <thread>` with the master down and the conductor kill test are milestone 6.
- One leak found by the canary test and fixed: text columns that kept a prompt unredacted.

## Milestone 6: Telegram, command layer, dispatcher, follow-up routing (done)

- Telegram surface over the Bot API with its own polling loop, approval buttons, message
  deletion and topics, tested against a mock Bot API server.
- Command layer for the chat and for `fleetmind <command>` on the host (admin socket): nodes,
  accounts, policy, proposals and approvals, threads, workers, logs, stop, run, profiles,
  secrets, audit, pairing.
- Router: commands, replies and topic messages to their thread, the rest to the master.
- Acceptance covered: 9 over Telegram, 18c (`/stop <thread>` and the command layer with the
  master down, reply and topic routing) and 18e for the whole conductor: the bundled conductor
  is killed twice during a scripted conversation and restarted; no message, reply or thread is
  lost or repeated, and the workers that kept running on the node are re-attached.
- Recovery bugs found by that test and fixed: acknowledging an event before storing it, a
  thread left open when the conductor died between finishing a task and closing the thread,
  reconciliation that treated workers started after the node's snapshot as lost, follow-ups
  dropped for a worker that was still starting, and an unhandled socket error that could stop
  the process.

## Milestone 4a: continuous mode (done)

- Loops: a standing order that starts one worker after another from a queue. Queues: the
  loop's own task list, a checklist file on a node, the issues of a repository (read with `gh`
  on the node, inside the loop's scope).
- Bounds: every iteration is an ordinary spawn; loop slots per node (`maxLoopWorkers`), backoff
  on usage limits (until the reported reset, or doubling from five minutes to six hours) and on
  missing memory or slots, the account's soft cap, a budget of tasks a day and hours of the
  day, and a pause after three failed or empty iterations in a row.
- Control: `loop start`, `loop add`, `loops`, `loops report`, `pause`, `resume`, `stop [now]` in
  the command layer, and `loops.*` in the capability API. A loop the master asks for waits for
  the operator where the node policy says so.
- Daily report per loop at `continuous.reportAt`.
- Acceptance covered: 16 (a to h). The handoff between iterations is the previous result until
  the context store of milestone 7 provides handoff notes.

## Milestone 7: settings, attribution, connectors, context, artifacts, install, web (done)

- Settings (5.16): global, node and project scopes, policy ceilings, validation shared by chat,
  host and web, sensitive keys confirmed in the chat, notification levels, audit of each change.
- Omit AI attribution (5.17, MVP slice): `brandsOutput` and `writeRoute` per connection,
  read-only injection of branding connections, the outbound-write gate on the node for MCP,
  `api`, `cli`, `git push` and source-hosting text, content rules with a corpus test, the
  minor layers for both adapters, and the audit.
- Tools and connectors (5.15, MVP slice): MCP passthrough over stdio and HTTP through a node
  gateway, `api` connections, one secrets-manager CLI by grant, repository MCP files only when
  the node policy names them.
- Shared context (5.13, MVP slice): file store with an FTS index, scoping by classification,
  node and account, inbox captures and conflicts, handoffs and context packs, the MCP bridge,
  and the same tests against a stub external provider.
- Artifacts (5.12): registry, placement policy, encrypted resumable node-to-node transfers
  through a ciphertext-only relay, retention with tombstones, chat commands.
- Install story (7): node install script with a pinned checksum and the conductor fingerprint,
  conductor setup, systemd and launchd units, Docker, uninstall.
- Web (5.9, 5.18): sign-in by one-time link, sessions, the data of every MVP screen, the live
  thread timeline and the settings form endpoint. **The HTML screens are not built: they wait
  for the approved mockups.**
- Acceptance covered: 14 (a to g), 15 (a to f), 17 (a to f), 19 (a to i; the web form part
  through its endpoint), 20 (a to l), 11 for the web data.
- macOS fixes picked up from CI on the earlier branches: the scrubbed-environment and metrics
  tests now allow what macOS adds, the sandbox test compares real paths, the canary values are
  exempt from the secret scan on milestone 5, and a loop stop no longer kills a worker that is
  still starting instead of asking it for a handoff.

## Hardening pass on milestones 1 to 6 and 4a

- Mockup drafts are out of lint (they are not product code).
- A capability call the conductor refuses is now audited (`capability.refused`).
- "Stop that" in reply to a thread, or in its topic, stops that thread without the master.
- Acceptance tests tightened: 1 (time bound, no listener while a worker runs), 4 (a
  vault-token worker leaves nothing behind), 5f (every refusal route audited, on the conductor
  and on each node), 8 (grants expire, the master's denials are audited, a hidden tool called
  directly is refused), 13 (rotation and revocation across two nodes), 18c, 18f and 18g (the
  command layer while the master is hung or at its limit).

## Milestone 8: docs, E2E run sheet, hardening, final review (done, except what waits)

- Docs: `README.md` rewritten for what is built, `docs/SECURITY-MODEL.md` (threats, controls
  as built, the tests that prove them, limits), `docs/ADAPTERS.md` (writing an adapter, the
  contract kit), `docs/E2E.md` (the manual run on two real machines), a sandbox section in
  `docs/INSTALL.md`.
- Hardening: the secret scanner's download in CI is checked against its release checksum,
  `pnpm audit --prod` runs in CI, and every place where the build is narrower than the plan is
  a numbered decision (123 to 128) and a stated limit in the security model.

### Final review against PLAN section 10

| Criterion | State | Where |
| --- | --- | --- |
| 1 node online, no listening port, deny-all | test | `enrolment`, `install`, `transport` tests; the 2-minute bound on real machines is E2E step 2 |
| 2 key pin, unknown key, replay | test | `transport.test.ts`, `protocol` tests |
| 3 one-time code, 15 minutes | test | `enrolment.test.ts` |
| 4 job from plain language, cleanup | test | `chat-master.test.ts`, `workers.test.ts` |
| 5 work-machine rule (a to f) | test | `policy.test.ts` |
| 6 placement | test | `scheduler.test.ts` |
| 7 two accounts, separate logins | test | `workers.test.ts`, `sandbox.test.ts` (OS part skipped without a sandbox) |
| 8 no self-widening | test | `policy.test.ts`, `connections.test.ts` |
| 9 stranger gets nothing | test | `telegram-conductor.test.ts` |
| 10 lost node, reconcile | test | `workers.test.ts` |
| 11 no secret in logs, events, audit, web | test | canary tests in `policy`, `connections`, `web` tests |
| 12 zero prompts on the node | test | `policy.test.ts`, `chat-master.test.ts` |
| 13 vault token, rotation, revocation | test | `store-vault.test.ts`, `policy.test.ts` |
| 14 artifacts (a to g) | test | `artifacts.test.ts`, `apps/node/test/transfer.test.ts` |
| 15 shared context (a to f) | test | `context.test.ts` |
| 16 continuous mode (a to h) | test | `loops.test.ts` |
| 17 connectors (a to f) | test | `connections.test.ts` |
| 18 the chat never blocks (a to h) | test | `chat-master.test.ts`, `telegram-conductor.test.ts` |
| 19 settings (a to i) | test | `settings.test.ts`, `web.test.ts` (form endpoint) |
| 20 omit AI attribution (a to l) | test | `attribution.test.ts`, both adapters |
| 21 secret scan, CI, example config, docs | test | `config.test.ts`, CI workflows, this review |
| 22 pausing a node (a to e) | test | `node-pause.test.ts`, `scheduler.test.ts`, `chat-master.test.ts` (h) |
| 23 moving the master (a to g) | test | `move.test.ts`; a forged handover is refused by the instruction check in `transport` tests |

### CI on the macOS runners

The first CI runs on macOS found what the Linux runs could not: the temporary directory sits
behind a symlink, sandbox-exec is present, and the machine is slower. Fixed on the branch that
introduced each test (and carried forward): path checks in the test agents follow symlinks, the
seatbelt profile lets a worker stat its parent directories (decision 137), the attribution tests
run their node without a sandbox (decision 138), two disk-heavy tests got longer limits, the
conductor kill test counts a repeated reply per answered message, and milestone 4's secret-scan
configuration exempts the canary values like the later ones. Reproduced locally by running the
suite with `TMPDIR` behind a symlink.

### Milestone 7 UI (done)

The v2.2 mockups were approved and every MVP screen of 5.18 is built from them, split in two
groups. Chat, waiting, projects and task history (PR #22), with model and effort per chat and
task and the master acting in the other chats (`threads.read/send/restart/setModel`,
`nodes.chat.open/send`, marked "via master" and audited). The shell, settings (section menu,
search, accounts per node, chat surfaces, skills), fleet, node, artifacts with previews, audit
and sign-in (PR #21). The UI is an installable web app (manifest, icons, service worker, web
push with no task text), English first with one message catalogue. Tests: `web-ui.test.ts`
(every screen: one h1, strict CSP, no inline code, local links resolve, works without its
script, installable), `web-chat.test.ts`, `models.test.ts`, `skills.test.ts`,
`passkeys.test.ts`, `push.test.ts`, and the acceptance 11 canary check reads every screen.
Mockups not built on purpose: `chat-computer-use.html` (marked later phase); the loading
mockups need no screen of their own because pages are rendered on the server with their data.

### What is not finished

- **The manual run in `docs/E2E.md`**, which needs real machines, a real bot and real
  subscriptions (waits on the operator).

## Hardening after milestone 8

- Sandboxed workers no longer see the data directory of a conductor run by the same OS user
  (vault, vault key, admin socket); see decision 129.
- Acceptance tests tightened: 11 (the live thread stream is in the web canary check), 17e (a
  second worker on the same node without the secret gets nothing), 19d (a sensitive key the
  master proposes waits for the operator; a stranger's press and a replayed button do
  nothing), 19e (a worker's writes to the conductor's files and its use of the host CLI are
  denied and audited), 20e (an issue body through the source-hosting CLI is gated).

## Projects, chat targets and account sign-in (backend of the chat-first UI)

The owner's review of the first mockups made the UI chat-first, with projects, three chat
targets and an Accounts section (the plan text for it is in the mockups pull request). This is
everything behind those screens; the screens wait for the approved mockups.

- Projects: `projects`, `project new|pin|unpin|archive|restore`, `projects.list` for the
  master, `/api/projects`. A pin narrows placement to the project's nodes and accounts and never
  widens a node policy; an archived project takes no new work. Work that names a project
  registers it.
- Chat targets: the web page is a chat surface on the durable inbox and outbox. `/api/chats`
  lists the master chat, the chats grouped by project and the nodes that can be talked to;
  `POST /api/chats` opens a chat with the master, a task or a node; messages are posted and
  streamed per chat. A task chat routes to its thread (and resumes one that waits on the
  operator); a node chat runs as a thread pinned to that node and hands the next turn the
  earlier ones. Settings `chat.defaultTarget` and `ui.language`.
- Inline approvals: the waiting list carries approval ids and `POST /api/approvals` answers
  them once; sensitive settings stay confirmed on the chat service.
- Accounts: `/api/accounts` gives every account's state per node (`signed_in`, `expired`,
  `not_signed_in`, `pending`, `not_allowed`); `POST /api/accounts/sign-in` makes the node run
  the provider's sign-in and shows the device link and code it prints.
- Tests: `projects.test.ts`, `web-chat.test.ts`, and the web canary check now covers the new
  endpoints.
- Not built here: a provider session kept per node chat. (The PWA manifest and service worker
  came with the shared web base below.)
- Message catalogue: every chat reply of the conductor now comes from `apps/conductor/src/replies.ts`
  (English, keyed by id, `{name}` placeholders). `replies.test.ts` checks that every id used exists,
  that every catalogue entry is used, and that each call passes exactly the placeholders its text
  names.

## Web UI: shared base, fleet, node, artifacts, audit, settings and sign-in

Built from the approved mockups v2.2 (`docs/mockups`), one screen group of milestone 7. The
chat, projects and task history screens are the other group, on their own branch.

- Base every screen uses: server-rendered pages from an escaping template (`apps/conductor/src/ui`),
  the mockup stylesheet as is, one message catalogue (English, ready for translations), a page
  policy with no inline code, a page registry each screen group adds to. Decisions 139 to 144.
- Installable web app: manifest, PNG icons, a service worker that caches static files only,
  and web push for waiting requests and finished tasks, with no task text (decision 149).
- Fleet and node detail, with live refresh and the "conductor unreachable" state.
- Artifacts as a grid of cards with previews made on the home node (decision 145), and a list.
- Audit with filters by kind, node and text, and the chain check.
- Settings: section menu with search over sections and keys; General, per node and per project
  overrides saved through the chat's path; Accounts per node with sign-in started from the
  page; Chat surfaces with the bot's status, a test message and the topics setting (146);
  Connectors; Skills reported by nodes, turned on by policy proposal, loaded into workers
  (147); Omit AI attribution; Notifications with push; Security with passkeys (148), browsers
  and sign out everywhere.
- Sign-in: passkey, or the one-time link from the chat.
- Tests: `web-ui.test.ts`, `skills.test.ts`, `passkeys.test.ts`, `push.test.ts`, preview tests
  in `artifacts.test.ts`, the topics test in `commands.test.ts`, the surfaces test in
  `telegram-conductor.test.ts`, and the acceptance 11 canary check now reads every screen.
- Not built: adding a node from the web (a "Later" screen; the page explains the chat command).

## Milestone 9: pausing a node and moving the master (done)

- Plan: 5.4 gains pausing a node, new 5.19 designs moving the conductor and master to another
  machine, acceptance criteria 22 and 23, milestone 9 (owner request of 2026-11-30).
- Pausing a node: `nodes.paused_at`/`paused_by`, the `node_paused` placement rule, `node pause
  <node> [now]` and `node resume <node>` in the command layer (chat and host), `nodes.pause` and
  `nodes.resume` for the master, Pause and Resume on the node screen and a Paused badge on the
  fleet, all audited. Acceptance 22 is covered by `node-pause.test.ts` and the scheduler table.
- Moving the master (5.19): `fleetmind transfer <node> --url u` on the host, with `transfer
  status` and `transfer cancel`. Check, freeze (no new work, chat and master stopped, node
  frames held back), a store snapshot plus vault sealed per chunk to the target, verification
  by the conductor program on the target with a new key (digest of rows per table and the
  audit head, signed), start, signed `conductor.handover` to every node (old pin kept until
  the new key proves itself, back to the old conductor after `until`), a redirect-only state
  for nodes that were away, and retirement that deletes store, vault and keys.
- Acceptance 23 (a to g) is covered by `move.test.ts`: a real move with a worker running
  through it, a Telegram message sent during it, a node that was away, a signed but wrong
  digest that rolls back, a cancel, and an expired handover. A handover signed by another key
  is refused by the general instruction check (`transport` tests).
- Pause with save and move (owner request): `node pause <node> move [<target>]`, `move` and
  `to` on `nodes.pause`, a "Pause and move work" button with a target choice on the node
  screen. Each thread on the node saves its work, writes a handoff and continues on another
  eligible node; the chat says "moved from X to Y", and with no eligible node it waits and says
  why (decision 166). Acceptance 22(e) in `node-pause.test.ts` with two in-process nodes.
- Not built: the web screen for the move (a "Later" screen), a service unit written on the
  target, and a pause schedule (phase 2).

## Build complete (2026-11-30)

Checked one by one against `docs/PLAN.md`: every milestone of section 11 (1 to 9, with 4a) is
built, and every acceptance criterion of section 10 (1 to 23, with 22e for pausing with save
and move) has a passing automated test, listed in the final review table above. Locally:
lint, typecheck, build, the full suite (515 passed, 4 skipped: OS sandbox tests on machines
without one), the dependency audit and the secret scan are green. What remains needs the
operator: the manual run on real machines in `docs/E2E.md`, and the release merges of the
milestone pull requests into `main`. Later by plan: the web screen for moving the master and
a pause schedule.

## Hardening: acceptance tests checked against the criteria text

Each claimed test was read against the wording of its criterion; where it asserted less, the
test now asserts it. No product code changed.

- 5f: the work node's own log records the refused credential delivery.
- 8: a second worker on the same node and account, started after a grant, does not have the
  secret and its scope does not list it.
- 14b: the destination's own log records the refusal of an artifact that may not leave home.
- 17b: the reverse direction, a work worker forcing a personal connection, is refused and audited.
- 18b: the triage step is cut off near its hard timeout, not only after it.
- 19e: a real worker's forced settings call is audited under its own name.
- 20e: every content rule (trailer, generated line, made-with, helped-by, label, session link,
  model voice) is blocked on every MVP channel (MCP write, API call, source-hosting CLI, push),
  and so is a commit authored as a tool. 20k: the route and decision tests run on both adapters
  (the `claude-code` stub now takes the test scenario).
- 22d: pause and resume from the chat with the master frozen, and the operator as who asked in
  the chat, web and resume audit rows; the master cannot move work to a node whose policy
  refuses the account.
- 23a: every row of every table and a vault secret are on the new conductor; 23b: the message
  sent during the move is answered once, by the new conductor, and no second copy follows;
  23d: a handover signed by another key is refused; 23e: a cancel leaves a second node on the
  old conductor, which still answers and runs work.
- The conductor kill test binds its own web port, so a conductor already running on the same
  machine no longer breaks it.
- Left as is: 18e allows one repeat of a reply that was in flight at the kill (decision 50).

## Fix: web chat on an install without a paired chat service

A sign-in link made on the host (`fleetmind web`) signed the browser in as `cli`, which is no
operator, so the web chat dropped every message without a word. The host link now signs in as
the operator, created on the `web` surface when no chat service is paired (decision 167), and
a web session that is not the operator gets an error in the chat instead of silence. Setup's
next steps and `docs/INSTALL.md` name `fleetmind web`. Tests in `web-chat.test.ts`.

## Build reopened: operator requests after the MVP (2026-12-01)

The build was marked complete on 2026-11-30 before a batch of operator requests. They are now
planned as milestones 10 to 17 in `docs/PLAN.md` (sections 5.20 to 5.27, acceptance 24 to 31).
Mockups v3 for every new screen were published for approval; no new UI is built before that.

## Milestone 10: sign-in links and languages (non-UI parts done)

- Opening a sign-in link shows a Continue page and uses nothing; the post from the same browser
  signs in once. Links live `web.linkTtlMinutes` (15). Decisions 168 to 170.
- `web.trustedProxyAuth`: Cloudflare Access assertions checked against the team keys, audience,
  issuer and expiry, or a header believed only from listed proxy addresses; documented in
  INSTALL.md.
- `chat.language` and `output.language` (global or per project) are one line in every worker's
  instructions and the master's prompt (decision 171).
- Short README with a roadmap, and `docs/ROADMAP.md`.
- Tests: `signin.test.ts` (24 a to d), the languages block of `settings.test.ts` (24 e).
- Waiting on the v3 mockups: the passkey prompt after the first sign-in.

## Milestone 11: backups and disaster recovery (non-UI parts done)

- `fleetmind backup init` makes the recovery key (shown once, kept nowhere); archives are sealed
  to its public half, so scheduled backups need no key on the machine (decisions 172 to 176).
- Targets: a path, any S3-compatible store (signature v4 written in-house, checked against the
  published example), a git repository. Daily schedule, retention by days and weeks, `backup
  now | status | test`, a chat notice once per run of failures, audit of every run.
- `fleetmind restore` rebuilds a data directory on a fresh machine; the conductor keeps its
  identity, so nodes reconnect without re-enrolment.
- `context.mirror` pushes the shared notes to a git repository with every backup.
- Tests: `backups.test.ts` (25 a to f, the schedule, the mirror, the signing example).
- Waiting on the v3 mockups: Settings > Backups.
## Milestone 12: Connections, custom MCP servers and Telegram setup (backend; UI waits on its mockup)

Built against PLAN 5.22 and acceptance 26 (planned on `feat/m10-signin-languages-backups`).

- Custom MCP servers: a remote server takes extra headers whose values are vault secrets, or
  signs in with OAuth run by the conductor (discovery from the 401 and the well-known
  documents, dynamic client registration, PKCE S256, a single-use ten-minute `state`, the
  `/oauth/callback` page, tokens in the vault, refresh before a spawn). Each tool can be
  marked read, write or blocked; a connection can be limited to projects. Test connection
  lists a remote server's tools from the conductor and a local server's from a named node
  (new signed instruction `connection.test`). Web endpoints under `/api/connections`, and
  `connection test`, `connection sign-in`, `--headers`, `--oauth`, `--tools`, `--projects` in
  the chat. Decisions 180 to 186.
- Telegram from the web: paste the token or forward BotFather's message; the conductor checks
  it, sets the bot's menu and description, starts polling at once and returns a one-tap
  `/start` pairing link; the bot starts again with the conductor; disconnect forgets the
  token. Telegram's managed bots need an existing manager bot, so they are not used
  (decision 180). Endpoints under `/api/surfaces/telegram`.
- Tests: `custom-mcp.test.ts` (26a to 26d and the chat commands) and `telegram-setup.test.ts`
  (26e, a restart, a token from the environment). Full suite green.
- UI: mockups for one Connections page (Connect Telegram, Add custom MCP, OAuth sign-in, tool
  access) are in `docs/mockups/settings-connections*.html`, published for approval. The
  screens are not built until they are approved (PLAN 5.18).

## Milestone 13: voice messages (backend; the composer's record button waits on its mockup)

Built against PLAN 5.23 and acceptance 27.

- Telegram voice and audio notes, and recordings posted from the web composer
  (`POST /api/chats/<id>/voice`), are stored with their audio kept only until transcribed,
  echoed as "Heard: …", and handled exactly as text. Unsure words that may change the meaning
  are confirmed first. Spoken replies in Telegram with `surfaces.telegram.voiceReplies`.
  Providers: local commands (`whisper-local`, `piper-local`) or an OpenAI-compatible HTTP API.
  A stranger's voice note is never downloaded. Decisions 190 to 193.
- Tests: `voice.test.ts` with fake speech-to-text and text-to-speech commands (transcribed
  and triaged like text, confirmation, `on-voice`, the web upload, voice off, a failing
  recogniser, no audio left). Full suite green.
- The hung-master test (18f) now gives its command checks 3 s before the supervisor acts; at
  600 ms it failed on a busy machine.
## Milestone 14: remote account sign-in and usage (non-UI parts done)

- `account login <id> --node n` starts the provider's sign-in on that node and relays its link;
  `account code <id> --node n <code>` types the code the provider showed into it, once
  (decision 203). No step on the node machine.
- Usage: adapters report `limits` events (decision 202); the conductor keeps the newest report
  per account and window (200), `account usage` and `/api/usage` show it, and placement
  prefers accounts under `limits.usageSoftPercent` and skips those at `usageHardPercent` (201).
- Tests: `remote-sign-in.test.ts` (28 a), `usage.test.ts` (28 b, c).
- Waiting on the v3 mockups: the sidebar meter, the account page and the sign-in card.

## Milestone 15: action cards in chat (backend; web rendering waits on its mockup)

Built against PLAN 5.25 and acceptance 29.

- `ui.card` for the master with seven kinds (`set-setting`, `pause-node`, `sign-in-account`,
  `connect-telegram`, `add-mcp`, `add-node`, `restore-backup`), each running the handler of its
  settings screen. Cards are single-use, bound to their operator and chat, expire after 30
  minutes, and are audited. Telegram renders choice cards as inline buttons, other cards as a
  link to the web card. Endpoints `GET` and `POST /api/cards/<id>`. Decisions 195 to 198.
- Tests: `cards.test.ts` (29a to 29e).
## Nested icon radius (owner request)

Icon tiles inside rounded containers are concentric with them (inner radius = outer radius
minus inset; a circle inside pills), in the mockup stylesheet and the web UI copy (decision 204).

## Milestone 16: full-control install (done)

- Installer: `--full-control` (with `--never-sleep`, `--yes`, `--dry-run`): warning and one
  confirmation, the sudoers drop-in checked with `visudo`, linger, optional no-sleep, and the
  node marker. `--dry-run` prints the service unit, drop-in and template and changes nothing.
- The node reports full control; the conductor proposes the `full-control` template once and
  applies it only on the operator's approval; `node full-control <node> off` narrows to a
  normal policy at once and the node removes the drop-in (decisions 205 to 207).
- Tests: `full-control.test.ts` (30 a to c).
- Waiting on the v3 mockups: the Full control state and Downgrade button on the node settings.

## Milestone 17: themes and translations

Built against PLAN 5.27 and acceptance 31.

- Every colour is a token in `apps/conductor/web/tokens.css`; the stylesheets name tokens only.
  Light, Dark and System from Settings > General (the approved v2.2 control), saved per
  operator and applied on every screen as `data-theme` on `<html>`. Decisions 208 to 210.
- The catalogue ships English, Brazilian Portuguese and Spanish (`ui.language`), each with every
  key; a missing key falls back to English. `<html lang>` follows the language.
- Tests: `themes.test.ts` (31a: no colour outside tokens, tokens for both themes, every screen
  in each theme; 31b: saved per operator, kept across a restart; 31c: complete catalogues,
  same placeholders, fallback, screens in the picked language). Full suite green.
- Brand adopted (stacked on the brand PR): the palette, Geologica, the favicon, the app icons
  (rounded and maskable) and the mark in the rail and avatars; the master's avatar is round
  (decision 229). A test keeps `tokens.css` equal to `docs/brand/palette.css`.
- Not built: the theme picker in the user menu, waiting on its approved v3 mockup.

## Acceptance review (worker 2, after milestone 17)

Each criterion 1 to 31 checked against its test on `dev`. One gap: 30 (a) printed no service
on macOS. The dry run now prints the launchd agent there too, and `full-control.test.ts` runs
the dry run as Linux and as macOS (decision 211). Full suite green.

## Hardening pass over milestones 10 to 17 (worker 2)

A review of the code written for milestones 10 to 17, against PLAN 5.20 to 5.27. Fixed, each
with a test (decisions 212 to 216):

- Full control: a refused proposal, and an off while the node is offline, now remove the
  sudoers drop-in once the node reports (`full-control.test.ts`).
- Custom MCP: OAuth metadata only over HTTPS without redirects, the issuer checked, an
  abandoned re-sign-in keeps the working grant, tokens without a lifetime refreshed;
  `tools/list` follows every page; a refused header secret is redacted from Test connection
  (`custom-mcp.test.ts`).
- Web: no audit row for requests with no proxy identity at all; passkey challenges capped
  (`signin.test.ts`). Cards take a value the master prefilled.
- Usage: per-model weekly windows kept apart from placement; reports without a reset expire
  after a day (`usage.test.ts`, `permissions-stream.test.ts`).
- Backups: the notes mirror refuses the backup branch; the failure notice ignores test
  restores; the recovery key prompt does not echo; `restore --from/--at` (`backups.test.ts`).
- README and INSTALL clone from the project's GitHub home.

Not changed: the OAuth callback is not tied to a browser session, because a sign-in started
from the chat surface may finish on a device with no web session; the single-use `state` in
the link is the binding. A failed card stays used up, as designed (acceptance 29 b).

## Hardening pass over milestones 7 to 9 (worker 2)

A review of the artifacts, shared context, connectors, attribution, settings, web, pause and
master-move code against PLAN 5.4, 5.9, 5.12, 5.13, 5.15 to 5.17 and 5.19. Fixed, each with a
test (decisions 217 to 227):

- Artifacts: capture never follows a link the worker planted in its output directory
  (`apps/node/test/capture.test.ts`); a transfer committed before a crash lost its content is
  received again (`artifacts.test.ts`, 14 d); `metadataPrivate` hides stay-home artifacts.
- Context: a worker's notes and handoffs stay in its own project (`context.test.ts`, 15 a).
- Moving the master (`move.test.ts`, 23): no retirement while nodes cannot reach the new
  conductor; a restart mid-move rolls back or stays frozen; host commands refused while
  frozen; the signing key stays behind; the copied move row is closed on the target; a late
  cancel is too late.
- Attribution (`attribution.test.ts`, 20 g): a refused write is not cleared by another write
  to the same service; a person whose name matches a tool's can commit.

Not changed: decision 228.

## License: AGPL-3.0-only with a commercial option and a CLA

- `LICENSE` is the AGPL-3.0 text; every `package.json` says `AGPL-3.0-only`; README, CONTRIBUTING,
  decision 7 and the repository-hygiene list in `docs/PLAN.md` say so.
- `COMMERCIAL.md` offers a commercial license from the copyright holder; `CLA.md` is the
  individual CLA.
- The pull request template carries the CLA box; `.github/workflows/cla.yml` runs
  `scripts/check-cla.mjs` from the base commit (`tests/cla.test.mjs`: unticked fails, ticked
  passes, quoted text does not count, organisation members and the dependency bot are exempt).
- Roadmap only: Fleetmind Cloud and paid team features (decision 232: legal review first).

## Milestone 18: public website

Built against PLAN 5.28 and acceptance 32, from the approved website mockup (stacked on its PR).

- `site/`: home, docs and roadmap. The docs page now links the install guide, the security
  model and the adapter guide; the roadmap page follows `docs/ROADMAP.md`.
- Deploy: `site/wrangler.jsonc` (Workers static assets on `fleetmind.dev` and `www`) and
  `.github/workflows/site.yml`, which publishes on a change to `site/` on `main` (decision 233).
  Checked with `wrangler deploy --dry-run`.
- Tests: `site/test/site.test.ts` (32 a to d).
- The repository secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are set; the token
  is scoped to Workers scripts on the account and to routes and DNS on the site's zone.
- Not done here: the first publish, which follows the merge into `main`.

## Security review of the trust boundaries (worker 2)

A review of the conductor and node boundary (transport, enrolment, signed instructions,
vault, moves) and of the operator surfaces (web sign-in, CSRF, proxy identity, OAuth, cards,
Telegram, HTML escaping), then of the master move, passkeys, backups and connections.
Fixed, each with a test (decisions 234 to 238):

- A node can no longer claim a fake conductor move to set its own instruction counter
  (`move-claim.test.ts`); `hub.instruct` never throws on a malformed instruction.
- Telegram ignores the operator in chats other than the paired one (`paired-chat.test.ts`).
- The no-script form redirect refuses `/\host` (`web-chat.test.ts`).
- A moved node redials the new conductor after a dropped connection
  (`apps/node/test/handover-reconnect.test.ts`).
- A passkey counter that falls back to 0 is refused (`passkey-counter.test.ts`).

Checked and holding: instruction signature, node id, counter and expiry; single-use
enrolment codes; worker tokens compared in constant time; secrets sealed per node; sign-in
links, CSRF, body limits, Host and Origin checks; proxy JWT checks; OAuth state and PKCE;
card ownership and single use; HTML escaping and CSP.

## Hardening: limits under load and long-running operation (worker 2)

A review of what breaks after weeks of uptime, thousands of messages or a flapping network.
Fixed, each with a test that fails without the fix (decisions 239 to 250):

- Chat outbox: backoff to an hour, refusals for good fail at once, 429 waits honoured, order
  kept (`chat-master.test.ts`, outbox); a Telegram surface replaced in Settings no longer fails
  queued replies.
- Telegram: an update that keeps failing is skipped after five deliveries; an undownloadable
  voice note is reported (`telegram.test.ts`, `voice.test.ts`).
- Workers: an event that failed to store is not acknowledged (`workers.test.ts`); the node
  keeps backing off when sessions drop at once (`apps/node/test/reconnect-backoff.test.ts`);
  a flapping node is reported once (`chat-master.test.ts`).
- Store: indexes for the per-message and per-sweep queries (`store-indexes.test.ts`).
- Processes: what a session left in its group is killed (`adapter-sdk` `fake.test.ts`);
  context git commits time out.
- Master: a message it keeps crashing on goes to a thread (`chat-master.test.ts`).
- Hub: a frame handler that throws is logged (`transport.test.ts`).
- Backups: a failed scheduled run is retried an hour later (`backups.test.ts`).
- Artifacts: a growing file is copied once it settles (`artifacts.test.ts`).

Not changed (found, judged lower risk, left for later): no retention for `chat_messages`,
`workers` and `tasks` (the plan sets none); backups are built in memory (fine for a store of
hundreds of MB); a lost worker's automatic handoff is written at the first drop.

## Hardening: what grows on disk (worker 2)

Two items left above, fixed with a test that fails without the fix (decisions 251 and 252):

- The node's `audit.jsonl` rotates at 10 MB, keeps five files and keeps the hash chain across
  them, also after a restart (`apps/node/test/audit-rotation.test.ts`).
- Artifact capture honours the node's `artifacts.maxDiskMB` and the free-space reserve; a file
  over it is not copied and is recorded as `artifact.over_cap` (`artifacts.test.ts`).

## Hardening: the sandbox on current Ubuntu (worker 2)

On Ubuntu 24.04, bubblewrap fails with `setting up uid map: Permission denied` (AppArmor
restricts unprivileged user namespaces), so a node that followed INSTALL.md ran workers
unconfined without saying so. Checked by hand on an Ubuntu 24.04 host: the probe fails without
a profile and passes with the profile now in INSTALL.md. The node now logs the reason at start
(decision 253; `apps/node/test/sandbox.test.ts`, "a sandbox that is missing or refused").

## Tests independent of the host's free memory (worker 2)

The full suite failed on `dev` on a busy 8 GB machine: the `claude-code` variants of the
attribution tests got `not_enough_memory` because test nodes reported the host's real free
memory. Test nodes now report fixed numbers (decision 254), the same failures were reproduced
by forcing low memory, and the full suite is green.

## Backups and moves past a few hundred MB (worker 2)

Backup archives and move bundles held the store as base64 text twice over, so a store near
300 MB could no longer be backed up, restored or moved. Both are binary now (decision 255),
about the size of their contents (an archive of incompressible data was 1.69 times its size,
now under 1.1), and archives of the old format still restore (`backups.test.ts`).
## Milestone 19: clean design and the usage meter

Built against PLAN 5.18 (design language), 5.24 and acceptance 33, from the approved clean
mockups (`docs/mockups-clean`, stacked on the design PR and on milestone 18).

- Every screen uses the clean stylesheet: one accent, neutral machine tiles, the master as a
  teal circle, state as a dot and a word (decision 256).
- The chat list, the settings menu and the phone drawer end with one usage meter per account:
  tightest window first with its reset, `ok` / `warn` (75 %) / `bad` (90 %), and "Usage unknown"
  when nothing was reported. It opens `/usage/<account>`: each window with reset and source,
  the nodes allowed and their sign-in state, the workers on it now, and daily peaks for the
  last week and the three before (decision 257). This finishes the UI part of milestone 14
  that waited for a mockup (the meter and the account page).
- Tests: `clean-ui.test.ts` (33 a to c); the secret canary in `web.test.ts` and the screen
  checks in `web-ui.test.ts` now read the usage page (33 d).
- Owner request (17:42): the meter is one row until opened (the worst account's dot and
  percent), open or closed saved per operator; the bottom jump row is gone and the top search
  covers chats, projects and nodes, with Command K (decision 261). Test: `clean-ui.test.ts` (33 e).
- Still waiting for approved mockups: the passkey prompt, Settings > Backups, the Connections
  cards, the voice button, action cards in the web chat, the Full control state and the theme
  picker in the user menu. The clean set does not cover them; they follow its rules once their
  mockups are approved.

## Install walkthrough with the bundled apps (worker 2)

INSTALL.md followed step by step with the bundled conductor and node agent on one Linux host,
in throwaway directories, with the stub of the agent CLI: setup, serve, `node add`, the served
install script, a job, the web sign-in (link, Continue, session), the web chat, backups
(`init`, `now`, `test`), a wipe and `restore` with the node reconnecting, a second run of the
install script and `uninstall`. Found and fixed (decisions 258 to 260), each with a test:

- On a web-only install a sensitive setting could not be confirmed from its card, while a typed
  `/approve` in the web chat confirmed it, also with a chat service paired
  (`web-chat.test.ts`, "confirms a sensitive setting in the web chat, its only chat").
- After a restore, `backup status` showed the last run as running and no success; a run cut
  by a stop stayed running (`backups.test.ts`).
- Every conductor command printed a Node deprecation warning (`commands.test.ts`).
- Docs: the node config is `~/.fleetmind/node/node.json`; how to reach the web page from
  another device (`web.publicUrl`), also in `config.example.yaml` and setup's last lines; the
  Docker image now serves the web page.

Not run: the Docker image (no Docker access on the test host), the service units (tests cover
them with a dry run), Telegram (covered by the mock Bot API tests and docs/E2E.md).

## Fix: sign-in from a real browser

A check in a real browser found that a sign-in link could not be used: every page was sent
with `Referrer-Policy: no-referrer`, under which browsers post `Origin: null`, and the Continue
post refused it as another site. Pages now use `same-origin`, which still keeps the URL from
other sites. Test: `signin.test.ts`. The same browser run confirmed the usage meter opens,
closes and stays saved, and that Control K focuses the sidebar search (acceptance 33e).

## The Docker image, run for real (worker 2)

The install walkthrough could not run Docker; this pass did, on one Linux host with the
documented commands (`docker build`, `setup --yes`, `serve`, `status`, `node add`, `web`).
Found and fixed (decision 262): the image did not build (no compiler for the SQLite module), the
web page refused the host's browser with 421 and printed sign-in links to `0.0.0.0`, and the
image had no git for the context history and the git backup target. After the fix the image
builds, the health check turns healthy, `node add` prints the public URL, and a link from
`fleetmind web` signs a browser in through Continue (`web.test.ts`, "links a wildcard bind
through the loopback"). Not run: `docker compose` itself (the same image and ports), and a
backup to a git remote from inside the container (git is there; `backups.test.ts` covers the
target).

## Real-browser sweep of the clean UI on a phone width

Every reachable page of a fresh install (19 pages) was opened in a real browser at 360, 390 and
1280 px, light and dark, and in en, pt-BR and es (`ui.language`), checking for horizontal
overflow, console errors and the page language. All passed except one: on a phone the "master
unavailable" banner squeezed its text into a narrow column beside its button. The banner now
wraps, so the button drops below the text on narrow screens (`web/style.css`). Not covered: pages
that only show content with nodes, threads or artifacts (the sweep ran on an empty install).

## The node service, run as a real systemd user unit (worker 2)

The install script was run against a throwaway conductor on a Linux host, with the real
`systemctl --user`: the unit starts, the node comes online, survives a restart, and
`fleetmind-node uninstall --yes` stops it and removes only its own files. From a shell with no
`XDG_RUNTIME_DIR` (as after `su` or `sudo -u`) both the install and the uninstall failed to reach
the user's systemd; fixed and checked the same way (decision 263). Not run: a system unit as
root, and launchd on macOS (both covered by the installer's dry-run tests).

## Real-browser sweep of a populated install

The phone-width sweep of the clean UI, repeated on an install with two nodes (one offline), finished tasks in two
projects, a file with a preview and audit entries: 26 pages at 360, 390 and 1280 px, light and
dark. Found and fixed:

- A task that finished before anyone opened its web chat could not be opened from the chat
  list ("This chat is not available"). It now opens read-only with its timeline; sending is
  still refused (`web-chat.test.ts`, "opens the chat of a task that finished before anyone
  opened it").
- On a phone a wide button in the page header ("Add a node", "Chain intact") covered the
  subtitle; the header sides now keep their width and the title clips.
- A long hash in an audit row ran past the card; rows now wrap long words.
- "1 tasks": the task counts have a singular in en, pt-BR and es.

Not covered: the Connections page (its mockup waits for approval) and running loops.

## End-to-end steps for acceptance 22 to 33 (worker 2)

`docs/E2E.md` stopped at acceptance 21, so the run on real machines would not have checked
anything added after the MVP. It now has steps for pausing a node, sign-in links and languages,
backups and a restore, custom MCP servers with header secrets and OAuth, voice, remote account
sign-in and usage, action cards, themes and the clean web UI, the website, full control (dry
run, and a real install only on a spare machine) and moving the master (last). Step 1 now
connects Telegram from the web, which checks the one-tap setup with a real bot. Every command
was checked against the command layer. Also: `help` names `node pause ... move`, and
INSTALL.md no longer points to a Connections screen that waits for its mockup; it gives the
console call to the endpoint instead. Left out of the run until their screens ship: the
passkey prompt, the web record button and action cards in the web chat.

## Tests leave nothing in the system temp directory

Test runs left their temporary directories behind (configs, stores, sockets, backup targets),
thousands of them after a day of runs. `vitest.config.ts` now points `TMPDIR` at one directory
per run, and the global setup removes it when the run ends. Checked by running the suite and
counting the entries in the system temp directory before and after.

## Loop states in the operator's language

A loop's state showed as the raw store word (`backoff`, `idle`) in the chat's Work panel and on
the project page, in English whatever `ui.language` said, and without the dot of the clean
design. It is now a dot and a word from the message catalogue (en, pt-BR, es), and a loop
outside a project says "No project" instead of nothing. Test: `themes.test.ts`, "says a loop
state as a dot and a word in the language picked".

## Acceptance 32 and 33 checked against their text

Both criteria were read clause by clause against their tests. 32 holds (every brand file the
site ships is byte-equal to `docs/brand`; `site.css` and `site.js` are the site's own). One gap in
33 (c): the account usage page must list the workers and the chats using the account, but the test
ran a worker with no chat. It now runs a chat's task on the account and checks the row names the
chat, its state and node, and links to the chat (`clean-ui.test.ts`).

## Real processes for loops, pause and move, custom MCP, usage and moving the master (worker 2)

The bundled conductor and two bundled node agents ran on one Linux host with the stub of the
agent CLI, through the flows the earlier walkthrough left out: remote account sign-in on both
nodes, a usage report reaching `account usage`, a task-list loop, `node pause alpha move beta`
with a running job (it continued on beta and finished), a stdio custom MCP server reaching a
worker with its blocked tool refused, and `transfer` of the master to beta with a job running
(it finished under the new conductor, both nodes reconnected). Found and fixed, each with a
test (decisions 264 to 266):

- Moving the master handed every node to a new conductor that had died at start, leaving the
  fleet with nobody serving. The target now waits for the new conductor's health check, and a
  conductor that does not come up rolls the move back.
- A multi-line task typed on the host lost its newlines.
- A connection added without accounts or nodes silently reached no worker; the reply says so,
  and the Add MCP card asks for both.
- The CLI stub dropped usage reports, so the usage meter had never run end to end with the
  Claude Code adapter; it now reports them as the CLI does.

Not run: action cards and voice through a live master (they need a model), and the old
conductor's retirement after a real move (it waits for the handover window; `move.test.ts`
covers it).

## Docker Compose, run for real

The image had been run with `docker run` but `docker compose` itself had not. This pass ran the
documented steps with the repository's `docker-compose.yml` on a Linux host (Compose v2.32):
`compose build`, `compose run --rm conductor setup --yes ...`, `compose up -d`, then `status`,
`node add` and `web` through `compose exec`. The health check turns healthy, `node add` prints
the public URL, the sign-in link from `fleetmind web` signs a browser in through Continue, and
the configuration and data survive `compose down` and `up` in the named volume. No change was
needed. Note: `setup --yes` turns Telegram on unless `--no-telegram` is given, so an unattended
setup without a bot token stops with a message asking for one (as documented).

## Security review of backups, custom MCP, voice, cards and remote sign-in (worker 2)

Milestones 11 to 15 read for authorization, injection, secrets in logs and chat, unbounded input
and races. Held up: archive sealing and restore checks, backup target names, the OAuth flow
(PKCE, single-use state bound to the operator, HTTPS-only endpoints, no redirects), the node's
MCP gateway (tool allowlist, API path confinement), Telegram setup, card ownership and single
use, sign-in policy checks and the login subprocess. Fixed, each with a test (decisions 267 to
273): voice confirmation with providers that score no word, a stale yes, dictated credentials,
the pasted sign-in code kept in chat history, a code slot burnt by an offline node, a card spent
on a typo, per-model usage windows dropped and unbounded usage reports, and git names read as
options. Not covered: concurrent speech-to-text jobs are not limited (paired operator only).

## Real-browser sweep with running work

The populated sweep was repeated with work in flight: two nodes, a long task running, a task
waiting for a node, a loop running, one backing off, one paused and loops in projects that had
no task yet. 29 pages at 360, 390 and 1280 px, light and dark. Found and fixed:

- A loop that had not spawned yet linked to a project page that did not exist (404): projects
  were registered only by a spawn. A loop now registers its project when it starts (decision 274).
- A paused loop said "paused by op_..." (the operator's internal id); it says "paused by the
  operator".
- The empty master chat offered "Add my first node" with nodes enrolled; it says "Add a node".
- On a phone the project page's "New chat in project" button squeezed the project's name to a
  few letters; on a phone it is an icon button.
- Counts of one: "1 projects", "1 requests" and "1 days ago" now have singulars in en, pt-BR and
  es, and two loops on a project page are titled "Loops".

Test: `themes.test.ts`, "links a loop that waits to its project page, names who paused it, and
says counts of one in the singular". Not covered: the Connections page (its mockup waits).

## Milestone 20: default models and the master's model (worker 2)

Owner requests of 2026-12-01 20:04 and 20:07, planned as milestone 20 with acceptance 34; the
settings sweep of 20:10 is planned as milestone 21 (acceptance 35) and waits for the clean
settings mockups.

- The master's model and effort are the settings `master.model` and `master.effort`: changed
  from the master chat header menu (it lists what the master's account offers), Settings >
  General, the `model` command (also on Telegram) or a master proposal; persisted, audited, used
  from the next triage step, kept across restarts. Decision 158 is replaced by 275 to 278.
- Default model and effort per account (account page), node and project (`workers.model`,
  `workers.effort`), resolved chat > project > node > account > provider; a default the node may
  not run is passed over. Workers record where each part came from and the header says it
  ("opus (from node alpha)", "Sonnet 5.5 (account default)").
- The Claude Code adapter passes on the model the CLI names, so the master's header shows the
  real model when nothing is set. "1 open task" in the singular, in every language.

Tested: `model-defaults.test.ts` (acceptance 34 a to g) and the updated web chat test; full
suite, lint, typecheck and build green. Not run: a real master on a real subscription (the
model name shown then comes from the CLI's init message).

## Milestone 21: settings with fixed choices (non-UI part)

Built (branch `feat/m21-fixed-choice-settings`):
- `setting-forms.ts`: the control of every setting (decision 280), with `read` and `write`
  between the control's value and the compact configuration form; durations gain weeks, months
  and years (decision 279).
- `set <key>` alone in a chat or Telegram puts the setting on a card whose buttons are the
  control's choices, in plain words; the card takes a node or project scope, and "Use the
  default" removes the override (decisions 281, 282).

Tested: `setting-forms.test.ts` (acceptance 35 a for the table, c, d) and the updated card
test; full suite, lint, typecheck and build green.

Waits: the settings screens themselves (acceptance 35 a and b in the web UI) are built once
the clean settings mockups (`settings-new-*.html` on `design/ui-clean`) are approved.

## Connections, voice in the composer and action cards in the web UI (milestones 12, 13, 15)

The UI parts of milestones 12, 13 and 15, built from the clean mockups the owner approved on
2026-12-01 (`docs/mockups-clean`, commit 9edd852): Settings › Connections with Connect Telegram
(BotFather, paste, one-tap pairing), the Telegram page, Add custom MCP (remote with headers or
OAuth, or local on a node, vault secrets by name), the OAuth sign-in wait, each tool as Read,
Write or Blocked with the connection's scope; the composer's record button with recording and
transcribing states, voice messages with what was heard, the unsure-word question as a Yes/No
card; action cards as forms in the chat, done and expired states, and `/cards/<id>`.
Decisions 283 to 287.

Tests: `telegram-setup.test.ts` (dialog, pairing wait, Telegram page, pair another),
`custom-mcp.test.ts` (the web add flow with a new vault secret, tool marks and scope; an OAuth
server waiting for sign-in), `voice.test.ts` (mic, heard bubble, Yes/No question, no mic with
speech-to-text off), `cards.test.ts` (form, done in place, expired, own page),
`telegram-conductor.test.ts` and `web-ui.test.ts` updated, translations in pt-BR and es.
Checked in a real browser at 1280 px: the Connections page, the Add custom MCP dialog, a card
submitted through the page script and the voice question answered with Yes. Not run: a real
microphone recording (headless browser), the OAuth pop-up against a real server.

Then run in a real browser against a local OAuth MCP server (discovery, registration, PKCE,
approval page): Add custom MCP with OAuth opens the sign-in tab, the callback lists the tools
and the first tab follows. Found and fixed: Save on a connection's page sent the browser to
the API path (a 404 page) instead of reloading the page; the marks and scope were saved. A
check in `web-ui.test.ts` now fails if the page script navigates to an `/api/` path.

## Docs checked against behaviour after milestones 20 and 21 (worker 2)

Acceptance 21 asks that the docs match the behaviour. Checked on `dev` after milestones 20 and
21 merged (lint, typecheck, 669 tests and the build green). Found and fixed:

- `docs/ROADMAP.md` and the README had no line for milestones 20 and 21: v1.8 added.
- `docs/INSTALL.md` did not say how to choose models or that `set <key>` alone gives a card:
  new section "Models and settings from the chat".
- `docs/ADAPTERS.md` showed the event type without the `limits` event (milestone 14) and
  `done.model` (milestone 20): both added, with what the conductor does with them.
- `docs/E2E.md` had no step for acceptance 34 and 35: step 27 added, moving the master is 28.

- `docs/INSTALL.md` still told the reader to connect Telegram from the browser's console
  "until the screen ships"; the Connections screen has shipped, so it walks through Settings ›
  Connections › Connect Telegram.

## Hardening of milestone 20 (worker 2)

Reviewed model choice against acceptance 34 and the pause-and-move flow of 22(e). Fixed:
- A task moved off a paused node lost the model the operator had picked in its chat while it
  ran (it restarted with the original request's model). It now keeps a chosen model and
  effort; defaults resolve again on the new node (decision 288).
- Changing only a running task's effort marked its model as chosen in the chat, so the header
  stopped saying where the model came from. Each part keeps its source unless it changed.

- Milestone 21: `set limits.maxWorkers` in a chat or Telegram offered only 1 to 8 as buttons
  while the web stepper goes to 16 (acceptance 35 d asks for the same choices). A stepper now
  offers its whole range, four buttons to a Telegram row.

Tested: `node-pause.test.ts` (move carries the chosen model), `model-defaults.test.ts`
(effort-only change) and `setting-forms.test.ts` (every stepper's buttons span its range); each
failed before its fix. Full suite, lint and typecheck green.

## Hardening of the Connections page, voice and action cards in the web UI (worker 2)

Reviewed the web UI parts of milestones 12, 13 and 15 (server routes, rendering and the page
script). Fixed:

- A connection's page listed only registered projects (and current accounts and nodes) as
  scope boxes. A connection scoped to a project not registered yet lost it on Save, and an
  empty project list means every project: Save widened its reach. The page now also lists
  what the scope already names.
- Add custom MCP with "New secret…": when the connection itself was refused (a taken name, a
  bad URL), the retry tried to make the same secret again and stopped at "a secret named …
  exists". The new secret is now picked in its row once stored.
- The recorder could call `stop()` twice (time limit, then a click), which throws on an
  inactive recorder.

Tested: `custom-mcp.test.ts` gains a case that failed before the fix. Lint, typecheck and the
full suite (676 tests) green. Not run in a real browser: the two page-script fixes.

## Hardening of milestones 18 and 19 (worker 2)

Reviewed the website (acceptance 32) and the clean web UI with the usage meter (acceptance 33)
on `dev`. Fixed:

- The browser's address-bar colour followed the system's light or dark mode even when the
  operator had chosen a theme, so a dark page could sit under a light bar. The page head now
  gives the chosen theme's colour, and the page script switches it with the theme.
- The website test checked only `href` links: a broken `src`, a missing file named by a
  stylesheet `url()`, or a stylesheet or script loading from another origin would have
  passed. It now checks all three.

Tested: `themes.test.ts` (fails before the fix) and `site/test/site.test.ts`. Lint,
typecheck and the full suite green. Checked in a real browser: switching the theme moves the
address-bar colour, Control K focuses the search field, and on a 390 px phone the drawer's
usage meter is one row that opens with the sidebar's.

## The conductor says why it stops

A conductor run under a service manager stopped with exit code 0 and no log line, so nothing
showed whether a signal or a move had ended it (a clean exit is also not restarted by
`Restart=on-failure`). It now logs `conductor stopping` with the reason (`SIGTERM`, `SIGINT`
or retired after a move) before it shuts down. Checked by starting a conductor and sending it
SIGTERM: the line appears and the exit code is 0.

## Real-browser sweep of action cards, the Connections page and voice (worker 2)

A conductor with two nodes, a stdio custom MCP connection and one action card of every kind in
the web master chat, driven in a real browser: each card submitted, right and wrong. The
Connections page, the Add custom MCP dialog, a connection's page and the composer's microphone
(blocked by the browser: it says so under the composer) held up. Fixed (decisions 289 to 291):

- A mistyped Telegram token, a wrong recovery key or a bad setting value spent the card: the
  form disappeared and the operator had to ask the master again. Those cards now stay open to be
  corrected; a card that fails in any other way is still spent, and the page now shows its
  failed state at once instead of leaving a dead form whose next press said "used already".
- The Add MCP card asked for accounts and nodes as comma-separated text; it now has the same
  ticked pickers as the screen, and Sign-in starts on None.
- Setting cards were titled with the raw key (`Change notifications.level`); they use the
  setting's plain-language name. Ten settings had none in the catalogue (usage percents, voice,
  languages, backups) and showed their key on the settings page too.

Tested: `cards.test.ts` (a refused card that stays open, one that is spent, the pickers, an
unknown node refused) and `setting-forms.test.ts` (every setting has a plain-language name);
each failed before its fix. Lint, typecheck, build and the full suite green.

Not changed, left to the settings screens of milestone 21 (waiting on their mockups): a
setting card whose control is not a single choice (retention, durations, quiet hours) is still
one text field in the compact form, as the settings page is today; and settings have no
one-line help text yet.

## Repository check and roadmap (worker 2)

On `dev`: lint, typecheck and the full suite (679 tests) green; gitleaks over every branch's
history finds nothing, and no commit or file carries personal data. The roadmap was behind the
build: v1.2, v1.4, v1.5 and v1.7 have their screens and are now marked done in
`docs/ROADMAP.md`, the README and the website's roadmap page. Still waiting on approved designs:
Settings > Backups (v1.3), turning full control off from Settings > Nodes (v1.6) and the
settings screens of milestone 21 (v1.8).

## Milestone 21: a plain-language help line for every setting

The settings page showed each setting's internal note under its name (`keep, ttl:<duration> or
job+<duration>`, `off, chat or cli`), which is the compact form the owner asked to keep out of
sight. Every setting now has a one-line help in plain words (`help.<key>` in the English,
Portuguese and Spanish catalogues), worded after the clean settings mockups where they give one,
and the page shows it. The internal note stays in the settings API.

Tested: `setting-forms.test.ts` (every setting has a help line in each language, none in the
compact form) and `web-ui.test.ts` (the page shows the help, not the compact form); both failed
before the change. The settings screens with fixed-choice controls still wait for the approval of
the clean settings mockups.

## The chat header follows a model change (worker 2)

Driving the master chat in a real browser: after `/model haiku` (or a change from Telegram, or
the provider naming the model after the first step) the reply arrived live but the header kept
the old model until the page was reloaded. The live refresh now also swaps the header's model
menu, unless it is open. Checked in a real browser: the header follows `/model` without a
reload, and an open menu is left alone. Not covered by an automated test: the page script has
no DOM test setup; the server side (the page names the new model) is in
`model-defaults.test.ts`.

A full run near midnight (UTC) found two more things: the action-card test expected a bare
time, but a card that expires after midnight shows its date too, so the test failed every
evening from 23:30; and `clock()` put the UTC date in front of local hours, so in a timezone
behind UTC an evening time showed the next day's date. The date is now local, like the hours.
Tested: `clock.test.ts` (fails before the fix) and `cards.test.ts`.

## Settings › Models (milestone 20 screen, worker 2)

Built from the approved clean mockup `settings-new-models.html`; the other settings screens of
milestone 21 are worker 1's. The page (`apps/conductor/src/ui/settings-models.ts`):

- "Which model would a task use?": pick a project, computer and account; the chain chat >
  project > computer > account > provider shows each level's value, which one wins and any
  that was passed over, then one sentence with the answer and why. It asks `Workers.defaults`,
  the same function a new task is placed with (decision 293).
- The master: its model and effort (what its account offers); its account and agent program,
  read-only and set at install. "Everywhere" shows the provider's default (decision 292).
- A model and effort picker per account, computer and project, with "Use the default" naming
  what the row would inherit and "Set here" when it sets one. One form posts to `/api/models`,
  which changes what differs through the same paths as the chat (decision 294).
- Strings in English, Portuguese and Spanish (`messages-models.ts`).

Tested: `settings-models.test.ts` (set and clear each level, the chain and its answer agree
with what a task runs with, refusals in the chat's words, a passed-over default, the master's
model and effort, the audit). Checked in a real browser: the save bar and a row's effort
picker appear on change, Save keeps the page, the explainer follows its pickers.
Not done here: the styles of the chain, picker row and answer (`.chain`, `.pickrow`, `.answer`)
come with worker 1's settings layout; until both are on `dev` they show unstyled.
## Milestone 21: the settings screens with fixed choices

Built from the clean settings mockups the owner approved on 2026-12-01
(`docs/mockups-clean/settings-new-*`). Every setting is a control of its value's shape: steppers,
a number and a unit, "Keep forever" or "Delete after" with a unit and what it counts from,
option cards, segmented choices, time pickers, ticked pickers fed by what exists, a word list,
the backup target as option cards with vault secret pickers. Each row has a plain-language name,
the one-line help and where its value comes from ("Set here" with "Use the default"); technical
ones sit under a closed Advanced area. New sections: Models (a plain form until its own screen
lands), Work and limits, Loops, Files, Voice and Backups (with the last run and Back up now).
Four values of the mockups became live settings (decision 296). Decisions 295 to 298.

Tested: `setting-forms.test.ts` (every control, rendered with each value it can hold, posts back
the same compact value; a part that is not a whole number is refused in plain words) and
`web-ui.test.ts` (every setting is on a section page with no field to type a format in, and a
row saved from its parts lands in the compact form). Lint, typecheck and the full suite green.
Checked in a real browser at 1280 px and 390 px: a limit switched to "Tell me after" and saved,
"Use the default" brings the default back, the file retention and placement saved, words added
with the button and with Enter, a backup target change waits for the chat's confirmation.

Not done here: the Models screen and the model rows of the project, computer and account pages
(milestone 20's UI, being built on its own branch); a project's "May run on" and "May use" are
still shown, not edited, on its page; a chat or Telegram card for a setting that is not a single
choice (retention, durations, quiet hours) still asks for the compact text.

## One request, one host, one result (worker 2)

Acceptance 34(g) fixed "1 open task"; four other counts on the web pages still read "1 requests
wait for you" (fleet banner and the waiting chat), "1 hosts allowed" (master's network) and
"1 results" (settings search). Each now has its singular in English, Portuguese and Spanish.
Tested: `model-defaults.test.ts` requires the singular for these counts in every language and
checks that every singular in the catalogues says "1" and differs from the plural; it fails
without the new strings. Chat replies keep the "worker(s)" form.

## Milestone 22: machine readiness (worker 2)

The owner's 2026-12-02 request, planned as PLAN 5.29, acceptance 36 and milestone 22. A machine is
set up once:

- Node: `readiness.ts` checks `boot`, `awake` and `browser` on Linux, macOS and WSL from the
  machine's own state and plans the fix (the table of 5.29). The items go with the metrics,
  checked at start and on every reconnection; `node.readiness` checks again and, with `fix`,
  runs what needs no person (`sudo -n`, `powercfg.exe`). CLI: `fleetmind-node ready [--fix]
  [--dry-run] [--sleep allow|prevent]` and `fleetmind-node browser [<token> | - | off]`.
- Installer: after the service, asks for the browser extension's token once (only with a
  terminal), runs `ready --fix` with the install's one sudo prompt and restarts the service.
  Never sleeping is the default; `--allow-sleep` opts out; `--never-sleep` is gone.
- Workers: with `browser` in the node policy (the `full-control` template lists it) and the
  token on the node, the gateway offers a `browser` MCP server (Playwright MCP in extension
  mode) that drives the operator's logged-in browser. The name `browser` is reserved for it.
- Conductor: `Readiness` sends one chat message and one push per node and item that only a
  person can fix; `/node_ready <node> [fix]`; master capability `nodes.readiness`; worker
  capability `operator.needs` for passkeys, two-factor taps and CAPTCHAs (one push, one chat
  message linking the task, audited). Decisions 299 to 304.

Tested: `readiness.test.ts` (acceptance 36 a to d: each system's plan and states with a fake
machine, the installer's dry run, `sudo -n` on a remote fix, one message until fixed and broken
again, `operator.needs` once with a push that does not carry the text, the browser server only
with policy and token and the token in no report, log or audit row); `install.test.ts` runs the
installer with a fake `sudo` and checks the readiness output; `full-control.test.ts` updated.
Lint, typecheck and the full suite green.

Not tested on real machines: masking the sleep targets and the logind drop-in on a laptop,
`pmset` on a Mac, `powercfg.exe` and the logon task on Windows with WSL, and Playwright MCP's
extension mode with a real token. These belong to the E2E run (docs/E2E.md). Not built: the
readiness panel with a Fix button on the node page; it waits for an approved mockup (PLAN 5.18).

Review after the merge (worker 2): the `browser` server ran with the gateway's scratch `HOME` and
no display, so Playwright MCP would have opened Chrome on an empty profile without the extension
(or no window at all on Linux); it now gets the machine's home and the desktop session variables.
A node whose policy does not allow `browser` no longer asks for a token (a server without a
desktop stays quiet). `ready --dry-run` quotes its lines, which now paste into a shell as they
are (the logind and WSL lines did not). Decision 305. Tested in `readiness.test.ts` (the server's
`HOME` and `DISPLAY`, the browser item before and after the policy allows it, every planned line
parsed back by `sh` into its arguments); both new checks fail without the fix. Checked on a Linux
machine: `ready` and `ready --fix --dry-run` from the built bundle.

## Milestone 21: setting cards with the same choices (acceptance 35 d)

`/set <key>` in a chat, and a `set-setting` card from the master, no longer ask for the compact
text when the setting is not a single choice. Telegram and the chat show "Use the default" and
the usual values as buttons (`presets` in `setting-forms.ts`: retention, durations, task time
limits, sizes, limits, daily times, quiet hours, file placement), with a link to the web card
for any other value. The web card shows the settings screen's own control and posts its parts,
which the server turns into the compact form with the same `fromParts` and `write` as a
settings row (decision 306). The page script's control events are shared by the settings
screens and the cards.

Tested: `setting-forms.test.ts` (every preset is a value the configuration loader reads and the
control writes back unchanged; Telegram buttons set a retention and quiet hours; a web card
saves quiet hours and a retention in weeks from its parts, refuses a part that is not a whole
number and stays open, and renders the control with no text field for the value) and
`cards.test.ts`.

## Readiness check without blocking the node (worker 2)

The readiness check and a remote fix ran their commands with `spawnSync`,
so on WSL (a dozen `powercfg.exe` and `schtasks.exe` calls) the node stopped answering pings
and could drop its connection in the middle of a fix. The commands now run asynchronously; the
node sends the fresh items when the check ends. Decision 307. Tested: `readiness.test.ts` runs a
command through the machine's own probe and checks that timers keep firing while it runs (it
fails with the old probe); the full suite is green, and `ready` and `ready --fix --dry-run` from
the built bundle give the same output as before on a Linux machine.

A project's "May run on" and "May use" are now switches on its settings page, one per active
computer and per account (`settings-new-project.html`), saved with the page's save bar;
"Any allowed computer" and "Any allowed account" remove the pins. The ticked list replaces the
pins through the same `project pin` handler as the chat, every name checked first so a refused
save changes nothing. Tested in `web-ui.test.ts`; checked in a real browser at 1280 px.

## Chat send finishes before the store closes (worker 2)

The full suite on `dev` ended with an unhandled rejection: a chat send in flight recorded its
state after the conductor had closed the store. `Chat.stop()` now waits for the send loop.
Decision 308. Tested: `setting-forms.test.ts` raised the error before the fix and runs clean
after it; lint, typecheck and the full suite are green with no errors.

In the same branch, a project's pinned computers are listed by name: they came in the order of
their random ids, so the new switches test in `web-ui.test.ts` failed about half the time.

## Review of the settings and Models screens (worker 2)

A review of what milestones 20 and 21 brought to the web UI found five faults, each fixed with a
test that fails without the fix:

- Saving the Models page cleared a computer's or account's default that its picker no longer
  offered (a policy forbidding it since); a unit outside a row's list (`2w`) showed as the
  first unit and was saved that way once edited. Pickers keep the stored value (decision 311).
- "Use the default" for the master's model did nothing when the configuration file names one
  (decision 309).
- Once a pinned computer was removed, a project's computers could not be saved again, and a
  refused save left half of its changes (decision 310).
- One refused row of the Models page left the rows before it written; every row is now found
  before any is written.

Tested in `settings-models.test.ts`, `web-ui.test.ts` and `setting-forms.test.ts`.

Also: merging `main` into a branch from `dev` dropped a sandbox test that `dev` has (the file
was added on both sides with no common base, and the merge kept `main`'s copy). Restored on this
branch; release merges of `dev` work into `main` should check that
`apps/node/test/sandbox.test.ts` keeps "a sandboxed worker resolves its own path".

## A worker cannot flood the operator's phone (worker 2)

`operator.needs` sent one push for every differently worded ask, so a looping worker could send
a push a second. Now one per worker every five minutes (decision 312). Tested in
`readiness.test.ts` (acceptance 36 c): a second ask right after is refused without a push, and
the same ask five minutes later is sent; it fails without the fix. Lint, typecheck and the full
suite are green.

## Card buttons with long values (worker 2)

Review of the setting cards (milestone 21 d): a Telegram button whose value did not fit in the
button data went by its place in the options, which are read again at the press. Nodes are
listed by label, so a computer enrolled in between turned "Move to z-computer" into another
computer. Such a value, and one with a character the press does not read back, now goes by a
digest of itself (decision 313). Tested in `setting-forms.test.ts`: a placement button pressed
after a node with an earlier label was enrolled sets the node it named; it fails without the fix.

## Release to `main` (2026-12-02)

Every pull request built so far went to `main` after a staging check: milestones 1 to 22 with
their fixes (#8 to #85 and #90 to #93; the mockup drafts #47, #55 and #86 and the dependency
updates #87 to #89 stay open). Before the merges, staging ran the `dev` head: lint, typecheck,
the full suite and the build were green, the staging conductor and node restarted on the new
build, and a browser signed in with a link and opened every page the UI links to (32 pages, no
error status, no console error). Pull requests that no longer merged cleanly got `main` merged
into their branch first; after the last merge the code on `main` is the same as on `dev` and
the full suite passes on `main` (705 passed, 4 skipped).

Found on staging: one test in `model-defaults.test.ts` read the master's receipt ("Received.
Working on it.") as its answer when the machine was loaded; it now waits for the answer (#93).
The readiness check reports `boot` as missing on the staging machine, whose node runs from a
hand-written system unit rather than the installer's service; that is the expected answer for
a node the installer did not set up.

## Dependency updates checked (worker 2)

The open Dependabot pull requests, each checked out and run locally: TypeScript 7.0.2 passes the
type check (it still reports a planted type error) and the build of every package; the
`actions/checkout` 7 bump only changes the action version. `@types/node` 26 also passes, but it
describes Node 26 while `engines` supports Node 22.12, so Dependabot now ignores major updates of
`@types/node` (decision 314). The full history passes gitleaks 8.30.1 with the repository's
`.gitleaks.toml`.

## TypeScript 7 (worker 2)

The type check and the package builds run on TypeScript 7.0.2 (decision 315). Checked on the
merged `dev` head: a planted type error is still reported, the built JavaScript is the same and
the declarations differ only in member order, and lint, typecheck, build and the full suite are
green (705 passed, 4 skipped).

## Docs match the settings (worker 2)

Acceptance 21 ("docs match behavior") had no test for the settings: nine keys from
milestones 4, 13, 14 and 20 were missing from the table of PLAN 5.16. The table is complete and
`docs-match.test.ts` keeps it equal to the settings registry (decision 316); it fails on the
old table.

## Review of moving the master and of backups (worker 2)

A review of 5.19 and 5.21 found six faults, each fixed with a test that fails without the fix
(`move.test.ts`, `backups.test.ts`):

- A move copy that failed its checks stayed on the target, vault key included, and blocked
  every later move to that machine (decision 318).
- A start whose answer was lost rolled the move back while the new conductor ran, and the
  rollback's discard could delete its data; the grace period could retire the old conductor
  with no proof the new one ever ran (decision 319).
- Scheduled backups kept running on the frozen conductor (decision 320).
- Two `transfer` commands at once both started (decision 321).
- Archives on a path target were not synced to disk (decision 322; not unit tested).
- A test restore left plaintext in the temporary directory after a crash (decision 323).

Also: a name every object has (`constructor`, `toString`) was taken for a setting, a card kind
or a task status, and failed with a JavaScript error or a 500 (decision 317).

## Review of continuous mode, the outbox and the master's supervision (worker 2)

A review of 5.0 (the master chat never blocks) and 5.14 (continuous mode) found five faults,
each fixed with a test that fails without the fix (`loops.test.ts`, `settings.test.ts`,
`chat-master.test.ts`):

- An idle loop on a flaky network paused after three failed reads of its queue spread over
  days: reads that worked in between did not clear the count (decision 324).
- Hours of the day with the same start and end kept a loop backing off for good, with no error;
  the same for quiet hours (decision 325).
- With one chat service down, every other surface waited behind it, the web chat included, for
  up to an hour (decision 326).
- Two IPC errors from the master process before its exit ended the conductor (decision 327).
- A resumed thread that waited on the operator again sent no message the second time
  (decision 328).

## Shared context reviewed against 5.13 (worker 2)

A review of the context store, its scoping, packs, captures and handoffs (PLAN 5.13,
acceptance 15). One fault, fixed with a test that fails without the fix: rules of
`context.mapping` by tag were ignored for the built-in file store, so a note tagged `work` but
labelled `personal` stayed readable by personal workers (decision 329). Tested in
`context.test.ts` ("the built-in store"), including notes indexed before the change. Still left
out, as decision 108 says: encryption of node-local context and hiding titles in a shared chat.

## Review of artifact transfers and vault tokens (worker 2)

Acceptance 13 and 14 read against the code; five faults, each fixed with a test that fails
without the fix (decisions 336 and 337):

- A transfer cancelled or expired while its destination was offline stayed on that node: a
  partial file on disk, counted against the node's transfer limit, so two of them blocked every
  later transfer. Cleared on reconnect (`artifacts.test.ts`).
- A move verified on its destination expired after an hour if its source was away, and the
  source copy was then never deleted. It now waits for the source (`artifacts.test.ts`).
- Revoking a vault token while a node was away left that node's worker running with the token
  once it came back (`policy.test.ts`).
- Taking a node from an account left the account's workers running there (`policy.test.ts`).
- A rotation stopped at the first node that could not take the token; a token command written
  as `/account@Bot token` or with two spaces ran but was stored as written
  (`policy.test.ts`, `commands.test.ts`).

Not changed: a worker that comes back after a rotation it missed keeps the old token until its
next task fails; the destination keeps a small record of each committed transfer.

## Review of the policy engine, approvals and access requests (worker 2)

Acceptance 5, 7, 8 and 12 checked against the code paths that change policy, bindings and
grants. Five faults, each fixed with a test that fails without the fix (decisions 338 to 342):

- A proposal or an access request approved after the policy changed was applied as stored,
  undoing the change made meanwhile or granting outside the narrowed policy.
- The master could approve its own proposal by writing `/approve <id>` into a node chat through
  `nodes.chat.send`.
- A worker could ask for the same thing again and again, each time a new approval and push.
- `node full-control <node> off` widened a node whose policy was narrower than the template.
- The host CLI could pin a vault-token account.

Tested in `policy.test.ts`, `web-chat.test.ts` and `full-control.test.ts`.

## End-to-end run on staging (2026-12-02)

`docs/E2E.md` was run on the staging conductor with two real nodes (the conductor's host and a
Linux container) and a real Claude Code subscription; the results and what was not run are in
its Results section. The Telegram steps wait on the test bot's user side.

Six defects found, each fixed with a test that fails without it (#101, decisions 330 to 335):
workers were never told that `./out` is kept, so a real agent's report was lost with the job;
`status` said "ready" for a master whose account could not power it; a request approved by its
id kept its card on the Waiting page; `backup init --help` made a new recovery key; a path backup
target under `/proc` froze the whole conductor (Node 22's recursive `mkdir` never returns there),
and a run cut by a restart silenced the next failure notice; the link of a remote account
sign-in never reached the chat. Also a test for acceptance 34 (f): clearing a node's and a
project's default model with `model ... default`.

Released to `main` after the staging check (lint, typecheck, the full suite of 721 tests, build,
and a browser sweep of 80 pages with no error): #96, #97, #98, #99, #100, #101 and #102.

## Review of the worker lifecycle and lost nodes (worker 2)

Acceptance 4, 6 and 10 read against `scheduler.ts` and `workers.ts`. Placement held up; three
faults in the lifecycle, each fixed with a test that fails without the fix
(`workers.test.ts`, decisions 343 to 345):

- A worker whose node never returned stayed `lost` for good, and its thread stayed running.
  It is given up at its time to live, which the node enforces on its own.
- A task the node refused failed the worker in the store but left it idle on the node until its
  time to live; a worker still running after its start timed out was not stopped either.
- A stop on a worker whose node was away did nothing, and the node's return reattached it.

## Release to `main` (2026-12-02, second batch)

Staging updated to `dev` and checked: lint, typecheck, the full suite (726 passed, 4 skipped),
build, and a browser sweep of 80 pages with no error. Released: #103 (policy engine, approvals
and access requests), #87 (`actions/checkout` 7) and, after the same check on 729 tests, #105
(worker lifecycle and lost nodes). #89 closed: TypeScript 7.0.2 was already on
`main` through #97.

Still open: the node page's readiness panel (milestone 22 UI) waits on the approval of its
mockup (#86); the Telegram steps of `docs/E2E.md` that need a user session (pairing, steps 6, 21
and the preview part of 18) wait on that session.

## Review of the outbound-write gate (worker 2)

Acceptance 20 checked against the command-line side of the gate (the `git` and `gh` wrappers),
where ordinary usage could publish without a check. Three faults fixed (decisions 346 to 348):

- `gh` writes were missed with `-R` before the subcommand, `--field=`, `-bText`, `-F body=@file`,
  and for `pr merge`, `pr close`, `issue close`, `repo edit` and similar commands.
- A git alias for `push` (or `send-pack`) went around the gate.
- A push past 500 commits or 1 MB of added lines was checked only in part.

Tested in `attribution.test.ts` (parsing, alias resolution, and a run with both adapters where
an aliased push, `send-pack` and two `gh` writes are refused and nothing reaches the remote).

Acceptance 17 then checked against the scoping rule: a `work` connection reached a node with no
classification when a work account ran there. A classified connection now needs a node of the
same class, refused by conductor and node alike (decision 349, `connections.test.ts`).

## Release to `main` (2026-12-02, fourth batch)

Staging updated to `dev` and checked: lint, typecheck, the full suite (734 passed, 4 skipped),
build, and a browser sweep of 80 pages with no error. Released: #108 (the outbound-write gate
for aliased pushes, every `gh` write and large pushes; classified connections only on nodes of
their class). Still a draft: #109, the node page's readiness panel, whose UI waits on the
approval of its mockup (#86).

## Milestone 22: the readiness panel's API (UI waits on its mockup)

The node page's readiness panel (5.29) needs two things from the conductor, built ahead of the
UI: `GET /api/nodes/<node>` now carries the node's last `readiness` report, and
`POST /api/nodes/<node>/readiness` (`{ "fix": true }` for the Fix button) runs the same check
and remote fix as `/node_ready`, audited with the signed-in operator and refused without the
CSRF token. Tested in `readiness.test.ts`. The panel itself waits for the approval of its
mockup (#86, now published for review).

## Acceptance review: every criterion against its tests (2026-12-02)

Each criterion of section 10 (1 to 36, every lettered part) was traced to the test that asserts
it. All are covered except the node page's readiness panel (36), whose UI waits on the approval
of its mockup (#86); its API is tested in `readiness.test.ts`. Two parts had no test and now do:

- 21: `docs-match.test.ts` checks that the `help` text names every command the conductor runs,
  that gitleaks runs in CI and in the pre-commit hook, that CI runs lint, typecheck, tests and
  build, and that every workflow job runs on `[self-hosted, mac]`.
- 33(e): `clean-ui.test.ts` checks that the sidebar search finds tasks by title and by project
  (nodes were already tested), and runs the page script's Command K handler against a stand-in
  document: Command K and Control K focus and select the field, other keys do nothing.

Covered by mock tests only, and left to the real-machine run of `docs/E2E.md`: the Telegram
steps that need a user session (pairing, steps 6, 21 and the preview part of 18), `pmset` on a
Mac, `powercfg.exe` on Windows, and Playwright MCP's extension mode with a real token.

## Acceptance 24 to 36 checked clause by clause (worker 2)

Every lettered clause of criteria 24 to 36 was matched to a test that asserts it. Two code faults
and the clauses with no assertion were fixed:

- 24c: a request with no proxy identity is now refused and audited, once a minute (decision 350).
- Spent sign-in links and ended sessions are dropped a day after they end (decision 351).
- New assertions: 25a every canary in the S3 and git targets; 27 free speech over Telegram
  reaches the master like typed text and is answered by voice; 34d the header menu lists the account's efforts and refuses one
  it does not offer; 34g a page with one task reads "1 open task"; 36c one push and one chat
  message per item until fixed; 36d the browser token is in no frame the node sends.

Left as is: 35a has one schedule setting, `backup.schedule`, which the plan defines as daily; 29c
names a second operator, which needs multi-user (section 8, designed, not built).

## Release to `main` (2026-12-02, fifth batch)

Staging updated to `dev` and checked: lint, typecheck, the full suite (742 passed, 4 skipped),
build, a browser sweep of 80 pages with no error, and the master answering in the web chat.
Released: #112 (acceptance 24 to 36 clause by clause: requests with no proxy identity refused
and audited, spent sign-in links and ended sessions pruned) and #114 (the master crash test
waited only 50 ms between kills, so on a loaded machine it could kill the same dead process
twice and count one crash; it now waits for each killed master to exit). Still a draft: #109,
the node page's readiness panel, waiting on the approval of its mockup (#86).

## Review of enrolment, the transport and the canary (worker 2)

Acceptance 1, 2, 3, 9 and 11 read against `enrolment.ts`, `hub.ts`, the node's handshake and
instruction checks, the Telegram intake and the redactor. Enrolment, instruction replay,
strangers on Telegram and the secret canaries held up. One fault, fixed with a test that fails
without the fix (decision 352): a node removed or re-keyed between the conductor's challenge
and the node's answer still got a session with its old key. Tested in `transport.test.ts`.

## Review of placement and account separation (worker 2)

Checked acceptance 5, 6 and 7 against the scheduler, the spawn path and the node's credential
directories.

- Fix (decision 353): two jobs started within seconds of each other both saw the node's last
  free memory, because a new worker has not used its memory when the node next reports. They
  landed on the same node past its headroom. Placement now counts the memory of workers started
  in the last minute. `workers.test.ts` starts two jobs on a node with room for one: the second
  goes to the other node and a job pinned to the full node is refused with `not_enough_memory`;
  the test fails without the fix.
- No change needed: metrics from a node are validated (positive total memory and cores, so the
  score cannot be NaN), spawns are synchronous up to the worker row so slot counts cannot race,
  and each account's profile directory is created 0700 inside the node's 0700 state directory
  (`policy.test.ts`, acceptance 7).

## Release to `main` (2026-12-02, sixth batch)

Staging updated to `dev` again and checked the same way (742 passed, 4 skipped; 80 pages with
no error; both nodes back online after the restart; the master answering). Released: #113
(the handshake reads the node's key again when the node answers, decision 352).

## Release to `main` (2026-12-02, seventh batch)

Staging updated to `dev` and checked the same way (743 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #116 (placement counts the memory of workers started in the last minute, decision
353). Still waiting: the node page's readiness panel (milestone 22 UI) on the approval of its
mockup (#86), and the Telegram steps of `docs/E2E.md` that need a user session.

## Review of the Telegram surface, the command layer and remote sign-in (worker 2)

Milestones 6 and 14 (acceptance 9, 18, 28, 29e) read against `telegram.ts`, `telegram-setup.ts`,
the pairing in `chat.ts`, `commands.ts` and `sign-ins.ts`. Three faults, each fixed with a test
that fails without the fix:

- Decision 354: `/pair <code>` in a group paired the operator to the group, so every member read
  the replies; pairing the same user again from another chat failed on the one-operator-per-user
  rule and burned the code. A code is now ignored in a shared chat (and stays good), and pairing
  a known user moves that operator's chat (`paired-chat.test.ts`, `telegram-conductor.test.ts`).
- Decision 355: a refused `answerCallbackQuery` (a press older than Telegram's window, or text over
  200 characters) failed the update, so the press ran up to five times. The press is confirmed
  once handled; the answer is cut to 200 (`telegram.test.ts`).
- Telegram's Start button in a paired chat answered "Unknown command"; it now gives the command
  list (`commands.test.ts`).

No change needed: the sign-in link from a node must be `https`, a code goes only to the node whose
sign-in waits for it and only once, stranger presses are audited and never answered, the bot
token stays out of logs and stored chat text.

Left as is: a long reply sent in several parts is sent again whole when a later part fails, so
the operator can see the first part twice; the outbox has no per-part state.

## Release to `main` (2026-12-02, eighth batch)

Staging updated to `dev` and checked the same way (746 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #119 (Telegram pairing ignored in shared chats and moved for a known user, a button
press confirmed once handled, Start in a paired chat lists the commands; decisions 354 and 355).

## Review of web sign-in, the trusted proxy and passkeys (worker 2)

Acceptance 24 (a) to (d) read against `web.ts`, `proxy-auth.ts` and `passkeys.ts`. Link
single use, the Continue page, anti-forgery, expiry, the proxy's signature, audience, issuer
and lifetime checks, and the passkey challenges held up. Two faults, fixed with tests that fail
without the fix (`signin.test.ts`):

- Refusals anyone can cause without signing in (a scanner on `/login`, a made-up token or
  passkey, a junk proxy assertion) each wrote a row to the audit log, which is never pruned.
  They now make one row a minute per reason, and a proxy token that does not parse is refused
  under a fixed reason instead of the parser's message (decision 356).
- `web logout` left sign-in links not opened yet usable; it now ends them too (decision 357).

## Review of the `claude-code` adapter (worker 1)

Milestone 3 read against PLAN 5.10: the flags and permission settings per tier, the stream
reader, the environment and the stop path. One fault, fixed with a test that fails without the
fix (decision 358): an `edit`-tier worker could write a git hook or `.git/config` and so run any
command through an allowlisted `git status`. `.git` is now denied to `Edit` and `Write` in the
working directory and every granted root (`permissions-stream.test.ts`).

No change needed: the prompt goes in on standard input, the MCP configuration is a 0600 file of
the worker alone, `--strict-mcp-config` and `--restricted` ignore a repository's own settings,
a whole shell is never on an allowlist, `bypass` is refused unless the scope's tier says so,
and a consumer that stops reading early still kills the CLI.

## Release to `main` (2026-12-02, ninth batch)

Staging updated to `dev` and checked the same way (748 passed, 4 skipped; 80 pages with no
error, signed in with a fresh link; both nodes back online after the restart; the master
answering in the web chat). Released: #121 (sign-in refusals audited once a minute, sign-out
ends unused links; decisions 356 and 357) and #122 (`edit`-tier workers cannot write inside
`.git`; decision 358). #121 carried a fake proxy token that gitleaks took for a key; the test
now builds it at run time and `.gitleaksignore` names that one finding in history, so the
history scan in CI stays clean.

## A long Telegram reply is not repeated on a retry (worker 2)

The item left open in the Telegram review: a reply longer than one Telegram message whose second
or third part failed was sent again whole, so the first part showed twice. The surface now skips
the parts already sent when the outbox retries (decision 359). `telegram.test.ts` fails the
second part of a three-part reply and checks the first part went out once; it fails without the
fix. Also read again without a change needed: full control (5.26: a refused proposal removes the
drop-in, turning it off only narrows the policy) and the redaction of secrets in the audit log,
chat text and stored messages (`secret set` in a chat is masked before it is stored).

## Release to `main` (2026-12-02, tenth batch)

Staging updated to `dev` and checked the same way (749 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #123 (a long Telegram reply is not repeated from its first part on a retry;
decision 359).

## Review of the master's capability API (worker 2)

Every capability of `capabilities.ts` read for what the master (or a worker) can reach and what a
call leaves behind. One fault in `threads.restart`, fixed with a test that fails without the fix
(`web-chat.test.ts`, decision 360): it ran the last follow-up instead of the operator's first
prompt, carried a pending move into the new thread, and a second restart in one message stopped
its task and ran nothing.

No change needed: workers get only `access.request`, `operator.needs` and the context tools;
policy, settings and account changes are proposals; arguments are strict schemas; a refused call
is audited; each master act in another chat is audited with the request it answers.

## Review of OAuth for custom MCP servers (worker 2)

Acceptance 26(c) read against `oauth.ts` and the callback route. Discovery (issuer check, S256
required, HTTPS or this machine only, no redirects), the single-use `state` bound to the
operator, and tokens kept only in the vault held up. Two faults, fixed with tests that fail
without the fix (`oauth-races.test.ts`, decision 361):

- A refresh answered after the connection was removed put its tokens back into the vault, and
  one answered after a new sign-in finished overwrote the new tokens. The vault entry is read
  again when the token endpoint answers.
- `/oauth/callback` is open to anyone, and each made-up `state` wrote an audit row; it now goes
  through the once-a-minute refusal of decision 356.

## Review of the node's sandbox and tool gateway (worker 1)

Read `sandbox.ts`, `wrap.ts` and `gateway.ts` against PLAN 5.6 and 5.10. One fault, fixed with
a test that fails without the fix (decision 362): bubblewrap bound the host root read-only, and
a read-only mount does not stop a connect, so a sandboxed worker could reach the user's systemd
over `/run/user/<uid>/bus` (`systemd-run --user` runs any command outside the sandbox), a tmux
server or ssh-agent under `/tmp`, or a container engine's socket. The worker now gets a private
`/tmp` and does not see the runtime directory or the container sockets; browser profiles,
keyrings, shell histories and more credential files of the home are hidden too
(`sandbox.test.ts`).

No change needed: workers and their MCP servers start in their own session (no terminal to
inject into), a `cli` connection runs only its configured read command for a secret in scope,
and a connection that brands its output keeps only its read tools. Not run here: bubblewrap
itself (this host's AppArmor refuses unprivileged namespaces); the command lines are tested.
Left as a stated limit: on macOS the seatbelt profile does not stop connecting to a socket.

## Release to `main` (2026-12-02, eleventh batch)

Staging updated to `dev` and checked the same way (754 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #126 (`threads.restart` runs the first prompt, once per message; decision 360), #127
(OAuth tokens of a custom MCP server follow the latest sign-in; decision 361) and #128 (a
sandboxed worker cannot reach host sockets that run commands; decision 362).

## Review of voice messages (worker 2)

Acceptance 27 read against `voice.ts` and its callers. Formats are checked at both entries and
the stored file name is cleaned, audio goes only to a private temporary directory and is removed
whatever happens, and the speech key travels only in a header. One fault, fixed with a test that
fails without the fix (`voice.test.ts`, decision 363): a `whisper-local` transcript that parsed
as JSON but was not an object (a voice note of just `42`) became empty and was refused.

## Review of machine readiness (worker 2)

The node's checks and fixes (`apps/node/src/readiness.ts`), the conductor's notifications and
`operator.needs` (`apps/conductor/src/readiness.ts`) and the installer's readiness step read
against 5.29. One fault, fixed with a test that fails without the fix (`readiness.test.ts`,
decision 364): a node whose unit was turned off with `systemctl disable` was reported as
starting at boot. The check now asks whether the unit is enabled, and the remote fix turns it on
again without sudo. No change needed: one notification per node and item until it is fixed and
breaks again, one push per worker per five minutes for `operator.needs`, the browser token kept
on the node, and a remote fix that runs root steps only with `sudo -n`.

## Voice messages: a dictated credential with an unsure word (worker 1)

Read `voice.ts`, the voice intake of `chat.ts`, the Telegram download and the composer upload
against PLAN 5.23. One fault, fixed with a test that fails without the fix (`voice.test.ts`,
decision 365): a dictated `secret set` with an unsure word (a digit is always unsure) asked for
a yes, then ran the masked text and stored `[removed]` as the secret.

No change needed: only a paired operator's audio is downloaded; the upload format is a fixed
list and the file name is cleaned; the audio is deleted after transcription, on failure and on
a duplicate, and leftovers are swept at start; the local commands get no shell and a bare
environment; the HTTP provider refuses redirects and times out.

## Release to `main` (2026-12-02, twelfth batch)

Staging updated to `dev` and checked the same way (756 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #130 (a local transcript that parses as JSON but is not an object is kept; decision
363), #131 (a turned-off node unit is reported as not starting at boot; decision 364) and #132
(an unsure dictated credential is dropped instead of running its masked text; decision 365).

## Review of redaction and the audit log (worker 2)

Read the redactor, the logger, the node's event path, the store's writes and the audit chain
against PLAN 5.6 and section 9. One fault, fixed with a test that fails without the fix
(decision 366): a secret stored with a trailing newline was not masked where a worker printed it
without one (`redact-log.test.ts`). No change needed: every log line, worker event, stored text
and audit detail passes the redactor before it is written, tool inputs are walked as objects
(no JSON text is masked after encoding), and `verifyAudit` runs on `audit verify`, backups,
moves and the web audit page. Left as stated limits: a hash chain does not show rows cut from its
end (the head hash travels in backups and move digests), and encoded forms of a secret are not
masked.

## Review of account usage and limits (worker 1)

Acceptance 28(b, c) read against the usage meter (`accounts.ts`), the placement guard
(`workers.ts`) and the `claude-code` stream reader. One fault, fixed with a test that fails
without the fix (`permissions-stream.test.ts`, decision 367): a refused per-model weekly window
paused the whole account for up to a week. No change needed: the newest report of a window
counts across nodes, a window past its reset reads empty, a report with no reset time turns
unknown after a day, reset times are clamped, and a worker cannot grow the usage table past
sixteen windows per node.

## Release to `main` (2026-12-02, thirteenth batch)

Staging updated to `dev` and checked the same way (758 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #134 (a secret is masked also without its trailing newline; decision 366) and #135
(a full per-model weekly window no longer pauses the whole account; decision 367).

## Review of the full-control install (worker 2)

The installer's full-control step, the node's marker and removal (`apps/node/src/full-control.ts`)
and the conductor's proposal, refusal and off (`apps/conductor/src/full-control.ts`) read
against 5.26 and acceptance 30. Two faults, each fixed with a test that fails without the fix:
an approved full control narrowed by another route than `node full-control <node> off` kept
the passwordless sudo drop-in on the node (`apps/conductor/test/full-control.test.ts`, decision
368), and the `sudo -n rm` fallback removed whatever path the marker file named
(`apps/node/test/full-control.test.ts`, decision 369). No change needed: the drop-in is checked
with `visudo` before it is installed, the request is proposed once and needs the operator's
approval, a refusal or an off while the node is away is answered on every report until the node
reports full control gone, and off never widens. Left as is: Settings > Nodes has no
full-control control yet; it waits on a mockup, and the chat command covers it.

## Review of projects and the web chat (worker 1)

Read `projects.ts`, the pin form of `web.ts`, `web-projects.ts` and `web-chat.ts` against PLAN
5.18. One fault, fixed with a test that fails without the fix (`projects.test.ts`, decision
370): a node chat opened inside a project offered models of an account the project's pin
excludes, and the next turn then refused the choice. No change needed: every spawn path places
through one `plan` that applies the pins and the archived state, a removed node keeps its pins,
web message ids are deduplicated per chat, the history's text filter escapes `LIKE` wildcards
and its numbers are checked, and only an operator can post into a web chat.

## Review of pausing a node (worker 2)

Acceptance 22 read against placement (`scheduler.ts`), `pauseNode` and `resumeNode`
(`workers.ts`), the move of a thread (`threads.ts`) and every route to them (chat, host,
master, web, cards). One fault, fixed with a test that fails without the fix
(`node-pause.test.ts`, decision 371): a thread moved off a paused node was started twice, once by
the slot its stopped worker freed and once by the move. No change needed: `node_paused` is a
waiting rule, so threads and loops wait rather than fail; the master and a card pass the same
checks as the operator; a move target must be another enrolled node, and one that cannot take
the thread leaves it waiting with the reason.

## Release to `main` (2026-12-02, fourteenth batch)

Staging updated to `dev` and checked the same way (761 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #137 (full control ends when its policy is narrowed by any route, and root removes
only the installer's drop-in; decisions 368 and 369) and #138 (a project's node chat offers the
models of the project's pinned accounts; decision 370).

## Review of action cards (worker 2)

Read `cards.ts`, the web card route and the Telegram press against PLAN 5.25 and acceptance 29.
One fault, fixed with a test that fails without the fix (`cards.test.ts`, decision 372): a
Telegram press whose choice no longer resolved applied the master's proposed value instead of
the one the operator pressed. No change needed: unknown kinds and prototype names are refused,
params are strict, the card is taken before its handler runs, a refusal that changed nothing
reopens it, the web view and submit are bound to the card's operator and a chat press to its
chat, and expiry is checked at the press.
## Review of action cards (worker 1)

Read `cards.ts`, the master's `ui.card`, the web submit route, the Telegram press and the `set`
command's card against PLAN 5.25 and acceptance 29. One fault, fixed with a test that fails
without the fix (`cards.test.ts`, decision 373): a `set-setting` card was posted for a key that
does not exist or at a scope the key does not allow, and refused only on submit. No change
needed: a card is taken before its handler runs (one use, even for two presses at once), it is
refused for another operator, another chat or after expiry, with each refusal audited; the
master has no route to submit; choice and multi-choice answers must be among the options read
at submit; a sensitive setting still waits for the chat confirmation; and a handler refusal
reopens only the kinds whose handler changes nothing when it refuses.

## Release to `main` (2026-12-02, fifteenth batch)

Staging updated to `dev` and checked the same way (762 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #140 (a moved thread starts once; decision 371) and #141 (a setting card for an
unknown key or a scope the key does not allow is refused when it is made; decision 373).

## Review of Telegram setup (worker 1)

Read `telegram-setup.ts`, its web routes and the Connect Telegram card against PLAN 5.22 and
acceptance 26e. One fault, fixed with a test that fails without the fix
(`telegram-setup.test.ts`, decision 374): a token ending in `-` lost its last character when it
was picked out of pasted text, so a good token was refused. No change needed: the token is
added to the redactor before the first call, is kept only in the vault, and never goes into a
log line, error or audit row (errors name only the Bot API method); the calls refuse redirects
and time out; a token from the environment cannot be replaced from the web; the pairing link's
code is single-use and short-lived.

## Review of the settings engine (worker 2)

`settings.ts` (resolution, policy ceiling, parsing, sensitive keys, proposals and their
decision) and every reader of a setting read against PLAN 5.16 and acceptance 19. One fault,
fixed with a test that fails without the fix (`settings.test.ts`, decision 375): a pending
change was applied on approval even when the setting had changed since it was asked, so an
approved "lowering" could raise the value with no confirmation. No change needed: project, node,
global and default resolve in that order and only at the scopes a key allows; the node policy
caps `limits.maxWorkers`, `continuous.maxLoopWorkers` and `continuous.enabled` and the answer
names the cap; removing an override is checked against the value it brings back; the master's
proposals always wait for the operator; a worker keeps the settings it was created with.

## Release to `main` (2026-12-02, sixteenth batch)

Staging updated to `dev` and checked the same way (764 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #142 (a card button that names no offered choice is sent as empty; decision 372) and
#144 (a Telegram bot token ending in a dash is read whole; decision 374).

## Review of connections, the admin socket, setup and artifact registration (worker 1)

Read `connections.ts` (scoping, injection at spawn, Test connection, write routes), `admin.ts`,
`setup.ts`, `install.ts` and the artifact report path of `artifacts.ts` against PLAN 5.12, 5.15
and 7. No fault found: a connection needs every part of the rule (policy list, node, account,
project, classification; a classified connection is refused on an unclassified node), secrets
sent in a test are scrubbed from its error, a missing secret leaves the connection out with an
audit entry, the admin socket is mode 0600 in the data directory, `setup` validates every answer
before it writes and moves the file into place only once the token is in the vault, and a node
can report artifacts only for its own workers and never revive an expired or deleted one.

## Review of the vault, secret release and the admin socket (worker 2)

Read `secrets.ts`, `vault.ts` and `admin.ts` against PLAN 5.6, 5.7 and section 7. Two faults,
fixed: a request on the admin socket whose `argv` was not a list of words stopped the conductor,
and the CLI waited forever when the conductor closed the connection without an answer (decision
376, two new cases in `admin.test.ts`, the first fails without the fix); the vault file was
renamed into place without a sync, so a power cut could leave it empty (decision 377). No change
needed: a secret is released only to an active worker whose scope and node policy both name it,
sealed to its node and bound to worker and name; pinned and node-login credentials are never
uploaded; the `command` provider passes the name as an argument, never in the command text; and
listing secrets never shows the vault's internal entries.

## Release to `main` (2026-12-02, seventeenth batch)

Staging updated to `dev` and checked the same way (764 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #146 (review of connections, the admin socket, setup and artifact registration; no
code change) and #147 (a setting approval is refused once the value has changed since it was
asked; decision 375).

## Review of web push, loop queues and the node's local state (worker 2)

Read `push.ts`, `queue.ts` and `state.ts` against PLAN 5.10, 5.14, 5.18 and 5.29. Two faults,
fixed with tests that fail without the fix: a node whose last audit line was torn by a crash
could not start again (`audit-rotation.test.ts`, decision 378), and turning notifications off
missed a subscription whose endpoint the URL parser spells differently (`push.test.ts`, decision
379). No change needed: pushes are encrypted for the browser (RFC 8291), signed (RFC 8292),
carry no task text, and a subscription the service reports gone is dropped; a checklist is read
only after its real path is inside the loop's roots, an issue queue runs the CLI with the loop's
own scope and secrets and a bounded output, and refs stay stable when an item is checked off;
the node's state, keys and handover are written atomically, and the counter is saved before an
instruction runs.

`settings.ts` (resolution, policy ceiling, parsing, sensitive keys, proposals and their
decision) and every reader of a setting read against PLAN 5.16 and acceptance 19. One fault,
fixed with a test that fails without the fix (`settings.test.ts`, decision 375): a pending
change was applied on approval even when the setting had changed since it was asked, so an
approved "lowering" could raise the value with no confirmation. No change needed: project, node,
global and default resolve in that order and only at the scopes a key allows; the node policy
caps `limits.maxWorkers`, `continuous.maxLoopWorkers` and `continuous.enabled` and the answer
names the cap; removing an override is checked against the value it brings back; the master's
proposals always wait for the operator; a worker keeps the settings it was created with.

## Review of the shared context store (worker 1)

Read `context.ts` (the file store, its index, scoping, captures, conflicts, packs and the
conductor's handoffs) against PLAN 5.13 and acceptance 15. Two faults, each fixed with a test that
fails without the fix (`context.test.ts`, "the built-in store"; decisions 380 and 381): the index
was built only at start, so a note the operator added or relabelled by hand was missed or served
under its old label until a restart; and a capture filed by a folder mapping under a class the
writer may not write was accepted. No change needed: a missing and a restricted note get the same
answer, search filters before ranking and limiting, agents only add new files with a random part
in the name, an edit of a canonical note becomes an inbox entry and a conflict, a worker writes
only into its own project, and a known secret value in any part of a capture is refused.

## Review of threads and follow-up routing (worker 2)

`threads.ts` and every route into a thread (chat intake, the web task and node chats, the
master's `threads.*`) read against PLAN 5.0 and acceptance 18 c, d. One fault, fixed with tests
that fail without the fix (`web-chat.test.ts`, `chat-master.test.ts`, decision 382): a thread
waiting on the operator after its job ended could not be answered from a node chat (every message
refused until it was stopped) or by a reply in its Telegram place (sent to the master instead).
No change needed: one thread per triaged message, reports keyed so the outbox sends each once
(a resumed run gets new keys), a worker that ends or is lost past its time to live fails its
thread with the reason, a stop touches only the thread it names.

## Review of default model resolution (worker 2)

Read the resolution of default models (`workers.ts` `defaults`, `choices`, `setModel`,
`masterPair`), the `model` command, the web model routes and the menu against PLAN 5.18 and
acceptance 34. One fault, fixed with a test that fails without the fix
(`model-defaults.test.ts`, decision 383): clearing a task's model or effort in its chat ran the
provider's default instead of the project's, node's or account's. No change needed: each of
model and effort is resolved on its own, a default the node policy or the account leaves out is
passed over while the same model chosen explicitly is refused, `workers.model` is refused
globally and for a model no provider offers, and the master's pair is a global setting checked
against its account's models.

## Release to `main` (2026-12-02, eighteenth batch)

Staging updated to `dev` and checked the same way (769 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #148 (the admin socket survives a request that is not a list of words, and the vault
file is synced before it replaces the old one; decisions 376 and 377), #149 (the note of the
seventeenth release), #150 (web push, loop queues and the node's local state; decisions 378 and
379) and #151 (the context store follows hand-edited notes, and a capture must land in a class
its writer may write; decisions 380 and 381). Two review notes that an earlier docs merge had
copied twice are kept once.

## Review of the MCP transports and the worker's bridge (worker 2)

Read `packages/core/src/mcp.ts`, `mcp-http.ts`, the node's `bridge.ts`, `mcp-client.ts` and
`skills.ts` against PLAN 5.13 and 5.15. Three faults, each fixed with a test that fails without
the fix: a remote MCP server that ended its session, or failed its first start, stayed broken
for the worker's life, and requests did not name the agreed protocol version (`mcp-http.test.ts`,
decision 384); a local MCP server that exited made every later call wait 30 seconds and fail
(`apps/node/test/mcp-client.test.ts`, decision 385); one endless message on a worker's socket
had no bound (`mcp.test.ts`, decision 386). No change needed: the socket lives in a private
directory of the node's user with mode 0600, the bridge relays and holds no credential, the
per-worker token stays in the node agent, a call to the conductor times out and fails when the
conductor is unreachable, remote calls refuse redirects and bound the answer and the tool list,
and skills are read only from real folders with a valid name, never through a link.

## A worker that asked for access waits for the answer (worker 1)

Steps 7 and 18 of `docs/E2E.md` run again on staging. Step 18: a used sign-in link and an expired
one are refused. Step 7 found a fault: a worker that asked for a secret and then ended its turn
was released and its thread reported done, so the operator's Allow was refused as `worker_gone`.
The worker now stays until the answer (bounded by its time to live), its thread waits and says
for what, and a grant or a denial reaches it as its next task (decision 387; two tests in
`policy.test.ts` that fail without the fix).

## Review of the conductor's store (worker 2)

Read `store.ts` (opening, migrations, the generic insert and update helpers, every query built
from text) against PLAN 6, 5.19 and 5.21. One fault, fixed with a test that fails without the
fix (`store-migrations.test.ts`, decision 390): a store migrated by a newer release, as after a
restore or a move onto an older install, was opened and written to. No change needed: each
migration runs once in its own transaction; column and table names in built queries come only
from the code, never from input; `LIKE` searches escape their wildcards; every text written
through the helpers passes the redactor. The staging store holds no migration unknown to `dev`.

## Review of the core crypto and the adapter SDK's process helper (worker 2)

Read `packages/core/src/crypto.ts` and `packages/adapter-sdk/src/` (process helper, instructions,
fake adapter). One fault, fixed with a test that fails without the fix (`fake.test.ts`, "process
helper"; decision 391): a descendant that left the process group and held the output pipes kept
a finished process, its line reader and any kill on a timeout waiting until that descendant
ended. A second test checks that a slow reader still gets every line. No change needed: keys are
checked to be 32 bytes, a low-order X25519 key is refused by the key agreement, a sealed box uses
a fresh ephemeral key per message so its fixed nonce is never reused, at-rest encryption takes a
random nonce, a bad signature returns false instead of throwing, and the process helper starts
every session with exactly the environment it is given, in its own process group.

## Release to `main` (2026-12-02, nineteenth batch)

Staging updated to `dev` and checked the same way (777 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat), and
step 7 of `docs/E2E.md` run again with the fix: the thread waited, one Allow made a grant with
its expiry in `/grants`, and the thread finished. Released: #152 (a thread that waits on the
operator continues from a node chat or a reply), #153 (the default model comes back when a task's chat choice is cleared), #154 (the note
of the eighteenth release), #155 (the worker MCP bridge: a local server that exits is started
again, one socket message is at most 8 MiB), #156 (a store a newer release migrated is refused)
and #157 (a worker that asked for access waits for the answer; decision 387).


Steps 7 and 18 of `docs/E2E.md` run again on staging. Step 18: a used sign-in link and an expired
one are refused. Step 7 found a fault: a worker that asked for a secret and then ended its turn
was released and its thread reported done, so the operator's Allow was refused as `worker_gone`.
The worker now stays until the answer (bounded by its time to live), its thread waits and says
for what, and a grant or a denial reaches it as its next task (decision 387; two tests in
`policy.test.ts` that fail without the fix).

## Review of the conductor's HTTP layer (worker 2)

Read `http.ts`, the request routing of `web.ts`, the WebSocket upgrade and the install routes
against PLAN 5.9 and 7. One fault, fixed with a test that fails without the fix (`web.test.ts`,
"answers a request target that does not parse", decision 392): one unauthenticated request with
a target such as `//[` ended the conductor process, on the node port and on the web port. No
change needed: the web page answers only under its own host names, every write needs the
session's anti-forgery token, the redirect after a plain form stays on the site, bodies are
bounded, JSON answers and pages are redacted and carry `nosniff`, a frame ban and a content
security policy, and the event streams release their listeners when the browser goes away.

## Review of the node installer and uninstall (worker 2)

Read `scripts/install-node.sh`, the conductor's install routes (`install.ts`), the node's
enrolment (`enrol.ts`), CLI and `service.ts` against PLAN 5.3, 5.26, 5.29 and 7. One fault, fixed
with a test that fails without the fix (`apps/node/test/service.test.ts`, decision 393):
`fleetmind-node uninstall` left full control's passwordless sudoers drop-in in place. No change
needed: the agent's checksum is pinned in the served script and checked before anything is
installed; install paths with quotes or spaces are refused before they reach the launcher or
the unit; enrolment checks the conductor key against the code's fingerprint and the signed
answer, and refuses plain http to another host; the browser token is read from stdin, never
the command line; uninstall deletes only a directory that holds an enrolment and only the unit
that runs it.

## The issue-comment part of E2E step 15 (worker 1)

Run on staging against a stand-in issue tracker: the comment went out through the `api`
connection with the operator's token and no marker, a "Generated with" line was blocked and
audited and its thread failed saying why, and a branded connection's write went through its write
route. Two small faults in the command replies, fixed with a test in `connections.test.ts` that
fails without the fix (decision 394): `connection add --brands yes` said branding was not declared,
and a command refused by a schema check answered with raw JSON.

## Review of the node's worker supervisor (worker 2)

Read `apps/node/src/workers.ts` (spawn, task, follow-ups, scope resolution, environment, events,
ending and the reaping of leftovers) against PLAN 5.2, 5.0 and 9. Two faults, each fixed with a
test in `workers.test.ts` that fails without the fix (decision 395): a spawn that failed while
it set up left its directory and later reported a worker that had never started; a worker whose
time to live ran out while its task was starting its agent left that agent running with no
supervisor. No change needed: instructions run one at a time in arrival order, so two spawns
cannot share the last slot; every spawn and task is checked against the node's own policy;
paths are resolved through links before they are trusted; reserved variables cannot be set;
secrets open only for the binding they were sealed to and never leave in events; a process left
by an earlier node agent is killed only when its start time matches its pid file.

## Review of the config loader and the node's metrics (worker 2)

Read `packages/core/src/config.ts`, the conductor's schema and `apps/node/src/metrics.ts` against
PLAN 6 ("overridable by env vars `FLEETMIND_*`"). One fault, fixed with two tests that fail
without the fix (`packages/core/test/config.test.ts`; decision 396): a key with no default and
absent from the file ignored its environment variable silently, and a refused configuration was
printed as raw validator JSON. No change needed: the file must be a mapping, unknown keys are
refused, a number or a boolean that does not parse is refused, YAML aliases are capped by the
parser, and the node's free memory reads `MemAvailable` on Linux and free plus reclaimable pages
on macOS, once per metrics interval.

## Release to `main` (2026-12-02, twentieth batch)

Staging updated to `dev` and checked the same way (782 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #158 (a finished process ends even when a detached descendant holds its output), #159
(the note of the nineteenth release), #160 (a request target that does not parse is answered
instead of ending the conductor), #161 (a branded connection is described as declared, schema
refusals read as fields; decision 394) and #162 (uninstalling a node removes full control's
sudoers drop-in). Decisions 390 and 391, and one review note, that docs merges had copied twice
are kept once.

## Review of the conductor's start, stop and command line (worker 1)

Read `cli.ts`, `conductor.ts` (start, stop, freeze, the sweep and the message dispatch) and
`admin.ts` against PLAN 5.0, 5.19 and 6. One fault, fixed with a test that fails without the fix
(`admin.test.ts`, "refuses a second conductor on the same data directory"; decision 397): a
second conductor started on the same data directory took the running one's admin socket. A
second test checks that a socket left by a killed process does not block the next start. No
change needed: a stop that comes twice (a signal during a retirement) ends cleanly; a start that
finds a finished move only redirects nodes and runs no master; a message the master wrote is
never run as an operator command; a stop request in a thread's place stops that thread with or
without the master.

## Review of the CI workflows and the website deploy (worker 1)

Read `.github/workflows/` and `site/wrangler.jsonc` against PLAN 12 and 5.28. One fault, fixed
with a test that fails without the fix (`docs-match.test.ts`; decision 398): `ci.yml` and
`secrets.yml` would have run a fork's pull request on the maintainers' self-hosted machines.
`CONTRIBUTING.md` says what a contributor from a fork runs instead. No change needed: the CLA
check runs the base branch's script on the base commit and passes the body through the
environment; the website deploys only from `main`, with a pinned `wrangler` and its token in a
repository secret; the gitleaks download is checked against pinned checksums.

## Review of the node agent, its command line and receiving a move (worker 2)

Read `apps/node/src/agent.ts`, `cli.ts`, `node.ts`, `move.ts`, `enrol.ts`, `skills.ts`,
`state.ts` and the protocol's session and frame schemas against PLAN 5.2, 5.3, 5.16 and 5.19.
Three faults, each fixed with a test that fails without the fix:

- `fleetmind-node login` on a node whose service was running killed its running workers and
  deleted their directories (decision 401; `apps/node/test/login-cli.test.ts`).
- A move refused on the target for a missing chunk or a wrong hash left the opened chunks, vault
  key included, on disk until a later discard (decision 402; `move.test.ts`).
- One unreadable `SKILL.md` ended the node agent at its next metrics report (decision 403;
  `apps/node/test/skills.test.ts`).

No change needed: the node verifies the pinned conductor key on every handshake and every
instruction, persists the instruction counter before running it, takes a rotated key only once
the conductor answered with it, returns to the pinned conductor when a handover runs out, and the
session frames refuse a replayed, dropped or reordered frame. Node tags in the metrics report are
only displayed, never used for placement.

## Release to `main` (2026-12-02, twenty-first batch)

Staging updated to `dev` and checked the same way (788 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat). A
second `fleetmind serve` on the staging data directory was refused while the running conductor
kept answering. Released: #163 (a worker that failed to set up or ended while starting leaves
nothing on the node), #164 (every configuration key read from the environment; a refused
configuration names its source), #165 (the note of the twentieth release), #166 (one conductor
per data directory; decision 397) and #168 (CI runs on the self-hosted runners only for branches
of this repository; decision 398).

## Review of the web UI's rendering and browser script (worker 2)

Read the escaping template (`ui/html.ts`), every `raw()` with a value from data, every link built
from data and `web/app.js` (no `innerHTML` from data; dynamic text goes through `textContent`; the
sign-in tab only opens an authorization endpoint `oauth.ts` already limited to https or a local
http). No fault found. One test added (`web-ui.test.ts`, "escapes names and text from workers,
connections and passkeys on every screen"): a task title, a worker's output, a connection name
and a passkey label carrying markup show as text on every screen. No change needed: every value
is escaped unless it is code-made markup, the page policy allows no inline script, and every link
built from data is a local path.

## Step 29 of the end-to-end run: moving the master (worker 1)

Run on real processes, on a throwaway conductor so staging stayed in service: the conductor on
the Linux host, node `alpha` on the host and node `box` in a Linux container, the master and the
jobs on the repository's stub of the provider CLI (no subscription token can be handed to a
throwaway conductor). The conductor program was installed in the container as `docs/INSTALL.md`
says (source, `pnpm install`, `pnpm build`; the SQLite module needs the build tools). Moved to
`box`, then back to `alpha` with a job running on `box`: the job finished and reported to the new
conductor, both nodes were online there, `audit verify` held, the web session carried over and a
chat message was answered once; one sent during the move was refused (503) rather than lost. A
move whose target could not start the conductor (its web port was taken) rolled back with the
nodes untouched. One fault, fixed with a test that fails without the fix
(`apps/node/test/agent-lock.test.ts`, decision 404): a second `fleetmind-node run` on a node's
state directory failed the running job and left its agent process unsupervised.

## Review of the backup targets and the move bundle (worker 2)

Read `apps/conductor/src/backup-targets.ts` and `move-files.ts` against PLAN 5.19 and 5.21. One
fault, fixed with a test that fails without the fix (`backup-targets.test.ts`; decision 405): a
git target that could not be reached was listed as holding no archives. No change needed: the
path target syncs the file and the rename before retention sees it; archive names are checked
before any read or delete on every target; the S3 signature is tested against the published
example; a bundle with a size that does not add up, trailing bytes or a path with `..` is
refused, and a failed receive removes the copy that holds the vault key.

## Release to `main` (2026-12-02, twenty-second batch)

Staging updated to `dev` and checked the same way (795 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat). The
staging node holds its `agent.sock`, and a second agent started by hand on its state directory
was refused while the service kept running. Released: #167 (the node agent's review: signing in
on a node no longer reaps the running service's workers, a failed move's chunks are dropped, an
unreadable skill folder is skipped), #169 (the note of the twenty-first release) and #171 (one
node agent per state directory, decision 404; step 29 of `docs/E2E.md` run on a host and a
container).

## Review of enrolment, passkeys, proxy sign-in, the vault and web push (worker 2)

Read against PLAN 5.3, 5.18 and 5.20. One fault, fixed with a test that fails without the fix
(`apps/conductor/test/passkeys.test.ts`, decision 406): a passkey could be added with a key that
does not fit its algorithm (a P-384 key as ES256, a 1024-bit RSA key). Web push now refuses
redirects. No change needed: enrolment codes are hashed, single-use, bound to a label and
refused once expired; a node proves the code and is checked by id and pinned key at every
handshake; passkey challenges are one-time, expire, are bounded in number and checked for
kind and origin, and the counter refuses a clone; the Cloudflare Access token is checked for
algorithm, key, audience, issuer and lifetime, and header identity only from listed proxies;
voice file names come from a fixed list of formats.

## The OAuth part of E2E step 20 (worker 1)

Run on staging against a stand-in remote MCP server on the conductor host with its own
authorization server (protected-resource and authorization server metadata, dynamic
registration, PKCE, an approval page): the sign-in link from the chat, approved in the
operator's browser, connected the server; `connection test` listed one tool as read and two as
blocked; a job on `home-box` called only the allowed tool, a job on `vps` saw none; the access
token was in no log, configuration, store file or node state. Staging was put back afterwards
(connection removed, the node policy as before). One fault: `connection add` without
`--service` answered with a schema message that did not name the flag; it now says to add
`--service` (`apps/conductor/test/connections.test.ts`), and `docs/E2E.md` step 20 shows the
flag.

## Review of themes and translations (worker 2)

Read against PLAN 5.27 and acceptance 31: the catalogues, every place a screen builds text, the
page script's strings, plurals and the keys built at run time. One fault, fixed with a test that
fails without the fix (`cards.test.ts`, "shows a card in the interface language"; decision 407):
an action card on the web showed its title, labels and choices in English whatever
`ui.language` said. The voice confirmation card named the master in English too. No change
needed: the page script takes every string from the catalogue, the counts that can be one have
a singular, and the states shown through built keys (sign-in states, card kinds) all have keys
in the three languages. The theme picker in the user menu still waits for a mockup.



## Review of what nodes report about workers and transfers (worker 2)

Read every node frame the conductor handles (`worker.event`, `artifact.report`,
`artifact.deleted`, `transfer.status`, `relay`, `mcp.call`, `login.status`, `profile.health`,
`result`) against PLAN 5.2 and 5.10: a node speaks only for its own workers, transfers and
sign-ins. One fault, fixed with a test that fails without the fix (`workers.test.ts`, "a node
cannot finish another worker's task with its own worker's event"; decision 408): a `done` event
from one node's worker could finish a task of a worker on another node, with a forged summary.
No change needed: an artifact report is refused for another node's worker and its task is
checked; transfer statuses and relayed chunks are taken only from the transfer's own source or
destination; a bridge call needs the worker's token and its node; a sign-in status is followed
only for a sign-in the conductor started; instruction results are matched per node and counter.
## Release to `main` (2026-12-02, twenty-third batch)

Staging updated to `dev` and checked the same way, twice (797 passed, 4 skipped; 80 pages with
no error; both nodes back online after the restart; the master answering in the web chat), and
the OAuth part of step 20 of `docs/E2E.md` run on it. Released: #170 (names and text from data
show as text on every web screen), #172 (the note of the twenty-second release), #173 (an
unreachable git backup target is an error, not an empty one; decision 405), #174 (a passkey's
key must fit its algorithm, web push refuses redirects; decision 406) and #175 (`connection add`
names a missing `--service`; the OAuth part of E2E step 20).

## The push part of E2E step 15 (worker 1)

Run on staging against a local bare repository, from a job on `vps` with the tool rule
`Bash(git *)` and the repository's folder added to the node policy for the run (put back
afterwards): a plain commit was pushed and authored as `git.identity` with no trailer; a commit
with a co-author trailer was refused at the push, audited as `attribution.blocked` with the rule
`trailer`, and the remote kept only the plain commit. No fault found. Step 15 is now run in full.



## Release to `main` (2026-12-02, twenty-fourth batch)

Staging updated to `dev` and checked the same way (798 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #176 (an action card on the web speaks the interface language; decision 407), #177
(the note of the twenty-third release) and #178 (the push part of E2E step 15).

## Review of the master's process and its triage (worker 2)

Read `apps/conductor/src/master.ts` and `master-child.ts` against PLAN 5.0 and acceptance 18.
One fault, fixed with tests that fail without the fix (`chat-master.test.ts`,
`web-chat.test.ts`; decision 409): when a triage step ran a second time for one message (the
master killed after acting), a follow-up it had routed was delivered again, and so was every
other call with an effect (a node chat message, a proposal, an access request, a card); a step
that failed after routing a follow-up also opened a second thread with the same text. No change needed: the queue is the stored messages, a reply
is stored before a message leaves it, a message that crashes the master three times goes to a
thread, a hung master is replaced on its heartbeat, the hard timeout cancels the step in the
child, and a step stopped at its limit waits for the reset with one notice.

## E2E step 26 on a real machine: full control (worker 1)

Run against staging from a spare machine: a Debian container booted with systemd, a normal user
with a sudo password. `--full-control --yes` asked for sudo once, installed the drop-in, the user
unit and the readiness fixes, and the node came online; the proposal was approved; `node
full-control <node> off` removed the drop-in and the audit holds every step. After a reboot with
no one logged in the node came back by itself (step 28). Two faults, fixed with tests that fail
without the fix (decision 410): a bypass worker could never use the granted `sudo`, because
bubblewrap sets no-new-privileges (or, with no sandbox, bypass was refused): on a full-control
machine the bypass tier now runs outside the sandbox (`policy.test.ts`, "full control"); and the
installer run from `sudo -u` ended on systemd's bus error: it now says to log in or enable
lingering (`install.test.ts`). After the fix the bypass job ran `sudo -n id -u` and answered `0`.
Staging was put back afterwards (node removed, the account's nodes as before).
## Review of the node's sign-in runner and loop queues (worker 2)

Read `apps/node/src/login.ts` and `queue.ts` against PLAN 5.14 and 5.24. One fault, fixed with a
test that fails without the fix (`apps/node/test/login.test.ts`; decision 411): a sign-in whose
helper kept its output open never ended, even after the time limit, and blocked every later
sign-in for the account until the node restarted. No change needed: a checklist must resolve
inside the loop's scope and be a file of a sensible size, its items keep their refs when one is
checked off, and the issue list is bounded, timed out, checked for shape and ordered by the
priority labels.

## Release to `main` (2026-12-02, twenty-fifth batch)

Staging updated to `dev` and checked the same way (803 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat); `main`
passes `pnpm check` on its own afterwards (800 passed, 4 skipped). Released: #179 (a node finishes only its own worker's
task on a done event; decision 408), #180 (the note of the twenty-fourth release) and #182 (a bypass worker
on a full-control machine can use `sudo`, the installer explains a missing user session;
decision 410; E2E step 26 run in full). #181 waits: its branch has a commit not yet in `dev`.

## Review of durations and the settings form mapping (worker 2)

Read `setting-forms.ts` (what each control reads and writes) and every place a duration becomes a
time. One fault, fixed with a test that fails without the fix (`settings.test.ts`, "time
helpers"; decision 412): a duration setting accepted any number of digits, so a grant time or a
retention could be set past the last valid date and its reply then failed. The full suite passes
on the merged result.


## E2E step 24 run as written (worker 1)

On staging, in two signed-in browsers: the theme (Dark, Light, System) kept after a reload and
shown the same in the second browser; `ui.language` in Portuguese, Spanish and English; the
usage meter kept open or closed after a reload and opening the account page; Control K and the
sidebar search for a node and a project. No fault found; no console error. `ui.language` put
back to its default afterwards. The Results row of `docs/E2E.md` now counts steps 19 and 24 as
passed; what is left there needs a Telegram user session (1, 6, 21, part of 18), a provider
authorization on the operator's account (part of 22) or a laptop with a desktop browser (part
of 28).

## Release to `main` (2026-12-02, twenty-sixth batch)

Staging updated to `dev` and checked the same way (804 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #181 (a triage step that runs again acts once per message and target; decision 409),
#183 (the note of the twenty-fifth release), #184 (a node's sign-in whose helper holds its
output ends, and the helper is stopped) and #185 (E2E step 24 run as written).

## Review of long timers (worker 2)

Every timer whose delay comes from a setting or a provider. One fault, fixed (decision 413;
`packages/core/test/timer.test.ts`): a worker time to live of 25 days or more ended the worker at
once, because Node cuts a longer `setTimeout` to 1 ms; the master's wake-up after a usage reset
had the same limit. The full suite passes on the merged result.

## Release to `main` (2026-12-02, twenty-seventh batch)

Staging updated to `dev` and checked the same way (805 passed, 4 skipped; 80 pages with no
error; both nodes back online after the restart; the master answering in the web chat).
Released: #186 (a duration is bounded to four digits so its time stays a valid date; decision
412), #187 (the note of the twenty-sixth release) and #188 (a worker time to live longer than
24.8 days is waited out instead of ending the worker at once;
decision 413).

## Release to `main` (2026-12-02, twenty-eighth batch)

Released: #189 (the note of the twenty-seventh release). Notes only, so no staging run and no
note of its own from now on (decision 414). What is left of the build is the node page's
readiness panel (milestone 22, acceptance 36), which waits on the approval of its mockup (#86).
## Review of the attribution content rules (worker 2)

Read `packages/core/src/attribution.ts` against PLAN 5.17 and acceptance 20e with a corpus of
markers as tools write them. One fault, fixed with tests that fail without the fix
(`packages/core/test/attribution.test.ts`; decision 415): Markdown or HTML around the tool's name,
a lookalike character (a non-breaking hyphen, a fullwidth letter, a zero-width mark) and the
`aider` commit prefix and author suffix all let a marker through the gate. No change needed: the
findings are only shown and hashed, a text about AI that credits nothing still passes, and
`allowTerms` still drops a finding.

## Review of the adapter guide and the provider terms check (worker 1)

`docs/ADAPTERS.md` checked against `packages/adapter-sdk/src/types.ts`: it left out
`capabilities().models` and `efforts` (what the model pickers offer) and `StartSpec.effort` and
`skills`, and named `createNode` where the default adapter list now lives in `nodeAdapters`.
Fixed, and `packages/adapter-sdk/test/guide.test.ts` now fails when the guide's copies of
`ProviderAdapter`, `AdapterCapabilities` or `StartSpec` miss a member. PLAN 5.11 asks for the
provider terms check date in `docs/SECURITY-MODEL.md`, which had none: the Anthropic terms were
read again (meaning unchanged) and the date is in 7.8. A stale line saying the web screens were
not built was removed from its section 9.
## Release to `main` (2026-12-02, twenty-ninth batch)

Staging updated to `dev` and checked the same way (818 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
passes `pnpm check` on its own afterwards (818 passed, 4 skipped). Released: #191 (the
attribution check reads through markup and lookalike characters) and #192 (the adapter guide
follows the SDK types, with a test, and the provider terms check date in the security model).

## Review of the frames nodes send and the instruction check (worker 2)

Every node frame the conductor handles (`state`, `metrics`, `result`, `worker.event`,
`artifact.report`, `artifact.deleted`, `transfer.status`, relays, `mcp.call`, `login.status`,
`profile.health`) against PLAN 5.2 and 5.10: each one is taken only for the sending node's own
workers, transfers and sign-ins. One fault, fixed (decision 416; `packages/protocol/test/messages.test.ts`):
a node whose clock ran a minute ahead of the conductor's refused every instruction as expired.
The full suite passes on the merged result.

## Review of the Claude Code adapter and worker variables (worker 1)

Read `packages/adapter-claude-code` (stream reading, permission settings, flags, skills plugin)
against PLAN 5.8, 5.10 and 5.17; no fault there. One fault in what reaches it, fixed with tests
that fail without the fix (`apps/conductor/test/workers.test.ts`; decision 417): a scope could
set `GIT_*`, TLS trust and SSH agent variables, so an allowlisted git command could run any
program. `NODE_ENV` and similar names still pass.

## Review of the languages and the command parser (worker 2)

Acceptance 24e (`chat.language`, `output.language`) checked against PLAN 5.20: both are
validated as language tags, reach the master and every worker, and a project override wins; no
change needed. In `commands.ts` three parsing faults, fixed (decision 418;
`apps/conductor/test/commands.test.ts`, failing without the fix): `/node_full_control` was
refused as unknown, an `--env` value holding `=` was cut at it, and a secret value with a part
starting with `--` was stored without that part. `pnpm check` passes (819 passed, 4 skipped).

## Release to `main` (2026-12-02, thirtieth batch)

Staging updated to `dev` and checked the same way (824 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat). Released:
#194 (a node allows five minutes of clock difference; decision 416) and #195 (a scope cannot
set git, TLS trust or SSH agent variables; decision 417).

## Review of continuous mode (worker 2)

Read `apps/conductor/src/loops.ts` against PLAN 5.14 and acceptance 16 (a to h): claims, handoffs,
backoff, budget, the soft cap, strikes, pause, stop and resume, the daily report and the restart.
Two faults, fixed with tests that fail without the fix (decision 419;
`apps/conductor/test/workers.test.ts`, `apps/conductor/test/loops.test.ts`): a usage limit whose
reported reset had already passed on the conductor's clock gave no wait at all, so a loop ran
into the limit again at every retry; and a checklist task whose file could not be read after it
ran was counted as done. No change needed elsewhere: a claim never exists without its worker,
two loops on one queue never take the same task, and a lost worker's claim is released.

## Release to `main` (2026-12-02, thirty-first batch)

Staging updated to `dev` and checked the same way (824 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
passes `pnpm check` on its own afterwards (824 passed, 4 skipped). Released: #196 (command
words read as typed: underscores, `KEY=value` pairs and secret values; decision 418) and #197
(the note of the thirtieth release).

## Review of the policy risk list (worker 2)

Read `policyRisks` in `apps/conductor/src/engine.ts` field by field against the node policy
schema (PLAN 5.5a, 5.6, acceptance 5e and 30). One fault, fixed with tests that fail without the
fix (decision 420; `apps/conductor/test/policy.test.ts`, `apps/conductor/test/full-control.test.ts`):
a wider model list, a changed node label, shown metadata of restricted artifacts and higher or
removed artifact caps were not named, so an approval did not show them and turning full control
off could apply them without one. No change needed: the other fields were named, and a change
that only narrows names nothing.

## Review of artifact retention and the disk cap (worker 1)

Read `apps/conductor/src/artifacts.ts` and the node's half against PLAN 5.12. One gap closed
(decision 421; `apps/conductor/test/artifacts.test.ts`, failing without it): at a node's disk
cap the plan removes the oldest eligible artifacts, never a `keep` one, but the node only
refused the new file. It now removes its oldest `ttl` or `job+` copies to make room, and the
conductor keeps a tombstone once the last copy is gone. No other fault: placement, the three
policy layers, resume, the relay and TTL expiry match the plan.



## Release to `main` (2026-12-02, thirty-second and thirty-third batches)

Staging updated to `dev` and checked the same way each time (826, then 828 passed, 4 skipped;
80 pages with no error; both nodes online after the restart; the master answering in the web
chat); `main` passes `pnpm check` on its own afterwards (828 passed, 4 skipped). Released: #198
(a passed usage-limit reset waits, an unreadable checklist is not done; decision 419), #199 (the
note of the thirty-first release), #200 (a policy change names every way it widens; decision
420) and #201 (a node at its disk cap removes the oldest copies retention lets go; decision 421).

## Review of the adapter contract kit (worker 2)

Read `packages/adapter-sdk/src/contract.ts` against PLAN 5.8 and 5.24 and what the node expects
of an adapter. The kit let three things through (decision 422): an adapter whose `stop` killed
only its own process and left the agent's helpers running; a `loginCommand` that needs a
terminal, which a remote sign-in cannot give; and an adapter that declares `midTaskInput` with a
driver that has no `input` prompt, whose check was skipped. The kit now checks all three; both
adapters in the repository pass, and the stop check fails when the process helper signals only
the leader (`packages/adapter-sdk/test/fake.test.ts`,
`packages/adapter-claude-code/test/adapter.test.ts`). No change needed in the adapters.

## Acceptance 24 to 36 checked clause by clause (worker 1)

The final review table above covers criteria 1 to 23. Criteria 24 to 36 were read clause by
clause against the test bodies: every clause has a test, and the twelve that were checked only
in part now are (decision 423; no fault in the code):

- 26d: the header-secret canary scans every file the conductor and the nodes wrote (it read only
  the store and missed the SQLite write-ahead log) (`custom-mcp.test.ts`).
- 33e: the open usage meter is kept per operator (`clean-ui.test.ts`).
- 35a and 35b: retention offers keep forever or delete after hours, days, weeks, months or years
  (`setting-forms.test.ts`); exactly the technical settings sit under Advanced on every section
  page, held against the form list (`web-ui.test.ts`).
- 36a: a ready Mac and a ready WSL plan nothing, a Mac without its launchd agent asks for the
  installer, and the installer's dry run on macOS sets the machine up too (`readiness.test.ts`).
- 36c: `operator.needs` from a task names the task and its push opens it (`readiness.test.ts`).
- 27: the web composer's answer is text; spoken replies are Telegram's (decision 423).

Still checked only by the functions it runs: `fleetmind-node ready --fix --dry-run` itself (it
prints `stepLine` of `fixPlan`, both tested), and the per-item message for `awake` or `boot`
needing a person (the same code path as `browser`, which is tested).

## Review of profiles (worker 2)

Read the profile commands, their store and how `run` resolves them against PLAN 5.5b. Three
gaps closed (decision 424; `apps/conductor/test/scheduler.test.ts`,
`apps/conductor/test/commands.test.ts`, `apps/conductor/test/policy.test.ts`, failing without
the fix): a profile's allowed nodes did not bind placement (several nodes allowed any node, one
node gave way to a named node or to a move), its capabilities were not stored, and the master
could not apply one. No change needed elsewhere: a profile resolves into an ordinary request,
so policy, account lists and approvals apply to it unchanged.

## Release to `main` (2026-12-02, thirty-fourth batch)

Staging updated to `dev` and checked the same way (837 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
passes `pnpm check` on its own afterwards (831 passed, 4 skipped). Released: #202 (the note of
the thirty-second and thirty-third releases) and #204 (the clauses of acceptance 24 to 36 that
were checked only in part; decision 423).

## Release to `main` (2026-12-02, thirty-fifth batch)

Staging updated to `dev` and checked the same way (837 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
passes `pnpm check` on its own afterwards (837 passed, 4 skipped). Released: #203 (stop,
headless sign-in and mid-task input checked in the adapter contract kit; decision 422) and #205
(the note of the thirty-fourth release).

## Review of the documented commands (worker 1)

Ran every `fleetmind` and `fleetmind-node` command named in `README.md` and `docs/*.md` with
`--help`: each exists. One fault (decision 425): `fleetmind serve --help` started a conductor in
the current directory instead of printing the usage; `restore` and `transfer-receive` did the
same. Fixed, with a test that fails without the fix (`apps/conductor/test/commands.test.ts`).

## Review of the node's half of artifact transfers (worker 2)

Read `apps/node/src/transfer.ts` and the receive, send and relay paths of
`apps/node/src/artifacts.ts` against PLAN 5.12 and acceptance 13. No fault: the header is
checked against the source's key and the registry's hash and size, every chunk is opened with
its index and transfer bound in, the bitmap is saved only after the chunk is synced, and the
file is committed only once its hash matches. Three refusals had no test and now do
(`apps/node/test/transfer.test.ts`, each failing with its check removed): a signed header that
describes another artifact, a chunk before the header or past the end, and a later attempt with
another chunk size, which starts the file over.

## Release to `main` (2026-12-02, thirty-sixth batch)

Staging updated to `dev` and checked the same way (840 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
passes `pnpm check` on its own afterwards (840 passed, 4 skipped). Released: #206 (a profile's
nodes bind placement, it stores its capabilities and the master can apply it; decision 424),
#207 (the note of the thirty-fifth release) and #208 (`--help` prints the usage instead of
starting the conductor; decision 425).

## Review of the outbound-write gate's secret check (worker 2)

Read the node's gate (`apps/node/src/gate.ts`, `gateway.ts`) against PLAN 5.6 and 5.17. One gap
closed (decision 426; `apps/conductor/test/attribution.test.ts`, failing without the fix): only a
push was refused for holding a secret value the node released; the text of a pull request,
issue or comment, and the writes of MCP and `api` connections, were not. They are now, whatever
the attribution setting. No other fault: routes, rerouting and the refusal reports match the
plan.

## Release to `main` (2026-12-02, thirty-seventh batch)

Staging updated to `dev` and checked the same way (843 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
holds the same code as `dev` afterwards (only the order of two docs entries differs).
Released: #209 (the refusals of the transfer receiver tested) and #210 (the note of the
thirty-sixth release).

## Review of subscription credentials (worker 1)

Read `account token`, `rotate` and `revoke`, the vault's credential path and the node's
`credential.push` and `credential.wipe` against PLAN 5.11 and acceptance 13. No fault: a pinned
or node-login account refuses an uploaded token, a token is sealed only to a node the account
and the node's policy both allow, a rotation reaches every node with a bound worker (one that
fails is audited and does not stop the others) and the worker takes it at its next task, and a
revocation stops bound workers, gives up the ones on nodes that are away and wipes every node.
The expiry warning had no test and now does (`apps/conductor/test/policy.test.ts`, failing with
the revoked check or the token's expiry left out of its once-only key): one message 30 days
before, none again for the same token, a new one for a rotated token and none for a revoked one.

## Acceptance 1 to 23 checked clause by clause (worker 2)

Criteria 1 to 23 were read clause by clause against the test bodies, as was done for 24 to 36.
No fault in the code; seven clauses were checked only in part and now are, each new assertion
failing with the behaviour it guards removed:

- 4: a worker ended at its time to live takes the helper processes it started with it
  (`workers.test.ts`).
- 5(e): a pinned account moves to another node once the operator approves, and not on a press
  by anyone else (`policy.test.ts`).
- 8: an approved wider path, network host and tier reach only that worker, in its next task,
  and are gone after the grant's hour (`policy.test.ts`).
- 13: a node the account is allowed on but with no bound worker gets no token, at spawn or on
  rotation (`policy.test.ts`).
- 18(e): a conductor restart with two threads running and a message in triage re-attaches the
  same workers and answers every message and result exactly once (`chat-master.test.ts`).
- 22(e): a pause with `move` and no node named continues the thread on the node placement picks
  (`node-pause.test.ts`).
- 23(c): the output of a worker that runs through a move arrives whole, in order and once
  (`move.test.ts`).

Checked only where the machine has a sandbox: the OS-level half of 7 and the bypass refusal of
12 (both ran here). The permission layer half of 7 and the argv of 12 run everywhere.

## Release to `main` (2026-12-02, thirty-eighth batch)

Staging updated to `dev` and checked the same way (846 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
holds the same code as `dev` afterwards. Released: #211 (any outbound write that holds a
released secret value is refused), #212 (the note of the thirty-seventh release) and #213 (the
token expiry warning tested).

## Review of moving the master and restoring a backup (worker 1)

Read `apps/conductor/src/moves.ts`, `restore.ts`, `restoreArchive` and the node's half
(`apps/node/src/move.ts`) against PLAN 5.19, 5.21 and acceptance 23 and 25. One fault, fixed
(decision 427; `apps/conductor/test/move.test.ts`, both failing without the fix): after a
rollback, a target that was away or was still unpacking when the old conductor gave up waiting
kept the copy of the store and the vault key, and refused every later move. No other fault:
freeze, sealed chunks, the signed digest, the switch, the grace period and retiring match the
plan; a restore writes only into an empty directory and removes it on a failed check.

## Release to `main` (2026-12-02, thirty-ninth batch)

Staging updated to `dev` and checked the same way (851 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
holds the same code as `dev` afterwards. Released: #214 (the partly tested clauses of
acceptance 1 to 23 closed), #215 (the note of the thirty-eighth release) and #216 (a
rolled-back move's copy is dropped on a target that was away or still unpacking; decision 427).

## Review of the full-control marker (worker 2)

Decision 410 lets a bypass worker run unwrapped when the node holds the installer's
full-control marker. On a node without a sandbox, any worker could write that marker, since it
runs as the node's user, and lift the refusal of the bypass tier without the installer having
run. The node now trusts the marker there only when passwordless `sudo` works (decision 428).
The new test forges the marker on a node with no sandbox and no root and expects the refusal;
it fails with the check removed.

## Review of the move bundle, node policies and the Projects reads (worker 2)

Read `move-files.ts`, `policies.ts`, `web-projects.ts`, `master-child.ts`, `conductor-dirs.ts`
and the chat list against PLAN 5.0, 5.18 and 5.19. One fault, fixed (decision 429;
`apps/conductor/test/move-receive.test.ts`, failing without the fix): the target wrote the
move's marker after the store and the vault key, so a receive killed at the node's timeout left
a copy no rollback could find. No other fault: bundle paths cannot leave the target directory,
sizes are checked before any slice, policies re-sign only what the old key signed, the history
filters are bounded and escaped, and project and node names in links are limited to safe
characters.

## Release to `main` (2026-12-02, fortieth batch)

Staging updated to `dev` and checked the same way (852 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
holds the same code as `dev` afterwards. Released: #217 (the note of the thirty-ninth release)
and #218 (the full-control marker trusted on a node without a sandbox only when `sudo` works;
decision 428).

## Release to `main` (2026-12-02, forty-first batch)

Staging updated to `dev` and checked the same way (853 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat); `main`
holds the same code as `dev` afterwards. Released: #219 (a received move is marked before any
file of the copy is unpacked; decision 429) and #220 (the note of the fortieth release).

## Milestone 23: scheduled tasks (worker 2)

New owner request of 2026-12-02, planned as PLAN 5.30, acceptance 37 and milestone 23, and
built: `tasks.schedule`, `tasks.status` and `tasks.cancel` for the master, `/tasks`,
`/tasks <task>` and `task cancel` in chat (and `tasks` in the Telegram menu), tables
`scheduled_tasks` and `scheduled_task_attempts` (migration 026), the hourly retry on the
conductor's sweep, and a line in the master's instructions saying when to schedule instead of
opening a thread (decision 430). `apps/conductor/test/scheduled.test.ts` covers acceptance 37
(a) to (e) on two in-process nodes and a test clock. Not built: the web view of scheduled
tasks, which waits for an approved mockup (5.18).

Reviewed afterwards against `threads.restart`: a task whose thread was run again was cancelled
while the work went on, and one waiting after a failed run would have started twice. The task
now follows the restarted thread as its next attempt (decision 431; two tests in
`scheduled.test.ts`, both failing without the fix).

## Release to `main` (2026-12-02, forty-second batch)

Staging updated to `dev` and checked the same way (856 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; `/tasks` answering; the master answering in the web
chat); `main` holds the same code as `dev` afterwards. Released: #221 (the note of the
forty-first release) and #222 (milestone 23, scheduled tasks with hourly retries; acceptance
37). Read `scheduled.ts` against PLAN 5.30 before the release: an early start uses the same
check as placement, so a waiting task cannot record an attempt on every sweep, and a node that
drops leaves the thread open rather than cancelling the task. The web view of scheduled tasks
waits for the mockup in #223.

## Release to `main` (2026-12-02, forty-third batch)

Staging updated to `dev` and checked the same way (858 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the master answering in the web chat). Before it,
E2E step 30 ran on staging with real nodes: a task for the account only `home-box` holds was
scheduled while `home-box` was stopped, started about a minute after it came back and ended
`done`. `main` holds the same code as `dev` afterwards. Released: #224 (the note of the
forty-second release), #225 (a scheduled task follows its thread when it is run again;
decision 431) and #226 (E2E step 30 and its result).

## Milestone 22: the readiness panel on the node page

Built from the approved mockup (#86): "Ready to work" on the node page with one row per item
(starts by itself, stays awake, uses your browser), its word and one plain line, the extension
line when the browser needs a person, and Check again and Fix (decision 432). Covered in
`apps/conductor/test/readiness.test.ts`: the page before and after Fix through the plain form,
a forged form refused, an offline node showing its last report without buttons, and the page
script's "Fixing" state. This closes acceptance 36. Left in the build: the web view of
scheduled tasks (milestone 23 UI), waiting on the approval of its mockup (#223).

## Release to `main` (2026-12-02, forty-fourth batch)

Staging updated to `dev` and checked the same way (860 passed, 4 skipped; 80 pages with no
error; both nodes online after the restart; the readiness panel shown on the node page; the
master answering in the web chat); `main` holds the same code as `dev` afterwards. Released:
#227 (the note of the forty-third release) and #228 (milestone 22, the readiness panel on the
node page; acceptance 36). What is left of the build is the web view of scheduled tasks
(milestone 23), which waits on the approval of its mockup (#223).

## Milestone 23: the web view of scheduled tasks

Built from the approved mockup (#223): Scheduled on the rail; `/scheduled` with the counts, the
state, node and search filters, and one row per task with its node, state, attempts, next try or
end and the last reason; `/scheduled/s<n>` with why only that node can do it (node by node),
every attempt with its time, node, outcome and reason, Cancel, and for a done task how it was
solved, by which node, and a link to its chat (decision 433). Covered in
`apps/conductor/test/scheduled.test.ts`: the empty state, the list and its filters, the waiting
task page, Cancel through the plain form (audited; a forged form refused), and the done page.
This closes milestone 23 and acceptance 37 in full.

## Release to `main` (2026-12-02, forty-fifth batch)

Staging updated to `dev` and checked the same way (861 passed, 4 skipped; 80 pages with no
error; the Scheduled list and a done task's page shown with the staging data from E2E step 30;
the settings number stepper still drawn as a box); `main` holds the same code as `dev`
afterwards. Released: #230 (milestone 23, the web view of scheduled tasks; acceptance 37). It
also fixes a style clash found on staging: the settings stepper's `.num` rule drew every
tabular number in a table as a boxed pill; only a `.num` holding an input is a stepper now
(`clean-ui.test.ts`).

## Build complete (2026-12-02)

Checked one by one against `docs/PLAN.md`: every milestone of section 11 (1 to 23, with 4a) is
built, UI parts from approved mockups, and every acceptance criterion of section 10 (1 to 37,
every lettered part) has a passing automated test: 1 to 23 in the final review table, 24 to 36
in the clause-by-clause reviews above, 37 in `scheduled.test.ts` ((a) capable node, refusal and
one task per message; (b) the first attempt at once and hourly after; (c) the early start, the
account, `done` with the solution; (d) `/tasks`, `/tasks <task>`, `tasks.status`, the audit and
the web view; (e) a failed run waits, the task gives up with one message, cancel stops the
thread). Every owner request in the inbox is planned (milestones 10 to 23) and built. Locally:
lint, typecheck, build, the full suite (861 passed, 4 skipped: OS sandbox tests on machines
without one), the dependency audit and the secret scan are green. Covered only by mock tests
and left to the real-machine run of `docs/E2E.md`: the Telegram steps that need a user
session, `pmset` on a Mac, `powercfg.exe` on Windows, and Playwright MCP's extension mode with a
real token.

## Release v1.9.0 (2026-12-03)

The roadmap and README now match the finished build (#232): v1.6 and v1.9 are done, scheduled
tasks (milestone 23) are part of v1.9, and the README lists the features and the steps not yet
verified on real machines. Staging ran the `dev` head before the merge: lint, typecheck, build
and the full suite (861 passed, 4 skipped). Tag `v1.9.0` on `main` and its GitHub release
summarize v1.0 to v1.9, the known limitations and the license.
